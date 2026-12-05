/**
 * Writing to a paused team (docs/workflow-reference.md, "Writing to a paused team"): nothing wakes a paused team's agents,
 * the hub issues no turn to their PCs (a team paused for a move included, outside the move's own turns), an assignment says
 * it is held until the team resumes, and the resume wakes each member with waiting work exactly once, with all of it.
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
  const name = `PW${++n}`;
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
/** Put the agents' keys on one PC (where delivery orders go) that reported a current connector. */
const bindAll = (creds: string[]) => {
  const pc = `pc-pw-${++n}`;
  app.db.prepare("INSERT OR IGNORE INTO machines (id, name, status, created_at) VALUES (?, ?, 'active', ?)").run(pc, pc, Date.now());
  app.db.prepare('INSERT OR REPLACE INTO connector_reports (machine_id, version, first_check_in_at, last_check_in_at) VALUES (?, ?, ?, ?)').run(pc, '1.0.10', Date.now(), Date.now());
  for (const c of creds) app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, c);
  return pc;
};
const notices = (agent: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY rowid').all(agent, kind) as { body: string }[]).map((x) => x.body);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahpw-'));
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

describe('a paused team', () => {
  it('pause, assign, mention, question and update request wake nobody; the resume wakes each member with waiting work once, with all of it', async () => {
    const X = await team();
    const task = ok(await X.c.call('task_create', { team_id: X.id, title: 'Held work', reviewer: X.r.id })).task.id as string;
    ok(await X.c.call('task_assign', { task_id: task, agent_id: X.w2.id }));
    bindAll(X.all.map((a) => a.cred));
    expect((await api('POST', `/teams/${X.id}/pause`, {})).status).toBe(200);

    // Assigning while paused: the notice says the task is held, and no start instruction is queued.
    expect((await api('POST', `/teams/${X.id}/tasks/${task}/reassign`, { agent_id: X.w.id })).status).toBe(200);
    expect(notices(X.w.id, 'task_assigned').at(-1)).toContain('held until the team resumes');
    // A room message that names worker 2, the operator's question to the reviewer and an update request for the coordinator.
    const room = app.teams.team(X.id)!.room_id!;
    expect((await api('POST', `/conversations/${room}/messages`, { body: `@${X.w2.label} please look at the plan.`, client_msg_id: `pw-msg-${n}` })).status).toBe(200);
    expect((await api('POST', `/teams/${X.id}/tasks/${task}/questions`, { agent_id: X.r.id, body: 'Is the reviewer ready?' })).status).toBe(200);
    app.teams.requestStatus(X.id, 'Where are we?', sys);
    for (const a of X.all) expect(orders(a.id), a.label).toEqual([]);

    expect((await api('POST', `/teams/${X.id}/resume`)).status).toBe(200);
    // Each member here has one scope to pick up. The worker's task carries its own wake and sees the resume summary in the inbox.
    for (const a of X.all) expect(orders(a.id), a.label).toHaveLength(1);
    expect(orders(X.w.id)[0]).toMatchObject([{ notice: 'task_assigned', task }]);
    expect(orders(X.w2.id)[0]).toEqual([{ notice: 'team_resumed' }]);
    expect(orders(X.r.id)[0]).toEqual([{ notice: 'team_resumed' }, { notice: 'task_question' }]);
    expect(orders(X.c.id)[0]![0]).toEqual({ notice: 'team_resumed' });
    expect(notices(X.w.id, 'team_resumed').at(-1)).toContain(`Waiting for you: task ${task}`);
    expect(notices(X.w2.id, 'team_resumed').at(-1)).toContain('a message in the team room that names you');
    expect(notices(X.r.id, 'team_resumed').at(-1)).toContain("the operator's question on a task");
    expect(notices(X.c.id, 'team_resumed').at(-1)).toContain('an update request from the operator');
  });

  it('tells a member with nothing waiting that the team resumed, without a wake; the coordinator is always woken', async () => {
    const X = await team();
    bindAll(X.all.map((a) => a.cred));
    app.teams.pause(X.id, 'admin', sys);
    app.teams.resume(X.id, sys);
    for (const a of [X.w, X.w2, X.r]) {
      expect(orders(a.id), a.label).toEqual([]);
      expect(notices(a.id, 'team_resumed_note'), a.label).toHaveLength(1);
    }
    expect(orders(X.c.id)).toEqual([[{ notice: 'team_resumed' }]]);
    expect(notices(X.c.id, 'team_resumed').at(-1)).not.toContain('Waiting for you');
  });

  it('queues no wake for a held task, a message or Wake again, and folds nothing into an order made before the pause', async () => {
    const X = await team();
    const task = ok(await X.c.call('task_create', { team_id: X.id, title: 'Before pause', reviewer: X.r.id })).task.id as string;
    ok(await X.c.call('task_assign', { task_id: task, agent_id: X.w.id }));
    bindAll(X.all.map((a) => a.cred));
    app.teams.pause(X.id, 'admin', sys);
    expect(app.connector.deliver(X.w.id, { notice: 'task_assigned', task })).toBeNull();
    expect(app.connector.deliver(X.w.id, { notice: 'message', from: 'operator' })).toBeNull();
    expect(() => app.connector.wakeAgain(X.w.id, sys)).toThrow(/team is paused/);
    expect(orders(X.w.id)).toEqual([]);
    app.teams.resume(X.id, sys);
    expect(orders(X.w.id)).toMatchObject([[{ notice: 'task_assigned', task }]]);
    // Running again, the same items wake as before (they fold into the order still queued).
    expect(app.connector.deliver(X.w.id, { notice: 'task_assigned', task })).toMatchObject({ folded: true });
    expect(orders(X.w.id)).toHaveLength(1);
  });

  it('gets no turn token, a team paused for a move included; a running team gets one again', async () => {
    const pc = (await api('POST', '/pcs', { name: `turn-${++n}` })).body.pc.id as string;
    app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys);
    const a = app.keys.createAgent(`PW-turn-${n}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys);
    const id = app.teams.create({ name: `PWT${n}`, goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
    app.teams.start(id, sys);
    expect(app.connector.issueTurn(pc, k.secret, 'run-1').agent_id).toBe(a.id);
    app.teams.pause(id, 'admin', sys);
    expect(() => app.connector.issueTurn(pc, k.secret, 'run-2')).toThrow(/team is paused/);
    app.db.prepare("UPDATE teams SET paused_reason='checkout:co_test' WHERE id=?").run(id); // paused for a move, with no move of this agent open
    expect(() => app.connector.issueTurn(pc, k.secret, 'run-3')).toThrow(/team is paused/);
    app.db.prepare("UPDATE teams SET paused_reason='admin' WHERE id=?").run(id);
    app.teams.resume(id, sys);
    expect(app.connector.issueTurn(pc, k.secret, 'run-4').agent_id).toBe(a.id);
  });
});
