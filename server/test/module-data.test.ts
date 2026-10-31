/**
 * A module's data without the module (docs/architecture.md): the hub does not start, and says which module and which
 * setting, unless it was started with --without for it. The module here is a test one with a migration of its own.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { ModuleRegistry, defineModule, type ModuleManifest, type ModuleSource } from '../src/modules/registry.js';
import { testConfig } from './hub.js';

/** A module with one migration that makes the table ext_things; `tables` as its manifest names it. */
function things(o: Partial<ModuleManifest> = {}): ModuleManifest {
  const migrations = mkdtempSync(join(tmpdir(), 'ahdata-sql-'));
  writeFileSync(join(migrations, '0001_things.sql'), 'CREATE TABLE ext_things (id TEXT PRIMARY KEY);\n');
  return defineModule({
    id: 'ext-things' as ModuleManifest['id'], name: 'Things', summary: 'A test module.', version: '1', moduleApi: 1, dependsOn: [], settings: {},
    tables: ['ext_*'], tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], jobs: [],
    migrations: ['0001_things.sql'], migrationDirectory: pathToFileURL(migrations + '/'), ...o,
  });
}

function hubDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ahdata-hub-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  return dir;
}
/** Starts a hub on this folder with these modules beside the built-ins. */
async function start(dir: string, extra: ModuleManifest[] = [], over: Partial<Config> = {}, sources?: ReadonlyMap<ModuleManifest['id'], ModuleSource>) {
  const app = await buildApp(testConfig(dir, { modulesDir: undefined, ...over }),
    { modules: new ModuleRegistry([...BUILTIN_MODULES, ...extra], undefined, { sources }) });
  await app.store.ready;
  return app;
}
/** What a refused start says. */
async function refusal(dir: string, over: Partial<Config> = {}): Promise<string> {
  try { await (await start(dir, [], over)).close(); } catch (error) { return (error as Error).message; }
  throw new Error('the hub started');
}
/** Reads the database of a stopped hub. */
function read<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, 'data', 't.db'));
  try { return fn(db); } finally { db.close(); }
}
const startedWithout = (db: DatabaseSync) => (db.prepare("SELECT target_id FROM audit_events WHERE action='module.start_without'").all() as { target_id: string }[]).map((r) => r.target_id);

describe('a module’s data without the module', () => {
  it('stops the start, naming the module and CONCLAVE_MODULES_DIR, until the module is back', async () => {
    const dir = hubDir(), module = things();
    const first = await start(dir, [module]);
    first.db.prepare("INSERT INTO ext_things VALUES ('a')").run();
    await first.close();

    const unset = await refusal(dir);
    expect(unset).toContain('The database holds data of module ext-things (Things), which is not loaded.');
    expect(unset).toContain('Set CONCLAVE_MODULES_DIR to the folder that holds it (it is not set).');
    expect(unset).toContain('Tables with data: ext_things.');
    expect(unset).toContain('--without ext-things');
    expect(await refusal(dir, { modulesDir: '/srv/typo' })).toContain('(it is /srv/typo)');
    expect(read(dir, startedWithout)).toEqual([]);

    const back = await start(dir, [module]);
    expect(back.db.prepare('SELECT id FROM ext_things').all()).toEqual([{ id: 'a' }]);
    await back.close();
  });

  it('starts without it when told to, records that, and keeps the data', async () => {
    const dir = hubDir();
    const first = await start(dir, [things()]);
    first.db.prepare("INSERT INTO ext_things VALUES ('a')").run();
    await first.close();

    expect(await refusal(dir, { withoutModules: ['another'] })).toContain('module ext-things');
    const without = await start(dir, [], { withoutModules: ['ext-things'] });
    expect(startedWithout(without.db)).toEqual(['ext-things']);
    expect(without.db.prepare('SELECT COUNT(*) n FROM ext_things').get()).toEqual({ n: 1 });
    await without.close();
  });

  it('lets a hub go on without a module that holds no data', async () => {
    const dir = hubDir();
    await (await start(dir, [things()])).close();
    const without = await start(dir);
    expect(startedWithout(without.db)).toEqual([]);
    await without.close();
  });

  it('names only the modules that hold data, by what each recorded as its own when it was last loaded', async () => {
    const dir = hubDir();
    const other = things({ id: 'ext-other' as ModuleManifest['id'], name: 'Other', tables: ['other_*'], migrations: [], migrationDirectory: undefined });
    const first = await start(dir, [things(), other]);
    first.db.prepare("INSERT INTO ext_things VALUES ('a')").run();
    await first.close();

    const message = await refusal(dir);
    expect(message).toContain('The database holds data of module ext-things (Things), which is not loaded.');
    expect(message).not.toContain('ext-other');
    const without = await start(dir, [], { withoutModules: ['ext-things'] });
    expect(startedWithout(without.db)).toEqual(['ext-things']);
    await without.close();
    expect(await refusal(dir)).toContain('--without ext-things'); // the record outlives a start without the module

    // With data in both, both are named, and each needs its own --without.
    read(dir, (db) => db.exec("CREATE TABLE other_rows (id TEXT PRIMARY KEY); INSERT INTO other_rows VALUES ('o')"));
    const both = await refusal(dir);
    expect(both).toContain('The database holds data of modules ext-things (Things) and ext-other (Other), which are not loaded.');
    expect(both).toContain('--without ext-things --without ext-other');
    await expect(refusal(dir, { withoutModules: ['ext-things'] })).resolves.toContain('module ext-other (Other), which');
  });

  // A hub coming from 1.0 has no module ledger yet: the migration core ran then says whose the table is.
  it('knows a 1.0 database’s module by the migration core ran for it, before anything is changed', async () => {
    const dir = hubDir();
    await (await start(dir)).close();
    read(dir, (db) => db.exec(`INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (116,'0116_folder_grants.sql',0,'x');
      CREATE TABLE old_grants (id TEXT PRIMARY KEY);`));
    await (await start(dir)).close(); // the tables are empty: nothing would be hidden
    read(dir, (db) => db.exec("INSERT INTO old_grants VALUES ('g')"));

    const message = await refusal(dir);
    expect(message).toContain('The database holds data of module users (Users), which is not loaded.');
    expect(message).toContain('--without users');

    // With the module that owns the table loaded, nothing is hidden, whatever else the ledger knows.
    const owner = things({ id: 'users' as ModuleManifest['id'], name: 'Users', tables: ['old_grants', 'ext_*'] });
    await (await start(dir, [owner])).close();
    read(dir, (db) => db.exec("INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES ('ext-old',1,'0001_old.sql',0,'x')"));
    const loaded = await start(dir, [owner]);
    expect(startedWithout(loaded.db)).toEqual([]);
    await loaded.close();
  });

  it('counts a module whose services fail to start as not loaded', async () => {
    const dir = hubDir(), module = things();
    const first = await start(dir, [module]);
    first.db.prepare("INSERT INTO ext_things VALUES ('a')").run();
    await first.close();

    const broken = { ...module, setup: () => { throw new Error('fixture failed'); } };
    const sources = new Map([[broken.id, { dir: 'fixture', hash: 'fixture' }]]);
    await expect(start(dir, [broken], {}, sources)).rejects.toThrow(/data of module ext-things \(Things\), which is not loaded\..*Not loaded: ext-things \(Service setup failed: fixture failed\)/s);
    const without = await start(dir, [broken], { withoutModules: ['ext-things'] }, sources);
    expect(startedWithout(without.db)).toEqual(['ext-things']);
    await without.close();
  });

  it('refuses accounts beyond the operator’s without the account module', async () => {
    const dir = hubDir();
    const first = await start(dir);
    first.db.prepare("INSERT INTO admin_users(id,username,password_hash,created_at,role) VALUES ('adm_member','member','x',0,'member')").run();
    await first.close();
    expect(await refusal(dir)).toMatch(/data of module users \(Users\), which is not loaded\. Set CONCLAVE_MODULES_DIR/);
    const without = await start(dir, [], { withoutModules: ['users'] });
    expect(startedWithout(without.db)).toEqual(['users']);
    await without.close();
  });
});
