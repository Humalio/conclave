/**
 * A question for the operator closes with its task (docs/decisions.md, "When the task ends"). Before this, Needs you kept
 * three questions whose tasks were already finished, until the coordinator closed them by hand. Now:
 *  - a task that is done, cancelled or discarded withdraws its open questions, with a reason, and tells each asker once;
 *  - upkeep does the same for questions left open before; questions with no task are never touched;
 *  - a coordinator may withdraw a teammate's stale question with a reason, audited, and the asker is told.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Who } from '../src/teams/teams.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', admin = { kind: 'admin' as const, id: '' }, n = 0;
type A = { id: string; cred: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(`${label} ${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  return { id: a.id, cred: k.credential.id };
};
const who = (a: A): Who => ({ agentId: a.id, credId: a.cred, tokenHash: `th_${a.id}`, rules: app.keys.rulesFor(a.cred), cap: [] });
type T = { id: string; coord: A; worker: A; other: A; reviewer: A };
function team(): T {
  const coord = mk('coord'), worker = mk('worker'), other = mk('other'), reviewer = mk('reviewer');
  const t = app.teams.create({ name: `Questions ${++n}`, goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: worker.id, role: 'worker' }, { agent_id: other.id, role: 'worker' }, { agent_id: reviewer.id, role: 'reviewer' }] }, sys);
  app.teams.start(t.id, sys);
  return { id: t.id, coord, worker, other, reviewer };
}
/** A live task assigned to the team's worker, reviewed by its reviewer. */
function task(t: T): string {
  const id = app.teams.create_task(who(t.coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: t.id, title: `Task ${++n}`, description: 'd', reviewer: t.reviewer.id }).id;
  app.teams.assign(who(t.coord), { task_id: id, agent_id: t.worker.id });
  return id;
}
/** The worker asks about its task (which blocks it), and the coordinator lifts the block: the question stays open, as seen in practice. */
function staleQuestion(t: T, taskId: string): string {
  const q = app.decisions.ask(who(t.worker), { team_id: t.id, task_id: taskId, question: `Which way for ${taskId}?` }).id;
  app.teams.unblock(who(t.coord), { task_id: taskId });
  return q;
}
const q = (id: string) => app.db.prepare('SELECT status, answer_text, blocks_task FROM decisions WHERE id=?').get(id) as { status: string; answer_text: string | null; blocks_task: number };
const notices = (agentId: string, id: string) => (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='decision' AND body LIKE ?").all(agentId, `%${id}%`) as { body: string }[]).map((r) => r.body);
const needsYou = async () => {
  const r = await fetch(`${base}/api/needs-you?limit=200`, { headers: { cookie } });
  return ((await r.json()) as { items: { id: string }[] }).items.map((i) => i.id);
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahqclose-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  admin = { kind: 'admin', id: (app.db.prepare("SELECT id FROM admin_users WHERE username='admin'").get() as { id: string }).id };
});
afterAll(async () => { await app?.close(); });

describe('a question closes with its task', () => {
  it('when the task is finished: withdrawn with a reason, its asker told once, gone from Needs you', async () => {
    const t = team(), k = task(t), id = staleQuestion(t, k);
    expect(await needsYou()).toContain(`question:${id}`);
    app.teams.start_task(who(t.worker), k);
    app.teams.submit(who(t.worker), { task_id: k, summary: 'Done.' });
    app.teams.review(who(t.reviewer), { task_id: k, decision: 'approve', comments: 'Fine.', version: app.teams.task(k)!.version });
    if (app.teams.task(k)!.status === 'approved') app.teams.complete(who(t.coord), { task_id: k });
    expect(app.teams.task(k)!.status).toBe('done');
    expect(q(id)).toEqual({ status: 'withdrawn', answer_text: 'Closed: its task was finished.', blocks_task: 0 });
    expect(notices(t.worker.id, id).filter((b) => b.includes('closed by the hub'))).toHaveLength(1);
    expect(app.db.prepare("SELECT 1 FROM audit_events WHERE action='decision.withdraw' AND target_id=? AND actor_kind='system'").get(id)).toBeTruthy();
    expect(await needsYou()).not.toContain(`question:${id}`);
  });

  it('when the task is cancelled, in the same step', () => {
    const t = team(), k = task(t), id = staleQuestion(t, k);
    app.teams.adminCancel(t.id, k, 'Not needed', admin);
    expect(q(id)).toMatchObject({ status: 'withdrawn', answer_text: 'Closed: its task was cancelled.' });
  });

  it('a blocking question closes too when the operator cancels its blocked task', () => {
    const t = team(), k = task(t);
    const id = app.decisions.ask(who(t.worker), { team_id: t.id, task_id: k, question: 'Still blocked?' }).id;
    expect(app.teams.task(k)!.status).toBe('blocked');
    app.teams.stopTask(who(t.coord), { task_id: k, reason: 'Dropped' }, 'cancelled');
    expect(app.teams.task(k)!.status).toBe('cancelled');
    expect(q(id)).toMatchObject({ status: 'withdrawn', blocks_task: 0 });
  });

  it('leaves questions with no task, and questions of other tasks, alone', () => {
    const t = team(), k = task(t), other = task(t);
    const free = app.decisions.ask(who(t.worker), { team_id: t.id, question: 'A general question?' }).id;
    const elsewhere = staleQuestion(t, other);
    staleQuestion(t, k);
    app.teams.adminCancel(t.id, k, null, admin);
    app.decisions.settleEnded();
    expect(q(free).status).toBe('open');
    expect(q(elsewhere).status).toBe('open');
  });
});

describe('upkeep closes questions already left open', () => {
  it('withdraws open questions whose task ended before, once, and nothing else', () => {
    const t = team(), k = task(t), id = staleQuestion(t, k), free = app.decisions.ask(who(t.other), { team_id: t.id, question: 'Unrelated?' }).id;
    // As on live: the task ended before questions closed with their task.
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(k);
    expect(app.decisions.settleEnded()).toBe(1);
    expect(q(id)).toMatchObject({ status: 'withdrawn', answer_text: 'Closed: its task was finished.' });
    expect(q(free).status).toBe('open');
    expect(app.decisions.settleEnded()).toBe(0);
    expect(notices(t.worker.id, id).filter((b) => b.includes('closed by the hub'))).toHaveLength(1);
  });
});

describe('a coordinator withdraws a teammate\'s stale question', () => {
  it('with a reason, audited, and the asker is told', async () => {
    const t = team(), id = app.decisions.ask(who(t.worker), { team_id: t.id, question: 'Is this still needed?' }).id;
    expect(() => app.decisions.update(who(t.coord), { decision_id: id, withdraw: true })).toThrow(/reason is required/);
    const d = app.decisions.update(who(t.coord), { decision_id: id, withdraw: true, reason: 'Task FOO already settled it.' });
    expect(d).toMatchObject({ status: 'withdrawn', answer_text: 'Task FOO already settled it.' });
    const audit = app.db.prepare("SELECT actor_id, details FROM audit_events WHERE action='decision.withdraw' AND target_id=?").get(id) as { actor_id: string; details: string };
    expect(audit.actor_id).toBe(t.coord.id);
    expect(JSON.parse(audit.details)).toMatchObject({ by: 'coordinator', asker: t.worker.id, reason: 'Task FOO already settled it.' });
    expect(notices(t.worker.id, id).some((b) => b.includes('withdrew your question'))).toBe(true);
    expect(await needsYou()).not.toContain(`question:${id}`);
  });

  it('is refused to a teammate who is not a coordinator, to another team\'s coordinator, and once the question is closed', () => {
    const t = team(), t2 = team(), id = app.decisions.ask(who(t.worker), { team_id: t.id, question: 'Mine?' }).id;
    expect(() => app.decisions.update(who(t.other), { decision_id: id, withdraw: true, reason: 'x' })).toThrow(/Only the agent who asked, or a coordinator/);
    expect(() => app.decisions.update(who(t2.coord), { decision_id: id, withdraw: true, reason: 'x' })).toThrow(/Only the agent who asked, or a coordinator/);
    expect(() => app.decisions.update(who(t.coord), { decision_id: id, context: 'more' })).toThrow();
    app.decisions.update(who(t.worker), { decision_id: id, withdraw: true });
    expect(q(id)).toMatchObject({ status: 'withdrawn', answer_text: null });
    expect(() => app.decisions.update(who(t.coord), { decision_id: id, withdraw: true, reason: 'x' })).toThrow(/withdrawn/);
  });
});
