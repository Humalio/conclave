/**
 * Modules from a folder (docs/architecture.md, "Loading from a folder"): a module in a folder only the hub's user can write
 * is loaded, and its tool, role rules, Needs you kind and notice kind appear; a folder another user can write to, another
 * moduleApi and a taken name are refused with a reason while the rest of the hub runs. Where files have no owner and write
 * bits (Windows) the tests give the loader their own; the cases with real permissions run on Linux.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { CORE_NOTICES, devModules, loadModules, loopbackHost, unsafe, type LoadOptions, type Loaded, type PathStat } from '../src/modules/loader.js';
import { MODULE_API, ModuleRegistry } from '../src/modules/registry.js';
import { testConfig, adminLogin } from './hub.js';

const HUB = 1000, OTHER = 2000;
const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `ahmod-${name}-`)));
const sys = { kind: 'system' as const, id: null };

/** A module's index.mjs: the smallest manifest, with `extra` source text for further fields. */
const source = (id: string, extra = '', before = '') => `${before}
export default {
  id: '${id}', name: '${id}', summary: 'A test module.', version: '0.1.0', moduleApi: ${MODULE_API}, tables: [], dependsOn: [], settings: {},
  tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], migrations: [], jobs: [],
  ${extra}
};
`;
const PROBE = source('probe', `tools: [{ stage: 'extras', register: (k) => k.reg('probe_ping', 'Answers pong.', { word: k.z.string().optional() }, true, async () => ({ text: 'pong', data: { pong: true } })) }],
  contributes: {
    roleTools: () => ['tool:probe_ping', 'tool:*', 'tool:_*'],
    needsYou: {
      source: 'probe',
      kinds: { probe_waiting: { tier: 2, quick: { open: 'The probe has no screen of its own' }, oneAgent: 'waits for the probe' } },
      rows: () => [{ id: 'probe:1', kind: 'probe_waiting', source: { kind: 'probe', id: '1', version: '1' }, scope: { project_id: null, team_id: null },
        title: 'The probe waits', reason: 'A test row', open: { kind: 'probe', id: '1' }, actions: [], at: 1 },
        // A kind and a prefix it does not own: core leaves both out.
        { id: 'probe:2', kind: 'question', source: { kind: 'probe', id: '2', version: '1' }, scope: { project_id: null, team_id: null }, title: 'Not a question', reason: 'x', open: { kind: 'probe', id: '2' }, actions: [], at: 1 },
        { id: 'task:3', kind: 'probe_waiting', source: { kind: 'probe', id: '3', version: '1' }, scope: { project_id: null, team_id: null }, title: 'Not a task', reason: 'x', open: { kind: 'probe', id: '3' }, actions: [], at: 1 }],
    },
    notices: { probe_note: {} },
    auditEvents: ['probe.ping'],
  },`);

/** A modules folder with these sub-folders (name → index.mjs source; '' makes a folder without one). */
function folder(modules: Record<string, string>): string {
  const root = temp('dir');
  for (const [name, text] of Object.entries(modules)) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, text ? 'index.mjs' : 'readme.txt'), text || 'nothing');
  }
  return root;
}
/** Owners and write bits as a Linux hub would read them: everything the hub's own, except what `over` says. */
const stats = (over: Record<string, Partial<PathStat>> = {}) => (path: string): PathStat => {
  const dir = !/\.[a-z]+$/.test(path);
  return { uid: HUB, mode: dir ? 0o40755 : 0o100644, symlink: false, dir, ...over[path] };
};
const errors: string[] = [];
const load = (dir: string, o: Partial<LoadOptions> = {}): Promise<Loaded> =>
  loadModules(dir, { builtins: BUILTIN_MODULES, never: [], onError: (m) => errors.push(m), user: HUB, stat: stats(), ...o });
const reasons = (l: Loaded) => Object.fromEntries(l.refused.map((r) => [r.name, r.reason]));

const apps: App[] = [];
afterAll(async () => { for (const a of apps) await a.close(); });
/** A hub with these loaded modules beside the built-ins (or the folder its config names), signed in as the admin. */
async function hub(loaded?: Loaded, modulesDir?: string, enabled?: string[], over: Partial<Config> = {}) {
  const dir = temp('hub');
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const all = [...BUILTIN_MODULES, ...(loaded?.modules ?? [])];
  const app = await buildApp(testConfig(dir, { modulesDir, ...over }),loaded ? { modules: new ModuleRegistry(all, enabled as never, loaded) } : {});
  apps.push(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const get = async (path: string) => {
    const r = await fetch(`${base}/api${path}`, { headers: { cookie, 'x-csrf-token': csrf } });
    return { status: r.status, body: (await r.json()) as any };
  };
  return { app, base, get, cookie };
}

describe('who may write', () => {
  const file = (o: Partial<PathStat> = {}): PathStat => ({ uid: HUB, mode: 0o100644, symlink: false, dir: false, ...o });
  it('takes what the hub’s user or root owns and no one else can write', () => {
    expect(unsafe('/m/a', file(), HUB)).toBeNull();
    expect(unsafe('/m/a', file({ uid: 0, mode: 0o100755 }), HUB)).toBeNull();
    expect(unsafe('/m/a', file({ uid: OTHER }), HUB)).toBe('/m/a is owned by another user (user id 2000); only the hub\'s service user or root may own it.');
    expect(unsafe('/m/a', file({ mode: 0o100664 }), HUB)).toBe('/m/a can be written by its group or by everyone (mode 664).');
    expect(unsafe('/m/a', file({ mode: 0o100646 }), HUB)).toContain('mode 646');
    expect(unsafe('/m/a', file({ symlink: true }), HUB)).toBe('/m/a is a symbolic link.');
  });
  it('takes no folder others can create files in, sticky or not', () => {
    expect(unsafe('/tmp', file({ uid: 0, mode: 0o41777, dir: true }), HUB)).toContain('mode 1777');
  });
});

describe('console placements', () => {
  it('loads card consumers only when their declared surfaces have a provider', async () => {
    const root = folder({
      consumer: source('consumer', "cardSurfaces: { uses: ['pc.detail', 'record.detail'] },"),
      provider: source('provider', "cardSurfaces: { offers: ['record.detail'] },"),
      typo: source('typo', "cardSurfaces: { uses: ['record.deatil'] },"),
    });
    try {
      const loaded = await load(root);
      expect(loaded.modules.map((m) => m.id)).toEqual(['consumer', 'provider']);
      expect(reasons(loaded).typo).toMatch(/record\.deatil.*not offered/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('hides declared nav when a module opts out and retains its screens', async () => {
    const root = folder({ panel: source('panel', "placements: { sidebar: false, projectMenu: true }, console: { nav: [{ id: 'panel', label: 'Panel' }], screens: ['panel'] },") });
    const loaded = await load(root);
    const { get } = await hub(loaded);
    expect((await get('/me')).body.modules.find((module: { id: string }) => module.id === 'panel'))
      .toMatchObject({ nav: [], screens: ['panel'], placements: { sidebar: false, projectMenu: true } });
  });

  it('refuses a placement with an invalid value', async () => {
    const root = folder({ panel: source('panel', "placements: { sidebar: 'yes' },") });
    const loaded = await load(root);
    expect(loaded.modules).toEqual([]);
    expect(reasons(loaded).panel).toContain('sidebar');
  });
});

describe('several protected module folders', () => {
  it('resolves a dependency across roots and keeps the first definition of an ID', async () => {
    const first = folder({ child: source('child', "dependsOn: ['parent'],"), same: source('same') });
    const second = folder({ parent: source('parent'), same: source('same') });
    const loaded = await load([first, second].join(delimiter));
    expect(loaded.modules.map(({ id }) => id)).toEqual(['child', 'same', 'parent']);
    expect(loaded.sources.get('same' as never)?.dir).toEqual(join(first, 'same'));
    expect(loaded.refused).toHaveLength(1);
    expect(reasons(loaded).same).toContain('id same');
  });

  it('refuses an unsafe root independently and refuses dependencies it would have provided', async () => {
    const first = folder({ child: source('child', "dependsOn: ['parent'],"), independent: source('independent') });
    const second = folder({ parent: source('parent') });
    const loaded = await load([first, second].join(delimiter), { stat: stats({ [second]: { uid: OTHER } }) });
    expect(loaded.modules.map(({ id }) => id)).toEqual(['independent']);
    expect(reasons(loaded)[second]).toContain('owned by another user');
    expect(reasons(loaded).child).toContain('parent');
  });
});

describe('a module in a protected folder', () => {
  it('is loaded: its tool, role rule, Needs you kind and notice kind appear, and the Modules screen says which build it is', async () => {
    const root = folder({ probe: PROBE });
    const loaded = await load(root);
    expect(loaded.refused).toEqual([]);
    expect(loaded.modules.map((m) => m.id)).toEqual(['probe']);
    const hash = loaded.sources.get('probe' as never)!.hash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const { app, base, get } = await hub(loaded);
    const c = app.modules.contributions;
    // A folder module's role rule is a tool or a prefix, never every tool.
    expect(c.roleTools('worker')).toContain('tool:probe_ping');
    expect(c.roleTools('worker')).not.toContain('tool:*');
    expect(c.roleTools('worker')).not.toContain('tool:_*');
    expect(c.notices.has('probe_note')).toBe(true);
    expect(c.auditEvents).toContain('probe.ping');

    // The tool, called by a team member whose only rule for it is the role's.
    const pc = app.keys.createAppKey({ machineId: (app.db.prepare("INSERT INTO machines(id,name,created_at) VALUES ('pc-probe','probe',1) RETURNING id").get() as { id: string }).id, appName: 'claude-code', maxLiveSessions: 5 }, sys).secret;
    const a = app.keys.createAgent('prober', null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: 'prober' }, sys);
    const team = app.teams.create({ name: 'Probe team', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
    app.teams.start(team, sys);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pc}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
    const token = (await call('session_login', { session_key: k.secret })).structuredContent.session_token as string;
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('probe_ping');
    const pong = await call('probe_ping', { session_token: token });
    expect(pong.isError).toBeFalsy();
    expect(pong.structuredContent).toMatchObject({ pong: true });

    app.keys.notify(a.id, 'probe_note', 'A note from the probe.', {});
    expect(JSON.stringify(await call('session_whoami', { session_token: token }))).toContain('A note from the probe.');
    await client.close();

    const rows = (await get('/needs-you')).body.items as any[];
    expect(rows.find((r) => r.id === 'probe:1')).toMatchObject({ kind: 'probe_waiting', tier: 2, reach: 1, why: '1 agent waits for the probe' });
    expect(rows.some((r) => r.id === 'probe:2' || r.id === 'task:3')).toBe(false);

    const screen = (await get('/modules')).body;
    expect(screen.refused).toBeUndefined();
    expect(screen.modules.find((m: any) => m.id === 'probe')).toMatchObject({ on: true, version: '0.1.0', folder: { module_api: MODULE_API, hash } });
    expect(screen.modules.filter((m: any) => m.folder).map((m: any) => m.id)).toEqual(['probe']);
    expect((await get('/modules/probe')).body.module).toMatchObject({ folder: { module_api: MODULE_API, hash } });
    expect(errors).toEqual([]);
  });

  it('has a hash that follows its files', async () => {
    const root = folder({ probe: PROBE });
    const first = (await load(root)).sources.get('probe' as never)!.hash;
    expect((await load(root)).sources.get('probe' as never)!.hash).toBe(first);
    writeFileSync(join(root, 'probe', 'extra.js'), '// one more file');
    expect((await load(root)).sources.get('probe' as never)!.hash).not.toBe(first);
  });

  it('without a modules folder there are only the built-ins, and the Modules screen is as before', async () => {
    const { app, get } = await hub();
    expect(app.modules.all.map((m) => m.id)).toEqual(BUILTIN_MODULES.map((m) => m.id));
    const screen = (await get('/modules')).body;
    expect(Object.keys(screen)).toEqual(['modules']);
    expect(screen.modules.some((m: any) => 'folder' in m)).toBe(false);
  });

  it('goes on without the piece of a module that throws, and logs it once', async () => {
    errors.length = 0;
    const loaded = await load(folder({ bad: source('bad', `contributes: { needsYou: { source: 'bad', kinds: { bad_row: { tier: 3, quick: { open: 'Nothing to do here' } } }, rows: () => { throw new Error('boom'); } } },`) }));
    const { get } = await hub(loaded);
    expect((await get('/needs-you')).status).toBe(200);
    expect((await get('/needs-you')).status).toBe(200);
    expect(errors).toEqual(['Module bad: building its Needs you rows failed: boom']);
  });

  it('is passed its own check-in switches, with null for one left out; a switch no module declares is taken and dropped', async () => {
    errors.length = 0;
    const seen = ((globalThis as { __switchesSeen?: unknown[] }).__switchesSeen = []);
    const loaded = await load(folder({
      probe: source('probe', "contributes: { checkInSwitches: { fields: ['probe_opt_in'], report: (kit, pc, values) => { globalThis.__switchesSeen.push([pc, values, typeof kit.db.prepare]); } } },"),
      bad: source('bad', "contributes: { checkInSwitches: { fields: ['bad_opt_in'], report: () => { throw new Error('boom'); } } },"),
      word: source('word', "contributes: { checkInSwitches: { fields: ['probe'], report: () => {} } },"),
    }));
    expect(reasons(loaded).word).toMatch(/^Its manifest is incomplete: contributes\.checkInSwitches\.fields/);
    const { app, base } = await hub(loaded);
    const id = (app.db.prepare("INSERT INTO machines(id,name,created_at) VALUES ('pc-switch','switch',1) RETURNING id").get() as { id: string }).id;
    const key = app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 5 }, sys).secret;
    const checkIn = (body: Record<string, unknown>) => fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ version: '1.4.0', ...body }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    expect(await checkIn({ probe_opt_in: false, other_opt_in: true })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await checkIn({})).toMatchObject({ status: 200, body: { ok: true } });
    expect(seen).toEqual([[id, { probe_opt_in: false }, 'function'], [id, { probe_opt_in: null }, 'function']]);
    // Only a switch's shape is taken: anything else core does not name is still refused.
    expect((await checkIn({ probe_opt_in: 'yes' })).status).toBe(400);
    expect((await checkIn({ probe: true })).status).toBe(400);
    expect(errors).toEqual(['Module bad: taking the check-in failed: boom']); // logged once
  });
});

describe('what is refused', () => {
  const ran = () => (globalThis as { __probeRan?: boolean }).__probeRan;

  it('every module, when anything in the folder can be written by others, before any code runs', async () => {
    const ranFirst = 'globalThis.__probeRan = true;';
    // A good module beside a shared folder and shared packages that a group may write: it could import from either.
    const root = folder({ safe: source('safe', '', ranFirst), shared: '', 'node_modules/helper': '' });
    expect((await load(root, { stat: stats() })).modules.map((m) => m.id)).toEqual(['safe']);
    delete (globalThis as { __probeRan?: boolean }).__probeRan;
    for (const [path, over, said] of [
      [join(root, 'shared'), { mode: 0o40775 }, 'mode 775'],
      [join(root, 'shared', 'readme.txt'), { uid: OTHER }, 'owned by another user (user id 2000)'],
      [join(root, 'node_modules'), { mode: 0o40775 }, 'mode 775'],
      [join(root, 'node_modules', 'helper', 'readme.txt'), { mode: 0o100666 }, 'mode 666'],
      [join(root, 'safe', 'index.mjs'), { symlink: true }, 'is a symbolic link'],
    ] as const) {
      const l = await load(root, { stat: stats({ [path]: over }) });
      expect(l.modules).toEqual([]);
      expect(l.refused).toHaveLength(1);
      expect(l.refused[0]).toMatchObject({ name: root });
      expect(l.refused[0]!.reason).toContain(`${path} `);
      expect(l.refused[0]!.reason).toContain(said);
      expect(l.refused[0]!.reason).toContain('No module is loaded');
    }
    expect(ran()).toBeUndefined();
  });

  it('every module, when a folder above the modules folder holds node_modules', async () => {
    const base = temp('above'), root = join(base, 'modules');
    mkdirSync(join(root, 'safe'), { recursive: true });
    writeFileSync(join(root, 'safe', 'index.mjs'), source('safe'));
    expect((await load(root)).modules).toHaveLength(1);
    mkdirSync(join(base, 'node_modules'));
    const l = await load(root);
    expect(l.modules).toEqual([]);
    expect(l.refused[0]!.reason).toContain(`${join(base, 'node_modules')} is above the modules folder`);
  });

  it('the whole folder, when it or a folder above it can be written by others, is a link, or holds the hub’s data', async () => {
    const root = folder({ safe: source('safe') });
    for (const [over, said] of [[{ [root]: { mode: 0o40775 } }, 'mode 775'], [{ [dirname(root)]: { uid: OTHER } }, 'owned by another user'], [{ [root]: { symlink: true } }, 'is a symbolic link']] as const) {
      const l = await load(root, { stat: stats(over) });
      expect(l.modules).toEqual([]);
      expect(l.refused).toHaveLength(1);
      expect(l.refused[0]).toMatchObject({ name: root });
      expect(l.refused[0]!.reason).toContain(said);
    }
    for (const never of [root, dirname(root), join(root, 'safe')]) {
      expect((await load(root, { never: [never] })).refused[0]!.reason).toContain('may not be inside, or contain, the data folder');
    }
    expect((await load('modules')).refused[0]!.reason).toBe('CONCLAVE_MODULES_DIR must be an absolute path.');
    expect((await load(root, { user: null })).refused[0]!.reason).toContain('A hub on Windows cannot check who may write the folder');
  });

  it('another moduleApi, and the rest of the hub runs', async () => {
    const at = `moduleApi: ${MODULE_API}`;
    const root = folder({ later: source('later').replace(at, `moduleApi: ${MODULE_API + 1}`), earlier: source('earlier').replace(at, `moduleApi: ${MODULE_API - 1}`),
      none: source('none').replace(`${at}, `, ''), safe: source('safe') });
    const loaded = await load(root);
    expect(loaded.modules.map((m) => m.id)).toEqual(['safe']);
    expect(reasons(loaded)).toEqual({
      later: `It is built for module interface ${MODULE_API + 1}; this hub takes ${MODULE_API} (moduleApi).`,
      earlier: `It is built for module interface ${MODULE_API - 1}; this hub takes ${MODULE_API} (moduleApi).`,
      none: `It is built for module interface (none given); this hub takes ${MODULE_API} (moduleApi).`,
    });
    const { get } = await hub(loaded);
    const screen = (await get('/modules')).body;
    expect(screen.refused).toEqual(loaded.refused);
    expect(screen.modules.map((m: any) => m.id)).toEqual([...BUILTIN_MODULES.map((m) => m.id), 'safe']);
  });

  it('a built module that asks for a core file other than the module API, or is built for another moduleApi', async () => {
    // What build.sh writes: a factory that receives importCore, and its moduleApi beside it.
    const built = (id: string, core: string, version: number = MODULE_API) => `export const moduleApi = ${version};
export default async function load({ importCore }) {
  const [api, zod] = await Promise.all([importCore('${core}'), importCore('zod')]);
  return { id: '${id}', name: '${id}', summary: typeof api.defineModule + ' ' + typeof zod.z, version: '0.1.0', moduleApi: ${version}, tables: [], dependsOn: [], settings: {},
    tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], migrations: [], jobs: [] };
}
`;
    const loaded = await load(folder({ through: built('through', 'modules/api.js'), inside: built('inside', 'db/db.js'), older: built('older', 'modules/api.js', 1) }));
    expect(loaded.modules.map((m) => [m.id, m.summary])).toEqual([['through', 'function object']]);
    expect(reasons(loaded)).toEqual({
      inside: 'It could not be imported: Invalid core import: db/db.js. A module imports core through modules/api.js alone.',
      older: `It is built for module interface 1; this hub takes ${MODULE_API} (moduleApi).`,
    });
  });

  it('a broken folder, and a manifest that asks for what a folder module may not have', async () => {
    const loaded = await load(folder({
      empty: '',
      broken: 'export default {',
      partial: `export default { moduleApi: ${MODULE_API}, id: "partial" };`,
      migrates: source('migrates').replace('migrations: []', "migrations: ['0001']"),
      wakes: source('wakes', "contributes: { notices: { wakes_now: { wake: true } } },"),
      orders: source('orders', "contributes: { orderKinds: { probe_run: { minConnector: '1.0.0', result: (s, r) => r, onResult: () => {} } } },"),
      needs: source('needs').replace('dependsOn: []', "dependsOn: ['absent']"),
    }));
    expect(loaded.modules).toEqual([]);
    const why = reasons(loaded);
    expect(why['empty']).toBe('It has no index.mjs or index.js.');
    expect(why['broken']).toMatch(/^It could not be imported: /);
    expect(why['partial']).toMatch(/^Its manifest is incomplete: /);
    expect(why['migrates']).toContain('It declares migrations');
    expect(why['wakes']).toContain('wakes_now');
    expect(why['orders']).toBe('It declares the order kind probe_run, which this hub cannot queue yet.');
    expect(why['needs']).toBe('It needs the module absent, which is not loaded.');
  });

  it('a project route opened to members without naming the project part the hub checks', async () => {
    const asks = (id: string, route: string, scope: string, more = '') =>
      source(id, `contributes: { adminScopes: { 'GET ${route}': '${scope}' }, ${more} },`);
    const loaded = await load(folder({
      own: asks('own', '/api/projects/:project/own', 'self'),
      unnamed: asks('unnamed', '/api/projects/:project/unnamed', 'project_part'),
      other: asks('other', '/api/projects/:id/other', 'project_part', "memberRoutes: { 'GET /api/projects/:id/other': 'blueprint' }"),
      named: asks('named', '/api/projects/:project/named', 'project_part', "memberRoutes: { 'GET /api/projects/:project/named': 'blueprint' }"),
    }));
    expect(loaded.modules.map((m) => m.id)).toEqual(['named']);
    const why = reasons(loaded);
    expect(why['own']).toBe('Project routes must declare a project part.');
    expect(why['unnamed']).toBe('A member route must declare its project part.');
    expect(why['other']).toMatch(/^Its manifest is incomplete: contributes\.memberRoutes/);
  });

  it('a name core or another module already has', async () => {
    const loaded = await load(folder({
      a: source('first', "contributes: { notices: { shared_note: {} } },"),
      b: source('second', "contributes: { notices: { shared_note: {} } },"),
      c: source('feedback'),
      d: source('tools', "contributes: { tools: { default: ['session_whoami'] } },"),
      e: source('notices', "contributes: { notices: { message: {} } },"),
      f: source('core', "contributes: { notices: { task_assigned: {} } },"),
      g: source('routes', "contributes: { adminScopes: { 'GET /api/me': 'admin' } },"),
      h: source('switches', "contributes: { checkInSwitches: { fields: ['usage_opt_in'], report: () => {} } },"),
    }));
    expect(loaded.modules.map((m) => m.id)).toEqual(['first']);
    expect(reasons(loaded)).toEqual({
      h: 'The check-in switch usage_opt_in is already in use by the hub or another module.',
      b: 'The notice shared_note is already in use by the hub or another module.',
      c: 'Another module has the id feedback.',
      d: 'The tool session_whoami is already in use by the hub or another module.',
      e: 'The notice message is already in use by the hub or another module.',
      f: 'The notice task_assigned is already in use by the hub or another module.',
      g: 'The route GET /api/me is already in use by the hub or another module.',
    });
  });
});


describe('module assets and independent migrations', () => {
  it('runs declared SQL before setup and serves only advertised assets', async () => {
    const dir = folder({ extra: source('extra').replace('migrations: []', "migrations: ['0001_records.sql']") });
    const extra = join(dir, 'extra');
    mkdirSync(join(extra, 'migrations'));
    writeFileSync(join(extra, 'migrations', '0001_records.sql'), 'CREATE TABLE IF NOT EXISTS extra_records(id TEXT PRIMARY KEY);');
    writeFileSync(join(extra, 'console.js'), 'export default () => {};');
    const loaded = await load(dir);
    expect(loaded.refused).toEqual([]);
    const { app, get, cookie } = await hub(loaded);
    expect(app.db.prepare("SELECT module, version FROM schema_migrations WHERE module='extra'").all()).toEqual([{ module: 'extra', version: 1 }]);
    expect(app.db.prepare('SELECT * FROM extra_records').all()).toEqual([]);
    expect((await get('/me')).body.modules.find((m: any) => m.id === 'extra')).toMatchObject({ console_script: true });
    expect((await app.fastify.inject('/modules/extra/console.js')).statusCode).toBe(404);
    expect((await app.fastify.inject({ url: '/modules/extra/console.js', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.fastify.inject({ url: '/modules/extra/console.css', headers: { cookie } })).statusCode).toBe(404);
  });
});

describe('a module whose code or routes fail', () => {
  /** A module that mounts one route, on the admin API (`api`) or the hub itself (`hub`). */
  const routed = (id: string, where: 'admin' | 'hub', body: string) => source(id, `routes: { ${where}: (k) => { const f = k.${where === 'admin' ? 'api' : 'fastify'}; ${body} } },`);
  const answers = (path: string) => `f.get('${path}', async () => ({ ok: true }));`;

  it('on a path core has, or in any other way while mounting: the hub starts, that module’s route is refused and logged', async () => {
    errors.length = 0;
    const loaded = await load(folder({
      a: routed('templates', 'admin', answers('/api/templates')),
      b: routed('audit', 'admin', answers('/api/audit')),
      c: routed('alerts', 'admin', answers('/api/alerts')),
      d: routed('mcp', 'hub', "f.post('/mcp', async () => ({}));"),
      e: routed('health', 'hub', answers('/health')),
      f: routed('later', 'hub', answers('/api/templates')),
      g: routed('nested', 'hub', `f.register(async (sub) => { sub.get('/mcp', async () => ({})); });`),
      h: routed('deep', 'admin', `f.register(async () => { throw new Error('boom'); });`),
      i: source('slow', "routes: { admin: async (k) => { await null; k.api.get('/api/audit', async () => ({})); } },"),
      j: routed('good', 'admin', answers('/api/probe-good')),
      k: routed('goodhub', 'hub', answers('/probe-good')),
    }));
    expect(loaded.modules).toHaveLength(11);
    const { base, get } = await hub(loaded);
    for (const id of ['templates', 'audit', 'alerts', 'deep', 'slow']) expect(errors.filter((e) => e.startsWith(`Module ${id}: mounting its admin routes failed: `)), id).toHaveLength(1);
    for (const id of ['mcp', 'health', 'later', 'nested']) expect(errors.filter((e) => e.startsWith(`Module ${id}: mounting its routes failed: `)), id).toHaveLength(1);
    expect(errors).toHaveLength(9);
    // Core's routes answer as before, and the modules after a failed one are mounted.
    expect((await get('/templates')).body.templates).toBeDefined();
    expect((await get('/alerts')).body.alerts).toBeDefined();
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
    expect((await get('/probe-good')).body).toEqual({ ok: true });
    expect((await (await fetch(`${base}/probe-good`)).json())).toEqual({ ok: true });
    // An undeclared admin route of a module needs a signed-in admin.
    expect((await fetch(`${base}/api/probe-good`)).status).toBe(401);
  });

  it('with a route of its own under /api on the hub itself, outside the console’s sign-in and member checks: refused', async () => {
    errors.length = 0;
    const secret = "async () => ({ secret: true })";
    const loaded = await load(folder({
      a: routed('hub-api', 'hub', `f.get('/api/projects/:project/open', ${secret});`),
      b: routed('hub-api-nested', 'hub', `f.register(async (sub) => { sub.post('/api/open-b', ${secret}); }, { prefix: '' });`),
      c: routed('hub-api-prefixed', 'hub', `f.register(async (sub) => { sub.get('/open-c', ${secret}); }, { prefix: '/api' });`),
      d: routed('hub-beside', 'hub', answers('/apiary')),
    }));
    const { base } = await hub(loaded);
    for (const [method, path] of [['GET', '/api/projects/prj_x/open'], ['POST', '/api/open-b'], ['GET', '/api/open-c']] as const) {
      const r = await fetch(`${base}${path}`, { method });
      expect([401, 403, 404], path).toContain(r.status);
      expect(await r.text(), path).not.toContain('secret');
    }
    for (const id of ['hub-api', 'hub-api-nested', 'hub-api-prefixed']) expect(errors.filter((e) => e.startsWith(`Module ${id}: mounting its routes failed: `)), id).toHaveLength(1);
    expect(errors).toHaveLength(3);
    expect(await (await fetch(`${base}/apiary`)).json()).toEqual({ ok: true });
  });

  it('after a route it had added: that route answers no one, signed in or not, and the hub’s own still ask for a sign-in', async () => {
    errors.length = 0;
    const gives = (path: string) => `f.get('${path}', async () => ({ secret: true }));`;
    const posts = (path: string) => `f.post('${path}', async () => ({ secret: true }));`;
    // A hook of the route's own that answers by itself: it must not run without the hub's hooks either.
    const early = (path: string) => `f.get('${path}', { onRequest: async (q, r) => r.send({ secret: true }) }, async () => ({}));`;
    const nested = (body: string) => `f.register(async (sub) => { const f = sub; ${body} });`;
    // A body and a schema go through more of the request's steps before the handler.
    const typed = (path: string) => `f.post('${path}', { schema: { body: { type: 'object', required: ['a'] }, response: { 200: { type: 'object' } } } }, async () => ({ secret: true }));`;
    const loaded = await load(folder({
      a: routed('admin-taken', 'admin', gives('/api/mine-a') + posts('/api/mine-a') + early('/api/early-a') + typed('/api/typed-a') + answers('/api/audit')),
      b: routed('hub-taken', 'hub', gives('/mine-b') + posts('/mine-b') + early('/early-b') + "f.post('/mcp', async () => ({}));"),
      c: routed('admin-nested', 'admin', nested(gives('/api/mine-c') + early('/api/early-c') + answers('/api/audit'))),
      d: routed('hub-nested', 'hub', gives('/mine-d') + nested(gives('/mine-e') + "sub.post('/mcp', async () => ({}));")),
      e: routed('admin-throws', 'admin', gives('/api/mine-f') + "throw new Error('boom');"),
      f: source('slow', "routes: { hub: async (k) => { k.fastify.get('/mine-g', async () => ({ secret: true })); await null; throw new Error('boom'); } },"),
      // Its admin routes mount; its other routes fail: the module's routes are refused, both kinds.
      g: source('half', `routes: { admin: (k) => { k.api.get('/api/mine-h', async () => ({ secret: true })); }, hub: (k) => { k.fastify.get('/health', async () => ({})); } },`),
      h: routed('good', 'admin', answers('/api/probe-good') + nested(answers('/api/probe-nested'))),
      // A nested plugin that reports its failure to `done`.
      i: routed('hub-done', 'hub', "f.register((sub, o, done) => { sub.get('/mine-i', async () => ({ secret: true })); done(new Error('boom')); });"),
    }));
    expect(loaded.modules).toHaveLength(9);
    const { base, get } = await hub(loaded);
    const paths = ['/api/mine-a', '/api/early-a', '/mine-b', '/early-b', '/api/mine-c', '/api/early-c', '/mine-d', '/mine-e', '/api/mine-f', '/mine-g', '/api/mine-h', '/mine-i'];
    for (const path of paths) {
      for (const method of path.startsWith('/api/mine-a') || path === '/mine-b' ? ['GET', 'HEAD', 'POST'] : ['GET', 'HEAD']) {
        const open = await fetch(`${base}${path}`, { method });
        expect([401, 403, 404], `${method} ${path}`).toContain(open.status);
        expect(await open.text(), `${method} ${path}`).not.toContain('secret');
      }
      if (path.startsWith('/api/')) {
        const signedIn = await get(path.slice(4));
        expect(signedIn.status, path).toBe(404);
        expect(JSON.stringify(signedIn.body), path).not.toContain('secret');
      }
    }
    // A request with a body, well formed or not, gets no data and leaves the hub running.
    for (const [path, body] of [['/api/typed-a', '{"a":1}'], ['/api/typed-a', '{}'], ['/api/typed-a', 'not json'], ['/api/mine-a', '{"a":1}']] as const) {
      const sent = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      expect([400, 401, 403, 404], `${path} ${body}`).toContain(sent.status);
      expect(await sent.text(), `${path} ${body}`).not.toContain('secret');
    }
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(errors).toHaveLength(8);
    // Core's routes keep their checks, and the module after the failed ones answers a signed-in admin only.
    expect((await fetch(`${base}/api/templates`)).status).toBe(401);
    expect((await get('/templates')).status).toBe(200);
    expect((await get('/probe-good')).body).toEqual({ ok: true });
    expect((await fetch(`${base}/api/probe-good`)).status).toBe(401);
    expect((await get('/probe-nested')).body).toEqual({ ok: true });
    expect((await fetch(`${base}/api/probe-nested`)).status).toBe(401);
  });

  it('keeps each route tagged with its module, so a module that is off does not answer', async () => {
    const loaded = await load(folder({ j: routed('good', 'admin', answers('/api/probe-good')), k: routed('goodhub', 'hub', answers('/probe-good')) }));
    const { base, get } = await hub(loaded, undefined, BUILTIN_MODULES.map((m) => m.id));
    expect(await get('/probe-good')).toMatchObject({ status: 404, body: { error: 'module_disabled' } });
    expect(await (await fetch(`${base}/probe-good`)).json()).toMatchObject({ error: 'module_disabled' });
  });

  it('through a promise that fails: nothing is left unhandled, and the hub goes on without that piece', async () => {
    errors.length = 0;
    const fail = "async () => { throw new Error('boom'); }";
    const loaded = await load(folder({ later: source('later', `inFlight: ${fail},
      contributes: {
        roleTools: ${fail},
        needsYou: { source: 'later', kinds: { later_row: { tier: 3, quick: { open: 'Nothing to do here' } } }, rows: ${fail}, aware: ${fail} },
        auditEvents: ['later_made'],
        taskOrigin: { event: 'later_made', note: ${fail}, link: ${fail}, view: ${fail}, notATask: { prefix: 'later_', message: ${fail} } },
      },`) }));
    const { app, get } = await hub(loaded);
    const m = loaded.modules[0]!, c = m.contributes!, kit = {} as never;
    expect(c.roleTools!('worker')).toEqual([]);
    expect(c.needsYou!.rows!(kit)).toEqual([]);
    expect(c.needsYou!.aware!(kit)).toEqual([]);
    expect(m.inFlight!(app.db)).toEqual([]);
    expect(c.taskOrigin!.view!({})).toBeNull();
    expect(c.taskOrigin!.notATask!.message('later_1')).toBe('later_1 is not a task.');
    // The module's own operation fails with its piece.
    expect(() => c.taskOrigin!.note('1', 'open')).toThrow('returned a promise');
    expect(() => c.taskOrigin!.link!(app.db, 't', '1', sys)).toThrow('returned a promise');
    expect((await get('/needs-you')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    for (const doing of ['naming a role\'s tools', 'building its Needs you rows', 'building its For awareness rows', 'counting its work in flight', 'adding to a task\'s view', 'refusing an id', 'writing a task\'s history line', 'linking a task to its record']) {
      expect(errors, doing).toContain(`Module later: ${doing} failed: boom`);
    }
  });

  it('with a row of the wrong shape: that row is left out and logged, and Needs you answers', async () => {
    errors.length = 0;
    const row = (id: string) => `{ id: '${id}', kind: 'odd_row', source: { kind: 'odd', id: '1', version: '1' }, scope: { project_id: null, team_id: null }, title: 'T', reason: 'R', open: { kind: 'odd', id: '1' }, actions: [], at: 1, group: 'x' }`;
    const loaded = await load(folder({ odd: source('odd', `inFlight: () => [null, { label: 'jobs', count: 2 }],
      contributes: { needsYou: { source: 'odd', kinds: { odd_row: { tier: 3, quick: { open: 'Nothing to do here' } } },
        rows: () => [null, { kind: 'odd_row' }, { ...${row('odd:bad')}, actions: null }, ${row('odd:good')}],
        aware: () => [undefined, { id: 'odd:thin' }] } },`) }));
    const { app, get } = await hub(loaded);
    const answer = await get('/needs-you');
    expect(answer.status).toBe(200);
    const mine = (answer.body.items as any[]).filter((r) => r.id.startsWith('odd:'));
    expect(mine.map((r) => r.id)).toEqual(['odd:good']);
    expect(mine[0]).not.toHaveProperty('group');
    expect(loaded.modules[0]!.contributes!.needsYou!.aware!({} as never)).toEqual([]);
    expect(loaded.modules[0]!.inFlight!(app.db)).toEqual([{ label: 'jobs', count: 2 }]);
    expect(errors.filter((e) => e.includes('An entry was left out'))).not.toEqual([]);
  });
});

describe('the setting', () => {
  it('comes from the hub’s environment only', () => {
    const env = { AGENT_HUB_PEPPER: 'x'.repeat(40), ADMIN_PASSWORD: 'correct horse battery', VAULT_DIR: tmpdir() };
    expect(loadConfig(env).modulesDir).toBeUndefined();
    expect(loadConfig({ ...env, CONCLAVE_MODULES_DIR: '  ' }).modulesDir).toBeUndefined();
    expect(loadConfig({ ...env, CONCLAVE_MODULES_DIR: ' /srv/modules ' }).modulesDir).toBe('/srv/modules');
  });

  /** The notice names written in the second argument of a call to any `*notify*(` (also both sides of a choice). */
  function noticeNames(code: string): string[] {
    const names: string[] = [];
    for (const m of code.matchAll(/\b\w*[nN]otify\w*\(/g)) {
      let depth = 0, quote = '', argument = 0, second = '';
      for (let i = m.index + m[0].length; i < code.length; i++) {
        const c = code[i]!;
        if (quote) { if (c === '\\') { if (argument === 1) second += c + code[i + 1]; i++; continue; } if (c === quote) quote = ''; }
        else if (c === '\'' || c === '`' || c === '"') quote = c;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (!depth) break; depth--; }
        else if (c === ',' && !depth) { if (++argument > 1) break; continue; }
        if (argument === 1) second += c;
      }
      const value = second.includes('?') ? second.slice(second.indexOf('?')) : second.trim().startsWith('\'') ? second : '';
      names.push(...[...value.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!));
    }
    return names;
  }

  it('every notice core sends by a literal name is on the loader’s list', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const names = new Set<string>();
    for (const f of readdirSync(join(__dirname, '../src'), { recursive: true }) as string[]) {
      if (!f.endsWith('.ts') || /contribution\.ts$/.test(f)) continue;
      for (const n of noticeNames(readFileSync(join(__dirname, '../src', f), 'utf8'))) names.add(n);
    }
    // Also those sent through another method than `notify`.
    expect(names).toContain('task_open');
    expect(names.size).toBeGreaterThan(20);
    const modules = BUILTIN_MODULES.flatMap((m) => Object.keys(m.contributes?.notices ?? {}));
    expect([...names].filter((n) => !CORE_NOTICES.includes(n) && !modules.includes(n))).toEqual([]);
  });
});

describe('with real owners and write bits', () => {
  // Under the home folder: the temporary folder is one anyone can create files in, which the hub does not load from.
  const made: string[] = [];
  afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
  const real = (modules: Record<string, string>) => {
    const root = realpathSync(mkdtempSync(join(homedir(), '.ahmod-real-')));
    made.push(root);
    for (const [name, text] of Object.entries(modules)) { mkdirSync(join(root, name)); writeFileSync(join(root, name, 'index.mjs'), text); }
    chmodSync(root, 0o755);
    for (const name of Object.keys(modules)) { chmodSync(join(root, name), 0o755); chmodSync(join(root, name, 'index.mjs'), 0o644); }
    return root;
  };

  it.skipIf(process.platform === 'win32')('a hub loads the folder its setting names, and refuses it once others can write it', async () => {
    const root = real({ probe: PROBE });
    const first = await (await hub(undefined, root)).get('/modules');
    expect(first.body.refused).toBeUndefined();
    expect(first.body.modules.find((m: any) => m.id === 'probe')).toMatchObject({ on: true, folder: { module_api: MODULE_API } });
    chmodSync(join(root, 'probe'), 0o777);
    const second = (await (await hub(undefined, root)).get('/modules')).body;
    expect(second.modules.some((m: any) => m.id === 'probe')).toBe(false);
    expect(second.refused).toEqual([{ name: root, reason: expect.stringContaining(`${join(root, 'probe')} can be written by its group or by everyone (mode 777). No module is loaded`) }]);
  });

  it.skipIf(process.platform !== 'win32')('a hub on Windows says why it loads nothing from the folder', async () => {
    const root = folder({ probe: PROBE });
    const screen = (await (await hub(undefined, root)).get('/modules')).body;
    expect(screen.modules.some((m: any) => m.id === 'probe')).toBe(false);
    expect(screen.refused).toEqual([{ name: root, reason: expect.stringContaining('A hub on Windows cannot check who may write the folder, so it loads no modules from it.') }]);
    expect(screen.refused[0].reason).toContain('CONCLAVE_MODULES_UNSAFE_DEV=1');
  });
});

describe('a developer hub on loopback (CONCLAVE_MODULES_UNSAFE_DEV)', () => {
  it('the setting is read only when it is exactly 1', () => {
    const dir = temp('cfg');
    mkdirSync(join(dir, 'vault'));
    mkdirSync(join(dir, 'data'));
    const cfg = (v?: string) => loadConfig({ VAULT_DIR: join(dir, 'vault'), DATA_DIR: join(dir, 'data'), KEY_PEPPER: 'p', ...(v === undefined ? {} : { CONCLAVE_MODULES_UNSAFE_DEV: v }) }).modulesUnsafeDev;
    expect(cfg('1')).toBe(true);
    expect(cfg(' 1 ')).toBe(true);
    for (const v of [undefined, '', '0', 'true', 'yes']) expect(cfg(v)).toBeUndefined();
  });

  it('is honoured on a loopback address only', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1', '[::1]', '::ffff:127.0.0.1']) expect(loopbackHost(h), h).toBe(true);
    for (const h of ['0.0.0.0', '::', '192.168.1.10', '10.0.0.5', 'hub.example', '', '128.0.0.1', '127.0.0.1.example']) expect(loopbackHost(h), h).toBe(false);
    expect(devModules(undefined, '127.0.0.1')).toBeNull();
    expect(devModules(false, '0.0.0.0')).toBeNull();
    expect(devModules(true, '127.0.0.1')).toMatchObject({ on: true, line: expect.stringContaining('WITHOUT the owner and write checks') });
    expect(devModules(true, '0.0.0.0')).toMatchObject({ on: false, line: expect.stringContaining('is ignored: this hub listens on 0.0.0.0') });
  });

  it('with the opt-in, a hub that cannot read owners loads the folder, and links and the data folder are still refused', async () => {
    const root = folder({ probe: PROBE });
    // Another owner and group-writable modes everywhere: the opt-in skips those checks.
    const loose = stats({ [root]: { uid: OTHER, mode: 0o40777 }, [join(root, 'probe')]: { mode: 0o40777 }, [join(root, 'probe', 'index.mjs')]: { uid: OTHER, mode: 0o100666 } });
    const on = await load(root, { user: null, unsafeDev: true, stat: loose });
    expect(on.refused).toEqual([]);
    expect(on.modules.map((m) => m.id)).toEqual(['probe']);
    // A hub that can read owners skips them too when the opt-in is on.
    expect((await load(root, { unsafeDev: true, stat: loose })).modules.map((m) => m.id)).toEqual(['probe']);
    expect((await load(root, { user: null, unsafeDev: true, stat: stats({ [root]: { symlink: true } }) })).refused[0]!.reason).toContain('is a symbolic link');
    expect((await load(root, { user: null, unsafeDev: true, never: [root] })).refused[0]!.reason).toContain('may not be inside, or contain, the data folder');
    // Without it, as before.
    expect((await load(root, { user: null })).modules).toEqual([]);
    expect((await load(root, { stat: loose })).modules).toEqual([]);
  });

  it('a hub on 127.0.0.1 with the opt-in shows the module; on 0.0.0.0 the opt-in is ignored and the folder is refused', async () => {
    const root = folder({ probe: PROBE });
    // Keep the rejection case independent of whether the test runner uses a private TMPDIR.
    if (process.platform !== 'win32') chmodSync(root, 0o770);
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => { warned.push(a.join(' ')); };
    try {
      const on = (await (await hub(undefined, root, undefined, { modulesUnsafeDev: true, host: '127.0.0.1' })).get('/modules')).body;
      expect(on.refused).toBeUndefined();
      expect(on.modules.find((m: any) => m.id === 'probe')).toMatchObject({ on: true, folder: { module_api: MODULE_API } });
      expect(warned.filter((l) => l.includes('CONCLAVE_MODULES_UNSAFE_DEV is set'))).toHaveLength(1);
      const off = (await (await hub(undefined, root, undefined, { modulesUnsafeDev: true, host: '0.0.0.0' })).get('/modules')).body;
      expect(off.modules.some((m: any) => m.id === 'probe')).toBe(false);
      expect(off.refused).toHaveLength(1);
      expect(warned.some((l) => l.includes('CONCLAVE_MODULES_UNSAFE_DEV is ignored'))).toBe(true);
      // No opt-in: refused as before (Windows has no ownership check, POSIX sees a group-writable mode).
      expect((await (await hub(undefined, root)).get('/modules')).body.refused).toHaveLength(1);
    } finally { console.warn = warn; }
  });
});
