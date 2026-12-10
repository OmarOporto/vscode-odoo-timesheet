/**
 * Servidor MCP mínimo por «Streamable HTTP», sin dependencias.
 *
 * Solo implementa lo que un cliente como Claude Code necesita para usar
 * herramientas: `initialize`, `ping`, `tools/list` y `tools/call`. Responde
 * siempre con JSON (nunca abre un stream SSE), que la especificación permite y
 * que basta porque ninguna herramienta envía notificaciones de progreso.
 *
 * No importa `vscode`: los tests lo arrancan en Node puro.
 */
import * as http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

/** Versiones del protocolo que sabemos hablar, de la más nueva a la más vieja. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const MCP_PATH = '/mcp';

/** Tope del cuerpo de una petición. Una llamada a herramienta no pasa de unos KB. */
const MAX_BODY_BYTES = 1024 * 1024;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  run(args: Record<string, unknown>): Promise<unknown>;
}

/**
 * Error en los argumentos o en la operación de una herramienta. Viaja al modelo
 * como resultado con `isError`, no como error de protocolo: así puede leerlo y
 * corregir la llamada.
 */
export class ToolError extends Error {}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface ServerInfo {
  name: string;
  title?: string;
  version: string;
}

export class McpHandler {
  constructor(
    private readonly info: ServerInfo,
    private readonly tools: McpTool[],
    private readonly instructions?: string,
  ) {}

  /** Devuelve `undefined` para notificaciones y respuestas, que no se contestan. */
  async handle(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isObject(message) || message.jsonrpc !== '2.0') {
      return failure(null, -32600, 'Petición JSON-RPC no válida.');
    }
    const request = message as unknown as JsonRpcRequest;
    const hasId = request.id !== undefined && request.id !== null;
    if (typeof request.method !== 'string') {
      // Una respuesta del cliente a algo que nunca le pedimos: se ignora.
      return hasId ? undefined : failure(null, -32600, 'Falta el método.');
    }
    if (!hasId) {
      return undefined; // notifications/initialized, notifications/cancelled…
    }
    const id = request.id as string | number;
    const params = isObject(request.params) ? request.params : {};

    switch (request.method) {
      case 'initialize':
        return success(id, this.initialize(params));
      case 'ping':
        return success(id, {});
      case 'tools/list':
        return success(id, {
          tools: this.tools.map(({ name, title, description, inputSchema, annotations }) => ({
            name,
            title,
            description,
            inputSchema,
            annotations,
          })),
        });
      case 'tools/call':
        return this.callTool(id, params);
      default:
        return failure(id, -32601, `Método no soportado: ${request.method}`);
    }
  }

  private initialize(params: Record<string, unknown>): unknown {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: this.info,
      ...(this.instructions ? { instructions: this.instructions } : {}),
    };
  }

  private async callTool(
    id: string | number,
    params: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    const tool = this.tools.find((candidate) => candidate.name === params.name);
    if (!tool) {
      return failure(id, -32602, `Herramienta desconocida: ${String(params.name)}`);
    }
    const args = isObject(params.arguments) ? params.arguments : {};
    try {
      const result = await tool.run(args);
      return success(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        ...(isObject(result) ? { structuredContent: result } : {}),
        isError: false,
      });
    } catch (error) {
      return success(id, {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      });
    }
  }
}

export interface McpHttpOptions {
  /**
   * Token que el cliente debe mandar como `Authorization: Bearer <token>`. Es
   * una función y se consulta en cada petición: el token vive fuera del
   * servidor (SecretStorage) y puede cambiar sin reiniciarlo.
   */
  token: () => Promise<string | undefined>;
  log?: (message: string) => void;
}

/**
 * Servidor HTTP que solo debe escuchar en `127.0.0.1`. Aun así se defiende de
 * dos cosas: otro proceso de la máquina (el token) y una página web abierta en
 * el navegador que apunte a localhost (las cabeceras Host y Origin, contra el
 * DNS rebinding).
 */
export function createMcpHttpServer(handler: McpHandler, options: McpHttpOptions): http.Server {
  const log = options.log ?? (() => undefined);

  return http.createServer((req, res) => {
    void serve(req, res).catch((error: unknown) => {
      log(`Error atendiendo una petición MCP: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        sendJson(res, 500, failure(null, -32603, 'Error interno.'));
      } else {
        res.end();
      }
    });
  });

  async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== MCP_PATH) {
      sendJson(res, 404, failure(null, -32600, `Ruta desconocida. Usa ${MCP_PATH}.`));
      return;
    }
    if (!isLocalHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, failure(null, -32600, 'Origen no permitido.'));
      return;
    }
    const token = await options.token();
    const expected = Buffer.from(`Bearer ${token ?? ''}`);
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (!token || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      log('Petición MCP rechazada: token ausente o incorrecto.');
      sendJson(res, 401, failure(null, -32600, 'Token ausente o incorrecto.'));
      return;
    }
    if (req.method !== 'POST') {
      // Sin stream SSE de servidor a cliente: la especificación pide 405.
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      sendJson(res, 400, failure(null, -32700, error instanceof Error ? error.message : 'JSON no válido.'));
      return;
    }

    if (Array.isArray(body)) {
      // Lotes: los quitó la revisión 2025-06-18, pero los clientes de 2025-03-26 aún pueden mandarlos.
      const responses = (await Promise.all(body.map((item) => handler.handle(item)))).filter(
        (response): response is JsonRpcResponse => response !== undefined,
      );
      if (responses.length === 0) {
        res.writeHead(202).end();
      } else {
        sendJson(res, 200, responses);
      }
      return;
    }

    const response = await handler.handle(body);
    if (response === undefined) {
      res.writeHead(202).end();
    } else {
      sendJson(res, 200, response);
    }
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Petición demasiado grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isLocalHost(host: string | undefined): boolean {
  if (!host) {
    return false;
  }
  const name = host.replace(/:\d+$/, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

/** Los clientes de línea de comandos no mandan Origin; un navegador siempre lo hace. */
function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  try {
    return isLocalHost(new URL(origin).host);
  } catch {
    return false;
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
}

function success(id: string | number, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function failure(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
