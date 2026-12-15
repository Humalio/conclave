/**
 * One delivery model (migration 0153, docs/specification.md "Task turns and deadlines"): every team is woken, nothing
 * returns to open by itself, started work past its check-in time is flagged and stays with its holder, and the operator
 * sees what has not reached its agent in Needs you, with Reassign. Delivered (delivered_at, reported by the connector) is
 * kept apart from seen (seen_at, the holder read the task in full).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { takesMovedByDefault } from '../src/teams/teams.js';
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
/** A running team: coordinator, two workers and a reviewer, each logged in. */
async function team() {
  const name = `OD${++n}`;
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
  return { id, c, w, w2, r };
}
type T = Awaited<ReturnType<typeof team>>;
const assigned = async (X: T) => {
  const t = ok(await X.c.call('task_create', { team_id: X.id, title: `Task ${++n}`, reviewer: X.r.id })).task;
  ok(await X.c.call('task_assign', { task_id: t.id, agent_id: X.w.id }));
  return t.id as string;
};
const started = async (X: T) => { const id = await assigned(X); ok(await X.w.call('task_start', { task_id: id })); return id; };
const turn = (task: string) => ({ ...(app.db.prepare('SELECT phase, holder_agent_id, opened_at, seen_at, delivered_at, delivery_reason FROM task_turns WHERE task_id=? AND closed_at IS NULL').get(task) as object) }) as
  { phase: string; holder_agent_id: string; opened_at: number; seen_at: number | null; delivered_at: number | null; delivery_reason: string | null };
/** As if the turn had opened `ms` ago (past the team's pickup time when ms is large enough). */
const age = (task: string, ms: number) => app.db.prepare('UPDATE task_turns SET opened_at=opened_at-? WHERE task_id=? AND closed_at IS NULL').run(ms, task);
/** Well past pickup, including the longer wait for a busy chat. */
const late = (X: { id: string }) => (2 * Math.max(app.teams.team(X.id)!.pickup_minutes, app.teams.team(X.id)!.lease_minutes) + 1) * 60_000;
const rowsFor = async (task: string) => ((await api('GET', '/needs-you')).body.items as any[]).filter((i) => i.id === `delivery:${task}`);
const released = (agentId: string) => app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='task_released'").all(agentId) as { body: string }[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahod-'));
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


/** A PC for an agent: last seen `ago` ms ago (older than 90 s is offline). */
const pcFor = (X: { id: string }, who: { cred: string }, ago: number) => {
  const pc = `pc-ar-${++n}`, last = Date.now() - ago;
  app.db.prepare("INSERT INTO machines (id, name, status, created_at) VALUES (?, ?, 'active', ?)").run(pc, pc, last);
  app.db.prepare('INSERT INTO connector_reports (machine_id, first_check_in_at, last_check_in_at) VALUES (?, ?, ?)').run(pc, last, last);
  app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, who.cred);
};
const notices = (agent: string, kind: string) => app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=?').all(agent, kind) as { body: string }[];
const pickup = (X: { id: string }) => (app.teams.team(X.id)!.pickup_minutes + 1) * 60_000;

describe('the hub moves work whose holder cannot be reached', () => {
  it('moves it to an online, free worker of the same role, tells everyone, audits it, and leaves no operator row', async () => {
    const X = await team();
    pcFor(X, X.w, 2 * 3600_000); pcFor(X, X.w2, 1000);
    const id = await assigned(X);
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id); // inside the pickup time: nothing moves
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w2.id);
    expect(notices(X.w.id, 'task_released')).toHaveLength(1);
    expect(notices(X.c.id, 'task_auto_reassigned')[0]!.body).toContain('its PC is offline');
    const ev = app.db.prepare("SELECT details FROM audit_events WHERE action='task.auto_reassign' AND target_id=?").all(id) as { details: string }[];
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0]!.details)).toMatchObject({ from: X.w.id, to: X.w2.id });
    expect(await rowsFor(id)).toHaveLength(0);
  });
  it('moves a task only once by itself: a second bounce goes to the coordinator', async () => {
    const X = await team();
    pcFor(X, X.w, 2 * 3600_000); pcFor(X, X.w2, 2 * 3600_000);
    const id = await assigned(X);
    age(id, pickup(X));
    app.teams.tick(); // nobody else is online: nothing moves, the coordinator is told
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id);
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=(SELECT bound_machine_id FROM credentials WHERE id=?)').run(Date.now(), X.w2.cred);
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w2.id);
    // It bounces: the new holder is offline now too, and the first worker is back, but the hub does not move it again.
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=(SELECT bound_machine_id FROM credentials WHERE id=?)').run(Date.now() - 3600_000, X.w2.cred);
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=(SELECT bound_machine_id FROM credentials WHERE id=?)').run(Date.now(), X.w.cred);
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w2.id);
    expect(app.teams.autoMoved(id)).toBe(true);
  });
  it('does not move a task to a member whose PC refused its latest delivery (waking off, no folder), until a delivery goes through', async () => {
    const X = await team();
    pcFor(X, X.w, 2 * 3600_000); pcFor(X, X.w2, 1000);
    const pc2 = (app.db.prepare('SELECT bound_machine_id m FROM credentials WHERE id=?').get(X.w2.cred) as { m: string }).m;
    let k = 0;
    const deliver = (state: 'done' | 'failed', code?: string) => {
      const at = Date.now() + ++k; // each later than the one before
      app.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,result,created_at,finished_at,expires_at,agent_id) VALUES (?,?,'deliver',?,'{}',?,?,?,?,?)")
        .run(`pca_ar${n}_${k}`, pc2, state, code ? JSON.stringify({ code, reason: 'x' }) : null, at, at, at + 3600_000, X.w2.id);
    };
    const id = await assigned(X);
    age(id, pickup(X));
    for (const code of ['wake_held', 'agent_unknown']) {
      deliver('failed', code);
      expect(app.connector.wakeRefusedOf(X.w2.id)).toBe(code);
      app.teams.tick();
      expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id); // the only other worker is retired in practice: nothing moves
    }
    deliver('failed', 'chat_in_use'); // a busy chat is not a refusal
    expect(app.connector.wakeRefusedOf(X.w2.id)).toBeNull();
    deliver('failed', 'wake_held');
    deliver('done'); // waking was switched back on and a turn started
    expect(app.connector.wakeRefusedOf(X.w2.id)).toBeNull();
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w2.id);
  });
  it('does not move a task for a busy chat, and not to a worker who is busy', async () => {
    const X = await team();
    pcFor(X, X.w, 1000); pcFor(X, X.w2, 1000);
    const id = await assigned(X);
    age(id, pickup(X));
    app.teams.turns.undelivered(id, X.w.id, 'chat_in_use');
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id);
    expect(notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id))).toHaveLength(0);
    // Offline holder, but the only other worker has a task in progress: nothing moves.
    const X2 = await team();
    pcFor(X2, X2.w, 2 * 3600_000); pcFor(X2, X2.w2, 1000);
    await started(X2).then(async () => undefined);
    const busy = await assigned(X2);
    ok(await X2.w2.call('task_list'));
    app.db.prepare("UPDATE tasks SET status='in_progress', assignee_agent_id=? WHERE id=?").run(X2.w2.id, (await assigned(X2)));
    age(busy, pickup(X2));
    app.teams.tick();
    expect(app.teams.task(busy)!.assignee_agent_id).toBe(X2.w.id);
  });
});

const removeCoordinator = (X: T) => app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), X.id, X.c.id);

describe('the coordinator owns stalled pickup', () => {
  it('escalates delivered work after the pickup deadline, distinguishing unread from read but not started', async () => {
    for (const read of [false, true]) {
      const X = await team();
      const id = await assigned(X);
      app.teams.turns.delivered(id, X.w.id);
      if (read) ok(await X.w.call('task_list', { task_id: id }));
      const agePickup = () => app.db.prepare('UPDATE task_turns SET seen_at=seen_at-?, delivered_at=delivered_at-? WHERE task_id=? AND closed_at IS NULL')
        .run(pickup(X), pickup(X), id);
      agePickup();
      app.teams.tick(); app.teams.tick();
      expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id);
      const messages = notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id));
      expect(messages).toHaveLength(1);
      expect(messages[0]!.body).toContain(read ? 'but has not started' : 'but has not been read');
      expect(await rowsFor(id)).toHaveLength(0);
      agePickup();
      expect(await rowsFor(id)).toHaveLength(0);
      removeCoordinator(X);
      const rows = await rowsFor(id);
      expect(rows).toHaveLength(1);
      expect(rows[0].reason).toContain(read ? 'Read, waiting to start' : 'Delivered, unread');
      expect(rows[0].actions).toMatchObject([{ id: 'reassign' }]);
    }
  });
  it('tells the coordinator once at the pickup time and never hands off because time elapsed', async () => {
    const X = await team();
    const id = await assigned(X);
    age(id, pickup(X));
    app.teams.tick(); app.teams.tick();
    expect(notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id))).toHaveLength(1);
    expect(await rowsFor(id)).toHaveLength(0);
    age(id, pickup(X));
    expect(await rowsFor(id)).toHaveLength(0);
    expect(notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id))).toHaveLength(1);
  });
  it('a busy chat raises no operator row before twice the lease time, then says how long it has been busy', async () => {
    const X = await team();
    const id = await assigned(X);
    app.teams.turns.undelivered(id, X.w.id, 'chat_in_use');
    removeCoordinator(X);
    const lease = app.teams.team(X.id)!.lease_minutes * 60_000;
    age(id, 2 * lease - 60_000);
    expect(await rowsFor(id)).toHaveLength(0);
    age(id, 2 * 60_000);
    const rows = await rowsFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toMatch(/chat has been busy for/);
  });
  it('says why it could not be solved automatically: no other worker is free', async () => {
    const X = await team();
    pcFor(X, X.w, 2 * 3600_000);
    const id = await assigned(X);
    age(id, late(X));
    removeCoordinator(X);
    const rows = await rowsFor(id);
    expect(rows[0].summary).toContain(`No other worker in ${app.teams.team(X.id)!.name} who takes moved tasks is online and free.`);
  });
});

describe('a coordinator recovers a stalled assignment', () => {
  it('finds the stalled work, rejects stale or repeated retries, then lets the worker finish and the coordinator close', async () => {
    const X = await team();
    pcFor(X, X.c, 1000); pcFor(X, X.w, 1000); pcFor(X, X.r, 1000);
    const id = await assigned(X);
    age(id, pickup(X));
    app.teams.tick();
    const items = ok(await X.c.call('task_list', { attention: true, team_id: X.id })).recovery;
    expect(items).toMatchObject([{ id, reason: 'Not delivered yet', holder: X.w.id }]);
    expect((await X.w.call('task_list', { attention: true, team_id: X.id })).isError).toBe(true);
    const order = app.db.prepare(`SELECT 1 FROM pc_actions p, json_each(p.payload,'$.items') i WHERE p.agent_id=?
      AND json_extract(i.value,'$.task')=? AND json_extract(i.value,'$.notice')='plan_request'`).get(X.c.id, id);
    expect(order).toBeTruthy();
    expect(await rowsFor(id)).toHaveLength(0);
    const version = items[0]!.version;
    const retry = { task_id: id, agent_id: X.w.id, version, retry: true };
    expect((await X.c.call('task_assign', { ...retry, version: version - 1 })).isError).toBe(true);
    const before = app.teams.turns.current(id)!.id;
    ok(await X.c.call('task_assign', retry));
    expect(app.teams.turns.current(id)!.id).toBe(before);
    expect((await X.c.call('task_assign', retry)).isError).toBe(true);
    ok(await X.w.call('task_start', { task_id: id }));
    const submission = ok(await X.w.call('task_submit', { task_id: id, summary: 'Completed after retry.' })).task;
    expect(submission.reviewer).toBe(X.r.id);
    ok(await X.r.call('task_review', { task_id: id, version: submission.version, decision: 'approve', comments: 'Verified.' }));
    expect(ok(await X.c.call('task_list', { attention: true, team_id: X.id })).recovery).toMatchObject([{ id, reason: 'Approved and ready to close' }]);
    ok(await X.c.call('task_complete', { task_id: id }));
    expect(ok(await X.c.call('task_list', { attention: true, team_id: X.id })).recovery).toEqual([]);
  });

  it('rejects the finding author as reviewer before dispatch and records an independent route', async () => {
    const X = await team();
    app.teams.update(X.id, { coordinator_reviews: true }, sys);
    const made = ok(await X.c.call('task_create', { team_id: X.id, title: 'Independent finding', description: 'Verify the correction.', found_from: 'team' })).task;
    const denied = await X.c.call('task_assign', { task_id: made.id, agent_id: X.w.id, reviewer: X.c.id });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('filed this finding');
    expect(app.teams.turns.current(made.id)).toBeNull();
    const assigned = ok(await X.c.call('task_assign', { task_id: made.id, agent_id: X.w.id })).task;
    expect(assigned.reviewer).toBe(X.r.id);
    expect(assigned.status).toBe('assigned');
  });
});
describe('only a member who takes moved tasks gets one', () => {
  const job = (who: { id: string }, role: string) => app.db.prepare('UPDATE agents SET role=? WHERE id=?').run(role, who.id);
  const shown = (X: T, who: { id: string }) => app.teams.view(app.teams.team(X.id)!).members.find((m) => m.agent_id === who.id)!.takes_moved;
  /** One more worker of the team, with a job name of its own. */
  const joins = (X: T, role: string) => {
    const a = app.keys.createAgent(`${X.id}-${role}-${++n}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: role }, sys);
    app.teams.addMember(X.id, { agent_id: a.id, role: 'worker', credential_id: k.credential.id }, sys);
    job(a, role);
    return { id: a.id, cred: k.credential.id };
  };

  it('leaves a developer\'s task where it is when only a record keeper is online, tells the coordinator, and moves it to a second developer', async () => {
    const X = await team();
    job(X.w, 'developer'); job(X.w2, 'record_keeper');
    pcFor(X, X.w, 2 * 3600_000); pcFor(X, X.w2, 1000);
    const id = await assigned(X);
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(X.w.id);
    expect(notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id))).toHaveLength(1);
    const dev = joins(X, 'developer_2');
    pcFor(X, dev, 1000);
    app.teams.tick();
    expect(app.teams.task(id)!.assignee_agent_id).toBe(dev.id);
  });
  it('starts on for reviewers, developers and a worker with no job of its own, off for the rest', async () => {
    const X = await team();
    expect([X.c, X.w, X.r].map((m) => shown(X, m))).toEqual([false, true, true]);
    job(X.w, 'developer_3'); job(X.w2, 'release_manager');
    expect([X.w, X.w2].map((m) => shown(X, m))).toEqual([true, false]);
    expect(takesMovedByDefault('stakeholder', null)).toBe(false);
    expect(takesMovedByDefault('worker', 'specification_reviewer')).toBe(true);
    expect(takesMovedByDefault('developer', null)).toBe(true);
    expect(takesMovedByDefault('tester', null)).toBe(false);
  });
  it('follows the operator\'s switch', async () => {
    const X = await team();
    job(X.w2, 'record_keeper');
    const path = (who: { id: string }) => `/teams/${X.id}/members/${who.id}`;
    expect((await api('PATCH', path(X.w2), { takes_moved: true })).status).toBe(200);
    expect(shown(X, X.w2)).toBe(true);
    expect((await api('PATCH', path(X.w2), {})).status).toBe(400);
    expect((await api('PATCH', path({ id: 'agent-nobody' }), { takes_moved: true })).status).toBe(404);
    pcFor(X, X.w, 2 * 3600_000); pcFor(X, X.w2, 1000);
    const off = await assigned(X);
    expect((await api('PATCH', path(X.w2), { takes_moved: false })).status).toBe(200);
    age(off, pickup(X));
    app.teams.tick();
    expect(app.teams.task(off)!.assignee_agent_id).toBe(X.w.id);
    await api('PATCH', path(X.w2), { takes_moved: true });
    app.teams.tick();
    expect(app.teams.task(off)!.assignee_agent_id).toBe(X.w2.id);
    const ev = app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='team.member_update' AND target_id=?").get(X.id) as { n: number };
    expect(ev.n).toBe(3);
  });
});

describe('a review that is not picked up moves to another reviewer', () => {
  const submitted = async (X: T) => { const id = await started(X); ok(await X.w.call('task_submit', { task_id: id, summary: 'Done.' })); return id; };
  const secondReviewer = (X: T) => {
    const a = app.keys.createAgent(`${X.id}-rev-${++n}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: 'rev' }, sys);
    app.teams.addMember(X.id, { agent_id: a.id, role: 'reviewer', credential_id: k.credential.id }, sys);
    return { id: a.id, cred: k.credential.id };
  };
  const seenAt = (who: { cred: string }, ago: number) => app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=(SELECT bound_machine_id FROM credentials WHERE id=?)').run(Date.now() - ago, who.cred);

  it('moves it once to an online reviewer and tells the old one, the new one and the coordinator', async () => {
    const X = await team();
    const id = await submitted(X);
    const r2 = secondReviewer(X);
    pcFor(X, X.r, 2 * 3600_000); pcFor(X, r2, 1000);
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.r.id); // inside the pickup time: nothing moves
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)).toMatchObject({ status: 'in_review', reviewer_agent_id: r2.id, assignee_agent_id: X.w.id, summary: 'Done.' });
    expect(turn(id)).toMatchObject({ phase: 'review', holder_agent_id: r2.id });
    expect(notices(X.r.id, 'review_cancelled')[0]!.body).toContain('No verdict is due from you.');
    expect(notices(r2.id, 'review_requested')).toHaveLength(1);
    expect(notices(X.c.id, 'task_auto_reassigned')[0]!.body).toMatch(/^The review of task .*its PC is offline/);
    const ev = app.db.prepare("SELECT details FROM audit_events WHERE action='task.auto_reassign' AND target_id=?").all(id) as { details: string }[];
    expect(ev.map((e) => JSON.parse(e.details))).toMatchObject([{ from: X.r.id, to: r2.id, review: true }]);
    // The new reviewer goes offline and the first is back: the hub does not move it again.
    seenAt(r2, 3600_000); seenAt(X.r, 0);
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(r2.id);
  });

  it('with nobody eligible gives recovery of the queued review to the coordinator', async () => {
    const X = await team();
    const id = await submitted(X);
    pcFor(X, X.r, 2 * 3600_000); pcFor(X, X.c, 1000); // coordinators do not review in this team
    age(id, pickup(X));
    app.teams.tick(); app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.r.id);
    const told = notices(X.c.id, 'task_undelivered').filter((m) => m.body.includes(id));
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toMatch(/^The review of task .*Name another reviewer with task_update \(reviewer\)/);
    age(id, late(X));
    expect(await rowsFor(id)).toHaveLength(0);
  });

  it('goes to a coordinator who reviews only once the operator lets it take moved work, and never to the assignee', async () => {
    const X = await team();
    app.teams.update(X.id, { coordinator_reviews: true }, sys);
    const id = await submitted(X);
    pcFor(X, X.r, 2 * 3600_000); pcFor(X, X.c, 1000);
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.r.id); // off for coordinators
    app.teams.setTakesMoved(X.id, X.c.id, true, sys);
    app.db.prepare('UPDATE tasks SET assignee_agent_id=? WHERE id=?').run(X.c.id, id);
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.r.id); // its own work
    app.db.prepare('UPDATE tasks SET assignee_agent_id=? WHERE id=?').run(X.w.id, id);
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.c.id);
  });

  it('leaves a review that was delivered or read', async () => {
    const X = await team();
    const id = await submitted(X);
    const r2 = secondReviewer(X);
    pcFor(X, X.r, 2 * 3600_000); pcFor(X, r2, 1000);
    app.teams.turns.delivered(id, X.r.id);
    age(id, pickup(X));
    app.teams.tick();
    expect(app.teams.task(id)!.reviewer_agent_id).toBe(X.r.id);
  });
});

describe('several tasks of one holder fold into one row', () => {
  it('shows one row with a count and Reassign all', async () => {
    const X = await team();
    const ids = [await assigned(X), await assigned(X), await assigned(X)];
    removeCoordinator(X);
    for (const id of ids) age(id, late(X));
    const items = ((await api('GET', '/needs-you')).body.items as any[]).filter((i) => ids.some((id) => i.id === `delivery:${id}`) || (i.id.startsWith('delivery-group:') && i.id.includes(X.id)));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: `3 tasks waiting for ${X.w.label}`, kind: 'undelivered' });
    expect(items[0].actions.map((a: any) => [a.id, a.label])).toEqual([['reassign', 'Reassign all']]);
    expect(items[0].group.map((g: any) => g.id).sort()).toEqual([...ids].sort());
  });
});

describe('the task timeline', () => {
  it('names the hub\x27s review moves in words', () => {
    const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8');
    const labels = /^const TE_LABEL = {.*};/m.exec(js)![0];
    expect(labels).toContain("review_auto_move: 'Review moved by the hub'");
    expect(labels).toContain("reviewer_away: 'Reviewer away'");
  });
});

describe('the coordinator assigning its own task (feedback fb_6dn6qqphkzsc6)', () => {
  it('is told it is the only one who could review, with the three choices, when review by the coordinator is on', async () => {
    // This file's app key has reached its live-session limit by now, so this test logs in with a key of its own.
    const sharedKey = appKey;
    const pc = app.keys.createMachine('self-assign-pc', null, sys).id;
    appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
    try {
      const name = `SelfAssign${++n}`;
      const agent = async (label: string) => {
        const a = app.keys.createAgent(`${name}-${label}`, null, sys);
        const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
        app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
        return { id: a.id, cred: k.credential.id, call: await session(k.secret) };
      };
      const [c, w] = [await agent('coord'), await agent('worker')];
      const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred },
        { agent_id: w.id, role: 'worker', credential_id: w.cred }] }, sys).id;
      app.teams.start(id, sys);
      app.teams.update(id, { coordinator_reviews: true }, sys);
      const t = ok(await c.call('task_create', { team_id: id, title: 'Own work' })).task;
      const self = await c.call('task_assign', { task_id: t.id, agent_id: c.id });
      expect(self.structuredContent?.error).toBe('invalid_state');
      expect(self.structuredContent?.message).toContain('The coordinator is the only agent who can review this task');
      expect(self.structuredContent?.message).toContain('assign a worker to the task, add a reviewer agent, or set the task');
      expect(self.structuredContent?.message).not.toContain('allow the coordinator to review');
    } finally { appKey = sharedKey; }
  });
});
