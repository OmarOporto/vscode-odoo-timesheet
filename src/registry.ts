/**
 * Registro local de los commits que ya se convirtieron en horas.
 *
 * Vive en la extensión y no en Odoo porque `account.analytic.line` no tiene
 * ningún campo de texto libre aparte de la descripción: guardar ahí el hash
 * significaría ensuciar lo que el equipo ve en la rejilla de horas.
 *
 * No importa `vscode` a propósito. El almacén entra como parámetro con la misma
 * forma que `Memento`, así que el módulo se puede probar en Node puro.
 */

export interface RegisteredCommit {
  taskId: number;
  taskName: string;
  /** `0` si no se sabe: marcas hechas a mano con `odoo_mark_commits`. */
  hours: number;
  /** Fecha de la línea de horas, `YYYY-MM-DD`; vacía si no se sabe. */
  day: string;
  /** Cuándo se registró, ISO. Es lo que decide qué se poda. */
  at: string;
}

export type RegistryMap = Record<string, RegisteredCommit>;

export interface RegistryStore {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

export const REGISTRY_KEY = 'odooTimesheet.registeredCommits';

/**
 * Tope de entradas. Con 14 días de historial visible nunca se acerca, pero el
 * mapa se sincroniza entre máquinas y no debe crecer sin freno con los años.
 */
export const MAX_ENTRIES = 5000;

export function pruneRegistry(map: RegistryMap, max: number = MAX_ENTRIES): RegistryMap {
  const hashes = Object.keys(map);
  if (hashes.length <= max) {
    return map;
  }

  const kept = hashes
    .sort((a, b) => {
      // Más recientes primero; el hash desempata para que la poda sea estable
      // cuando dos entradas comparten instante.
      const byDate = String(map[b].at).localeCompare(String(map[a].at));
      return byDate !== 0 ? byDate : a.localeCompare(b);
    })
    .slice(0, max);

  const pruned: RegistryMap = {};
  for (const hash of kept) {
    pruned[hash] = map[hash];
  }
  return pruned;
}

export class CommitRegistry {
  constructor(private readonly store: RegistryStore) {}

  /**
   * Se lee del almacén en cada consulta, sin copia en memoria: el servidor MCP
   * lo atiende una sola ventana de VS Code, y las marcas que deja tienen que
   * verse también en las demás, que comparten `globalState` con ella.
   */
  private get entries(): RegistryMap {
    return this.store.get<RegistryMap>(REGISTRY_KEY, {});
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  isRegistered(hash: string): boolean {
    return this.entries[hash] !== undefined;
  }

  get(hash: string): RegisteredCommit | undefined {
    return this.entries[hash];
  }

  async record(entries: Array<{ hash: string; info: RegisteredCommit }>): Promise<void> {
    if (entries.length === 0) {
      return;
    }
    // Copia propia: lo que devuelve el almacén no debe mutarse en sitio.
    const next: RegistryMap = { ...this.entries };
    for (const { hash, info } of entries) {
      next[hash] = info;
    }
    await this.store.update(REGISTRY_KEY, pruneRegistry(next));
  }

  async forget(hashes: string[]): Promise<void> {
    const next: RegistryMap = { ...this.entries };
    let changed = false;
    for (const hash of hashes) {
      if (next[hash] !== undefined) {
        delete next[hash];
        changed = true;
      }
    }
    if (!changed) {
      return;
    }
    await this.store.update(REGISTRY_KEY, next);
  }

  async clear(): Promise<void> {
    await this.store.update(REGISTRY_KEY, {});
  }
}

/** Un hash de git, completo o abreviado (como mínimo 4 caracteres, como `git`). */
export const COMMIT_REF = /^[0-9a-f]{4,40}$/i;

/**
 * Traduce las referencias que manda el cliente MCP (hashes completos o
 * abreviados) a los hashes completos que usa el registro.
 *
 * Una abreviatura se resuelve contra los commits que conoce el panel; si no
 * encaja con ninguno, o encaja con varios, no se adivina. Un hash completo se
 * acepta aunque el panel no lo tenga cargado (p. ej. queda fuera de
 * `daysBack`): marcarlo no hace daño y aparecerá en cuanto entre en el rango.
 */
export function resolveCommitRefs(
  refs: string[],
  known: string[],
): { resolved: string[]; unknown: string[] } {
  const resolved = new Set<string>();
  const unknown: string[] = [];
  for (const raw of refs) {
    const ref = raw.trim().toLowerCase();
    const matches = known.filter((hash) => hash.toLowerCase().startsWith(ref));
    if (matches.length === 1) {
      resolved.add(matches[0]);
    } else if (matches.length === 0 && ref.length === 40 && COMMIT_REF.test(ref)) {
      resolved.add(ref);
    } else {
      unknown.push(raw);
    }
  }
  return { resolved: [...resolved], unknown };
}
