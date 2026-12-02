/**
 * Asking an agent (docs/blueprint.md §6, docs/decisions.md): an update request wakes the coordinator, and the operator's request for
 * more detail on a question wakes the agent that asked, at once on a running team, as a kind every connector knows. On a paused
 * team they wait and the resume wakes for them; when the PC cannot run the wake, the request says why.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', cookie = '', csrf = '', appKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team: coordinator, two workers and a reviewer, each logged in. */
async function team() {
  const name = `RW${++n}`;
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, label: `${name}-${label}`, call: await session(k.secret) };
  };
  const [c, w, w2, r] = [await agent('coord'), await agent('worker'), await agent('worker2'), await agent('rev')];
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: w2.id, role: 'worker', credential_id: w2.cred }, { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  return { id, c, w, w2, r, all: [c, w, w2, r] };
}
/** Every delivery order of the agent, with its items. */
const orders = (agent: string) => (app.db.prepare("SELECT payload FROM pc_actions WHERE kind='deliver' AND agent_id=? ORDER BY created_at, rowid").all(agent) as { payload: string }[])
  .map((o) => JSON.parse(o.payload).items as { notice: string; task?: string }[]);
/** Put the agents' keys on one PC (where delivery orders go) that reported this connector version (1.0.10: before the new kinds). */
const bindAll = (creds: string[], version = '1.0.10') => {
  const pc = `pc-rw-${++n}`;
  app.db.prepare("INSERT OR IGNORE INTO machines (id, name, status, created_at) VALUES (?, ?, 'active', ?)").run(pc, pc, Date.now());
  app.db.prepare('INSERT OR REPLACE INTO connector_reports (machine_id, version, first_check_in_at, last_check_in_at) VALUES (?, ?, ?, ?)').run(pc, version, Date.now(), Date.now());
  for (const c of creds) app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, c);
  return pc;
};
const notices = (agent: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY rowid').all(agent, kind) as { body: string }[]).map((x) => x.body);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrw-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  const pc = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 80 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

const decision = async (X: Awaited<ReturnType<typeof team>>) => {
  const q = ok(await X.w.call('team_ask', { team_id: X.id, question: 'Which datum for the charts?' }));
  return q.decision_id as string;
};
const decisionView = async (id: string) => (await api('GET', `/decisions/${id}`)).body.decision;

describe('an update request', () => {
  it('wakes the coordinator once, with the request in the wake, and the answering report closes it', async () => {
    const X = await team();
    bindAll(X.all.map((a) => a.cred));
    expect((await api('POST', `/teams/${X.id}/status-request`, { note: 'Is the dish fixed?' })).status).toBe(200);
    expect(orders(X.c.id)).toEqual([[{ notice: 'plan_request' }]]);
    for (const a of [X.w, X.w2, X.r]) expect(orders(a.id), a.label).toEqual([]);
    expect(notices(X.c.id, 'status_request').at(-1)).toContain('Is the dish fixed?');
    expect(app.teams.statusDelivery(X.id)!.state).toBe('waiting');
    ok(await X.c.call('bp_report', { health: 'on_track', answer: 'Yes, since this morning.' }));
    expect(app.teams.statusRequest(X.id)).toBeUndefined();
    expect(app.teams.statusDelivery(X.id)).toBeNull();
  });

  it('waits on a paused team and is woken for on resume; says why when the PC cannot run the wake', async () => {
    const X = await team();
    bindAll(X.all.map((a) => a.cred));
    app.teams.pause(X.id, 'admin', sys);
    app.teams.requestStatus(X.id, 'Where are we?', sys);
    expect(orders(X.c.id)).toEqual([]);
    expect(app.teams.statusDelivery(X.id)).toMatchObject({ state: 'held', problem: 'team_paused' });
    app.teams.resume(X.id, sys);
    expect(orders(X.c.id)).toEqual([[{ notice: 'team_resumed' }, { notice: 'plan_request' }]]);
    expect(app.teams.statusDelivery(X.id)!.state).toBe('waiting');
    // The PC refused the wake: waking is off for the coordinator there.
    app.db.prepare("UPDATE pc_actions SET state='failed', finished_at=?, result=? WHERE kind='deliver' AND agent_id=?").run(Date.now(), JSON.stringify({ code: 'wake_held' }), X.c.id);
    expect(app.teams.statusDelivery(X.id)).toMatchObject({ state: 'not_delivered', problem: 'wake_held' });
    // A run that stopped signed out since the request names that instead.
    app.db.prepare("INSERT INTO wake_runs(agent_id,machine_id,state,updated_at,problem) VALUES (?,?,'stopped',?,'claude_signed_out')").run(X.c.id, 'pc', Date.now());
    expect(app.teams.statusDelivery(X.id)).toMatchObject({ state: 'not_delivered', problem: 'claude_signed_out' });
  });
});

describe('a connector of 1.0.11 or later', () => {
  it('is sent the update request and the request for more detail under their own kinds', async () => {
    const X = await team();
    const id = await decision(X);
    bindAll(X.all.map((a) => a.cred), '1.0.11');
    app.teams.requestStatus(X.id, 'Where are we?', sys);
    expect(orders(X.c.id)).toEqual([[{ notice: 'status_request' }]]);
    expect((await api('POST', `/decisions/${id}/more-info`, { note: 'Which sizes?' })).status).toBe(200);
    expect(orders(X.w.id)).toEqual([[{ notice: 'decision_needs_info' }]]);
  });
});

describe("the operator's request for more detail on a question", () => {
  it('wakes the agent that asked once, with the request in the wake, and its update answers it', async () => {
    const X = await team();
    const id = await decision(X);
    bindAll(X.all.map((a) => a.cred));
    expect((await api('POST', `/decisions/${id}/more-info`, { note: 'Which sizes are in each?' })).status).toBe(200);
    expect(orders(X.w.id)).toEqual([[{ notice: 'decision' }]]);
    for (const a of [X.c, X.w2, X.r]) expect(orders(a.id), a.label).toEqual([]);
    expect(notices(X.w.id, 'decision_needs_info').at(-1)).toContain('Which sizes are in each?');
    expect((await decisionView(id)).info_delivery).toMatchObject({ state: 'waiting' });
    expect(ok(await X.w.call('team_ask_update', { decision_id: id, context: 'A: 10 GB, B: 2 GB.' })).status).toBe('open');
    expect((await decisionView(id)).info_delivery).toBeNull();
  });

  it('waits on a paused team and is woken for on resume; says why when the PC cannot run the wake', async () => {
    const X = await team();
    const id = await decision(X);
    bindAll(X.all.map((a) => a.cred));
    app.teams.pause(X.id, 'admin', sys);
    expect((await api('POST', `/decisions/${id}/more-info`, { note: 'Which sizes?' })).status).toBe(200);
    expect(orders(X.w.id)).toEqual([]);
    expect((await decisionView(id)).info_delivery).toMatchObject({ state: 'held', problem: 'team_paused' });
    app.teams.resume(X.id, sys);
    expect(orders(X.w.id)).toEqual([[{ notice: 'team_resumed' }, { notice: 'decision' }]]);
    expect(notices(X.w.id, 'team_resumed').at(-1)).toContain("the operator's request for more detail on your question");
    app.db.prepare("UPDATE pc_actions SET state='failed', finished_at=?, result=? WHERE kind='deliver' AND agent_id=?").run(Date.now(), JSON.stringify({ code: 'agent_unknown' }), X.w.id);
    expect((await decisionView(id)).info_delivery).toMatchObject({ state: 'not_delivered', problem: 'agent_unknown' });
  });
});
