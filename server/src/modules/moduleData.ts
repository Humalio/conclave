/**
 * A module's data must never go unused without anyone noticing: a hub started without the module (a wrong
 * CONCLAVE_MODULES_DIR, a refused folder) would serve the console as if the data did not exist, so it does not start
 * (docs/architecture.md, "A module's data without the module"). Core names no module's tables. A table with rows that
 * neither core nor a loaded module owns belongs to a module that is missing: each start records what every loaded module
 * says it owns, and for a database that has no record yet, the migration ledger says which modules it has had.
 */
import { openDb, type Db } from '../db/db.js';
import type { ModuleManifest, RefusedModule } from './registry.js';

export interface MissingModule { id: string; name: string }

const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const tableNames = (db: Db): string[] => (db.prepare(`SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'
  AND substr(name, 1, 7) <> 'sqlite_' AND name <> 'schema_migrations' ORDER BY name`).all() as { name: string }[]).map((r) => r.name);

const RECORD = 'modules.tables';
type Owners = Record<string, { name: string; tables: readonly string[]; resetPart?: string }>;
const hasTable = (db: Db, name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
/** Whether a manifest's tables ("prefix_*" for a family) include this one. */
const claims = (owned: readonly string[], table: string) => owned.some((o) => (o.endsWith('*') ? table.startsWith(o.slice(0, -1)) : table === o));

function recorded(db: Db): Owners {
  if (!hasTable(db, 'system_settings')) return {};
  const row = db.prepare('SELECT value FROM system_settings WHERE key=?').get(RECORD) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as Owners : {};
}

/** Keeps what each loaded module says it owns, so a later start without one can tell whose a table is. */
export function recordModuleTables(db: Db, loaded: readonly ModuleManifest[]): void {
  const before = recorded(db);
  const next: Owners = { ...before, ...Object.fromEntries(loaded.map((m) => [m.id, { name: m.name, tables: m.tables, ...(m.resetPart ? { resetPart: m.resetPart } : {}) }])) };
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  db.prepare(`INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(RECORD, JSON.stringify(next), Date.now());
}

/** A module that is not loaded and whose recorded tables are still in the database. */
export interface RetainedModule { id: string; name: string; tables: string[]; resetPart?: string }

/**
 * The modules a previous start recorded that are not loaded now (a hub started with --without, or a folder left out),
 * with the tables they own that still exist. Reset and the PC removal use this to include, or to name, the data core keeps
 * for a module it cannot ask. A module recorded before its reset part was kept has none, so a reset leaves its tables.
 * Reads only.
 */
export function retainedModules(db: Db, loaded: readonly Pick<ModuleManifest, 'id'>[]): RetainedModule[] {
  const have = new Set<string>(loaded.map((m) => m.id));
  const present = tableNames(db);
  return Object.entries(recorded(db)).filter(([id]) => !have.has(id)).flatMap(([id, o]) => {
    const tables = present.filter((t) => claims(o.tables, t));
    return tables.length ? [{ id, name: o.name, tables, ...(o.resetPart ? { resetPart: o.resetPart } : {}) }] : [];
  });
}

/** The modules the database has had, by its record or its ledger, that are not among the loaded ones. */
function unloaded(db: Db, loaded: readonly ModuleManifest[], owners: Owners): MissingModule[] {
  if (!hasTable(db, 'schema_migrations')) return [];
  if (!db.prepare("SELECT 1 FROM pragma_table_info('schema_migrations') WHERE name='module'").get()) return [];
  const found = new Map<string, string>(Object.entries(owners).map(([id, o]) => [id, o.name]));
  for (const row of db.prepare("SELECT DISTINCT module FROM schema_migrations WHERE module<>'' ORDER BY module").all() as { module: string }[]) {
    if (!found.has(row.module)) found.set(row.module, row.module);
  }
  const have = new Set<string>(loaded.map((m) => m.id));
  return [...found].filter(([id]) => !have.has(id)).map(([id, name]) => ({ id, name }));
}

/** The tables with rows that neither core nor a loaded module owns. */
function orphanedTables(db: Db, loaded: readonly ModuleManifest[]): string[] {
  const empty = openDb(':memory:');
  let core: Set<string>;
  try { core = new Set(tableNames(empty)); } finally { empty.close(); }
  const owned = loaded.flatMap((m) => m.tables);
  return tableNames(db).filter((t) => !core.has(t) && !claims(owned, t) && !!db.prepare(`SELECT 1 FROM ${ident(t)} LIMIT 1`).get());
}

/**
 * Throws when the database holds data of a module that is not loaded, unless the hub was started with --without for each
 * one. Returns the modules it goes on without, for the audit. Reads only.
 */
export function checkModuleData(db: Db, loaded: readonly ModuleManifest[], o: { modulesDir?: string; without?: readonly string[]; refused?: readonly RefusedModule[] }): MissingModule[] {
  const owners = recorded(db);
  const missing = unloaded(db, loaded, owners);
  if (!missing.length) return [];
  const tables = orphanedTables(db, loaded);
  const owns = (m: MissingModule, t: string) => !!owners[m.id] && claims(owners[m.id]!.tables, t);
  // A module with no ownership record may own any table that no recorded module claims.
  const unclaimed = tables.filter((t) => !missing.some((m) => owns(m, t)));
  const holding = missing.filter((m) => (owners[m.id] ? tables.some((t) => owns(m, t)) : unclaimed.length > 0));
  const blocking = holding.filter((m) => !o.without?.includes(m.id));
  if (blocking.length) {
    throw new ModuleDataError(blocking, tables.filter((t) => blocking.some((m) => (owners[m.id] ? owns(m, t) : unclaimed.includes(t)))), o);
  }
  return holding;
}

/**
 * Runs after core migrates: values a core migration parked for a module (module_parking) wait there until that module's
 * own migration adopts them. Throws when a module that has parked values is not loaded, unless the hub was started with
 * --without for it; the values stay parked. Reads only.
 *
 * A module's switch from a connector report (a connector_reports column named `<word>_opt_in`) never holds a start: a
 * hub must not refuse to start over a preference. Those values stay parked too, and `log` gets one line per module that
 * has only such values.
 */
export function checkParkedData(db: Db, loaded: readonly Pick<ModuleManifest, 'id' | 'name'>[], o: { modulesDir?: string; without?: readonly string[]; refused?: readonly RefusedModule[]; log?: (line: string) => void }): MissingModule[] {
  if (!hasTable(db, 'module_parking')) return [];
  const have = new Set<string>(loaded.map((m) => m.id));
  const names = recorded(db);
  const rows = (db.prepare(`SELECT module, COUNT(*) AS n, SUM(NOT (${PARKED_SWITCH})) AS held FROM module_parking GROUP BY module ORDER BY module`)
    .all() as { module: string; n: number; held: number }[]).filter((r) => !have.has(r.module));
  const name = (id: string) => names[id]?.name ?? id;
  for (const r of rows.filter((r) => !r.held)) {
    o.log?.(`Module ${name(r.module)} is not loaded: ${r.n === 1 ? 'its switch from 1 connector report waits' : `its switches from ${r.n} connector reports wait`} in module_parking until it is, and the hub starts without it.`);
  }
  const parked = rows.filter((r) => r.held).map((r) => ({ id: r.module, name: name(r.module) }));
  const blocking = parked.filter((m) => !o.without?.includes(m.id));
  if (blocking.length) throw new ModuleDataError(blocking, ['module_parking'], o);
  return parked;
}

/** A parked module switch from a connector report, which never holds a start (checkParkedData). */
const PARKED_SWITCH = "table_name = 'connector_reports' AND column_name LIKE '%\\_opt\\_in' ESCAPE '\\'";

export class ModuleDataError extends Error {
  constructor(readonly modules: readonly MissingModule[], tables: readonly string[] = [], o: { modulesDir?: string; refused?: readonly RefusedModule[] } = {}) {
    const names = modules.map((m) => (m.name === m.id ? m.id : `${m.id} (${m.name})`));
    const list = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    const one = modules.length === 1;
    super([
      `The database holds data of ${one ? 'module' : 'modules'} ${list}, which ${one ? 'is' : 'are'} not loaded.`,
      `Set CONCLAVE_MODULES_DIR to the ${one ? 'folder that holds it' : 'folders that hold them'} (${o.modulesDir ? `it is ${o.modulesDir}` : 'it is not set'}).`,
      ...(o.refused?.length ? [`Not loaded: ${o.refused.map((r) => `${r.name} (${r.reason.replace(/\.$/, '')})`).join('; ')}.`] : []),
      ...(tables.length ? [`Tables with data: ${tables.slice(0, 5).join(', ')}${tables.length > 5 ? ` and ${tables.length - 5} more` : ''}.`] : []),
      `To start without ${one ? 'it' : 'them'} anyway, run the hub with ${modules.map((m) => `--without ${m.id}`).join(' ')}.`,
    ].join(' '));
    this.name = 'ModuleDataError';
  }
}
