/**
 * Task tools (task_sesyl47ywvjc5ioh): the compact task_list, inline notices capped at 5, task_progress until up to
 * 14 days, relayed operator answers (team_ask_update relayed_answer; docs/decisions.md#relayed-answers), and a
 * regression test for fb_ue42pdolrkbw6 (task_update must not reset a started task), and the task-turn results
 * (docs/proposals/console-systems.md §8.4, TASKFLOW-5): data.handoff and the wake line, turn and queue_position in
 * task_list, my_turns in session_whoami, and the shipped hand-off playbook line.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COORDINATOR_WORK_LINE, HANDOFF_LINE, ON_DEMAND_PLAYBOOKS } from '../src/teams/teams.js';
import { BLOCK_ASK_HINT } from '../src/mcp/teamTools.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const DAY = 24 * 3600_000;
let app: App, base: string, cookie = '', csrf = '', appKey = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Res = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
async function loginWith(secret: string): Promise<Call> {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as any).structuredContent.session_token as string;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
}
let n = 0;
const mk = (label: string) => {
  const agent = app.keys.createAgent(`${label}-${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label: `${label} key` }, sys);
  return { id: agent.id, login: () => loginWith(k.secret) };
};
/** A running team: coordinator, two workers and a reviewer, logged in (one delivery model: every team is woken). */
async function team() {
  const [c, w1, w2, r, r2] = ['coord', 'w1', 'w2', 'rev', 'rev2'].map(mk) as ReturnType<typeof mk>[];
  const res = await api('POST', '/teams', { name: `tt${++n}`, goal: 'ship it',
    members: [{ agent_id: c!.id, role: 'coordinator' }, { agent_id: w1!.id, role: 'worker' }, { agent_id: w2!.id, role: 'worker' }, { agent_id: r!.id, role: 'reviewer' }, { agent_id: r2!.id, role: 'reviewer' }] });
  expect(res.status).toBe(201);
  const tid = res.body.team.id as string;
  expect((await api('POST', `/teams/${tid}/start`)).status).toBe(200);
  const [C, W1, W2, R] = await Promise.all([c!, w1!, w2!, r!].map((x) => x.login()));
  return { tid, c: c!, w1: w1!, w2: w2!, r: r!, r2: r2!, C: C!, W1: W1!, W2: W2!, R: R! };
}
type T = Awaited<ReturnType<typeof team>>;
const mkTask = async (X: T, over: Record<string, unknown> = {}) =>
  (await X.C('task_create', { team_id: X.tid, title: 'do it', description: 'LONG-DESCRIPTION', reviewer: X.r.id, ...over })).structuredContent.task;
const started = async (X: T, over: Record<string, unknown> = {}) => {
  const t = await mkTask(X, over);
  expect((await X.C('task_assign', { task_id: t.id, agent_id: X.w1.id })).isError).toBeFalsy();
  expect((await X.W1('task_start', { task_id: t.id })).isError).toBeFalsy();
  return app.teams.task(t.id)!;
};
const code = (r: Res) => (r.isError ? r.structuredContent?.error : 'ok');

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahtt-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = testConfig(dir);
  app = await buildApp(config);
  intakeOpen(app);
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pc = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 500 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('task_list gives an overview', () => {
  it('one line per task by default, without done and cancelled, most recently changed first', async () => {
    const X = await team();
    const a = await mkTask(X, { title: 'first' });
    const b = await mkTask(X, { title: 'second' });
    const c = await mkTask(X, { title: 'dropped' });
    expect((await X.C('task_cancel', { task_id: c.id, reason: 'not needed' })).isError).toBeFalsy();
    app.db.prepare('UPDATE tasks SET updated_at=updated_at+1000 WHERE id=?').run(a.id);
    const r = await X.C('task_list', { team_id: X.tid });
    const tasks = r.structuredContent.tasks as Record<string, unknown>[];
    expect(tasks.map((t) => t.id)).toEqual([a.id, b.id]);
    expect(Object.keys(tasks[0]!).sort()).toEqual(['assignee', 'id', 'queue_position', 'refs', 'reviewer', 'status', 'tags', 'team_id', 'title', 'turn', 'updated_at', 'version']);
    expect(tasks[0]).toMatchObject({ turn: null, queue_position: null }); // an open task waits on nobody
    expect(r.content[0]!.text).not.toContain('LONG-DESCRIPTION');
    expect(r.structuredContent).toMatchObject({ total: 2, next_cursor: null });
    // status names them, or "all".
    expect((await X.C('task_list', { team_id: X.tid, status: 'cancelled' })).structuredContent.tasks.map((t: any) => t.id)).toEqual([c.id]);
    expect((await X.C('task_list', { team_id: X.tid, status: 'all' })).structuredContent.total).toBe(3);
  });

  it('detail "full" or task_id adds the description, summary and review comments', async () => {
    const X = await team();
    const t = await mkTask(X);
    const full = await X.C('task_list', { team_id: X.tid, detail: 'full' });
    expect(full.structuredContent.tasks[0]).toMatchObject({ id: t.id, description: 'LONG-DESCRIPTION', summary: null, review_comments: null });
    expect(full.content[0]!.text).toContain('LONG-DESCRIPTION');
    const one = await X.W1('task_list', { task_id: t.id });
    expect(one.structuredContent.tasks).toHaveLength(1);
    expect(one.structuredContent.tasks[0]).toMatchObject({ id: t.id, description: 'LONG-DESCRIPTION' });
    // Another team's task is not found.
    const Y = await team();
    expect(code(await Y.C('task_list', { task_id: t.id }))).toBe('denied');
  });

  it('pages with limit and cursor', async () => {
    const X = await team();
    for (let i = 0; i < 5; i++) await mkTask(X, { title: `t${i}` });
    const p1 = (await X.C('task_list', { team_id: X.tid, limit: 2 })).structuredContent;
    expect(p1.tasks).toHaveLength(2);
    expect(p1.total).toBe(5);
    const p2 = (await X.C('task_list', { team_id: X.tid, limit: 2, cursor: p1.next_cursor })).structuredContent;
    const p3 = (await X.C('task_list', { team_id: X.tid, limit: 2, cursor: p2.next_cursor })).structuredContent;
    expect(p3.next_cursor).toBeNull();
    expect(new Set([...p1.tasks, ...p2.tasks, ...p3.tasks].map((t: any) => t.id)).size).toBe(5);
    expect(code(await X.C('task_list', { team_id: X.tid, cursor: 'nope!' }))).toBe('invalid_argument');
    const text = (await X.C('task_list', { team_id: X.tid, limit: 2 })).content[0]!.text;
    expect(text).toContain(`pass cursor ${p1.next_cursor}`);
  });
});

describe('notices on answers', () => {
  it('ride along at most 5 at a time, with a count; session_whoami lists up to 20', async () => {
    const a = mk('noisy');
    const A = await a.login();
    for (let i = 0; i < 8; i++) app.keys.notify(a.id, 'directive', `note ${i}`);
    const r = await A('task_list');
    expect(r.structuredContent.notices).toHaveLength(5);
    expect(r.structuredContent.notices_more).toBe(3);
    expect(r.content.at(-1)!.text).toContain('3 more after these');
    expect((await A('session_whoami')).structuredContent.notices).toHaveLength(8);
  });
});

describe('task_progress until', () => {
  it('may lie up to 14 days ahead; later is cut to 14 days, the past is refused', async () => {
    const X = await team();
    const t = await started(X);
    const ten = Date.now() + 10 * DAY;
    expect((await X.W1('task_progress', { task_id: t.id, note: 'long run', until: ten })).structuredContent.task).toMatchObject({ progress_until: ten, lease_expires_at: ten });
    const before = Date.now();
    const far = (await X.W1('task_progress', { task_id: t.id, until: Date.now() + 30 * DAY })).structuredContent.task;
    expect(far.progress_until).toBeGreaterThanOrEqual(before + 14 * DAY);
    expect(far.progress_until).toBeLessThanOrEqual(Date.now() + 14 * DAY);
    expect(code(await X.W1('task_progress', { task_id: t.id, until: Date.now() - 1000 }))).toBe('invalid_argument');
    // A seconds-instead-of-ms mistake is in the past too.
    expect(code(await X.W1('task_progress', { task_id: t.id, until: Math.floor(Date.now() / 1000) + 3600 }))).toBe('invalid_argument');
  });

  it('a note without until keeps the check-in time given before, and the deadline stays at it; once it passed, the team\'s lease applies', async () => {
    const X = await team();
    const t = await started(X);
    const two = Date.now() + 2 * DAY;
    await X.W1('task_progress', { task_id: t.id, until: two });
    expect((await X.W1('task_progress', { task_id: t.id, note: 'still on it' })).structuredContent.task).toMatchObject({ progress_until: two, lease_expires_at: two });
    expect(app.teams.task(t.id)).toMatchObject({ progress_until: two, lease_expires_at: two });
    // A check-in time already past is not kept: the note renews the team's usual lease.
    app.db.prepare('UPDATE tasks SET progress_until=? WHERE id=?').run(Date.now() - 1000, t.id);
    const next = (await X.W1('task_progress', { task_id: t.id, note: 'later' })).structuredContent.task;
    expect(next.progress_until).toBeNull();
    expect(next.lease_expires_at).toBeGreaterThan(Date.now());
  });

  it('flags a task overdue only once its check-in time has really passed, and never a queued one', async () => {
    const X = await team();
    const t = await started(X);
    // A second task assigned to the same worker waits queued: task_progress until on it sets no deadline (§8.2).
    const q = await mkTask(X);
    await X.C('task_assign', { task_id: q.id, agent_id: X.w1.id });
    await X.W1('task_progress', { task_id: q.id, until: Date.now() + DAY });
    expect(app.teams.task(q.id)).toMatchObject({ status: 'assigned', lease_expires_at: null, overdue_at: null });
    await X.W1('task_progress', { task_id: t.id, until: Date.now() + 3 * DAY });
    app.teams.tick();
    expect(app.teams.task(t.id)!.overdue_at).toBeNull();
    app.db.prepare('UPDATE tasks SET lease_expires_at=?, progress_until=? WHERE id=?').run(Date.now() - 1000, Date.now() - 1000, t.id);
    app.db.prepare('UPDATE tasks SET progress_until=? WHERE id=?').run(Date.now() - 1000, q.id);
    app.teams.tick();
    expect(app.teams.task(t.id)!.overdue_at).toBeGreaterThan(0);
    expect(app.db.prepare("SELECT overdue_at FROM task_turns WHERE task_id=? AND closed_at IS NULL AND phase='work'").get(t.id)).toMatchObject({ overdue_at: app.teams.task(t.id)!.overdue_at });
    expect(app.teams.task(q.id)!.overdue_at).toBeNull();
    expect(app.db.prepare("SELECT COUNT(*) n FROM security_alerts WHERE type='task_overdue' AND subject=?").get(q.id)).toMatchObject({ n: 0 });
  });
});

describe('relayed operator answers (docs/decisions.md#relayed-answers)', () => {
  const ask = async (X: T, taskId: string, extra: Record<string, unknown> = {}) => {
    const r = await X.W1('team_ask', { team_id: X.tid, question: 'Which alloy?', task_id: taskId, options: [{ key: 'a', label: 'HC-7' }, { key: 'b', label: 'HC-9' }], recommended: 'b', ...extra });
    expect(r.isError).toBeFalsy();
    expect(app.teams.task(taskId)!.status).toBe('blocked');
    return r.structuredContent.decision_id as string;
  };

  it('task_block leaves out the team_ask hint while a question about the task is open', async () => {
    const X = await team();
    const t = await started(X);
    await ask(X, t.id);
    // The assignee lifts the question's block (the question stays open); the coordinator blocks the task again.
    expect(code(await X.W1('task_unblock', { task_id: t.id }))).toBe('ok');
    const r = await X.C('task_block', { task_id: t.id, reason: 'hold for the alloy' });
    expect(code(r)).toBe('ok');
    expect(r.content![0]!.text).not.toContain('team_ask');
  });

  it('only the asking team\'s coordinator relays, with an answer and a source; it unblocks the task and stays L1', async () => {
    const X = await team();
    const t = await started(X);
    const id = await ask(X, t.id);
    expect(code(await X.W1('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', source: 'chat' }))).toBe('denied');
    const Y = await team();
    expect(code(await Y.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', source: 'chat' }))).toBe('denied');
    expect(code(await X.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9' }))).toBe('invalid_argument');
    expect(code(await X.C('team_ask_update', { decision_id: id, source: 'chat' }))).toBe('invalid_argument');
    expect(code(await X.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', chosen: 'z', source: 'chat' }))).toBe('invalid_argument');
    const r = await X.C('team_ask_update', { decision_id: id, relayed_answer: 'Go with HC-9, damping matters more.', chosen: 'b', source: 'chat with operator' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ trust: 'L1', status: 'answered', answer_option: 'b', relay: { state: 'pending', by: X.c.id, source: 'chat with operator' } });
    expect(r.content[0]!.text).toMatch(/relayed by .* from chat with operator; L1 until the operator confirms it/);
    expect(app.teams.task(t.id)!.status).toBe('in_progress');
    const note = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='decision' ORDER BY seq DESC LIMIT 1").get(X.w1.id) as { body: string };
    expect(note.body).toMatch(/relayed an answer from the operator to question .* relayed \(L1\) until the operator confirms it\. Read it with team_decisions/);
    // The decision log shows it as relayed; the operator's own answer route refuses it (it is no longer open).
    const log = await X.R('team_decisions', { team_id: X.tid, status: 'all' });
    expect(log.structuredContent.decisions[0]).toMatchObject({ decision_id: id, trust: 'L1' });
    expect(log.content[0]!.text).toContain('relayed by');
    expect((await api('POST', `/decisions/${id}/answer`, { option: 'a' })).status).toBe(409);
    // A second relay is refused.
    expect(code(await X.C('team_ask_update', { decision_id: id, relayed_answer: 'again', source: 'chat' }))).toBe('invalid_state');
  });

  it('the operator confirms it: it becomes L0', async () => {
    const X = await team();
    const t = await started(X);
    const id = await ask(X, t.id);
    await X.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', chosen: 'b', source: 'chat with operator' });
    const c = await api('POST', `/decisions/${id}/confirm`, {});
    expect(c.status).toBe(200);
    expect(c.body.decision).toMatchObject({ trust: 'L0', relay_state: 'confirmed', answer_option: 'b' });
    expect(c.body.decision.answered_by_name).toBe('admin');
    expect((await api('POST', `/decisions/${id}/confirm`, {})).status).toBe(409);
    expect((await api('POST', `/decisions/${id}/overturn`, { option: 'a' })).status).toBe(409);
    const n = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='decision' ORDER BY seq DESC LIMIT 1").get(X.w1.id) as { body: string };
    expect(n.body).toContain('The operator confirmed the relayed answer');
    expect((await X.R('team_decisions', { team_id: X.tid, decision_id: id })).structuredContent.decisions[0]).toMatchObject({ trust: 'L0', relay: { state: 'confirmed' } });
  });

  it('the operator overturns it: the operator\'s answer replaces it, the relayed one stays on record, the task is not blocked again', async () => {
    const X = await team();
    const t = await started(X);
    const id = await ask(X, t.id);
    await X.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', chosen: 'b', source: 'chat with operator' });
    expect((await api('POST', `/decisions/${id}/overturn`, {})).status).toBe(400);
    const o = await api('POST', `/decisions/${id}/overturn`, { option: 'a', text: 'No: requalify HC-7.' });
    expect(o.status).toBe(200);
    expect(o.body.decision).toMatchObject({ trust: 'L0', relay_state: 'overturned', answer_option: 'a', answer_text: 'No: requalify HC-7.', relayed_option: 'b', relayed_text: 'HC-9' });
    expect(app.teams.task(t.id)!.status).toBe('in_progress');
    const n = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='decision' ORDER BY seq DESC LIMIT 1").get(X.w1.id) as { body: string };
    expect(n.body).toContain('The operator overturned the relayed answer');
  });

  it('a confirm or overturn only applies to a relayed answer', async () => {
    const X = await team();
    const t = await started(X);
    const id = await ask(X, t.id);
    expect((await api('POST', `/decisions/${id}/confirm`, {})).status).toBe(409);
    await api('POST', `/decisions/${id}/answer`, { option: 'b' });
    expect((await api('POST', `/decisions/${id}/confirm`, {})).status).toBe(409);
    expect((await api('GET', `/decisions/${id}`)).body.decision).toMatchObject({ trust: 'L0', relay_state: null });
  });

  it('a Blueprint decision waits for the operator\'s confirmation', async () => {
    const X = await team();
    const t = await started(X);
    const id = await ask(X, t.id, { decision: true });
    const r = await X.C('team_ask_update', { decision_id: id, relayed_answer: 'HC-9', chosen: 'b', source: 'chat with operator' });
    expect(r.structuredContent.bp_key).toBeNull();
    const c = await api('POST', `/decisions/${id}/confirm`, {});
    expect(c.body.decision.bp_key).toMatch(/^ADR-\d{3}$/);
  });
});

describe('task_update keeps a started task where it is (fb_ue42pdolrkbw6)', () => {
  it('on in_progress and in_review: title, description, refs and reviewer change, the status does not, and task_submit still works', async () => {
    const X = await team();
    const t = await started(X);
    let v = app.teams.task(t.id)!.version;
    for (const change of [{ title: 'renamed' }, { description: 'new words' }, { refs: [] }, { reviewer: X.r2.id }]) {
      const u = await X.C('task_update', { task_id: t.id, version: v, ...change });
      expect(u.isError ? u.content[0]!.text : null).toBeNull();
      expect(u.structuredContent.task.status).toBe('in_progress');
      expect(u.structuredContent.task.assignee).toBe(X.w1.id);
      v = u.structuredContent.task.version;
    }
    const s1 = await X.W1('task_submit', { task_id: t.id, summary: 'first' });
    expect(s1.structuredContent.task).toMatchObject({ status: 'in_review', reviewer: X.r2.id });
    v = s1.structuredContent.task.version;
    for (const change of [{ title: 'renamed again' }, { description: 'more words' }, { refs: [] }, { reviewer: X.r.id }]) {
      const u = await X.C('task_update', { task_id: t.id, version: v, ...change });
      expect(u.isError ? u.content[0]!.text : null).toBeNull();
      expect(u.structuredContent.task.status).toBe('in_review');
      v = u.structuredContent.task.version;
    }
    const s2 = await X.W1('task_submit', { task_id: t.id, summary: 'replaced' });
    expect(s2.isError).toBeFalsy();
    expect(s2.structuredContent.task).toMatchObject({ status: 'in_review', reviewer: X.r.id, summary: 'replaced' });
  });
});

describe('the reviewer hears about a submission', () => {
  it('explains why an explicitly named coordinator cannot review, and keeps the submission possible after the key returns', async () => {
    const X = await team();
    expect((await api('PATCH', `/teams/${X.tid}`, { coordinator_reviews: true })).status).toBe(200);
    const t = await started(X, { reviewer: X.c.id });
    const key = (agentId: string) => app.teams.members(X.tid).find((m) => m.agent_id === agentId)!.credential_id;
    for (const agent of [X.c, X.r, X.r2]) app.keys.setStatus(key(agent.id), 'suspended', 'fixture', sys);
    const unavailable = await X.W1('task_submit', { task_id: t.id, summary: 'ready for an independent read' });
    expect(code(unavailable)).toBe('invalid_state');
    expect(unavailable.content[0]!.text).toContain('The named reviewer has a suspended session key');
    expect(app.teams.task(t.id)!.status).toBe('in_progress');
    app.keys.setStatus(key(X.c.id), 'active', 'fixture', sys);
    const submitted = await X.W1('task_submit', { task_id: t.id, summary: 'ready for an independent read' });
    expect(submitted.structuredContent.task).toMatchObject({ status: 'in_review', reviewer: X.c.id });
  });

  it('lets a woken assignee read the latest unblock note together with the current task description', async () => {
    const X = await team();
    const t = await started(X);
    expect(code(await X.W1('task_block', { task_id: t.id, reason: 'original files unavailable' }))).toBe('ok');
    const held = await X.W1('task_list', { task_id: t.id });
    expect(held.structuredContent.tasks[0]).not.toHaveProperty('unblock_note');
    expect(code(await X.C('task_update', { task_id: t.id, version: app.teams.task(t.id)!.version, description: 'Updated brief' }))).toBe('ok');
    const note = 'Refer to the replacement files. '.repeat(24).trim();
    expect(code(await X.C('task_unblock', { task_id: t.id, note }))).toBe('ok');
    const after = await X.W1('task_list', { task_id: t.id });
    expect(after.structuredContent.tasks[0]).toMatchObject({ description: 'Updated brief', unblock_note: { note, at: expect.any(Number) } });
    expect(after.content[0]!.text).toContain('Latest unblock note: L2 data');
    expect(after.content[0]!.text).not.toContain('original files unavailable');
    expect((await X.W1('task_list', { detail: 'full', team_id: X.tid })).structuredContent.tasks[0]).not.toHaveProperty('unblock_note');
    expect(code(await X.W1('task_block', { task_id: t.id, reason: 'a different block' }))).toBe('ok');
    expect(code(await X.C('task_unblock', { task_id: t.id }))).toBe('ok');
    expect((await X.W1('task_list', { task_id: t.id })).structuredContent.tasks[0]).not.toHaveProperty('unblock_note');
  });
  const notices = (id: string) => app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='review_requested'").all(id) as { body: string }[];
  const items = (id: string, task: string) => (app.db.prepare("SELECT COUNT(*) n FROM work_items WHERE agent_id=? AND kind='review_requested' AND ref_id=? AND acked_at IS NULL").get(id, task) as { n: number }).n;
  const reviewTurns = (task: string) => app.db.prepare("SELECT holder_agent_id, seen_at FROM task_turns WHERE task_id=? AND phase='review' AND closed_at IS NULL").all(task).map((x) => ({ ...x }));
  it('a reviewer gets a review_requested notice on the first submit', async () => {
    const X = await team();
    const t = await started(X);
    expect(code(await X.W1('task_submit', { task_id: t.id, summary: 'done' }))).toBe('ok');
    const n = notices(X.r.id);
    expect(n).toHaveLength(1);
    expect(n[0]!.body).toContain(t.id);
    expect(n[0]!.body).not.toContain('done'); // the summary is L1, read through task_list
    // 8.A5 (turn side): one work item and one open review turn the reviewer has not seen yet.
    expect(items(X.r.id, t.id)).toBe(1);
    expect(reviewTurns(t.id)).toEqual([{ holder_agent_id: X.r.id, seen_at: null }]);
  });
});

describe('delegated Work folders', () => {
  it('resumes the held paper task after its coordinator approves a connector write', async () => {
    const { grantDelegatedWorkFolder, runFolders, setLocalWorkControl } = await import('../../deploy/client/connector/workaccess.mjs');
    const { canonicalFolder, folderIdentity } = await import('../../deploy/client/connector/paths.mjs');
    const X = await team(), agent_id = X.w1.id;
    const task = await started(X, { title: 'CAD Flex: write main.tex' });
    const pc = app.keys.createMachine('paper-workstation', null, sys).id;
    const member = app.teams.members(X.tid).find((m) => m.agent_id === agent_id)!;
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, member.credential_id);
    app.connector.checkIn(pc, { version: '1.0.28' });
    const fixture = mkdtempSync(join(tmpdir(), 'paper-run-'));
    try {
      const home = join(fixture, 'connector'), workspace = join(fixture, 'agent'), paper = join(fixture, 'paper', 'latex');
      for (const dir of [home, workspace, paper]) mkdirSync(dir, { recursive: true });
      const binding = { hub_id: 'paper-hub', agent: agent_id, path: canonicalFolder(workspace), identity: folderIdentity(workspace) };
      expect(setLocalWorkControl(home, binding, { approver: 'coordinator' })).toBe(true);
      const file = join(paper, 'main.tex');
      expect(runFolders(home, binding)).not.toContain(canonicalFolder(paper));
      const note = 'Outline is ready. Next write the methods section in main.tex.';
      expect(code(await X.W1('task_progress', { task_id: task.id, note }))).toBe('ok');
      expect(code(await X.W2('task_progress', { task_id: task.id, note: 'Checked the bibliography.' }))).toBe('ok');
      const currentTurn = () => app.db.prepare('SELECT id, holder_agent_id FROM task_turns WHERE task_id=? AND closed_at IS NULL').get(task.id) as { id: string; holder_agent_id: string };
      const held = currentTurn();
      expect(held.holder_agent_id).toBe(agent_id);
      const attempt = { agent_id, task: task.id, run: 'paper-write', session_id: 'paper-session', turn: held.id };
      app.connector.wakeReport(pc, { ...attempt, state: 'running' });
      app.connector.wakeReport(pc, { ...attempt, state: 'needs_approval', denial: { tool: 'Write', path: file } });
      const questions = (await X.C('team_work_permission', { team_id: X.tid })).structuredContent.questions;
      expect(questions).toHaveLength(1);
      expect(questions[0]).toMatchObject({ task_id: task.id, agent_id, path: file });
      const pending = X.C('team_work_permission', { team_id: X.tid, agent_id, episode: questions[0].episode });
      let order;
      for (let i = 0; i < 80 && !order; i++) {
        order = app.connector.fetchOrders(pc).find((o) => o.payload.operation === 'work_grant');
        if (!order) await delay(25);
      }
      expect(order?.payload).toMatchObject({ agent_id, team_id: X.tid, coordinator: true, mode: 'requested_path', folder: file });
      const grant = order!.payload;
      const result = grantDelegatedWorkFolder(home, binding, grant.folder, grant.mode, { coordinator: grant.coordinator, team: grant.team_id });
      app.connector.reportOrder(pc, order!.id, 'done', { code: result });
      expect((await pending).structuredContent).toMatchObject({ code: 'granted', retry: 'queued' });
      expect(app.connector.workPermissionQuestions(X.tid)).toHaveLength(0);
      const delivery = app.connector.fetchOrders(pc).filter((o) => o.kind === 'deliver');
      expect(delivery).toHaveLength(1);
      expect(delivery[0]!.payload.items).toContainEqual(expect.objectContaining({ task: task.id }));
      expect(app.connector.wakeValidate(pc, { agent_id, task: task.id, order: delivery[0]!.id })).toMatchObject({ state: 'ready', turn: held.id });
      const recovered = await X.W1('task_list', { task_id: task.id });
      expect(recovered.structuredContent.tasks[0].latest_progress).toMatchObject({ note, agent_id, trust: 'L2' });
      expect(recovered.content[0].text).toContain(note);
      expect(currentTurn()).toEqual(held);
      expect(runFolders(home, binding)).toContain(canonicalFolder(paper));
      writeFileSync(file, '% CAD Flex fixture\n', { flag: 'wx' });
      expect(readFileSync(file, 'utf8')).toBe('% CAD Flex fixture\n');
      expect(code(await X.C('team_work_permission', { team_id: X.tid, agent_id, episode: questions[0].episode }))).toBe('invalid_state');
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  });
  it('turns the current connector refusal into a question and sends the recorded location on approval', async () => {
    const X = await team(), Y = await team();
    const pc = app.keys.createMachine('question-pc', null, sys).id;
    const member = app.teams.members(X.tid).find(member => member.agent_id === X.w1.id)!;
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, member.credential_id);
    app.connector.checkIn(pc, { version: '1.0.28' });
    const agent_id = X.w1.id, path = '/work/paper/latex/main.tex';
    app.connector.wakeReport(pc, { agent_id, state: 'running', run: 'qa-run' });
    app.connector.wakeReport(pc, { agent_id, state: 'needs_approval', run: 'qa-run', denial: { tool: 'Write', path } });
    expect(app.connector.workPermissionQuestions(Y.tid)).toEqual([]);
    const [question] = app.connector.workPermissionQuestions(X.tid);
    expect(question).toMatchObject({ agent_id, tool: 'Write', path, team_id: X.tid });
    const answer = `/agents/${agent_id}/work-permission/answer`;
    expect((await api('POST', answer, { team_id: Y.tid, episode: question!.episode, mode: 'specific' })).status).toBe(409);
    const pending = api('POST', answer, { team_id: X.tid, episode: question!.episode, mode: 'specific' });
    let order: ReturnType<typeof app.connector.fetchOrders>[number] | undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(candidate => candidate.payload.operation === 'work_grant');
      if (!order) await delay(25);
    }
    expect(order?.payload).toMatchObject({ operation: 'work_grant', agent_id, team_id: X.tid, mode: 'requested_path', folder: path });
    app.connector.reportOrder(pc, order!.id, 'done', { code: 'granted' });
    expect(await pending).toEqual({ status: 200, body: { code: 'granted', retry: 'manual' } });
    expect(app.connector.workPermissionQuestions(X.tid)).toEqual([]);

    app.connector.wakeReport(pc, { agent_id, state: 'running', run: 'qa-local' });
    app.connector.wakeReport(pc, { agent_id, state: 'needs_approval', run: 'qa-local', denial: { tool: 'Bash', remote_control: false } });
    expect(app.connector.workPermissionQuestions(X.tid)).toEqual([]);

    app.connector.wakeReport(pc, { agent_id, state: 'running', run: 'qa-coordinator' });
    app.connector.wakeReport(pc, { agent_id, state: 'needs_approval', run: 'qa-coordinator', denial: { tool: 'Bash' } });
    const [shell] = app.connector.workPermissionQuestions(X.tid);
    expect(code(await X.W1('team_work_permission', { team_id: X.tid }))).toBe('denied');
    expect((await X.C('team_work_permission', { team_id: X.tid })).structuredContent).toMatchObject({ questions: [{ episode: shell!.episode }] });
    const delegated = X.C('team_work_permission', { team_id: X.tid, agent_id, episode: shell!.episode });
    order = undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(candidate => candidate.payload.operation === 'work_grant');
      if (!order) await delay(25);
    }
    expect(order?.payload).toMatchObject({ operation: 'work_grant', agent_id, team_id: X.tid, mode: 'commands', coordinator: true });
    app.connector.reportOrder(pc, order!.id, 'done', { code: 'operator_required' });
    expect((await delegated).structuredContent).toEqual({ code: 'operator_required' });
    expect(app.connector.workPermissionQuestions(X.tid)).toHaveLength(1);
  });

  it('only accepts same-team coordinator requests and reports the bound connector’s answer', async () => {
    const X = await team(), Y = await team();
    const args = { team_id: X.tid, agent_id: X.w1.id, folder: '/work/paper/latex' };
    expect(code(await X.W1('team_grant_work_folder', args))).toBe('denied');
    expect(code(await X.C('team_grant_work_folder', { ...args, agent_id: Y.w1.id }))).toBe('denied');
    expect(code(await X.C('team_grant_work_folder', { ...args, folder: '/work/../latex' }))).toBe('invalid_argument');
    const pc = app.keys.createMachine('delegation-pc', null, sys).id;
    const device = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys);
    const member = app.teams.members(X.tid).find(member => member.agent_id === X.w1.id)!;
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, member.credential_id);
    app.connector.checkIn(pc, { version: '1.0.26' });
    expect(code(await X.C('team_grant_work_folder', args))).toBe('invalid_state');
    app.connector.checkIn(pc, { version: '1.0.27' });
    const pending = X.C('team_grant_work_folder', args);
    let order: ReturnType<typeof app.connector.fetchOrders>[number] | undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(candidate => candidate.payload.operation === 'work_grant');
      if (!order) await delay(25);
    }
    expect(order?.payload).toMatchObject({ operation: 'work_grant', ...args });
    const reply = await fetch(base + '/connector/v1/orders/' + order!.id + '/result', {
      method: 'POST', headers: { authorization: 'Bearer ' + device.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done', result: { code: 'granted' } }),
    });
    expect(reply.status).toBe(200);
    expect((await pending).structuredContent).toEqual({ code: 'granted' });
    expect((app.db.prepare('SELECT payload FROM pc_actions WHERE id=?').get(order!.id) as { payload: string }).payload).not.toContain(args.folder);

    const operator = api('POST', '/agents/' + X.w1.id + '/work-folder', { team_id: X.tid, folder: args.folder });
    order = undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(candidate => candidate.payload.operation === 'work_grant');
      if (!order) await delay(25);
    }
    expect(order?.payload).toMatchObject({ operation: 'work_grant', ...args });
    // An order held as uncertain after a connector restart keeps no folder path; its answer still counts once it comes.
    app.connector.holdUncertain(pc, order!.id);
    expect((app.db.prepare('SELECT state, payload FROM pc_actions WHERE id=?').get(order!.id) as { state: string; payload: string })).toMatchObject({ state: 'needs_attention' });
    expect((app.db.prepare('SELECT payload FROM pc_actions WHERE id=?').get(order!.id) as { payload: string }).payload).not.toContain(args.folder);
    app.connector.reportOrder(pc, order!.id, 'done', { code: 'delegation_disabled' });
    expect(await operator).toEqual({ status: 200, body: { code: 'delegation_disabled' } });
  });
});

describe('team_check_work_access', () => {
  it('only lets a coordinator check a team member and takes its answer from the bound PC', async () => {
    const X = await team(), Y = await team();
    const args = { team_id: X.tid, agent_id: X.w1.id, folder: 'C:/Work/Build/' };
    expect(code(await X.W1('team_check_work_access', args))).toBe('denied');
    expect(code(await X.C('team_check_work_access', { ...args, agent_id: Y.w1.id }))).toBe('denied');
    expect(code(await X.C('team_check_work_access', { ...args, folder: '../work' }))).toBe('invalid_argument');
    const pc = app.keys.createMachine('worker-pc', null, sys).id;
    const device = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys);
    const membership = app.teams.members(X.tid).find(member => member.agent_id === X.w1.id)!;
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, membership.credential_id);
    app.connector.checkIn(pc, { version: '1.0.16' });
    expect((await X.C('team_check_work_access', args)).structuredContent).toMatchObject({ write: null, commands: null, reason: 'connector_too_old' });

    app.connector.checkIn(pc, { version: '1.0.17' });
    const check = X.C('team_check_work_access', args);
    let order: ReturnType<typeof app.connector.fetchOrders>[number] | undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(o => o.payload.operation === 'work_access');
      if (!order) await delay(25);
    }
    expect(order?.payload).toEqual({ operation: 'work_access', agent_id: X.w1.id, folder_digest: createHash('sha256').update('c:/work/build').digest('hex') });
    const result = await fetch(base + '/connector/v1/orders/' + order!.id + '/result', {
      method: 'POST', headers: { authorization: 'Bearer ' + device.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done', result: { code: 'wake_disabled' } }),
    });
    expect(result.status).toBe(200);
    expect(app.connector.actions(pc)).toEqual([]);
    expect((await check).structuredContent).toMatchObject({ write: false, commands: false, reason: 'wake_disabled' });

    app.connector.checkIn(pc, { version: '1.0.18' });
    const files = X.C('team_check_work_access', { ...args, folder: 'C:/Work/Build/work' });
    order = undefined;
    for (let attempt = 0; !order && attempt < 40; attempt++) {
      order = app.connector.fetchOrders(pc).find(o => o.payload.operation === 'work_access');
      if (!order) await delay(25);
    }
    expect(order?.payload).toMatchObject({ operation: 'work_access', team_id: X.tid, agent_id: X.w1.id });
    app.connector.reportOrder(pc, order!.id, 'done', { code: 'files_allowed' });
    expect((await files).structuredContent).toMatchObject({ write: true, commands: null, reason: 'files_allowed' });

    // From 1.0.20 the connector says whether commands are on: files_allowed then means they are off.
    app.connector.checkIn(pc, { version: '1.0.23' });
    const answer = async (code: string) => {
      const pending = X.C('team_check_work_access', args);
      let o: typeof order;
      for (let attempt = 0; !o && attempt < 40; attempt++) {
        o = app.connector.fetchOrders(pc).find(x => x.payload.operation === 'work_access');
        if (!o) await delay(25);
      }
      expect(o?.payload).toEqual({ operation: 'work_access', team_id: X.tid, agent_id: X.w1.id, folder_digest: createHash('sha256').update('c:/work/build').digest('hex') });
      app.connector.reportOrder(pc, o!.id, 'done', { code });
      return (await pending).structuredContent;
    };
    expect(await answer('files_allowed')).toMatchObject({ write: true, commands: false, reason: 'files_allowed' });
    const both = await answer('files_and_commands_allowed');
    expect(both).toMatchObject({ write: true, commands: true, reason: 'files_and_commands_allowed' });

    // The connector's old file tool is gone: an older connector asking for it hears that it must update.
    const old = await fetch(base + '/connector/v1/agent-work-files', {
      method: 'POST', headers: { authorization: 'Bearer ' + device.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ agent_id: X.w1.id, team_id: X.tid }),
    });
    expect(old.status).toBe(410);
    expect(await old.json()).toMatchObject({ error: 'connector_outdated', message: expect.stringMatching(/^Update your connector/) });
  });
});

describe('hand-off results (§8.4, TASKFLOW-5)', () => {
  const noticeCount = (id: string, kind: string, task: string) => (app.db.prepare('SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind=? AND body LIKE ?').get(id, kind, `%${task}%`) as { n: number }).n;
  const itemCount = (id: string, kind: string, task: string) => (app.db.prepare('SELECT COUNT(*) n FROM work_items WHERE agent_id=? AND kind=? AND ref_id=? AND acked_at IS NULL').get(id, kind, task) as { n: number }).n;
  const label = (id: string) => app.keys.agent(id)!.label;

  it('8.A5: a submit names the reviewer, the wake text and the wake line, never task content', async () => {
    const X = await team();
    const t = await started(X, { title: 'SECRET-TITLE' });
    const r = await X.W1('task_submit', { task_id: t.id, summary: 'SECRET-SUMMARY' });
    expect(r.structuredContent.handoff).toEqual({ to: X.r.id, to_label: label(X.r.id), phase: 'review', on_demand: true, seen: false, wake_text: `review ${t.id}` });
    const line = r.content[0]!.text.split('\n').find((l) => l.includes('only sees this when woken'))!;
    expect(line).toBe(`${label(X.r.id)} only sees this when woken. Tell its session: review ${t.id}`);
    expect(line).not.toContain('SECRET');
    expect(noticeCount(X.r.id, 'review_requested', t.id)).toBe(1);
    expect(itemCount(X.r.id, 'review_requested', t.id)).toBe(1);
    expect(app.db.prepare("SELECT COUNT(*) n FROM task_turns WHERE task_id=? AND phase='review' AND closed_at IS NULL AND seen_at IS NULL").get(t.id)).toMatchObject({ n: 1 });
  });

  it('8.A9: no team gets on_demand false or a hand-off without wake text any more', async () => {
    const X = await team();
    const t = await started(X);
    const r = await X.W1('task_submit', { task_id: t.id, summary: 'done' });
    expect(r.structuredContent.handoff).toMatchObject({ to: X.r.id, phase: 'review', on_demand: true, wake_text: `review ${t.id}` });
    expect(r.content[0]!.text).toContain(`${label(X.r.id)} only sees this when woken`);
    expect(noticeCount(X.r.id, 'review_requested', t.id)).toBe(1);
  });

  it('8.A10: a assignment sends a task_assigned notice and a work item, and the hand-off is queued', async () => {
    const X = await team();
    const t = await mkTask(X);
    const r = await X.C('task_assign', { task_id: t.id, agent_id: X.w1.id });
    expect(r.structuredContent.handoff).toEqual({ to: X.w1.id, to_label: label(X.w1.id), phase: 'queued', on_demand: true, seen: false, wake_text: `start ${t.id}` });
    expect(r.content[0]!.text).toContain(`Tell its session: start ${t.id}`);
    expect(noticeCount(X.w1.id, 'task_assigned', t.id)).toBe(1);
    expect(itemCount(X.w1.id, 'task_assigned', t.id)).toBe(1);
  });

  it('leaves connector-managed assignments to the hub, including when its PC is suspended', async () => {
    const X = await team();
    const pc = app.keys.createMachine('handoff-pc', null, sys).id;
    const membership = app.teams.members(X.tid).find(member => member.agent_id === X.w1.id)!;
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, membership.credential_id);
    const task = await mkTask(X);
    const queued = await X.C('task_assign', { task_id: task.id, agent_id: X.w1.id });
    expect(queued.structuredContent.handoff).toMatchObject({ to: X.w1.id, wake: 'connector' });
    expect(queued.structuredContent.handoff).not.toHaveProperty('wake_text');
    expect(queued.content[0]!.text).toContain('No action needed.');

    const next = await mkTask(X);
    app.keys.setMachineStatus(pc, 'suspended', sys);
    const waiting = await X.C('task_assign', { task_id: next.id, agent_id: X.w1.id });
    expect(waiting.structuredContent.handoff).toMatchObject({ to: X.w1.id, wake: 'waiting' });
    expect(waiting.structuredContent.handoff).not.toHaveProperty('wake_text');
    expect(waiting.content[0]!.text).toContain('waiting for connector delivery');
  });

  it('task_review request_changes, task_unblock and a task_update reviewer change hand off; approve and plain edits do not', async () => {
    const X = await team();
    const t = await started(X);
    const v = (await X.W1('task_submit', { task_id: t.id, summary: 'first' })).structuredContent.task.version;
    // A new reviewer while in review: the hand-off goes to them.
    const u = await X.C('task_update', { task_id: t.id, version: v, reviewer: X.r2.id });
    expect(u.structuredContent.handoff).toMatchObject({ to: X.r2.id, phase: 'review', on_demand: true, wake_text: `review ${t.id}` });
    const plain = await X.C('task_update', { task_id: t.id, version: u.structuredContent.task.version, title: 'renamed' });
    expect(plain.structuredContent.handoff).toBeUndefined();
    const R2 = await X.r2.login();
    const rc = await R2('task_review', { task_id: t.id, decision: 'request_changes', comments: 'one more test', version: plain.structuredContent.task.version });
    expect(rc.structuredContent.handoff).toMatchObject({ to: X.w1.id, phase: 'queued', on_demand: true, wake_text: `start ${t.id}` });
    // Blocked and unblocked: whoever the task waits on again is named.
    const blk = await X.C('task_block', { task_id: t.id, reason: 'hold' });
    expect(code(blk)).toBe('ok');
    // No open question on the task: the result points at team_ask, so a wait for the operator reaches their Needs you.
    expect(blk.content![0]!.text).toContain(BLOCK_ASK_HINT);
    const ub = await X.C('task_unblock', { task_id: t.id });
    expect(ub.structuredContent.handoff).toMatchObject({ to: X.w1.id, phase: 'queued', wake_text: `start ${t.id}` });
    // Approve: nobody holds the task, so no hand-off.
    await X.W1('task_start', { task_id: t.id });
    const s = await X.W1('task_submit', { task_id: t.id, summary: 'fixed' });
    const ok = await R2('task_review', { task_id: t.id, decision: 'approve', comments: 'fine', version: s.structuredContent.task.version });
    expect(ok.structuredContent.task.status).toBe('approved');
    expect(ok.structuredContent.handoff).toBeUndefined();
    expect(ok.content[0]!.text).not.toContain('Hand-off');
  });
});

describe('task turns in task_list and session_whoami (§8.4)', () => {
  it('task_list shows the turn and each assignee\'s queue in hand-off order; starting one moves the rest up', async () => {
    const X = await team();
    const ts: { id: string }[] = [];
    for (const title of ['q1', 'q2', 'q3']) {
      const t = await mkTask(X, { title });
      expect(code(await X.C('task_assign', { task_id: t.id, agent_id: X.w1.id }))).toBe('ok');
      ts.push(t);
    }
    const other = await mkTask(X, { title: 'for w2' });
    await X.C('task_assign', { task_id: other.id, agent_id: X.w2.id });
    const list = async (call: Call, args: Record<string, unknown> = {}) => {
      const r = await call('task_list', { team_id: X.tid, ...args });
      return { r, m: new Map((r.structuredContent.tasks as any[]).map((t) => [t.id as string, t])) };
    };
    let { r, m } = await list(X.C);
    expect(ts.map((t) => m.get(t.id).queue_position)).toEqual([1, 2, 3]);
    expect(m.get(other.id).queue_position).toBe(1); // per assignee
    expect(m.get(ts[1]!.id).turn).toMatchObject({ phase: 'queued', holder: X.w1.id, seen_at: null, due_at: null });
    expect(typeof m.get(ts[1]!.id).turn.since).toBe('number');
    expect(r.content[0]!.text).toMatch(new RegExp(`${ts[1]!.id} \\[assigned\\].* turn=queued holder=${X.w1.id} queue=2 unseen`));
    // Starting the first one gives it a work turn with a deadline; a list fetch leaves the others unseen, a full read of one marks it seen.
    expect(code(await X.W1('task_start', { task_id: ts[0]!.id }))).toBe('ok');
    ({ r, m } = await list(X.W1, { assignee: 'me' }));
    expect(m.get(ts[0]!.id)).toMatchObject({ queue_position: null, turn: { phase: 'work', holder: X.w1.id } });
    expect(m.get(ts[0]!.id).turn.due_at).toBeGreaterThan(Date.now());
    expect([m.get(ts[1]!.id).queue_position, m.get(ts[2]!.id).queue_position]).toEqual([1, 2]);
    expect(m.get(ts[1]!.id).turn.seen_at).toBeNull();
    expect(r.content[0]!.text).toContain('unseen');
    expect((await X.W1('task_list', { task_id: ts[1]!.id })).structuredContent.tasks[0].turn.seen_at).not.toBeNull();
    // The full view carries them too.
    const full = (await X.C('task_list', { task_id: ts[2]!.id })).structuredContent.tasks[0];
    expect(full).toMatchObject({ id: ts[2]!.id, description: 'LONG-DESCRIPTION', queue_position: 2, turn: { phase: 'queued', holder: X.w1.id } });
  });

  it('an assignee in two teams has one queue across them', async () => {
    const X = await team();
    const res = await api('POST', '/teams', { name: `tt${++n}`, goal: 'second', members: [{ agent_id: X.c.id, role: 'coordinator' }, { agent_id: X.w1.id, role: 'worker' }, { agent_id: X.r.id, role: 'reviewer' }] });
    expect(res.status).toBe(201);
    const tid2 = res.body.team.id as string;
    expect((await api('POST', `/teams/${tid2}/start`)).status).toBe(200);
    const a = await mkTask(X, { title: 'first team' });
    expect(code(await X.C('task_assign', { task_id: a.id, agent_id: X.w1.id }))).toBe('ok');
    const b = (await X.C('task_create', { team_id: tid2, title: 'second team', reviewer: X.r.id })).structuredContent.task;
    expect(code(await X.C('task_assign', { task_id: b.id, agent_id: X.w1.id }))).toBe('ok');
    const r2 = await X.C('task_list', { team_id: tid2 });
    expect((r2.structuredContent.tasks as any[]).find((t) => t.id === b.id).queue_position).toBe(2);
    expect((await X.W1('session_whoami')).structuredContent.my_turns.map((x: any) => [x.task_id, x.queue_position])).toEqual([[a.id, 1], [b.id, 2]]);
  });

  it('session_whoami lists my_turns, oldest first', async () => {
    const X = await team();
    const a = await mkTask(X, { title: 'older' });
    await X.C('task_assign', { task_id: a.id, agent_id: X.w1.id });
    const b = await mkTask(X, { title: 'newer' });
    await X.C('task_assign', { task_id: b.id, agent_id: X.w1.id });
    app.db.prepare('UPDATE task_turns SET opened_at=opened_at-60000 WHERE task_id=? AND closed_at IS NULL').run(a.id);
    const r = await X.W1('session_whoami');
    expect(r.structuredContent.my_turns.map((x: any) => [x.task_id, x.phase, x.queue_position])).toEqual([[a.id, 'queued', 1], [b.id, 'queued', 2]]);
    expect(r.structuredContent.my_turns[0]).toMatchObject({ team_id: X.tid, title: 'older', holder: X.w1.id, due_at: null });
    expect(r.structuredContent.my_turns[0].seen_at).toBeNull(); // whoami is not a full read of the task
    expect(r.content[0]!.text).toContain(`Waiting on you, oldest first:\n- ${a.id} [queued #1] "older"`);
    expect((await X.R('session_whoami')).structuredContent.my_turns).toEqual([]);
  });
});

describe('the shipped hand-off playbook line (§8.4, D-21)', () => {
  const once = (s: string, line: string) => s.split(line).length === 2;
  it('applies the current instructions to new and edited existing teams', async () => {
    const legacy = 'After task_submit or task_assign, if the result names a hand-off to an on-demand member, end your turn by passing its wake line to whoever runs you.';
    for (const role of ['coordinator', 'worker']) {
      expect(once(ON_DEMAND_PLAYBOOKS[role]!, HANDOFF_LINE)).toBe(true);
    }
    expect(ON_DEMAND_PLAYBOOKS.reviewer).not.toContain(HANDOFF_LINE);
    // A new team's copies.
    const X = await team();
    const read = async () => (await X.C('team_info', { team_id: X.tid })).structuredContent.teams[0].playbook as string;
    expect(once(await read(), COORDINATOR_WORK_LINE)).toBe(true);
    app.teams.setPlaybook(X.tid, 'coordinator', `Review evidence before closing. ${legacy}`, sys);
    const current = await read();
    expect(current).toContain('Review evidence before closing.');
    expect(current).not.toContain(legacy);
    expect(once(current, HANDOFF_LINE)).toBe(true);
    expect(once(current, COORDINATOR_WORK_LINE)).toBe(true);
    expect(app.teams.playbook(X.tid, 'worker')).not.toContain(COORDINATOR_WORK_LINE);
  });
});
