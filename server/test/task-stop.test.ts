/**
 * Stop on the task page (docs/specification.md, "Operator moves"): the operator blocks a live task, moves it back to the
 * backlog or cancels it. The worker (and a reviewer in review) gets the same task_released notice as a reassign, the
 * coordinator one notice; each move is audited and in the timeline; Unblock restores the earlier status, and only the
 * operator lifts a block the operator set.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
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
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team: coordinator, worker and reviewer, each logged in. */
async function team(checkpoints: string[] = []) {
  const name = `ST${++n}`;
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, call: await session(k.secret) };
  };
  const [c, w, r] = [await agent('coord'), await agent('worker'), await agent('rev')];
  const id = app.teams.create({ name, goal: 'g', checkpoints, members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  return { id, c, w, r };
}
type T = Awaited<ReturnType<typeof team>>;
type Status = 'assigned' | 'in_progress' | 'in_review' | 'changes_requested' | 'approved';
/** A task brought to `status` by its own team. */
async function at(X: T, status: Status): Promise<string> {
  const id = ok(await X.c.call('task_create', { team_id: X.id, title: `Task ${++n}`, reviewer: X.r.id })).task.id as string;
  ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w.id }));
  if (status === 'assigned') return id;
  ok(await X.w.call('task_start', { task_id: id }));
  if (status === 'in_progress') return id;
  ok(await X.w.call('task_submit', { task_id: id, summary: 'Done.' }));
  if (status === 'in_review') return id;
  ok(await X.r.call('task_review', { task_id: id, decision: status === 'approved' ? 'approve' : 'request_changes', comments: 'Read.', version: app.teams.task(id)!.version }));
  return id;
}
const stop = (X: T, id: string, way: 'block' | 'demote' | 'cancel', note?: string) => api('POST', `/teams/${X.id}/tasks/${id}/${way}`, note ? { note } : {});
const unblock = (X: T, id: string) => api('POST', `/teams/${X.id}/tasks/${id}/unblock`, {});
const notices = (agent: string, task: string, kind: string) => app.db.prepare('SELECT id, body FROM agent_notices WHERE agent_id=? AND ref_task_id=? AND kind=?').all(agent, task, kind) as { id: string; body: string }[];
const openTurn = (task: string) => app.db.prepare('SELECT phase, holder_agent_id FROM task_turns WHERE task_id=? AND closed_at IS NULL').get(task) as { phase: string; holder_agent_id: string } | undefined;
const lastEvent = (task: string) => app.db.prepare('SELECT from_status, to_status, actor_kind, tool, note FROM task_events WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task) as Record<string, unknown>;
const audits = (action: string, task: string) => (app.db.prepare('SELECT actor_kind, details FROM audit_events WHERE action=? AND target_id=?').all(action, task) as { actor_kind: string; details: string }[])
  .map((a) => ({ actor_kind: a.actor_kind, ...JSON.parse(a.details) }));
/** The worker confirms everything waiting for it, so the next item is the new one. */
async function drain(call: Call) {
  for (let i = 0; i < 30; i++) {
    const r = ok(await call('work_next', { wait_seconds: 0 }));
    if (r.status !== 'item') return;
    ok(await call('work_ack', { item_id: r.item.item_id }));
  }
  throw new Error('work did not run out');
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahstop-'));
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

describe.each(['assigned', 'in_progress'] as const)('the operator stops a task that is %s', (status) => {
  it('Block: blocked with the reason, the worker told to stop, the coordinator told once, and Unblock restores the status', async () => {
    const X = await team();
    const id = await at(X, status);
    const r = await stop(X, id, 'block', 'Wrong branch.');
    expect(r.status).toBe(200);
    expect(r.body.task).toMatchObject({ status: 'blocked', blocked_from: status, blocked_reason: 'Wrong branch.', assignee: X.w.id });
    expect(openTurn(id)).toBeUndefined();
    const told = notices(X.w.id, id, 'task_released');
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toMatch(/operator blocked task .*Stop working on it.*Note: Wrong branch\./);
    expect(app.keys.noticeCurrent(told[0]!.id)).toBe(true);
    expect(notices(X.c.id, id, 'task_blocked')).toHaveLength(1);
    expect(lastEvent(id)).toMatchObject({ from_status: status, to_status: 'blocked', actor_kind: 'admin', tool: 'admin_block', note: 'Wrong branch.' });
    expect(audits('task.block', id)).toMatchObject([{ actor_kind: 'admin', from: status, to: 'blocked', note: 'Wrong branch.' }]);
    // Neither the coordinator nor the worker lifts the operator's block.
    for (const who of [X.c, X.w]) expect(text(await who.call('task_unblock', { task_id: id }))).toMatch(/only the operator can lift it/);
    expect(app.teams.task(id)!.status).toBe('blocked');
    const u = await unblock(X, id);
    expect(u.body.task).toMatchObject({ status, assignee: X.w.id, blocked_from: null });
    expect(openTurn(id)).toMatchObject({ holder_agent_id: X.w.id, phase: status === 'assigned' ? 'queued' : 'work' });
    expect(notices(X.w.id, id, status === 'assigned' ? 'task_assigned' : 'task_unblocked').length).toBeGreaterThan(0);
  });

  it('Move to backlog: the worker cleared and told, and the task waits for Accept', async () => {
    const X = await team();
    const id = await at(X, status);
    const r = await stop(X, id, 'demote', 'Later.');
    expect(r.body.task).toMatchObject({ status: 'backlog', assignee: null });
    expect(openTurn(id)).toBeUndefined();
    expect(notices(X.w.id, id, 'task_released')[0]!.body).toMatch(/moved task .* back to the backlog\. Stop working on it.*Note: Later\./);
    expect(notices(X.c.id, id, 'task_demoted')).toHaveLength(1);
    expect(lastEvent(id)).toMatchObject({ from_status: status, to_status: 'backlog', actor_kind: 'admin', tool: 'admin_demote', note: 'Later.' });
    expect(audits('task.demote', id)).toMatchObject([{ actor_kind: 'admin', from: status, to: 'backlog', note: 'Later.' }]);
    expect((await X.w.call('task_start', { task_id: id })).isError).toBe(true);
    expect((await X.c.call('task_assign', { task_id: id, agent_id: X.w.id })).isError).toBe(true);
    expect((await api('POST', `/teams/${X.id}/tasks/${id}/accept`, {})).body.task.status).toBe('open');
    expect(ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w.id })).task.status).toBe('assigned');
  });

  it('Cancel: ended, the worker told, and nothing starts it again', async () => {
    const X = await team();
    const id = await at(X, status);
    const r = await stop(X, id, 'cancel');
    expect(r.body.task).toMatchObject({ status: 'cancelled', blocked_reason: 'Cancelled by the operator.' });
    expect(openTurn(id)).toBeUndefined();
    expect(notices(X.w.id, id, 'task_released')[0]!.body).toMatch(/operator cancelled task .*Stop working on it/);
    expect(notices(X.c.id, id, 'task_cancelled')).toHaveLength(1);
    expect(lastEvent(id)).toMatchObject({ from_status: status, to_status: 'cancelled', actor_kind: 'admin', tool: 'admin_cancel' });
    expect(audits('task.cancel', id)).toMatchObject([{ actor_kind: 'admin', from: status, to: 'cancelled' }]);
    expect((await X.w.call('task_start', { task_id: id })).isError).toBe(true);
    expect((await stop(X, id, 'block')).status).toBe(409);
  });
});

describe('stopping a task that was handed in', () => {
  it('in review: the worker and the reviewer are told, and Unblock gives the review back', async () => {
    const X = await team();
    const id = await at(X, 'in_review');
    expect((await stop(X, id, 'block')).body.task).toMatchObject({ status: 'blocked', blocked_from: 'in_review' });
    expect(notices(X.w.id, id, 'task_released')).toHaveLength(1);
    expect(notices(X.r.id, id, 'task_released')[0]!.body).toMatch(/Stop reviewing it/);
    expect((await X.r.call('task_review', { task_id: id, decision: 'approve', comments: 'Late.', version: app.teams.task(id)!.version })).isError).toBe(true);
    expect((await unblock(X, id)).body.task.status).toBe('in_review');
    expect(openTurn(id)).toMatchObject({ phase: 'review', holder_agent_id: X.r.id });
  });

  it('changes requested: Block and Unblock bring it back; Move to backlog works too', async () => {
    const X = await team();
    const id = await at(X, 'changes_requested');
    await stop(X, id, 'block');
    expect((await unblock(X, id)).body.task.status).toBe('changes_requested');
    expect((await stop(X, id, 'demote')).body.task).toMatchObject({ status: 'backlog', assignee: null });
  });

  it('approved and waiting for the operator: a blocked task asks for nothing, and Unblock brings the approval back', async () => {
    const X = await team(['done']);
    const id = await at(X, 'approved');
    ok(await X.c.call('task_complete', { task_id: id }));
    expect(app.teams.taskView(app.teams.task(id)!).awaiting_approval).toBe(true);
    const rows = async () => ((await api('GET', '/needs-you')).body.items as { id: string; kind: string }[]).filter((i) => i.id === `task:${id}`).map((i) => i.kind);
    expect((await stop(X, id, 'block')).body.task).toMatchObject({ status: 'blocked', awaiting_approval: false });
    expect(await rows()).toEqual(['unblock']);
    expect((await unblock(X, id)).body.task).toMatchObject({ status: 'approved', awaiting_approval: true });
    expect(await rows()).toEqual(['checkpoint']);
    expect((await stop(X, id, 'cancel')).body.task).toMatchObject({ status: 'cancelled', awaiting_approval: false });
  });
});

describe('what Stop refuses, and what it leaves alone', () => {
  it('only a live task is stopped; an unknown field or another team is refused', async () => {
    const X = await team(), Y = await team();
    const open = ok(await X.c.call('task_create', { team_id: X.id, title: 'Open one' })).task.id as string;
    for (const way of ['block', 'cancel'] as const) expect((await stop(X, open, way)).status).toBe(409);
    const id = await at(X, 'assigned');
    expect((await api('POST', `/teams/${X.id}/tasks/${id}/block`, { reason: 'x' })).status).toBe(400);
    expect((await stop(Y, id, 'cancel')).status).toBe(404);
    expect(app.teams.task(id)!.status).toBe('assigned');
    await stop(X, id, 'block');
    for (const way of ['block', 'cancel', 'demote'] as const) expect((await stop(X, id, way)).status).toBe(409);
  });

  it("the coordinator's own block is still the coordinator's to lift", async () => {
    const X = await team();
    const id = await at(X, 'in_progress');
    ok(await X.c.call('task_block', { task_id: id, reason: 'Waiting.' }));
    expect(ok(await X.c.call('task_unblock', { task_id: id })).task.status).toBe('in_progress');
  });

  it('a worker already waiting in work_next gets the stop notice at once', async () => {
    const X = await team();
    const id = await at(X, 'in_progress');
    await drain(X.w.call);
    const waiting = X.w.call('work_next', { wait_seconds: 30 });
    await new Promise((res) => setTimeout(res, 300));
    const from = Date.now();
    await stop(X, id, 'block');
    const got = ok(await waiting);
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(got.item).toMatchObject({ kind: 'notice', notice_kind: 'task_released' });
  });
});

describe('the console', () => {
  const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const between = (a: string, b: string) => { const i = js.indexOf(a), j = js.indexOf(b, i); expect(i, a).toBeGreaterThan(-1); expect(j, b).toBeGreaterThan(i); return js.slice(i, j); };

  it('offers Stop on every live task to the operator, and on no other', () => {
    const S = { me: { role: 'admin' } };
    const delivLine = new Function('esc', 'S', 'AG', 'ic', 'dt', `${between('const DELIV = ', 'async function reassignSheet')}\nreturn delivLine;`)(
      String, S, () => '', () => '', String) as (k: unknown, teamId: string) => string;
    for (const status of ['assigned', 'in_progress', 'changes_requested', 'in_review', 'approved']) expect(delivLine({ id: 'task_1', status, turn: null }, 'team_1'), status).toContain('data-tkstop="team_1|task_1"');
    for (const status of ['backlog', 'open', 'blocked', 'done', 'cancelled', 'discarded']) expect(delivLine({ id: 'task_1', status, turn: null }, 'team_1'), status).toBe('');
    S.me = { role: 'member' };
    expect(delivLine({ id: 'task_1', status: 'in_progress', turn: null }, 'team_1')).toBe('');
  });

  it('offers Unblock on a blocked task in the phone overflow too', () => {
    expect(between('VIEWS.task = async', '    after() {')).toContain("k.status === 'blocked' ? { label: 'Unblock', icon: 'play', shortcut: true, fn: () => unblockSheet(unbBtn()) } : null");
    // The menu calls fn with no button, or with the app bar's own icon: the sheet needs the one carrying the task.
    expect(between('VIEWS.task = async', '    after() {')).toContain("const unbBtn = () => { const b = document.createElement('button'); b.dataset.unb = `${teamId}|${k.id}`; return b; };");
  });

  it('asks which of the three, with an optional Why, and confirms a cancel once', () => {
    const sheet = between('const STOP_WAYS = ', "/* The operator's backlog");
    for (const way of ['block:', 'demote:', 'cancel:']) expect(sheet).toContain(way);
    expect(sheet).toContain('Why (optional, the team sees it)');
    expect(sheet).toContain("if (way === 'cancel') arm(go, send, 'Yes, cancel the task'); else go.onclick = send;");
  });
});

it('lets the operator close a task in review and records the reason without inventing a verdict', async () => {
  const X = await team(), id = await at(X, 'in_review');
  const version = app.teams.task(id)!.version;
  const path = `/teams/${X.id}/tasks/${id}/close`;
  expect((await api('POST', path, { version: version - 1, note: 'Completed outside the hub.' })).status).toBe(409);
  expect(openTurn(id)).toMatchObject({ holder_agent_id: X.r.id });
  expect(() => app.teams.adminClose(X.id, id, { version, note: 'Completed outside the hub.' }, { kind: 'agent', id: X.c.id })).toThrow(/Only the operator/);
  const closed = await api('POST', path, { version, note: 'Completed outside the hub.' });
  expect(closed.status).toBe(200);
  expect(closed.body.task.status).toBe('done');
  expect(openTurn(id)).toBeUndefined();
  expect(lastEvent(id)).toMatchObject({ from_status: 'in_review', to_status: 'done', actor_kind: 'admin', tool: 'admin_close', note: 'Completed outside the hub.' });
  expect(audits('task.close', id)).toHaveLength(1);
  for (const agent of [X.c, X.w, X.r]) expect(notices(agent.id, id, 'task_done')).toHaveLength(1);
  expect((await api('POST', path, { version, note: 'Repeat' })).status).toBe(409);
  expect(audits('task.close', id)).toHaveLength(1);
});
