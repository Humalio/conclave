/**
 * What a module adds to the connector (docs/modules.md, "Connector routes", "Check-in fields" and "Channel targets"): a
 * route under its own /connector/v1/<id> that a PC calls with its app key, a field of the check-in answer and files taken
 * through a data channel. All are declared in the module's contribution and answer module_disabled while it is off.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { loadModules, type Loaded, type PathStat } from '../src/modules/loader.js';
import { MODULE_API, ModuleRegistry } from '../src/modules/registry.js';
import { testConfig, adminLogin } from './hub.js';

const HUB = 1000;
const sys = { kind: 'system' as const, id: null };
const temp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `ahcrt-${name}-`)));
const source = (id: string, extra: string) => `
const seen = [];
export default {
  id: '${id}', name: '${id}', summary: 'A test module.', version: '0.1.0', moduleApi: ${MODULE_API}, tables: [], dependsOn: [], settings: {},
  tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], migrations: [], jobs: [],
  ${extra}
};
`;
const RELAY = source('relay', `contributes: {
    connectorRoutes: [
      { method: 'POST', url: '/connector/v1/relay', handler: (hub, c) => ({ pc: c.pc, echo: c.body?.word ?? null, agents: c.agents().size, hub: typeof hub.db }) },
      { method: 'GET', url: '/connector/v1/relay/items/:item', handler: (hub, c) => ({ item: c.params.item, q: c.query.q ?? null }) },
      { method: 'POST', url: '/connector/v1/relay/drop', handler: () => ({ kept: true }), whenOff: () => ({ kept: false }) },
      { method: 'GET', url: '/connector/v1/relay/locked', lockdown: 'This PC is locked down.', handler: () => ({ ok: true }) },
      { method: 'GET', url: '/connector/v1/relay/raw', handler: (hub, c) => c.reply.code(202).type('application/octet-stream').send(Buffer.from('bytes')) },
    ],
    checkIn: { relay: (hub, p) => ({ pc: p.pc, locked: p.locked }), broken: () => { throw new Error('nope'); } },
    channelTargets: {
      relay_drop: {
        describe: (t) => 'relay:' + t,
        refusal: (hub, c) => (c.target === 'closed' ? { reason: 'denied', message: 'Closed.' } : null),
        commit: async (hub, c, files) => { seen.push(...files.map((f) => f.path)); return { target: c.target, files: files.length }; },
        maxBytes: 1000, fileMax: 500,
      },
    },
  },`);

const stat = (path: string): PathStat => {
  const dir = !/\.[a-z]+$/.test(path);
  return { uid: HUB, mode: dir ? 0o40755 : 0o100644, symlink: false, dir };
};
function folder(modules: Record<string, string>): string {
  const root = temp('dir');
  for (const [name, text] of Object.entries(modules)) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'index.mjs'), text);
  }
  return root;
}
const errors: string[] = [];
const load = (dir: string): Promise<Loaded> => loadModules(dir, { builtins: BUILTIN_MODULES, never: [], onError: (m) => errors.push(m), user: HUB, stat });

let app: App, base: string, cookie = '', csrf = '', pc = { id: '', key: '' };
const dirs: string[] = [];
const cn = async (method: string, path: string, key: string | null, body?: unknown) => {
  const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text, type: r.headers.get('content-type') ?? '' };
};
const report = { version: '1.4.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };

beforeAll(async () => {
  const root = folder({ relay: RELAY });
  dirs.push(root);
  const loaded = await load(root);
  expect(loaded.refused).toEqual([]);
  const dir = temp('hub');
  dirs.push(dir);
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir), { modules: new ModuleRegistry([...BUILTIN_MODULES, ...loaded.modules], undefined, loaded) });
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const r = await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'relay-pc' }) });
  const id = ((await r.json()) as any).pc.id as string;
  pc = { id, key: app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret };
});
afterAll(async () => {
  await app?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('a module connector route', () => {
  it('answers a PC with its app key, and nobody without one', async () => {
    app.modules.set('relay' as never, true);
    const ok = await cn('POST', '/relay', pc.key, { word: 'hi' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ pc: pc.id, echo: 'hi', agents: 0, hub: 'object' });
    expect((await cn('GET', '/relay/items/i1?q=x', pc.key)).body).toEqual({ item: 'i1', q: 'x' });
    const none = await cn('POST', '/relay', null, { word: 'hi' });
    expect(none.status).toBe(401);
    expect(none.body.error).toBe('unauthorized');
    expect((await cn('POST', '/relay', 'ah_app_aaaaaaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', {})).status).toBe(401);
  });
  it('sends an answer that is not JSON through the reply', async () => {
    const r = await cn('GET', '/relay/raw', pc.key);
    expect(r.status).toBe(202);
    expect(r.type).toContain('application/octet-stream');
    expect(r.text).toBe('bytes');
  });
  it('answers 423 with its own sentence while the PC is locked down', async () => {
    const was = app.connector.locked;
    app.connector.locked = (id) => id === pc.id;
    try {
      const r = await cn('GET', '/relay/locked', pc.key);
      expect(r.status).toBe(423);
      expect(r.body).toEqual({ error: 'lockdown', message: 'This PC is locked down.' });
      expect((await cn('GET', '/relay/items/i1', pc.key)).status).toBe(200); // a route without a lockdown sentence answers
    } finally { app.connector.locked = was; }
  });
  it('answers 404 module_disabled while the module is off, unless it answers then too', async () => {
    app.modules.set('relay' as never, false);
    try {
      const r = await cn('POST', '/relay', pc.key, { word: 'hi' });
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: 'module_disabled', message: 'The relay module is off on this hub.' });
      expect((await cn('POST', '/relay/drop', pc.key, {})).body).toEqual({ kept: false });
      // Still the PC's key first: an unknown caller learns nothing about the module.
      expect((await cn('POST', '/relay/drop', null, {})).status).toBe(401);
    } finally { app.modules.set('relay' as never, true); }
    expect((await cn('POST', '/relay/drop', pc.key, {})).body).toEqual({ kept: true });
  });
});

describe('a module check-in field', () => {
  it('is added to the check-in answer, on or off, and a failing one is left out', async () => {
    const r = await cn('POST', '/check-in', pc.key, report);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, relay: { pc: pc.id, locked: false } });
    expect(r.body).not.toHaveProperty('broken');
    app.modules.set('relay' as never, false);
    try { expect((await cn('POST', '/check-in', pc.key, report)).body.relay).toEqual({ pc: pc.id, locked: false }); }
    finally { app.modules.set('relay' as never, true); }
  });
});

describe('a module channel target', () => {
  const up = (target: string) => ({ id: 'chn_x', target, from_agent_id: 'agt_x', from_credential_id: 'cred_x', from_machine_id: null, opened_with: 'relay_drop' });
  it('names, checks and stores the files of its kind', async () => {
    const t = app.channels.moduleTarget('relay_drop')!;
    expect(t).not.toBeNull();
    expect(app.channels.moduleTarget('task_attach')).toBeNull();
    expect(app.channels.moduleTarget('nobody_takes_this')).toBeNull();
    expect(app.channels.ownUpload('relay_drop')).toBe(true);
    expect(app.channels.ownUpload('task_attach')).toBe(true);
    expect(app.channels.ownUpload('channel_open')).toBe(false);
    expect(t.describe('t1')).toBe('relay:t1');
    expect([t.maxBytes, t.fileMax]).toEqual([1000, 500]);
    expect(t.refusal(up('t1'))).toBeNull();
    expect(t.refusal(up('closed'))).toEqual({ reason: 'denied', message: 'Closed.' });
    expect(await t.commit(up('t1') as never, [{ path: 'a.txt', bytes: Buffer.from('a') }])).toEqual({ target: 't1', files: 1 });
  });
  it('refuses an upload with module_disabled while the module is off', () => {
    app.modules.set('relay' as never, false);
    try {
      // The sentence a module tool gets while its module is off.
      expect(app.channels.moduleTarget('relay_drop')!.refusal(up('t1'))).toEqual({ reason: 'module_disabled', message: 'The relay module is off on this hub, so this is not available. An administrator can switch it on under Hub settings → Modules.' });
    } finally { app.modules.set('relay' as never, true); }
  });
});

describe('the loader', () => {
  it('refuses a connector route outside the module\'s own path, and a check-in field or channel kind core has', async () => {
    const root = folder({
      stray: source('stray', "contributes: { connectorRoutes: [{ method: 'POST', url: '/connector/v1/check-in', handler: () => ({}) }] },"),
      field: source('field', "contributes: { checkIn: { orders: () => 1 } },"),
      kind: source('kind', "contributes: { channelTargets: { task_attach: { describe: String, refusal: () => null, commit: async () => ({}), maxBytes: 1, fileMax: 1 } } },"),
    });
    dirs.push(root);
    const loaded = await load(root);
    expect(loaded.modules).toEqual([]);
    const why = Object.fromEntries(loaded.refused.map((r) => [r.name, r.reason]));
    expect(why.stray).toContain('outside /connector/v1/stray');
    expect(why.field).toContain('orders');
    expect(why.kind).toContain('task_attach');
  });
});
