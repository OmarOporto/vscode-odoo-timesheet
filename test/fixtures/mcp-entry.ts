// Punto de entrada de los tests del servidor MCP: nada de esto importa `vscode`.
export { OdooClient } from '../../src/odoo/client';
export { detectSchema } from '../../src/odoo/schema';
export { resolveEmployeeId } from '../../src/odoo/timesheets';
export { plainTextToHtml } from '../../src/odoo/tasks';
export { McpHandler, createMcpHttpServer, SUPPORTED_PROTOCOL_VERSIONS } from '../../src/mcp/protocol';
export { odooTools, SERVER_INSTRUCTIONS } from '../../src/mcp/tools';
