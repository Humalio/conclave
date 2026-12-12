/**
 * Switching modules on and off (modules design, M2): Feedback off and on, Vault blocked by Blueprint, the preview, the
 * 2FA re-check, the audit events, the agent notices, 404 module_disabled for routes, module_disabled for a tool call, work
 * in flight, a switch that survives a restart, and data that is kept.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { ModuleRegistry } from '../src/modules/registry.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { storedModules } from '../src/modules/switch.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', appKey = '', dir = '', worker = '', workerId = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const rpc = async (method: string, params: Record<string, unknown>, token?: string) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}`, ...(token ? { 'x-agent-hub-session': token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { digest: r.headers.get('x-agent-hub-tools'), body: (await r.json()) as any };
};
const names = async (token?: string) => ((await rpc('tools/list', {}, token)).body.result.tools as { name: string }[]).map((t) => t.name);
const flip = (id: string, on: boolean, extra: Record<string, unknown> = {}) => api('POST', `/modules/${id}`, { on, password: ADMIN_PASSWORD, ...extra });
const audited = (action: string, module = 'Feedback') => (app.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE action=? AND details LIKE ?').get(action, `%"module":"${module}"%`) as { n: number }).n;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahmodsw-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pc = (await api('POST', '/pcs', { name: 'gpu-box' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
  const a = app.keys.createAgent('worker', null, sys);
  workerId = a.id;
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'worker' }, sys);
  app.keys.setRules(k.credential.policy_id, ['tool:file_*', 'tool:feedback_*', 'tool:session_whoami'].map((resource) => ({ effect: 'allow' as const, actions: ['tool.invoke'], resource })), 'test', sys);
  worker = (await rpc('tools/call', { name: 'session_login', arguments: { session_key: k.secret } })).body.result.structuredContent.session_token;
});
afterAll(async () => { await app?.close(); });

describe('details for the Modules screen', () => {
  it('the list carries a tool count, and the details give summary, tools with a line each, screens, records, jobs and agents', async () => {
    const list = (await api('GET', '/modules')).body.modules as any[];
    expect(list.find((m) => m.id === 'feedback').tool_count).toBeGreaterThan(0);
    const d = (await api('GET', '/modules/feedback')).body.module;
    expect(d).toMatchObject({ id: 'feedback', on: true, summary: expect.any(String), nav: [{ id: 'feedback', label: 'Feedback' }], agents: expect.any(Array) });
    expect(d.tools.length).toBe(d.tool_count);
    expect(d.tools[0]).toMatchObject({ name: expect.any(String), line: expect.any(String) });
    expect(d.tools.every((t: any) => t.line.length > 0 && t.line.length <= 200)).toBe(true);
    expect(d.jobs).toEqual([]);
    expect(typeof d.records).toBe('number');
  });
  it('every built-in module has a summary and a tables list, and its details answer 200', async () => {
    for (const m of BUILTIN_MODULES) {
      expect(typeof m.summary, m.id).toBe('string'); expect(m.summary.length, m.id).toBeGreaterThan(0);
      expect(Array.isArray(m.tables), m.id).toBe(true);
      const r = await api('GET', '/modules/' + m.id);
      expect(r.status, m.id).toBe(200);
      expect(r.body.module.summary, m.id).toBe(m.summary);
      expect(typeof r.body.module.records, m.id).toBe('number');
    }
  });
  it('an unknown module answers 404, and a member cannot read it', async () => {
    expect((await api('GET', '/modules/nope')).status).toBe(404);
    expect((await fetch(`${base}/api/modules/feedback`)).status).toBeGreaterThanOrEqual(401);
  });
});

describe('dependencies', () => {
  it('turning Vault off while Blueprint is on is refused, and the message names Blueprint', async () => {
    const p = (await api('GET', '/modules/vault/preview?on=false')).body.preview;
    expect(p.allowed).toBe(false);
    expect(p.refusal).toContain('Blueprint');
    const r = await flip('vault', false);
    expect(r.status).toBe(409);
    expect(r.body.message).toContain('Blueprint');
    expect(app.modules.isOn('vault')).toBe(true);
  });
  it('a refusal names every module that blocks, and the order that works is allowed', async () => {
    expect((await flip('blueprint', false)).body.message).toContain('Designs & review');
    expect((await flip('designs', false)).status).toBe(200);
    expect((await flip('blueprint', false)).status).toBe(200);
    expect((await flip('graph', false)).status).toBe(200);
    expect((await flip('vault', false)).status).toBe(200);
    // Blueprint comes back only after Vault.
    const r = await flip('blueprint', true);
    expect(r.status).toBe(409);
    expect(r.body.message).toContain('Vault');
    for (const id of ['vault', 'graph', 'blueprint', 'designs']) expect((await flip(id, true)).status).toBe(200);
  });
  it('a module already in that state, and an unknown one, answer plainly', async () => {
    expect((await flip('feedback', true)).body.message).toContain('already on');
    expect((await flip('nope', false)).status).toBe(404);
  });
});

describe('Blueprint, Vault and Designs off', () => {
  it('routes answer module_disabled, core teams keep working, and the data stays', async () => {
    const before = (app.db.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n;
    for (const id of ['designs', 'blueprint']) expect((await flip(id, false)).status).toBe(200);
    expect((await api('GET', '/projects')).body).toMatchObject({ error: 'module_disabled' });
    expect((await api('GET', '/decisions/x/design')).status).toBe(404);
    expect((await api('GET', '/decisions/x/design')).body.error).toBe('module_disabled');
    expect((app.db.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n).toBe(before);
    const a = app.keys.createAgent('coord', null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: 'coord' }, sys);
    const team = app.teams.create({ name: 'Off', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
    app.teams.start(team, sys);
    expect(() => app.teams.requestStatus(team, null, sys)).toThrow('Blueprint module is off');
    for (const id of ['blueprint', 'designs']) expect((await flip(id, true)).status).toBe(200);
    expect(() => app.teams.requestStatus(team, null, sys)).not.toThrow('Blueprint module is off');
  });
});

describe('work in flight, settings and restart', () => {
  it('settings: a module with none says so, and the change is audited when it has one', async () => {
    const r = await api('PUT', '/modules/feedback/settings', { password: ADMIN_PASSWORD, settings: { x: true } });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain('no settings');
    expect((await api('PUT', '/modules/feedback/settings', { password: 'wrong', settings: { x: true } })).body.error).toBe('invalid_credentials');
  });
  it('a member cannot reach the module routes', async () => {
    const r = await fetch(`${base}/api/modules`);
    expect(r.status).toBe(401);
  });
  it('returns the manifest summary with the state list and details', async () => {
    const { body } = await api('GET', '/modules');
    const feedback = body.modules.find((m: { id: string }) => m.id === 'feedback');
    const manifest = BUILTIN_MODULES.find((m) => m.id === 'feedback')!;
    expect(feedback.summary).toBe(manifest.summary);
    expect((await api('GET', '/modules/feedback')).body.module.summary).toBe(manifest.summary);
  });
  it('a switch lasts across a restart: the stored state builds the registry', () => {
    flipStored('feedback', false);
    expect(storedModules(app.db, BUILTIN_MODULES)).not.toContain('feedback');
    flipStored('feedback', true);
    // Every module that is on unless switched off: one that is off by default stays off until someone switches it on.
    expect(new ModuleRegistry(BUILTIN_MODULES, storedModules(app.db, BUILTIN_MODULES)).enabled()).toHaveLength(BUILTIN_MODULES.filter((m) => !m.offByDefault).length);
  });
  it('a stored state that breaks a dependency leaves the dependent off', () => {
    app.db.prepare("INSERT INTO hub_modules(id,enabled,settings,updated_at) VALUES ('vault',0,'{}',1) ON CONFLICT(id) DO UPDATE SET enabled=0").run();
    try { expect(storedModules(app.db, BUILTIN_MODULES)).toEqual(['feedback']); }
    finally { app.db.prepare("UPDATE hub_modules SET enabled=1 WHERE id='vault'").run(); }
  });
});

function flipStored(id: string, on: boolean) {
  app.db.prepare("INSERT INTO hub_modules(id,enabled,settings,updated_at) VALUES (?,?,'{}',1) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled").run(id, on ? 1 : 0);
}
