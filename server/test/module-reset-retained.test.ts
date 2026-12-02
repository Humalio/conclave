/**
 * What a reset and a PC removal do with the data of a module that is not loaded (docs/modules.md, "Data a module leaves
 * behind"), and the after-reset hook of a module that is loaded. The module here is a test one that holds PC records, and
 * public keys and use history that point at no PC, as Hardware does.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { ModuleRegistry, defineModule, type ModuleManifest } from '../src/modules/registry.js';
import { adminLogin, testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const PASSWORD = 'correct horse battery';
const dirs: string[] = [];
let app: App | undefined;

/** A module whose PC records follow a PC (ext_pcs), and whose keys and use history do not (ext_keys, ext_use). */
function keysModule(o: Partial<ModuleManifest> = {}): ModuleManifest {
  const migrations = mkdtempSync(join(tmpdir(), 'ahretained-sql-'));
  dirs.push(migrations);
  writeFileSync(join(migrations, '0001_keys.sql'), `CREATE TABLE ext_pcs (machine_id TEXT PRIMARY KEY REFERENCES machines(id), note TEXT);
CREATE TABLE ext_keys (id TEXT PRIMARY KEY, public_key TEXT NOT NULL);
CREATE TABLE ext_use (machine_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (machine_id, day));\n`);
  return defineModule({
    id: 'ext-keys' as ModuleManifest['id'], name: 'Key Records', summary: 'A test module.', version: '1', moduleApi: 1, dependsOn: [], settings: {},
    tables: ['ext_pcs', 'ext_keys', 'ext_use'], resetPart: 'devices', tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], jobs: [],
    migrations: ['0001_keys.sql'], migrationDirectory: pathToFileURL(migrations + '/'), ...o,
  });
}

function hubDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ahretained-hub-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'vault'), { recursive: true });
  return dir;
}
async function start(dir: string, extra: ModuleManifest[] = [], over: Partial<Config> = {}): Promise<App> {
  app = await buildApp(testConfig(dir, { modulesDir: undefined, adminPassword: PASSWORD, ...over }),
    { modules: new ModuleRegistry([...BUILTIN_MODULES, ...extra]) });
  await app.store.ready;
  return app;
}
async function listen(a: App) {
  await a.fastify.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(a.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base, 'admin', PASSWORD);
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
}
const count = (a: App, t: string) => (a.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;

/** A hub that held the module with a PC, one public key and one day of use, restarted without the module. */
async function keptWithoutModule() {
  const dir = hubDir();
  const first = await start(dir, [keysModule()]);
  const pc = first.keys.createMachine('retained-pc', null, sys);
  first.db.prepare("INSERT INTO ext_pcs VALUES (?, 'booked')").run(pc.id);
  first.db.prepare("INSERT INTO ext_keys VALUES ('k1', 'AAAAB3NzaC1yc2E')").run();
  first.db.prepare("INSERT INTO ext_use VALUES (?, '2026-11-01', 7)").run(pc.id);
  await first.close();
  app = undefined;
  return { dir, pc, again: () => start(dir, [], { withoutModules: ['ext-keys'] }) };
}

afterEach(async () => {
  await app?.close().catch(() => {});
  app = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a reset while a module is not loaded but its data is kept', () => {
  it('previews and removes its PC records, public keys and use history with the PCs, and names the module', async () => {
    const { again } = await keptWithoutModule();
    const a = await again();
    const call = await listen(a);

    const plan = (await call('GET', '/reset/plan?parts=devices')).body.plan;
    expect(plan.tables).toMatchObject({ machines: 1, ext_pcs: 1, ext_keys: 1, ext_use: 1 });
    expect(plan.retained).toEqual([{ id: 'ext-keys', name: 'Key Records', rows: 3 }]);
    expect(plan.byTable.filter((x: { table: string }) => x.table.startsWith('ext_')).every((x: { part: string }) => x.part === 'devices')).toBe(true);
    // Nothing else is touched by looking.
    expect(count(a, 'ext_keys')).toBe(1);

    // A part it does not belong to leaves its public keys and history alone, and says nothing about the module.
    const other = (await call('GET', '/reset/plan?parts=feedback')).body.plan;
    expect(other.tables.ext_keys).toBeUndefined();
    expect(other.retained).toBeUndefined();

    const done = await call('POST', '/reset', { parts: ['devices'], confirm: 'RESET', password: PASSWORD });
    expect(done.status).toBe(200);
    expect(done.body.result.retained).toEqual([{ id: 'ext-keys', name: 'Key Records', rows: 3 }]);
    for (const t of ['machines', 'ext_pcs', 'ext_keys', 'ext_use']) expect(count(a, t)).toBe(0);
  });

  it('keeps nothing of the module behind that a loaded module would have removed', async () => {
    const dir = hubDir();
    const a = await start(dir, [keysModule()]);
    const pc = a.keys.createMachine('loaded-pc', null, sys);
    a.db.prepare("INSERT INTO ext_pcs VALUES (?, 'booked')").run(pc.id);
    a.db.prepare("INSERT INTO ext_keys VALUES ('k1', 'AAAAB3NzaC1yc2E')").run();
    a.db.prepare("INSERT INTO ext_use VALUES (?, '2026-11-01', 7)").run(pc.id);
    const call = await listen(a);
    const plan = (await call('GET', '/reset/plan?parts=devices')).body.plan;
    // The same rows, counted the same way, and no "not loaded" notice for a module that is loaded.
    expect(plan.tables).toMatchObject({ machines: 1, ext_pcs: 1, ext_keys: 1, ext_use: 1 });
    expect(plan.retained).toBeUndefined();
  });

  it('removes a PC only once the module is back, and says which module to load', async () => {
    const { pc, again } = await keptWithoutModule();
    const a = await again();
    a.db.prepare("UPDATE machines SET status='suspended' WHERE id=?").run(pc.id);
    const preview = a.maintenance.health!.pcPreview(pc.id);
    expect(preview.refused).toContain('Key Records is not loaded and keeps records for this PC. Load it, then remove the PC.');
    expect(preview.refused).not.toContain('ext_pcs');
    expect(count(a, 'ext_pcs')).toBe(1);
    expect(count(a, 'machines')).toBe(1);
  });
});

describe('the after-reset hook of a loaded module', () => {
  it('runs once with the parts that were reset, after the rows are gone', async () => {
    const calls: { parts: string[]; machines: number }[] = [];
    const a = await start(hubDir(), [keysModule({ afterReset: (db, parts) => calls.push({ parts: [...parts], machines: (db.prepare('SELECT COUNT(*) n FROM machines').get() as { n: number }).n }) })]);
    a.keys.createMachine('hook-pc', null, sys);
    const call = await listen(a);
    const done = await call('POST', '/reset', { parts: ['devices'], confirm: 'RESET', password: PASSWORD });
    expect(done.status).toBe(200);
    expect(done.body.hook_failures).toEqual([]);
    expect(calls).toEqual([{ parts: ['devices'], machines: 0 }]);
  });

  it('reports a hook that throws by module, finishes the reset and runs the other hooks', async () => {
    const ran: string[] = [];
    const broken = keysModule({ afterReset: () => { ran.push('ext-keys'); throw new Error('cannot clean its files'); } });
    const fine = keysModule({ id: 'ext-fine' as ModuleManifest['id'], name: 'Fine', tables: ['fine_*'], resetPart: undefined, migrations: [], migrationDirectory: undefined, afterReset: () => { ran.push('ext-fine'); } });
    const a = await start(hubDir(), [broken, fine]);
    a.keys.createMachine('hook-pc', null, sys);
    const call = await listen(a);
    const done = await call('POST', '/reset', { parts: ['devices'], confirm: 'RESET', password: PASSWORD });
    expect(done.status).toBe(200);
    expect(done.body.hook_failures).toEqual(['ext-keys']);
    expect(ran).toEqual(['ext-keys', 'ext-fine']);
    expect(count(a, 'machines')).toBe(0);
    const event = a.db.prepare("SELECT details FROM audit_events WHERE action='system.reset'").get() as { details: string };
    expect(JSON.parse(event.details).hook_failures).toEqual(['ext-keys']);
  });

});
