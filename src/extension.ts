import * as vscode from 'vscode';
import {
  changePasswordCommand,
  connectCommand,
  disconnectCommand,
  logConfiguration,
  testConnectionCommand,
  type RuntimeInfo,
} from './commands/connect';
import { newTaskCommand } from './commands/createTask';
import { diagnoseTasksCommand } from './commands/diagnose';
import {
  setDayTargetCommand,
  setMonthlyTargetCommand,
  toggleHolidayCommand,
} from './commands/hours';
import { logTimeCommand } from './commands/logTime';
import {
  describeTasksView,
  pinProjectCommand,
  selectProjectCommand,
  unpinProjectCommand,
} from './commands/projects';
import { regenerateMcpTokenCommand, setupMcpCommand } from './commands/mcp';
import { selectRepositoryCommand } from './commands/repository';
import { McpController } from './mcp/controller';
import { recordUrl } from './odoo/tasks';
import { pluralize } from './util';
import { CommitRegistry, REGISTRY_KEY, resolveCommitRefs } from './registry';
import { OdooSession, readPinnedProject } from './state';
import { RegisteredCommitDecorations } from './views/commitDecorations';
import { CommitNode, CommitsTreeProvider } from './views/commitsTree';
import { HolidayDecorations } from './views/hoursDecorations';
import { HoursMoreNode, HoursTreeProvider } from './views/hoursTree';
import { ProjectNode, ShowMoreNode, TaskNode, TasksTreeProvider } from './views/tasksTree';

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Odoo Timesheet', { log: true });
  const session = new OdooSession(context, log);

  // Primera línea del registro: la versión que de verdad se cargó. Una ventana
  // abierta desde antes de actualizar sigue ejecutando el código anterior, y sin
  // esto se confunde con un fallo de la extensión.
  const version = String(context.extension.packageJSON.version ?? 'desconocida');
  const host = vscode.env.remoteName ?? 'local';
  log.info(`Odoo Timesheet ${version} activada · host ${host}`);

  // Si el usuario tiene activada la sincronización de VS Code, las marcas
  // viajan entre sus instalaciones (Windows y WSL son almacenes distintos).
  context.globalState.setKeysForSync([REGISTRY_KEY]);
  const registry = new CommitRegistry(context.globalState);
  const decorations = new RegisteredCommitDecorations(registry);

  // Función, no valor: `marks` tiene que reflejar el estado del momento.
  const runtime = (): RuntimeInfo => ({ version, host, marks: registry.size });

  const commitsProvider = new CommitsTreeProvider(log, registry);
  const tasksProvider = new TasksTreeProvider(session, log);
  const hoursProvider = new HoursTreeProvider(session, log);
  const holidayDecorations = new HolidayDecorations();

  const commitsView = vscode.window.createTreeView('odooTimesheet.commits', {
    treeDataProvider: commitsProvider,
    showCollapseAll: true,
  });
  const tasksView = vscode.window.createTreeView('odooTimesheet.tasks', {
    treeDataProvider: tasksProvider,
    showCollapseAll: true,
  });
  const hoursView = vscode.window.createTreeView('odooTimesheet.hours', {
    treeDataProvider: hoursProvider,
    showCollapseAll: true,
  });

  const syncTasksHeader = (): void => {
    tasksView.description = describeTasksView(tasksProvider.currentFilter);
  };
  const syncCommitsHeader = (): void => {
    void commitsProvider.describeRepositories().then((description) => {
      commitsView.description = description;
    });
  };
  const syncHoursHeader = (): void => {
    void hoursProvider.describeMonth().then((description) => {
      hoursView.description = description;
    });
  };
  syncTasksHeader();
  syncCommitsHeader();
  syncHoursHeader();

  const deps = {
    session,
    commits: commitsProvider,
    tasks: tasksProvider,
    hours: hoursProvider,
    registry,
    decorations,
    log,
  };

  // Servidor MCP para Claude Code. Al crear tareas o registrar horas desde ahí,
  // las vistas se refrescan igual que si se hubiera hecho desde el panel.
  const mcp = new McpController(context, session, log, {
    tasks: () => tasksProvider.refresh(),
    hours: () => hoursProvider.refresh(),
    // Lo mismo que hace el panel tras registrar horas, para que una línea
    // creada desde Claude Code no deje sus commits como pendientes.
    markCommits: async (refs, info) => {
      const known = (await commitsProvider.getCommits()).map((commit) => commit.hash);
      const { resolved, unknown } = resolveCommitRefs(refs, known);
      const at = new Date().toISOString();
      await registry.record(resolved.map((hash) => ({ hash, info: { ...info, at } })));
      log.info(
        `MCP: marcados ${resolved.length} commits como registrados (${registry.size} en total)` +
          (unknown.length > 0 ? `; sin reconocer: ${unknown.join(', ')}` : ''),
      );
      decorations.refresh(resolved);
      commitsProvider.redraw();
      return { marked: resolved, unknown };
    },
  });

  context.subscriptions.push(
    log,
    session,
    mcp,
    commitsProvider,
    tasksProvider,
    hoursProvider,
    commitsView,
    tasksView,
    hoursView,
    decorations,
    holidayDecorations,
    vscode.window.registerFileDecorationProvider(decorations),
    vscode.window.registerFileDecorationProvider(holidayDecorations),

    // El servidor MCP lo atiende una sola ventana: si fue otra la que marcó
    // commits, esta los repinta al volver a ella.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        decorations.refresh();
        commitsProvider.redraw();
      }
    }),

    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('odooTimesheet.projectId')) {
        syncTasksHeader();
      }
      if (event.affectsConfiguration('odooTimesheet.repositoryPath')) {
        syncCommitsHeader();
      }
      if (
        event.affectsConfiguration('odooTimesheet.mcp.enabled') ||
        event.affectsConfiguration('odooTimesheet.mcp.port')
      ) {
        void mcp.sync();
      }
      if (event.affectsConfiguration('odooTimesheet.markRegisteredCommits')) {
        decorations.refresh();
        commitsProvider.redraw();
      }
      if (
        event.affectsConfiguration('odooTimesheet.hoursHolidays') ||
        event.affectsConfiguration('odooTimesheet.hoursWorkdays')
      ) {
        // El árbol se repinta solo; el color de la fila lo lleva el proveedor de
        // decoraciones, que hay que avisar aparte.
        holidayDecorations.refresh();
      }
    }),
    commitsProvider.onDidChangeTreeData(() => syncCommitsHeader()),
    hoursProvider.onDidChangeTreeData(() => syncHoursHeader()),

    vscode.commands.registerCommand('odooTimesheet.connect', () => connectCommand(session, log)),
    vscode.commands.registerCommand('odooTimesheet.disconnect', () => disconnectCommand(session)),
    vscode.commands.registerCommand('odooTimesheet.changePassword', () =>
      changePasswordCommand(session, log),
    ),
    vscode.commands.registerCommand('odooTimesheet.testConnection', () =>
      testConnectionCommand(session, log, runtime),
    ),
    vscode.commands.registerCommand('odooTimesheet.diagnoseTasks', () =>
      diagnoseTasksCommand(session, log),
    ),
    vscode.commands.registerCommand('odooTimesheet.showLog', () => {
      logConfiguration(log, runtime);
      log.info(mcp.describe());
      log.show();
    }),
    vscode.commands.registerCommand('odooTimesheet.setupMcp', () => setupMcpCommand(mcp)),
    vscode.commands.registerCommand('odooTimesheet.regenerateMcpToken', () =>
      regenerateMcpTokenCommand(mcp),
    ),
    vscode.commands.registerCommand('odooTimesheet.newTask', (node?: unknown) =>
      newTaskCommand(
        { session, tasks: tasksProvider, log },
        node instanceof ProjectNode ? node.project.id : readPinnedProject()?.id,
      ),
    ),

    vscode.commands.registerCommand('odooTimesheet.openSettings', () =>
      // El id sale del propio contexto: así no hay que mantener sincronizado el
      // publisher con una cadena escrita a mano.
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`),
    ),
    vscode.commands.registerCommand('odooTimesheet.openSettingsJson', () =>
      vscode.commands.executeCommand('workbench.action.openSettingsJson'),
    ),

    vscode.commands.registerCommand('odooTimesheet.refreshCommits', () => commitsProvider.refresh()),
    vscode.commands.registerCommand('odooTimesheet.refreshTasks', () => tasksProvider.refresh()),
    vscode.commands.registerCommand('odooTimesheet.refreshHours', () => hoursProvider.refresh()),
    // Un único manejador para las dos direcciones: el menú decide cuál ofrecer
    // según el contextValue del día, así que nunca se ven las dos a la vez.
    vscode.commands.registerCommand('odooTimesheet.markHoliday', (node?: unknown) =>
      toggleHolidayCommand(node),
    ),
    vscode.commands.registerCommand('odooTimesheet.unmarkHoliday', (node?: unknown) =>
      toggleHolidayCommand(node),
    ),
    vscode.commands.registerCommand('odooTimesheet.setMonthlyTarget', () =>
      setMonthlyTargetCommand(),
    ),
    vscode.commands.registerCommand('odooTimesheet.setDayTarget', (node?: unknown) =>
      setDayTargetCommand(node),
    ),
    vscode.commands.registerCommand('odooTimesheet.showMoreHours', (node?: unknown) => {
      if (node instanceof HoursMoreNode) {
        hoursProvider.showMore(node);
      }
    }),

    vscode.commands.registerCommand('odooTimesheet.selectRepository', () =>
      selectRepositoryCommand(log),
    ),
    vscode.commands.registerCommand('odooTimesheet.showMoreTasks', (node?: unknown) => {
      if (node instanceof ShowMoreNode) {
        tasksProvider.showMore(node);
      }
    }),

    vscode.commands.registerCommand('odooTimesheet.selectProject', async () => {
      await selectProjectCommand(session);
      syncTasksHeader();
    }),
    vscode.commands.registerCommand('odooTimesheet.pinProject', async (node?: unknown) => {
      if (!(node instanceof ProjectNode)) {
        return;
      }
      await pinProjectCommand({ id: node.project.id, name: node.project.name });
      syncTasksHeader();
    }),
    vscode.commands.registerCommand('odooTimesheet.unpinProject', async () => {
      await unpinProjectCommand();
      syncTasksHeader();
    }),

    vscode.commands.registerCommand('odooTimesheet.searchTasks', async () => {
      const filter = await vscode.window.showInputBox({
        title: 'Buscar tareas en Odoo',
        prompt: 'Nombre de la tarea o número. Deja vacío para quitar el filtro.',
        value: tasksProvider.currentFilter ?? '',
      });
      if (filter === undefined) {
        return;
      }
      tasksProvider.setFilter(filter);
      syncTasksHeader();
    }),

    vscode.commands.registerCommand('odooTimesheet.setDateRange', async () => {
      const config = vscode.workspace.getConfiguration('odooTimesheet');
      const current = config.get<number>('daysBack', 14);
      const options = ['7', '14', '30', '90', 'Otro…'];
      const picked = await vscode.window.showQuickPick(options, {
        title: `Días de historial (actual: ${current})`,
      });
      if (!picked) {
        return;
      }

      let days = Number(picked);
      if (picked === 'Otro…') {
        const custom = await vscode.window.showInputBox({
          title: 'Días de historial',
          value: String(current),
          validateInput: (value) => {
            const parsed = Number(value);
            return Number.isInteger(parsed) && parsed >= 1 && parsed <= 365
              ? undefined
              : 'Escribe un número entero entre 1 y 365.';
          },
        });
        if (custom === undefined) {
          return;
        }
        days = Number(custom);
      }
      await config.update('daysBack', days, vscode.ConfigurationTarget.Global);
    }),

    vscode.commands.registerCommand('odooTimesheet.logTime', (node?: unknown) =>
      logTimeCommand(deps, node),
    ),

    vscode.commands.registerCommand('odooTimesheet.openInBrowser', async (node?: unknown) => {
      const connection = session.connection;
      if (!connection) {
        return;
      }
      const target =
        node instanceof TaskNode
          ? { model: 'project.task', id: node.task.id }
          : node instanceof ProjectNode
            ? { model: 'project.project', id: node.project.id }
            : undefined;
      if (!target) {
        return;
      }
      await vscode.env.openExternal(
        vscode.Uri.parse(
          recordUrl(connection.client.url, connection.client.majorVersion, target.model, target.id),
        ),
      );
    }),

    vscode.commands.registerCommand('odooTimesheet.forgetCommitMark', async (node?: unknown) => {
      if (!(node instanceof CommitNode)) {
        return;
      }
      await registry.forget([node.commit.hash]);
      decorations.refresh([node.commit.hash]);
      commitsProvider.redraw();
    }),

    vscode.commands.registerCommand('odooTimesheet.clearCommitMarks', async () => {
      const count = registry.size;
      if (count === 0) {
        void vscode.window.showInformationMessage('No hay commits marcados como registrados.');
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        `Se olvidarán ${pluralize(count, 'marca', 'marcas')}. Las horas ya registradas en Odoo no se tocan.`,
        { modal: true },
        'Olvidar marcas',
      );
      if (answer !== 'Olvidar marcas') {
        return;
      }
      await registry.clear();
      decorations.refresh();
      commitsProvider.redraw();
    }),

    vscode.commands.registerCommand('odooTimesheet.copyCommitHash', async (node?: unknown) => {
      if (!(node instanceof CommitNode)) {
        return;
      }
      await vscode.env.clipboard.writeText(node.commit.hash);
      void vscode.window.showInformationMessage(`Hash copiado: ${node.commit.shortHash}`);
    }),
  );

  void session.restore();
  void mcp.sync();
}

export function deactivate(): void {
  // Todo se limpia vía context.subscriptions.
}
