/**
 * Herramientas MCP sobre Odoo. Reutilizan la sesión que la extensión ya tiene
 * abierta, así que el cliente (Claude Code) nunca ve la API key.
 *
 * No importa `vscode`: todo lo que depende del editor llega por `ToolContext`.
 */
import type { OdooClient } from '../odoo/client';
import type { OdooSchema } from '../odoo/schema';
import {
  createTask,
  getTask,
  listProjects,
  projectOf,
  recordUrl,
  searchTasks,
  stageOf,
  type OdooTask,
  type TaskOrder,
  type TaskScope,
} from '../odoo/tasks';
import { createTimesheetLines, hoursDomain } from '../odoo/timesheets';
import { currentMonth, monthRange, parseIsoDay, round2, todayLocalDay } from '../util';
import { COMMIT_REF } from '../registry';
import { ToolError, type McpTool } from './protocol';

export interface ToolConnection {
  client: OdooClient;
  schema: OdooSchema;
}

export interface ToolSettings {
  taskScope: TaskScope;
  taskOrder: TaskOrder;
  taskLimit: number;
  assignNewTasksToMe: boolean;
  pinnedProject?: { id: number; name: string };
}

export interface ToolContext {
  connection(): ToolConnection | undefined;
  employeeId(): Promise<number>;
  settings(): ToolSettings;
  /** Avisa a la extensión de que algo cambió en Odoo, para refrescar las vistas. */
  changed(what: 'tasks' | 'hours'): void;
  log(message: string): void;
  /**
   * Marca commits como ya registrados en el panel, igual que el flujo del
   * panel. Recibe hashes completos o abreviados; devuelve los completos que
   * marcó y las referencias que no reconoció. Sin él (tests), no se marca nada.
   */
  markCommits?(refs: string[], info: CommitMarkInfo): Promise<{ marked: string[]; unknown: string[] }>;
}

export interface CommitMarkInfo {
  taskId: number;
  taskName: string;
  /** `0` si no se sabe. */
  hours: number;
  /** Fecha de la línea, `YYYY-MM-DD`; vacía si no se sabe. */
  day: string;
}

/** Tope de commits por línea: más es casi seguro un error del cliente. */
const MAX_COMMITS = 200;

const SCOPES: TaskScope[] = ['mine', 'assigned', 'timesheet', 'all'];

/** Tope de líneas al resumir horas: un mes de trabajo intenso no se le acerca. */
const HOURS_LIMIT = 2000;

export const SERVER_INSTRUCTIONS =
  'Herramientas para trabajar con Odoo (proyectos, tareas y hojas de horas) a través de la ' +
  'sesión de la extensión Odoo Timesheet de VS Code. Antes de crear una tarea, busca si ya ' +
  'existe con odoo_search_tasks. Si no sabes el proyecto, usa odoo_list_projects o deja que ' +
  'se use el proyecto fijado (ver odoo_status). Confirma con el usuario las horas antes de ' +
  'registrarlas con odoo_log_time: quedan en su hoja de horas. Si las horas salen de commits ' +
  'de git, pásalos en commits para que el panel los marque como ya registrados. Para commits cuyas ' +
  'horas ya están en Odoo pero el panel muestra como pendientes, usa odoo_mark_commits, que no crea horas.';

export function odooTools(ctx: ToolContext): McpTool[] {
  const require = (): ToolConnection => {
    const connection = ctx.connection();
    if (!connection) {
      throw new ToolError(
        'La extensión no está conectada a Odoo. Pide al usuario que ejecute «Odoo: Conectar a Odoo» en VS Code.',
      );
    }
    return connection;
  };

  const describeTask = (connection: ToolConnection, task: OdooTask) => {
    const project = projectOf(task);
    return {
      id: task.id,
      name: task.name,
      project: project ?? null,
      stage: stageOf(task) ?? null,
      hours_spent: task.effective_hours ?? null,
      url: recordUrl(connection.client.url, connection.client.majorVersion, 'project.task', task.id),
    };
  };

  return [
    {
      name: 'odoo_status',
      title: 'Estado de la conexión con Odoo',
      description:
        'Indica si la extensión está conectada a Odoo, con qué usuario e instancia, y qué proyecto está fijado en el panel (el que se usa por defecto al crear tareas).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => {
        const connection = ctx.connection();
        const settings = ctx.settings();
        if (!connection) {
          return { connected: false, pinned_project: settings.pinnedProject ?? null };
        }
        const { client, schema } = connection;
        return {
          connected: true,
          url: client.url,
          database: client.db ?? null,
          user: client.login,
          user_id: client.userId,
          odoo_version: schema.serverVersion,
          api: client.api,
          pinned_project: settings.pinnedProject ?? null,
          task_scope: settings.taskScope,
          assign_new_tasks_to_me: settings.assignNewTasksToMe,
        };
      },
    },

    {
      name: 'odoo_list_projects',
      title: 'Listar proyectos de Odoo',
      description:
        'Lista los proyectos de Odoo que admiten hojas de horas, opcionalmente filtrados por nombre. Devuelve su id, necesario para crear tareas.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Texto a buscar en el nombre del proyecto.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Máximo de resultados (50 por defecto).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const { client, schema } = require();
        const projects = await listProjects(client, schema, {
          query: optionalString(args, 'query'),
          limit: optionalInteger(args, 'limit', 1, 200) ?? 50,
        });
        return {
          projects: projects.map((project) => ({
            id: project.id,
            name: project.name,
            task_count: project.task_count ?? null,
          })),
        };
      },
    },

    {
      name: 'odoo_search_tasks',
      title: 'Buscar tareas de Odoo',
      description:
        'Busca tareas de Odoo por nombre o número. Por defecto usa el alcance configurado en la extensión (normalmente: tareas asignadas al usuario o en las que ha imputado horas).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Nombre de la tarea, o su número.' },
          project_id: { type: 'integer', description: 'Limitar a un proyecto.' },
          scope: {
            type: 'string',
            enum: SCOPES,
            description:
              'mine = asignadas o con horas mías; assigned = solo asignadas; timesheet = solo con horas mías; all = todas las visibles.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const connection = require();
        const settings = ctx.settings();
        const scope = optionalString(args, 'scope') ?? settings.taskScope;
        if (!SCOPES.includes(scope as TaskScope)) {
          throw new ToolError(`scope debe ser uno de: ${SCOPES.join(', ')}.`);
        }
        const tasks = await searchTasks(connection.client, connection.schema, {
          query: optionalString(args, 'query'),
          projectId: optionalInteger(args, 'project_id', 1),
          scope: scope as TaskScope,
          limit: optionalInteger(args, 'limit', 1, 200) ?? settings.taskLimit,
          order: settings.taskOrder,
        });
        return { tasks: tasks.map((task) => describeTask(connection, task)) };
      },
    },

    {
      name: 'odoo_create_task',
      title: 'Crear una tarea en Odoo',
      description:
        'Crea una tarea en un proyecto de Odoo. Sin project_id se usa el proyecto fijado en la extensión; si no hay ninguno, hay que indicarlo. Por defecto la tarea se asigna al usuario.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, description: 'Título de la tarea.' },
          project_id: { type: 'integer', description: 'Proyecto de la tarea (ver odoo_list_projects).' },
          description: { type: 'string', description: 'Descripción en texto plano. Los saltos de línea se respetan.' },
          assign_to_me: { type: 'boolean', description: 'Asignar la tarea al usuario. Por defecto, lo que diga la configuración de la extensión.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async (args) => {
        const connection = require();
        const settings = ctx.settings();
        const name = optionalString(args, 'name')?.trim();
        if (!name) {
          throw new ToolError('La tarea necesita un nombre (name).');
        }
        const projectId = optionalInteger(args, 'project_id', 1) ?? settings.pinnedProject?.id;
        if (projectId === undefined) {
          throw new ToolError(
            'No hay proyecto fijado en la extensión: indica project_id (búscalo con odoo_list_projects).',
          );
        }
        const assignToMe = optionalBoolean(args, 'assign_to_me') ?? settings.assignNewTasksToMe;

        const task = await createTask(connection.client, connection.schema, {
          name,
          projectId,
          assignToMe,
          description: optionalString(args, 'description'),
        });
        ctx.log(
          `MCP: tarea #${task.id} «${task.name}» creada en el proyecto ${projectId}${assignToMe ? ' y asignada a ti' : ''}`,
        );
        ctx.changed('tasks');
        return { created: true, task: describeTask(connection, task) };
      },
    },

    {
      name: 'odoo_log_time',
      title: 'Registrar horas en una tarea',
      description:
        'Crea una línea en la hoja de horas del usuario sobre una tarea de Odoo. Confirma antes con el usuario las horas y la descripción. ' +
        'Si la línea cubre commits de git, pásalos en commits: el panel de la extensión los marcará como ya registrados, igual que cuando se registra desde el panel.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'integer', description: 'Tarea sobre la que imputar.' },
          hours: { type: 'number', exclusiveMinimum: 0, maximum: 24, description: 'Horas decimales, p. ej. 1.5.' },
          description: { type: 'string', minLength: 1, description: 'Qué se hizo.' },
          date: { type: 'string', description: 'Fecha YYYY-MM-DD. Por defecto, hoy.' },
          commits: {
            type: 'array',
            items: { type: 'string', pattern: '^[0-9a-fA-F]{4,40}$' },
            maxItems: MAX_COMMITS,
            description: 'Hashes (completos o abreviados) de los commits que cubre esta línea, para marcarlos como registrados en el panel.',
          },
        },
        required: ['task_id', 'hours', 'description'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      run: async (args) => {
        const connection = require();
        const taskId = optionalInteger(args, 'task_id', 1);
        if (taskId === undefined) {
          throw new ToolError('Falta task_id.');
        }
        const hours = args.hours;
        if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24) {
          throw new ToolError('hours debe ser un número mayor que 0 y como mucho 24.');
        }
        const description = optionalString(args, 'description')?.trim();
        if (!description) {
          throw new ToolError('Falta la descripción de la línea (description).');
        }
        const rawDate = optionalString(args, 'date');
        const date = rawDate === undefined ? todayLocalDay() : parseIsoDay(rawDate);
        if (!date) {
          throw new ToolError('date debe ser una fecha real en formato YYYY-MM-DD.');
        }
        const commits = optionalCommitRefs(args, 'commits');

        const task = await getTask(connection.client, connection.schema, taskId);
        if (!task) {
          throw new ToolError(`No existe la tarea #${taskId}, o el usuario no puede verla.`);
        }
        const project = projectOf(task);
        if (!project) {
          throw new ToolError(`La tarea #${taskId} no pertenece a ningún proyecto: Odoo no admite horas sobre ella.`);
        }

        const employeeId = await ctx.employeeId();
        const [lineId] = await createTimesheetLines(connection.client, employeeId, [
          { date, description, hours: round2(hours), taskId, projectId: project.id },
        ]);
        ctx.log(`MCP: ${round2(hours)} h registradas el ${date} en la tarea #${taskId} «${task.name}»`);
        ctx.changed('hours');
        ctx.changed('tasks');

        // Solo después de que Odoo confirme la línea, como en el panel. Si marcar
        // falla, la línea ya existe: se informa, pero la llamada no es un error,
        // o el cliente la repetiría y duplicaría las horas.
        let marking: { marked: string[]; unknown: string[]; error?: string } | undefined;
        if (commits.length > 0) {
          if (!ctx.markCommits) {
            marking = { marked: [], unknown: commits, error: 'Esta sesión no puede marcar commits.' };
          } else {
            try {
              marking = await ctx.markCommits(commits, {
                taskId,
                taskName: task.name,
                hours: round2(hours),
                day: date,
              });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              ctx.log(`MCP: no se pudieron marcar los commits: ${message}`);
              marking = { marked: [], unknown: commits, error: message };
            }
          }
        }

        return {
          created: true,
          line_id: lineId ?? null,
          date,
          hours: round2(hours),
          task: describeTask(connection, task),
          ...(marking
            ? {
                commits_marked: marking.marked,
                commits_not_found: marking.unknown,
                ...(marking.error ? { commits_error: marking.error } : {}),
              }
            : {}),
        };
      },
    },

    {
      name: 'odoo_mark_commits',
      title: 'Marcar commits como registrados',
      description:
        'Marca commits de git como ya registrados en el panel de la extensión, SIN crear horas en Odoo. ' +
        'Sirve para commits cuyas horas ya están imputadas (p. ej. registradas antes por MCP sin pasar commits) ' +
        'y que el panel sigue mostrando como pendientes. Para registrar horas nuevas usa odoo_log_time con commits.',
      inputSchema: {
        type: 'object',
        properties: {
          commits: {
            type: 'array',
            items: { type: 'string', pattern: '^[0-9a-fA-F]{4,40}$' },
            minItems: 1,
            maxItems: MAX_COMMITS,
            description: 'Hashes (completos o abreviados) de los commits a marcar.',
          },
          task_id: { type: 'integer', description: 'Tarea en la que están imputadas sus horas; se muestra en la marca.' },
          hours: {
            type: 'number',
            exclusiveMinimum: 0,
            maximum: 24,
            description: 'Horas de la línea que los cubre, solo para mostrarlas. Opcional.',
          },
          date: { type: 'string', description: 'Fecha YYYY-MM-DD de esa línea, solo para mostrarla. Opcional.' },
        },
        required: ['commits', 'task_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: async (args) => {
        const connection = require();
        const commits = optionalCommitRefs(args, 'commits');
        if (commits.length === 0) {
          throw new ToolError('Indica al menos un commit (commits).');
        }
        const taskId = optionalInteger(args, 'task_id', 1);
        if (taskId === undefined) {
          throw new ToolError('Falta task_id.');
        }
        const hours = args.hours;
        if (hours !== undefined && hours !== null &&
          (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > 24)) {
          throw new ToolError('hours debe ser un número mayor que 0 y como mucho 24.');
        }
        const date = parseDateArg(args, 'date');
        if (!ctx.markCommits) {
          throw new ToolError('Esta sesión no puede marcar commits.');
        }

        const task = await getTask(connection.client, connection.schema, taskId);
        if (!task) {
          throw new ToolError(`No existe la tarea #${taskId}, o el usuario no puede verla.`);
        }

        const { marked, unknown } = await ctx.markCommits(commits, {
          taskId,
          taskName: task.name,
          hours: typeof hours === 'number' ? round2(hours) : 0,
          day: date ?? '',
        });
        ctx.log(`MCP: ${marked.length} commits marcados a mano como registrados en la tarea #${taskId}`);
        return {
          marked: marked.length > 0,
          commits_marked: marked,
          commits_not_found: unknown,
          task: describeTask(connection, task),
        };
      },
    },

    {
      name: 'odoo_get_hours',
      title: 'Consultar horas imputadas',
      description:
        'Resume las horas que el usuario tiene imputadas en Odoo entre dos fechas (por defecto, el mes en curso): total, total por día y las líneas con su tarea.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Desde, YYYY-MM-DD (incluido).' },
          to: { type: 'string', description: 'Hasta, YYYY-MM-DD (incluido).' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args) => {
        const { client } = require();
        const month = monthRange(currentMonth());
        const from = parseDateArg(args, 'from') ?? month.from;
        const to = parseDateArg(args, 'to') ?? month.to;
        if (from > to) {
          throw new ToolError('from no puede ser posterior a to.');
        }

        const rows = await client.searchRead<{
          id: number;
          date: string;
          unit_amount: number;
          name: string | false;
          task_id: [number, string] | false;
          project_id: [number, string] | false;
        }>('account.analytic.line', hoursDomain(client.userId, from, to), [
          'date',
          'unit_amount',
          'name',
          'task_id',
          'project_id',
        ], { order: 'date asc', limit: HOURS_LIMIT });

        const perDay = new Map<string, number>();
        for (const row of rows) {
          perDay.set(row.date, (perDay.get(row.date) ?? 0) + row.unit_amount);
        }
        return {
          from,
          to,
          total_hours: round2(rows.reduce((sum, row) => sum + row.unit_amount, 0)),
          truncated: rows.length >= HOURS_LIMIT,
          days: [...perDay].map(([date, hours]) => ({ date, hours: round2(hours) })),
          lines: rows.map((row) => ({
            id: row.id,
            date: row.date,
            hours: round2(row.unit_amount),
            description: row.name || '',
            task: Array.isArray(row.task_id) ? { id: row.task_id[0], name: row.task_id[1] } : null,
            project: Array.isArray(row.project_id) ? { id: row.project_id[0], name: row.project_id[1] } : null,
          })),
        };
      },
    },
  ];
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ToolError(`${key} debe ser texto.`);
  }
  return value;
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(`${key} debe ser un entero entre ${min} y ${max}.`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new ToolError(`${key} debe ser true o false.`);
  }
  return value;
}

function optionalCommitRefs(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  if (value === undefined || value === null) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.length > MAX_COMMITS ||
    !value.every((item) => typeof item === 'string' && COMMIT_REF.test(item.trim()))
  ) {
    throw new ToolError(
      `${key} debe ser una lista de hasta ${MAX_COMMITS} hashes de git (de 4 a 40 caracteres hexadecimales).`,
    );
  }
  return [...new Set(value.map((item: string) => item.trim().toLowerCase()))];
}

function parseDateArg(args: Record<string, unknown>, key: string): string | undefined {
  const raw = optionalString(args, key);
  if (raw === undefined) {
    return undefined;
  }
  const day = parseIsoDay(raw);
  if (!day) {
    throw new ToolError(`${key} debe ser una fecha real en formato YYYY-MM-DD.`);
  }
  return day;
}
