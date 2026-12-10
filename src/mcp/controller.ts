import * as vscode from 'vscode';
import type * as http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { TaskOrder, TaskScope } from '../odoo/tasks';
import { readPinnedProject, type OdooSession } from '../state';
import { createMcpHttpServer, McpHandler, MCP_PATH } from './protocol';
import { odooTools, SERVER_INSTRUCTIONS } from './tools';

const TOKEN_KEY = 'odooTimesheet.mcpToken';
/** Nombre con el que se registra el servidor en Claude Code. */
export const MCP_SERVER_NAME = 'odoo-timesheet';
/** Cada cuánto vuelve a intentarlo una ventana que encontró el puerto ocupado. */
const RETRY_MS = 30_000;

type McpState =
  | { kind: 'stopped' }
  | { kind: 'listening'; port: number }
  /** Otra ventana de VS Code ya sirve en ese puerto. */
  | { kind: 'busy'; port: number }
  | { kind: 'failed'; message: string };

export interface McpRefreshers {
  tasks(): void;
  hours(): void;
}

/**
 * Arranca y para el servidor MCP según `odooTimesheet.mcp.enabled`.
 *
 * Cada ventana de VS Code activa su propia copia de la extensión, pero solo una
 * puede escuchar en el puerto. Las demás quedan en espera y reintentan cada
 * poco: si se cierra la ventana que servía, otra toma el relevo sin que haya
 * que reconfigurar Claude Code. Todas comparten credenciales, así que da igual
 * cuál responda.
 */
export class McpController implements vscode.Disposable {
  private server: http.Server | undefined;
  private retry: NodeJS.Timeout | undefined;
  private state: McpState = { kind: 'stopped' };
  private readonly version: string;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly session: OdooSession,
    private readonly log: vscode.LogOutputChannel,
    private readonly refresh: McpRefreshers,
  ) {
    this.version = String(context.extension.packageJSON.version ?? '0.0.0');
  }

  get enabled(): boolean {
    return vscode.workspace.getConfiguration('odooTimesheet').get<boolean>('mcp.enabled', false);
  }

  get port(): number {
    return vscode.workspace.getConfiguration('odooTimesheet').get<number>('mcp.port', 47321);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}${MCP_PATH}`;
  }

  describe(): string {
    switch (this.state.kind) {
      case 'stopped':
        return 'MCP desactivado';
      case 'listening':
        return `MCP escuchando en ${this.url}`;
      case 'busy':
        return `MCP: el puerto ${this.state.port} lo atiende otra ventana de VS Code`;
      case 'failed':
        return `MCP sin arrancar: ${this.state.message}`;
    }
  }

  /** Token compartido por todas las ventanas: vive en SecretStorage. */
  async token(): Promise<string> {
    const stored = await this.context.secrets.get(TOKEN_KEY);
    if (stored) {
      return stored;
    }
    const fresh = randomBytes(24).toString('base64url');
    await this.context.secrets.store(TOKEN_KEY, fresh);
    return fresh;
  }

  async regenerateToken(): Promise<string> {
    const fresh = randomBytes(24).toString('base64url');
    await this.context.secrets.store(TOKEN_KEY, fresh);
    await this.restart();
    return fresh;
  }

  /** Comando para registrar el servidor en Claude Code, a nivel de usuario. */
  async setupCommand(): Promise<string> {
    const token = await this.token();
    // `;` separa comandos igual en PowerShell que en bash. El `remove` falla sin
    // consecuencias si no estaba registrado, y evita el error de nombre repetido.
    return (
      `claude mcp remove ${MCP_SERVER_NAME} --scope user; ` +
      `claude mcp add --transport http --scope user ${MCP_SERVER_NAME} ${this.url} ` +
      `--header "Authorization: Bearer ${token}"`
    );
  }

  /** Aplica la configuración actual: arranca, para o reinicia. */
  async sync(): Promise<void> {
    if (!this.enabled) {
      await this.stop();
      return;
    }
    if (this.state.kind === 'listening' && this.state.port === this.port) {
      return;
    }
    await this.restart();
  }

  async restart(): Promise<void> {
    await this.stop();
    if (this.enabled) {
      await this.start();
    }
  }

  private async start(): Promise<void> {
    const port = this.port;
    const handler = new McpHandler(
      { name: MCP_SERVER_NAME, title: 'Odoo Timesheet', version: this.version },
      odooTools({
        connection: () => this.session.connection,
        employeeId: () => this.session.getEmployeeId(),
        settings: () => {
          const config = vscode.workspace.getConfiguration('odooTimesheet');
          return {
            taskScope: config.get<TaskScope>('taskScope', 'mine'),
            taskOrder: config.get<TaskOrder>('taskOrder', 'created'),
            taskLimit: config.get<number>('taskLimit', 50),
            assignNewTasksToMe: config.get<boolean>('assignNewTasksToMe', true),
            pinnedProject: readPinnedProject(),
          };
        },
        changed: (what) => (what === 'tasks' ? this.refresh.tasks() : this.refresh.hours()),
        log: (message) => this.log.info(message),
      }),
      SERVER_INSTRUCTIONS,
    );
    const server = createMcpHttpServer(handler, {
      token: await this.token(),
      log: (message) => this.log.warn(message),
    });

    await new Promise<void>((resolve) => {
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          this.state = { kind: 'busy', port };
          this.log.info(`${this.describe()}; se reintentará cada ${RETRY_MS / 1000} s.`);
          this.scheduleRetry();
        } else {
          this.state = { kind: 'failed', message: error.message };
          this.log.error(this.describe());
        }
        resolve();
      });
      // Solo IPv4 de loopback: nunca expuesto a la red.
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.state = { kind: 'listening', port };
        // Un 'error' sin oyente tumbaría el host de extensiones entero.
        server.on('error', (error) => this.log.error(`Servidor MCP: ${error.message}`));
        this.log.info(this.describe());
        resolve();
      });
    });
  }

  private scheduleRetry(): void {
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.enabled && this.state.kind === 'busy') {
        void this.start();
      }
    }, RETRY_MS);
  }

  private async stop(): Promise<void> {
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    const server = this.server;
    this.server = undefined;
    const wasRunning = this.state.kind === 'listening';
    this.state = { kind: 'stopped' };
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (wasRunning) {
      this.log.info('Servidor MCP detenido.');
    }
  }

  dispose(): void {
    void this.stop();
  }
}
