/**
 * A partial reset keeps a module's records that only link to removed rows (ON DELETE SET NULL), and the database clears
 * those links. The preview names them with counts before the operator confirms ("2 leases lose their agent and task").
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

/** A module with no reset part whose leases link to an agent and a task, links the database clears when those go. */
function leasesModule(o: Partial<ModuleManifest> = {}): ModuleManifest {
  const migrations = mkdtempSync(join(tmpdir(), 'ahcleared-sql-'));
  dirs.push(migrations);
  writeFileSync(join(migrations, '0001_leases.sql'), `CREATE TABLE ext_leases (id TEXT PRIMARY KEY, agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, minutes INTEGER NOT NULL);\n`);
  return defineModule({
    id: 'ext-leases' as ModuleManifest['id'], name: 'Lease Records', summary: 'A test module.', version: '1', moduleApi: 1, dependsOn: [], settings: {},
    tables: ['ext_leases'], resetNames: { ext_leases: ['lease', 'leases'] }, tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], jobs: [],
    migrations: ['0001_leases.sql'], migrationDirectory: pathToFileURL(migrations + '/'), ...o,
  });
}

async function start(extra: ModuleManifest[], over: Partial<Config> = {}, dir?: string): Promise<{ a: App; dir: string }> {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'ahcleared-hub-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'vault'), { recursive: true });
  }
  app = await buildApp(testConfig(dir, { modulesDir: undefined, adminPassword: PASSWORD, ...over }), { modules: new ModuleRegistry([...BUILTIN_MODULES, ...extra]) });
  await app.store.ready;
  return { a: app, dir };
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

/** Two leases linked to an agent and a task, and one linked to nothing. */
function leases(a: App) {
  const agent = a.keys.createAgent('Arden', 'Hearing', sys);
  const team = a.teams.create({ name: 'Lease Team', goal: 'Run the fit.', members: [] }, sys);
  a.db.prepare("INSERT INTO tasks(id,team_id,title,status,claimable,created_at,updated_at) VALUES ('task_lease',?,'Fit run 47','open',0,1,1)").run(team.id);
  const add = a.db.prepare('INSERT INTO ext_leases VALUES (?,?,?,30)');
  add.run('lease_1', agent.id, 'task_lease');
  add.run('lease_2', agent.id, 'task_lease');
  add.run('lease_3', null, null);
}

afterEach(async () => {
  await app?.close().catch(() => {});
  app = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('links a partial reset clears', () => {
  it('names the kept leases that lose their agent and task, with the count, before confirming', async () => {
    const { a } = await start([leasesModule()]);
    leases(a);
    const call = await listen(a);

    const plan = (await call('GET', '/reset/plan?parts=agents,teams')).body.plan;
    expect(plan.cleared).toEqual([{ table: 'ext_leases', rows: 2, links: ['agent', 'task'], text: '2 leases lose their agent and task' }]);
    // The leases are kept, so they are not counted as removed, and looking changes nothing.
    expect(plan.tables.ext_leases).toBeUndefined();
    expect(a.db.prepare('SELECT COUNT(*) n FROM ext_leases WHERE agent_id IS NOT NULL').get()).toEqual({ n: 2 });

    // Only the agent goes: the same leases lose only their agent.
    expect((await call('GET', '/reset/plan?parts=agents')).body.plan.cleared).toEqual([{ table: 'ext_leases', rows: 2, links: ['agent'], text: '2 leases lose their agent' }]);
    // A part that touches neither says nothing about links.
    expect((await call('GET', '/reset/plan?parts=feedback')).body.plan.cleared).toBeUndefined();

    const done = await call('POST', '/reset', { parts: ['agents', 'teams'], confirm: 'RESET', password: PASSWORD });
    expect(done.status).toBe(200);
    expect(done.body.result.cleared).toEqual(plan.cleared);
    expect(a.db.prepare('SELECT id, agent_id, task_id FROM ext_leases ORDER BY id').all()).toEqual([
      { id: 'lease_1', agent_id: null, task_id: null }, { id: 'lease_2', agent_id: null, task_id: null }, { id: 'lease_3', agent_id: null, task_id: null },
    ]);
  });

  it('says one lease loses its agent, and names a module that is not loaded by its name', async () => {
    const { a, dir } = await start([leasesModule()]);
    const agent = a.keys.createAgent('Ilex', 'Hearing', sys);
    a.db.prepare('INSERT INTO ext_leases VALUES (?,?,NULL,30)').run('lease_1', agent.id);
    expect((await listen(a).then((call) => call('GET', '/reset/plan?parts=agents'))).body.plan.cleared[0].text).toBe('1 lease loses its agent');
    await a.close();
    app = undefined;

    const { a: again } = await start([], { withoutModules: ['ext-leases'] }, dir);
    const plan = (await (await listen(again))('GET', '/reset/plan?parts=agents')).body.plan;
    expect(plan.cleared).toEqual([{ table: 'ext_leases', rows: 1, links: ['agent'], text: '1 record of Lease Records loses its agent' }]);
  });
});
