/**
 * A run the connector started without shell commands or a work folder cannot do code work, and the assignee's own working
 * session may be doing the task meanwhile. Its task_block on its own task steps back instead of blocking (Teams.blockOwn,
 * migration 0271): the task keeps its status, the turn waits for a session with access, no such run is woken for it again,
 * the reason stays in the task's history, and the coordinators hear once if nobody with access takes it. Real blocks still block.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Who } from '../src/teams/teams.js';
import type { RunAccess } from '../src/keys/keys.js';
import { STEP_BACK_TEXT } from '../src/mcp/teamTools.js';
import { sha256Hex } from '../src/util/crypto.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, pc = '', n = 0;
type A = { id: string; cred: string; secret: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(`${label} ${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key`, machineId: pc }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  return { id: a.id, cred: k.credential.id, secret: k.secret };
};
const whoOf = (a: A, token: string): Who => ({ agentId: a.id, credId: a.cred, tokenHash: sha256Hex(token), rules: app.keys.rulesFor(a.cred), cap: [] });
/** A session of `a`: a run the connector started, with what it may do (or nothing said), or a login. */
const run = (a: A, access?: RunAccess) => whoOf(a, app.connector.issueTurn(pc, a.secret, `run-${++n}`, undefined, access).token);
const login = (a: A) => whoOf(a, app.keys.login(app.keys.machineAppCredential(pc)!, a.secret).token);
const limited = (a: A) => run(a, { shell: false, folders: false });
type T = { id: string; coord: A; worker: A; reviewer: A };
function team(): T {
  const coord = mk('coord'), worker = mk('worker'), reviewer = mk('reviewer');
  const t = app.teams.create({ name: `Step back ${++n}`, goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: worker.id, role: 'worker' }, { agent_id: reviewer.id, role: 'reviewer' }] }, sys);
  app.teams.start(t.id, sys);
  return { id: t.id, coord, worker, reviewer };
}
function task(t: T): string {
  const coord = login(t.coord);
  const id = app.teams.create_task(coord, { operator_request: { source: 'Fixture request', start_now: true }, team_id: t.id, title: `Code task ${++n}`, description: 'd', reviewer: t.reviewer.id }).id;
  app.teams.assign(coord, { task_id: id, agent_id: t.worker.id });
  return id;
}
const waitOf = (id: string) => (app.db.prepare('SELECT access_wait_at w FROM task_turns WHERE task_id=? AND closed_at IS NULL').get(id) as { w: number | null } | undefined)?.w ?? null;
const lastEvent = (id: string) => app.db.prepare('SELECT tool, note, from_status, to_status FROM task_events WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(id);
const validate = (t: T, id: string) => app.connector.wakeValidate(pc, { agent_id: t.worker.id, task: id,
  route_epoch: (app.connector as any).taskRouteEpoch(t.id, t.worker.id) || undefined }) as { state: string; needs_access?: boolean };
const notices = (agent: string) => (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='task_undelivered'").all(agent) as { body: string }[])
  .filter((r) => r.body.includes('waits for a session with shell or folder access'));

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahstep-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  pc = app.keys.createMachine('step-pc', null, sys).id;
  app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 80 }, sys);
});
afterAll(async () => { await app?.close(); });

describe('a run without shell or folders steps back from its own task', () => {
  it('keeps the task with its assignee, keeps the reason in the history, and wakes no such run for it again', () => {
    const X = team(), id = task(X);
    expect(validate(X, id)).toMatchObject({ state: 'ready' });
    expect(validate(X, id).needs_access).toBeUndefined();
    const reason = 'I cannot do this task in this session: there is no shell or repository here.';
    const r = app.teams.stopTask(limited(X.worker), { task_id: id, reason }, 'blocked');
    expect(r.stepped_back).toBe(true);
    expect(app.teams.task(id)).toMatchObject({ status: 'assigned', assignee_agent_id: X.worker.id, blocked_reason: null });
    expect(lastEvent(id)).toEqual({ tool: 'access_step_back', note: reason, from_status: 'assigned', to_status: 'assigned' });
    expect(waitOf(id)).toEqual(expect.any(Number));
    // The connector asks before every run: the turn now waits for a session with access, so it starts no limited run for it.
    expect(validate(X, id)).toMatchObject({ state: 'ready', needs_access: true });
    // The console's turn line and the agents' task view say so.
    expect(app.teams.turns.views([id]).get(id)!.turn.access_wait_at).toEqual(expect.any(Number));
    expect(STEP_BACK_TEXT).toBe('This task needs a session with shell or folder access. It stays assigned to you and waits for that session. Stop here.');
  });

  it('ends the wait when a session with access reads or acts on the task, not when the limited run does', () => {
    const X = team(), id = task(X), lim = limited(X.worker);
    app.teams.stopTask(lim, { task_id: id, reason: 'No shell.' }, 'blocked');
    app.teams.seenBy(id, lim);
    expect(waitOf(id)).not.toBeNull();
    app.teams.seenBy(id, run(X.worker, { shell: true, folders: false }));
    expect(waitOf(id)).toBeNull();
    expect(validate(X, id).needs_access).toBeUndefined();
    // A step back after the task was started waits on the work turn; the desktop session's progress note ends it.
    const desk = login(X.worker);
    app.teams.start_task(desk, id);
    app.teams.stopTask(lim, { task_id: id, reason: 'Still no shell.' }, 'blocked');
    expect(app.teams.task(id)!.status).toBe('in_progress');
    expect(waitOf(id)).not.toBeNull();
    app.teams.progress(desk, { task_id: id, note: 'Working on it in the repo.' });
    expect(waitOf(id)).toBeNull();
  });

  it('tells the coordinators once when nobody with access takes it, and never moves, fails or blocks it', () => {
    const X = team(), id = task(X);
    app.teams.stopTask(limited(X.worker), { task_id: id, reason: 'No shell.' }, 'blocked');
    app.teams.tick();
    expect(notices(X.coord.id)).toHaveLength(0); // inside the pickup time
    const pickup = (app.teams.team(X.id)!.pickup_minutes + 1) * 60_000;
    app.db.prepare('UPDATE task_turns SET access_wait_at=access_wait_at-? WHERE task_id=? AND closed_at IS NULL').run(pickup, id);
    app.teams.tick();
    app.teams.tick();
    const told = notices(X.coord.id);
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toContain(id);
    expect(app.teams.task(id)).toMatchObject({ status: 'assigned', assignee_agent_id: X.worker.id, blocked_reason: null });
  });
});

describe('real blocks still block', () => {
  it('from a login session, a run with shell, a run with a work folder, and a run whose connector says nothing', () => {
    for (const session of [(a: A) => login(a), (a: A) => run(a, { shell: true, folders: false }), (a: A) => run(a, { shell: false, folders: true }), (a: A) => run(a)]) {
      const X = team(), id = task(X);
      const r = app.teams.stopTask(session(X.worker), { task_id: id, reason: 'The API key for the test server is missing.' }, 'blocked');
      expect(r.stepped_back).toBeUndefined();
      expect(app.teams.task(id)).toMatchObject({ status: 'blocked', blocked_reason: 'The API key for the test server is missing.' });
      expect(waitOf(id)).toBeNull();
    }
  });

  it('a question for a decision, even from a limited run, and a coordinator block', () => {
    const X = team(), id = task(X);
    app.decisions.ask(limited(X.worker), { team_id: X.id, task_id: id, question: 'Which database should this use?' });
    expect(app.teams.task(id)!.status).toBe('blocked');
    const Y = team(), other = task(Y);
    app.teams.stopTask(limited(Y.coord), { task_id: other, reason: 'Hold until the release.' }, 'blocked');
    expect(app.teams.task(other)).toMatchObject({ status: 'blocked', blocked_reason: 'Hold until the release.' });
  });
});

describe('the access fact belongs to its turn key', () => {
  it('is judged per key: a later key of the same agent is not limited by an earlier one', () => {
    const X = team();
    const lim = limited(X.worker), later = run(X.worker), desk = login(X.worker);
    expect(app.keys.limitedRun(lim.tokenHash)).toBe(true);
    expect(app.keys.limitedRun(later.tokenHash)).toBe(false);
    expect(app.keys.limitedRun(desk.tokenHash)).toBe(false);
    expect(app.keys.limitedRun(undefined)).toBe(false);
    // Stored with that key only, and renewed with it.
    expect(app.db.prepare('SELECT COUNT(*) c FROM session_tokens WHERE run_access IS NOT NULL').get()).toEqual({ c: expect.any(Number) });
    expect((app.db.prepare('SELECT run_access a FROM session_tokens WHERE token_hash=?').get(lim.tokenHash) as { a: string }).a).toBe('{"shell":false,"folders":false}');
  });
});
