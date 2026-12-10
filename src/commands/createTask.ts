import * as vscode from 'vscode';
import { createTask, recordUrl, type OdooTask } from '../odoo/tasks';
import type { OdooSession } from '../state';
import { truncate } from '../util';
import type { TasksTreeProvider } from '../views/tasksTree';
import { pickProject } from './projects';

export interface CreateTaskDeps {
  session: OdooSession;
  tasks: TasksTreeProvider;
  log: vscode.LogOutputChannel;
}

/**
 * Pide proyecto (si no viene dado), nombre y descripción opcional, y crea la
 * tarea. Lo usan tanto el comando «Nueva tarea…» como el flujo de registrar
 * horas cuando se elige crear una tarea al vuelo.
 */
export async function createTaskInteractively(
  deps: CreateTaskDeps,
  defaultName: string,
  projectId: number | undefined,
  options: { askDescription: boolean } = { askDescription: false },
): Promise<OdooTask | undefined> {
  const { session } = deps;

  // Una tarea sin proyecto no puede recibir horas, así que aquí sí es obligatorio.
  const targetProject =
    projectId ??
    (await pickProject(session, { title: 'Proyecto de la tarea nueva', includeAll: false }))?.id;
  if (targetProject === undefined) {
    return undefined;
  }

  const name = await vscode.window.showInputBox({
    title: 'Nombre de la tarea nueva',
    prompt: 'Se creará en Odoo',
    value: defaultName,
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'La tarea necesita un nombre.'),
  });
  if (name === undefined) {
    return undefined;
  }

  let description: string | undefined;
  if (options.askDescription) {
    description = await vscode.window.showInputBox({
      title: 'Descripción (opcional)',
      prompt: 'Deja vacío para crearla sin descripción',
      ignoreFocusOut: true,
    });
    if (description === undefined) {
      return undefined;
    }
  }

  const { client, schema } = session.requireConnection();
  const assignToMe = vscode.workspace
    .getConfiguration('odooTimesheet')
    .get<boolean>('assignNewTasksToMe', true);

  const task = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Creando la tarea en Odoo…' },
    () =>
      createTask(client, schema, {
        name: name.trim(),
        projectId: targetProject,
        assignToMe,
        description,
      }),
  );

  deps.log.info(
    `Tarea #${task.id} «${task.name}» creada en el proyecto ${targetProject}${
      assignToMe ? ' y asignada a ti' : ''
    }`,
  );
  deps.tasks.refresh();
  return task;
}

/** Comando «Nueva tarea…» del panel de tareas. */
export async function newTaskCommand(deps: CreateTaskDeps, projectId?: number): Promise<void> {
  try {
    const task = await createTaskInteractively(deps, '', projectId, { askDescription: true });
    if (!task) {
      return;
    }
    const action = await vscode.window.showInformationMessage(
      `Tarea #${task.id} «${truncate(task.name, 50)}» creada.`,
      'Ver en Odoo',
    );
    if (action === 'Ver en Odoo') {
      const { client } = deps.session.requireConnection();
      await vscode.env.openExternal(
        vscode.Uri.parse(recordUrl(client.url, client.majorVersion, 'project.task', task.id)),
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log.error(`No se pudo crear la tarea: ${message}`);
    void vscode.window.showErrorMessage(message);
  }
}
