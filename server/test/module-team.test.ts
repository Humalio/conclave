/**
 * The per-team module override (modules design, M6): a module the hub allows can be inherit or off for one team. Its
 * members lose the module's tools (list and call), other teams and the rest of the hub are unchanged, the change is
 * admin-only and audited as module.team_configure, the members are told, and nothing is stored but the off rows.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', appKey = '';
let tokA = '', tokB = '', idA = '', idB = '', teamA = '', teamB = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const rpc = async (method: string, params: Record<string, unknown>, token?: string) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}`, ...(token ? { 'x-agent-hub-session': token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { body: (await r.json()) as any };
};
const names = async (token: string) => ((await rpc('tools/list', {}, token)).body.result.tools as { name: string }[]).map((t) => t.name);
const call = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpc('tools/call', { name, arguments: args }, token)).body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
const setMode = (team: string, mod: string, mode: string) => api('PUT', `/teams/${team}/modules/${mod}`, { mode });
const audited = (action: string) => app.db.prepare('SELECT target_id, details FROM audit_events WHERE action=? ORDER BY id').all(action) as { target_id: string; details: string }[];

async function member(label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, ['tool:file_*', 'tool:feedback_*'].map((resource) => ({ effect: 'allow' as const, actions: ['tool.invoke'], resource })), 'test', sys);
  const token = (await rpc('tools/call', { name: 'session_login', arguments: { session_key: k.secret } })).body.result.structuredContent.session_token as string;
  return { id: a.id, cred: k.credential.id, token };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahmodteam-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pc = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
  const a = await member('alpha'), b = await member('beta');
  tokA = a.token; tokB = b.token; idA = a.id; idB = b.id;
  teamA = app.teams.create({ name: 'Team A', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: a.cred }] }, sys).id;
  teamB = app.teams.create({ name: 'Team B', goal: 'g', members: [{ agent_id: b.id, role: 'coordinator', credential_id: b.cred }] }, sys).id;
  app.teams.start(teamA, sys); app.teams.start(teamB, sys);
});
afterAll(async () => { await app?.close(); });

describe('a team turns a module off', () => {
  it('lists every module for the team: inherit by default, with what the hub allows', async () => {
    const r = await api('GET', `/teams/${teamA}/modules`);
    expect(r.status).toBe(200);
    const hw = r.body.modules.find((m: any) => m.id === 'feedback');
    expect(hw).toMatchObject({ hub_on: true, mode: 'inherit', on: true });
    expect(hw.tools).toBeGreaterThan(0);
    expect(r.body.modules.map((m: any) => m.id)).toEqual(expect.arrayContaining(['vault', 'blueprint', 'graph', 'feedback', 'designs']));
  });
  it('before: both teams see the tools', async () => {
    expect(await names(tokA)).toContain('feedback_find');
    expect(await names(tokB)).toContain('feedback_find');
  });
  it('off for team A: its members lose the tools in the list and a call answers module_disabled; team B and the hub are unchanged', async () => {
    const r = await setMode(teamA, 'feedback', 'off');
    expect(r.status).toBe(200);
    expect(r.body.modules.find((m: any) => m.id === 'feedback')).toMatchObject({ mode: 'off', on: false, hub_on: true });
    const a = await names(tokA);
    expect(a).not.toContain('feedback_find'); expect(a).toContain('file_read');
    const c = await call(tokA, 'feedback_find');
    expect(c.isError).toBe(true);
    expect(c.content[0]!.text).toMatch(/off for your team/);
    expect(await names(tokB)).toContain('feedback_find');
    expect((await call(tokB, 'feedback_find')).isError).toBeFalsy();
    expect(app.modules.isOn('feedback')).toBe(true);
    expect((await api('GET', '/feedback')).status).toBe(200);
  });
  it('is audited as module.team_configure and the members are told', async () => {
    const e = audited('module.team_configure');
    expect(e).toHaveLength(1);
    expect(e[0]!.target_id).toBe(teamA);
    expect(JSON.parse(e[0]!.details)).toMatchObject({ module: 'feedback', from: 'inherit', to: 'off' });
    const n = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='module_changed'").all(idA) as { body: string }[];
    expect(n.at(-1)!.body).toMatch(/off for your team/);
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind='module_changed'").get(idB)).toMatchObject({ n: 0 });
  });
  it('the same state again changes and audits nothing', async () => {
    expect((await setMode(teamA, 'feedback', 'off')).status).toBe(200);
    expect(audited('module.team_configure')).toHaveLength(1);
  });
  it('an agent in a live team that has it off loses it even when another of its teams has it on; an ended team no longer counts', async () => {
    const x = await member('gamma');
    const t1 = app.teams.create({ name: 'T1', goal: 'g', members: [{ agent_id: x.id, role: 'coordinator', credential_id: x.cred }] }, sys).id;
    expect(await names(x.token)).toContain('feedback_find');
    expect((await setMode(t1, 'feedback', 'off')).status).toBe(200);
    expect(await names(x.token)).not.toContain('feedback_find');
    expect(app.modules.offForAgent(x.id).has('feedback')).toBe(true);
    app.db.prepare("UPDATE teams SET status='done' WHERE id=?").run(t1);
    expect(await names(x.token)).toContain('feedback_find');
  });
  it('back to inherit restores the tools', async () => {
    expect((await setMode(teamA, 'feedback', 'inherit')).status).toBe(200);
    expect(await names(tokA)).toContain('feedback_find');
    expect(audited('module.team_configure').map((e) => JSON.parse(e.details).to)).toContain('inherit');
    expect(app.db.prepare('SELECT COUNT(*) n FROM team_modules WHERE team_id=?').get(teamA)).toMatchObject({ n: 0 });
  });
});

describe('what the override refuses', () => {
  it('a module that is off on the hub cannot be turned off for a team, and a team cannot turn a hub-off module on', async () => {
    const sw = await api('POST', '/modules/feedback', { on: false, password: ADMIN_PASSWORD });
    expect(sw.status).toBe(200);
    const r = await setMode(teamB, 'feedback', 'off');
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/off on this hub/);
    expect((await api('GET', `/teams/${teamB}/modules`)).body.modules.find((m: any) => m.id === 'feedback')).toMatchObject({ hub_on: false, mode: 'inherit', on: false });
    await api('POST', '/modules/feedback', { on: true, password: ADMIN_PASSWORD });
  });
  it('a module that another module needs cannot be turned off for the team while that one is on for it', async () => {
    const r = await setMode(teamB, 'vault', 'off');
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/needs Vault|can't be turned off for this team/);
  });
  it('an unknown module, an unknown team and a wrong mode', async () => {
    expect((await setMode(teamB, 'nope', 'off')).status).toBe(404);
    expect((await setMode('team_nope', 'feedback', 'off')).status).toBe(404);
    expect((await setMode(teamB, 'feedback', 'on')).status).toBe(400);
    expect((await api('GET', '/teams/team_nope/modules')).status).toBe(404);
  });
  it('is admin-only: no sign-in, no change', async () => {
    const r = await fetch(`${base}/api/teams/${teamB}/modules/feedback`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'off' }) });
    expect(r.status).toBeGreaterThanOrEqual(401);
    expect(app.db.prepare('SELECT COUNT(*) n FROM team_modules WHERE team_id=?').get(teamB)).toMatchObject({ n: 0 });
  });
});
