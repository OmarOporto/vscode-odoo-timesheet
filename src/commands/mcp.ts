import * as vscode from 'vscode';
import type { McpController } from '../mcp/controller';

const COPY = 'Copiar comando';
const RUN = 'Ejecutar en una terminal';

/**
 * Activa el servidor (si hacía falta) y ofrece el comando que lo registra en
 * Claude Code. Se ejecuta en una terminal de VS Code y no en segundo plano:
 * así el usuario ve qué se ejecuta y si `claude` no está en el PATH.
 */
export async function setupMcpCommand(mcp: McpController): Promise<void> {
  if (!mcp.enabled) {
    await vscode.workspace
      .getConfiguration('odooTimesheet')
      .update('mcp.enabled', true, vscode.ConfigurationTarget.Global);
  }
  await mcp.sync();

  const commands = await mcp.setupCommands();
  const action = await vscode.window.showInformationMessage(
    `${mcp.describe()}. Para que Claude Code lo use, registra el servidor una vez con «claude mcp add». ` +
      'El comando lleva tu token: no lo compartas.',
    { modal: true },
    RUN,
    COPY,
  );
  await deliver(commands, action);
}

export async function regenerateMcpTokenCommand(mcp: McpController): Promise<void> {
  const answer = await vscode.window.showWarningMessage(
    'Se generará un token nuevo y el actual dejará de valer: tendrás que volver a registrar el servidor en Claude Code.',
    { modal: true },
    'Regenerar',
  );
  if (answer !== 'Regenerar') {
    return;
  }
  await mcp.regenerateToken();
  const action = await vscode.window.showInformationMessage(
    'Token regenerado. Vuelve a registrar el servidor en Claude Code.',
    RUN,
    COPY,
  );
  await deliver(await mcp.setupCommands(), action);
}

async function deliver(commands: string[], action: string | undefined): Promise<void> {
  if (action === COPY) {
    // Una por línea: al pegarlas en una terminal se ejecutan en orden.
    await vscode.env.clipboard.writeText(commands.join('\n'));
    void vscode.window.showInformationMessage(
      'Comando copiado. Pégalo en una terminal y reinicia Claude Code (o usa /mcp) para que lo cargue.',
    );
  } else if (action === RUN) {
    const terminal = vscode.window.createTerminal({ name: 'Claude Code · MCP' });
    terminal.show();
    for (const command of commands) {
      terminal.sendText(command);
    }
  }
}
