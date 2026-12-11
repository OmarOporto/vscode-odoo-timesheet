/**
 * Verifica el servidor MCP de punta a punta: un cliente HTTP que habla como
 * Claude Code, contra el servidor MCP real, que a su vez habla con el Odoo
 * simulado de test/fixtures/odoo-server.mjs.
 *
 *   node test/mcp.test.mjs
 */
import esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createOdooServer, UID } from './fixtures/odoo-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..');
const TMP = path.join(HERE, '.tmp-mcp');

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(HERE, 'fixtures', 'mcp-entry.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: path.join(TMP, 'mcp.cjs'),
  absWorkingDir: PROJECT,
  logLevel: 'error',
});

const require = createRequire(import.meta.url);
const {
  OdooClient,
  detectSchema,
  resolveEmployeeId,
  plainTextToHtml,
  McpHandler,
  createMcpHttpServer,
  odooTools,
  SERVER_INSTRUCTIONS,
} = require(path.join(TMP, 'mcp.cjs'));

const silent = () => {};

// --- Odoo simulado y sesión -------------------------------------------------
const odoo = createOdooServer();
await new Promise((resolve) => odoo.server.listen(0, '127.0.0.1', resolve));
const odooUrl = `http://127.0.0.1:${odoo.server.address().port}`;
const client = await OdooClient.connect(
  { url: odooUrl, db: 'produccion', username: 'dev@example.com', password: 'apikey', allowInsecureTLS: false },
  'auto',
  silent,
);
const schema = await detectSchema(client, silent);

let connection = { client, schema };
let pinnedProject;
const changes = [];
const markCalls = [];
let markFails = false;
const tools = odooTools({
  connection: () => connection,
  employeeId: () => resolveEmployeeId(client),
  settings: () => ({
    taskScope: 'mine',
    taskOrder: 'created',
    taskLimit: 50,
    assignNewTasksToMe: true,
    pinnedProject,
  }),
  changed: (what) => changes.push(what),
  log: silent,
  markCommits: async (refs, info) => {
    markCalls.push({ refs, info });
    if (markFails) {
      throw new Error('almacén caído');
    }
    return { marked: refs.filter((ref) => ref !== 'dead'), unknown: refs.filter((ref) => ref === 'dead') };
  },
});

// --- Servidor MCP -------------------------------------------------------------
const TOKEN = 'secreto-de-prueba';
const handler = new McpHandler({ name: 'odoo-timesheet', version: 'test' }, tools, SERVER_INSTRUCTIONS);
let currentToken = TOKEN;
const mcp = createMcpHttpServer(handler, { token: async () => currentToken });
await new Promise((resolve) => mcp.listen(0, '127.0.0.1', resolve));
const mcpUrl = `http://127.0.0.1:${mcp.address().port}/mcp`;

let nextId = 1;
async function post(body, headers = {}) {
  const response = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}
async function rpc(method, params) {
  const { status, body } = await post({ jsonrpc: '2.0', id: nextId++, method, params });
  assert.equal(status, 200);
  return body;
}
async function call(name, args = {}) {
  const { result, error } = await rpc('tools/call', { name, arguments: args });
  assert.equal(error, undefined, `tools/call ${name} no debe fallar a nivel de protocolo`);
  return result;
}
async function callOk(name, args) {
  const result = await call(name, args);
  assert.equal(result.isError, false, `${name} falló: ${result.content[0].text}`);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}

// --- Seguridad ----------------------------------------------------------------
{
  const noToken = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: '' });
  assert.equal(noToken.status, 401);
  const wrong = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer otro-token-de-igual-largo' });
  assert.equal(wrong.status, 401);
  const browser = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' });
  assert.equal(browser.status, 403, 'una web externa no debe poder hablar con el servidor');
  // fetch no deja cambiar Host: hace falta node:http.
  const rebindingStatus = await new Promise((resolve, reject) => {
    const request = http.request(
      mcpUrl,
      { method: 'POST', headers: { Host: 'evil.example', Authorization: `Bearer ${TOKEN}` } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
  assert.equal(rebindingStatus, 403, 'un Host que no es loopback delata DNS rebinding');
  // El token se lee en cada petición: cambiarlo surte efecto sin reiniciar.
  currentToken = 'token-nuevo';
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal(
    (await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer token-nuevo' })).status,
    200,
  );
  currentToken = undefined;
  assert.equal(
    (await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' })).status,
    401,
    'sin token guardado no entra nadie, ni con la cabecera vacía',
  );
  currentToken = TOKEN;
  const get = await fetch(mcpUrl, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(get.status, 405);
  const wrongPath = await fetch(mcpUrl.replace('/mcp', '/otra'), { method: 'POST' });
  assert.equal(wrongPath.status, 404);
}

// --- Protocolo ----------------------------------------------------------------
{
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18', 'se respeta una versión soportada');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'odoo-timesheet');
  assert.match(init.result.instructions, /odoo_search_tasks/);

  const future = await rpc('initialize', { protocolVersion: '2099-01-01' });
  assert.equal(future.result.protocolVersion, '2025-11-25', 'versión desconocida → la más nueva');

  const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.status, 202);
  assert.equal(notification.body, undefined);

  assert.deepEqual((await rpc('ping')).result, {});
  assert.equal((await rpc('resources/list')).error.code, -32601);

  const badJson = await post('{no es json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, -32700);

  const batch = await post([
    { jsonrpc: '2.0', id: 'a', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]);
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body, [{ jsonrpc: '2.0', id: 'a', result: {} }]);

  const list = await rpc('tools/list');
  const names = list.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'odoo_status',
    'odoo_list_projects',
    'odoo_search_tasks',
    'odoo_create_task',
    'odoo_log_time',
    'odoo_mark_commits',
    'odoo_get_hours',
  ]);
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} necesita un inputSchema de objeto`);
    assert.ok(tool.description.length > 20);
    assert.equal(tool.run, undefined, 'la implementación no viaja por el cable');
  }

  const unknown = await rpc('tools/call', { name: 'no_existe', arguments: {} });
  assert.equal(unknown.error.code, -32602);
}

// --- Herramientas -------------------------------------------------------------
{
  const status = await callOk('odoo_status');
  assert.equal(status.connected, true);
  assert.equal(status.user_id, UID);
  assert.equal(status.pinned_project, null);

  const projects = await callOk('odoo_list_projects');
  assert.deepEqual(
    projects.projects.map((project) => project.id),
    [12, 18],
    'solo proyectos con hojas de horas',
  );
  const filtered = await callOk('odoo_list_projects', { query: 'global' });
  assert.deepEqual(filtered.projects.map((project) => project.name), ['Global Flow']);

  const tasks = await callOk('odoo_search_tasks', { query: 'Alejandro' });
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0].id, 2488, 'el caso real: horas mías sin estar asignado');
  assert.deepEqual(tasks.tasks[0].project, { id: 12, name: 'DEV EQUIPO' });
  assert.match(tasks.tasks[0].url, /\/odoo\/project\.task\/2488$|id=2488/);

  const badScope = await call('odoo_search_tasks', { scope: 'todo' });
  assert.equal(badScope.isError, true);
  assert.match(badScope.content[0].text, /scope/);

  // Crear tarea: sin proyecto fijado ni project_id, error que guía al modelo.
  const noProject = await call('odoo_create_task', { name: 'Tarea sin proyecto' });
  assert.equal(noProject.isError, true);
  assert.match(noProject.content[0].text, /odoo_list_projects/);
  assert.deepEqual(changes, [], 'un fallo no refresca nada');

  const emptyName = await call('odoo_create_task', { name: '   ', project_id: 12 });
  assert.equal(emptyName.isError, true);

  const created = await callOk('odoo_create_task', {
    name: 'Integrar MCP con Claude',
    project_id: 18,
    description: 'Primera línea <b>\nsegunda\n\nOtro párrafo',
  });
  assert.equal(created.created, true);
  assert.equal(created.task.name, 'Integrar MCP con Claude');
  assert.deepEqual(created.task.project, { id: 18, name: 'Global Flow' });
  const createCall = odoo.received.filter((c) => c.model === 'project.task' && c.method === 'create').at(-1);
  assert.deepEqual(createCall.params.vals_list[0].user_ids, [[6, 0, [UID]]], 'se asigna al usuario por defecto');
  assert.equal(
    createCall.params.vals_list[0].description,
    '<p>Primera línea &lt;b&gt;<br>segunda</p><p>Otro párrafo</p>',
  );
  assert.deepEqual(changes, ['tasks']);

  // Con proyecto fijado, project_id es opcional; assign_to_me:false se respeta.
  pinnedProject = { id: 12, name: 'DEV EQUIPO' };
  const pinned = await callOk('odoo_create_task', { name: 'En el fijado', assign_to_me: false });
  assert.equal(pinned.task.project.id, 12);
  const pinnedCall = odoo.received.filter((c) => c.model === 'project.task' && c.method === 'create').at(-1);
  assert.equal(pinnedCall.params.vals_list[0].user_ids, undefined);
  assert.equal(pinnedCall.params.vals_list[0].description, undefined, 'sin descripción no se manda el campo');

  // La tarea recién creada aparece al buscar (está asignada a mí).
  const found = await callOk('odoo_search_tasks', { query: 'Integrar MCP' });
  assert.deepEqual(found.tasks.map((task) => task.id), [created.task.id]);

  // Registrar horas.
  changes.length = 0;
  const logged = await callOk('odoo_log_time', {
    task_id: created.task.id,
    hours: 1.5,
    description: 'Servidor MCP',
    date: '2026-09-15',
  });
  assert.equal(logged.created, true);
  assert.equal(logged.hours, 1.5);
  const lineCall = odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').at(-1);
  assert.deepEqual(
    { ...lineCall.params.vals_list[0], employee_id: undefined },
    {
      date: '2026-09-15',
      name: 'Servidor MCP',
      unit_amount: 1.5,
      task_id: created.task.id,
      project_id: 18,
      employee_id: undefined,
    },
  );
  assert.ok(lineCall.params.vals_list[0].employee_id > 0, 'lleva el empleado resuelto');
  assert.deepEqual(changes, ['hours', 'tasks']);
  assert.equal(markCalls.length, 0, 'sin commits no se marca nada');
  assert.equal('commits_marked' in logged, false);

  // Con commits: se marcan tras crear la línea, con los datos de esa línea.
  const withCommits = await callOk('odoo_log_time', {
    task_id: created.task.id,
    hours: 2,
    description: 'Con commits',
    date: '2026-09-16',
    commits: ['ABCDEF1', 'abcdef1', 'dead'],
  });
  assert.deepEqual(markCalls.at(-1), {
    refs: ['abcdef1', 'dead'],
    info: { taskId: created.task.id, taskName: created.task.name, hours: 2, day: '2026-09-16' },
  });
  assert.deepEqual(withCommits.commits_marked, ['abcdef1']);
  assert.deepEqual(withCommits.commits_not_found, ['dead']);

  // Si marcar falla, la línea ya existe: no es un error (o se duplicaría al reintentar).
  markFails = true;
  const lineCountBefore = odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').length;
  const failedMark = await callOk('odoo_log_time', {
    task_id: created.task.id,
    hours: 1,
    description: 'Marca fallida',
    commits: ['1234567'],
  });
  markFails = false;
  assert.equal(failedMark.created, true);
  assert.deepEqual(failedMark.commits_marked, []);
  assert.match(failedMark.commits_error, /almacén caído/);
  assert.equal(
    odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').length,
    lineCountBefore + 1,
  );

  // Un hash mal formado se rechaza antes de crear nada en Odoo.
  const badHash = await call('odoo_log_time', {
    task_id: created.task.id,
    hours: 1,
    description: 'x',
    commits: ['no-es-un-hash'],
  });
  assert.equal(badHash.isError, true);
  assert.match(badHash.content[0].text, /commits/);
  assert.equal(
    odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').length,
    lineCountBefore + 1,
  );

  for (const [args, pattern] of [
    [{ task_id: created.task.id, hours: 0, description: 'x' }, /hours/],
    [{ task_id: created.task.id, hours: 25, description: 'x' }, /hours/],
    [{ task_id: created.task.id, hours: 1, description: ' ' }, /descripción/],
    [{ task_id: created.task.id, hours: 1, description: 'x', date: '2026-02-30' }, /date/],
    [{ task_id: 99999, hours: 1, description: 'x' }, /No existe/],
  ]) {
    const result = await call('odoo_log_time', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, pattern);
  }

  // Marcar commits a mano: no crea nada en Odoo.
  const linesBeforeMark = odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').length;
  const manual = await callOk('odoo_mark_commits', {
    task_id: created.task.id,
    commits: ['AAAA111', 'dead'],
    date: '2026-09-10',
  });
  assert.deepEqual(markCalls.at(-1), {
    refs: ['aaaa111', 'dead'],
    info: { taskId: created.task.id, taskName: created.task.name, hours: 0, day: '2026-09-10' },
  });
  assert.deepEqual(manual.commits_marked, ['aaaa111']);
  assert.deepEqual(manual.commits_not_found, ['dead']);
  assert.equal(manual.task.id, created.task.id);
  assert.equal(
    odoo.received.filter((c) => c.model === 'account.analytic.line' && c.method === 'create').length,
    linesBeforeMark,
    'marcar no crea horas',
  );
  for (const [args, pattern] of [
    [{ task_id: created.task.id, commits: [] }, /commit/],
    [{ task_id: created.task.id, commits: ['xyz'] }, /commits/],
    [{ task_id: 99999, commits: ['abcd'] }, /No existe/],
    [{ task_id: created.task.id, commits: ['abcd'], hours: 0 }, /hours/],
    [{ task_id: created.task.id, commits: ['abcd'], date: '2026-02-30' }, /date/],
  ]) {
    const result = await call('odoo_mark_commits', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, pattern);
  }

  // Consultar horas: el mes en curso por defecto, y un rango explícito.
  const hours = await callOk('odoo_get_hours');
  assert.ok(hours.total_hours > 0, 'el Odoo simulado tiene horas este mes');
  assert.equal(
    hours.total_hours,
    Math.round(hours.days.reduce((sum, day) => sum + day.hours, 0) * 100) / 100,
  );
  assert.ok(hours.lines.every((line) => line.date >= hours.from && line.date <= hours.to));
  const reversed = await call('odoo_get_hours', { from: '2026-09-30', to: '2026-09-01' });
  assert.equal(reversed.isError, true);
}

// --- Sin conexión ---------------------------------------------------------------
{
  connection = undefined;
  const status = await callOk('odoo_status');
  assert.equal(status.connected, false);
  const offline = await call('odoo_search_tasks');
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /Conectar a Odoo/);
}

assert.equal(plainTextToHtml('a & b'), '<p>a &amp; b</p>');

mcp.close();
odoo.server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('✅ mcp: protocolo, seguridad y las siete herramientas verificados contra el Odoo simulado.');
