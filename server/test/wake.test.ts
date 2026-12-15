/**
 * The wake on the hub (docs/connector.md, "The wake"): the connector reports each run it starts for one of its PC's agents, with the
 * task and the session; the hub keeps the latest state, audits a change of state (not a heartbeat), flags a run with no activity for
 * 30 minutes (nothing stops by itself), and answers the completion check (what the agent still holds, and whether a task is open).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { TURN_NOTICES, WAKE_QUIET_MS } from '../src/connector/connector.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (method: string, path: string, key: string | null, body?: unknown) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const world = async (name: string) => {
  const id = (await api('POST', '/pcs', { name })).body.pc.id as string;
  const appKey = app.keys.createAppKey({ machineId: id, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
  const agent = (label: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: id }, sys); return a.id; };
  return { pc: id, appKey, agent };
};
const audits = (agent: string, action: string) => (app.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE target_id=? AND action=?').get(agent, action) as { n: number }).n;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahwake-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = testConfig(dir, { maintenanceSeconds: undefined });
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('a run the connector started', () => {
  it('lets a formerly bound PC close only its exact existing run after the agent key is revoked', async () => {
    const first = await world('revoked-fixture-pc');
    const second = await world('retained-fixture-pc');
    const a = app.keys.createAgent('Fixture agent with a revoked key', null, sys).id;
    const revoked = app.keys.createSessionKey({ agentId: a, label: 'First binding', machineId: first.pc }, sys).credential.id;
    app.keys.createSessionKey({ agentId: a, label: 'Second binding', machineId: second.pc }, sys);
    const send = (target: typeof first, body: object) => cn('POST', '/wake/report', target.appKey, { agent_id: a, ...body });
    const original = { state: 'running', run: 'revoked-run', task: 'task_original', session_id: 'session-original', last_activity: Date.now() };
    expect((await send(first, original)).status).toBe(200);
    expect((await send(second, { state: 'running', run: 'retained-run' })).status).toBe(200);
    expect((await api('POST', `/keys/${revoked}/revoke`, {})).status).toBe(200);

    expect((await send(first, original)).status).toBe(404);
    expect((await send(first, { state: 'stopped' })).status).toBe(404);
    expect((await send(first, { state: 'stopped', run: 'retained-run' })).status).toBe(404);
    const terminal = { ...original, state: 'stopped', task: 'task_different', session_id: 'session-other', last_activity: original.last_activity + 100 };
    expect((await send(first, terminal)).status).toBe(200);
    expect((await send(first, { ...terminal, state: 'ended' })).status).toBe(200);
    const { runs } = (await api('GET', `/agents/${a}/wake`)).body;
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ pc: first.pc, state: 'stopped', run_id: original.run, task: original.task,
        session_id: original.session_id, last_activity_at: original.last_activity }),
      expect.objectContaining({ pc: second.pc, state: 'running', run_id: 'retained-run' }),
    ]));
    expect(audits(a, 'connector.wake_stopped')).toBe(1);
    expect(audits(a, 'connector.wake_ended')).toBe(0);
  });

  it('keeps simultaneous runs and stoppable attempts separate for the same agent on two PCs', async () => {
    const first = await world('first-fixture-pc');
    const second = await world('second-fixture-pc');
    const a = first.agent('Shared fixture agent');
    app.keys.createSessionKey({ agentId: a, label: 'Second team', machineId: second.pc }, sys);
    for (const pc of [first, second]) await cn('POST', '/check-in', pc.appKey, { version: '1.0.22' });
    const report = (pc: typeof first, run: string, state: string, last_activity: number) =>
      cn('POST', '/wake/report', pc.appKey, { agent_id: a, run, state, last_activity });
    const status = async () => (await api('GET', `/agents/${a}/wake`)).body;
    const stop = (value: object) => api('POST', `/agents/${a}/wake/stop`, value);
    const now = Date.now();
    await report(first, 'first-run', 'running', now);
    await report(second, 'second-run', 'running', now + 1);
    await report(first, 'first-run', 'running', now + 2);
    const { runs } = await status();
    expect(runs).toHaveLength(2);
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ pc: first.pc, pc_name: 'first-fixture-pc', state: 'running', run_id: 'first-run', last_activity_at: now + 2 }),
      expect.objectContaining({ pc: second.pc, pc_name: 'second-fixture-pc', state: 'running', run_id: 'second-run', last_activity_at: now + 1 }),
    ]));
    expect((await stop({})).status).toBe(409);
    expect((await stop({ run_id: 'first-run', pc_id: second.pc })).status).toBe(409);
    const target = { run_id: 'first-run', pc_id: first.pc };
    const stopped = await stop(target);
    expect(stopped.status).toBe(200);
    expect((await stop(target)).body).toEqual(stopped.body);
    expect((await cn('GET', '/orders', second.appKey)).body.orders).toEqual([]);
    expect((await cn('GET', '/orders', first.appKey)).body.orders).toMatchObject([
      { id: stopped.body.order, payload: { reason: 'stop', run: 'first-run' } },
    ]);
    await report(first, 'first-run', 'stopped', now + 3);
    expect((await status()).run).toMatchObject({ run_id: 'second-run', state: 'running' });
    expect(app.connector.runOf(a)).toEqual({ live: true, ended_at: null });
    await report(first, 'replacement-run', 'running', now + 4);
    await report(first, 'first-run', 'running', now + 5);
    expect(app.connector.wakeRuns(first.pc)[0]).toMatchObject({ run_id: 'replacement-run', last_activity_at: now + 4 });
    expect((await stop(target)).status).toBe(409);
    // A resumed connector on another PC can report the same run ID after a local profile was copied.
    await report(second, 'first-run', 'running', now + 6);
    expect(app.connector.wakeRuns(second.pc)[0]).toMatchObject({ run_id: 'first-run', last_activity_at: now + 6 });
    expect((await stop({ run_id: 'first-run' })).status).toBe(200);
  });

  it('lets a backpressured connector fetch Stop without fetching ordinary work', async () => {
    const w = await world('stop-only-fixture'), a = w.agent('Fixture agent');
    expect((await cn('POST', '/check-in', w.appKey, { version: '1.0.22' })).body.stop_only_orders).toBe(true);
    const ordinary = app.connector.deliver(a, { notice: 'message', from: 'operator' })!;
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', run: 'running-fixture' })).status).toBe(200);
    const stop = await api('POST', `/agents/${a}/wake/stop`, { run_id: 'running-fixture' });
    expect(stop.status).toBe(200);
    expect((await cn('GET', '/orders?stop_only=1', w.appKey)).body.orders).toMatchObject([
      { id: stop.body.order, payload: { reason: 'stop', run: 'running-fixture' } },
    ]);
    expect(app.db.prepare('SELECT state FROM pc_actions WHERE id=?').get(ordinary.order)).toEqual({ state: 'queued' });
    expect((await cn('GET', '/orders', w.appKey)).body.orders.map((order: { id: string }) => order.id)).toEqual([ordinary.order]);
  });

  it('is recorded with its task and session, a change of state is audited and a heartbeat is not', async () => {
    const w = await world('wake-report'), a = w.agent('wake agent');
    const body = { agent_id: a, state: 'running', task: 'task_abc', session_id: 'sess-1', last_activity: Date.now() };
    expect((await cn('POST', '/wake/report', w.appKey, body)).body).toEqual({ ok: true });
    expect(audits(a, 'connector.wake_running')).toBe(1);
    await cn('POST', '/wake/report', w.appKey, { ...body, last_activity: Date.now() + 1000 }); // the heartbeat
    expect(audits(a, 'connector.wake_running')).toBe(1);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'paused_usage', task: 'task_abc', session_id: 'sess-1', resumes_at: Date.now() + 3600_000 });
    expect(audits(a, 'connector.wake_paused_usage')).toBe(1);
    const run = app.connector.wakeRuns(w.pc)[0]!;
    expect(run).toMatchObject({ agent_id: a, state: 'paused_usage', task: 'task_abc', session_id: 'sess-1', no_activity: false });
    expect(run.resumes_at).toBeGreaterThan(Date.now());
  });
  it('audits the denied tool and path on the matching task and session', async () => {
    const w = await world('wake-denied'), a = w.agent('worker');
    const run = { agent_id: a, task: 'task_build', session_id: 'session-latest' };
    await cn('POST', '/wake/report', w.appKey, { ...run, state: 'running' });
    const denied = { ...run, state: 'needs_approval', denial: { tool: 'Write', path: 'work/todo.js' } };
    await cn('POST', '/wake/report', w.appKey, { ...denied, session_id: 'session-old' });
    expect(audits(a, 'connector.wake_needs_approval')).toBe(0);
    expect((await cn('POST', '/wake/report', w.appKey, denied)).status).toBe(200);
    const event = app.db.prepare("SELECT details FROM audit_events WHERE target_id=? AND action='connector.wake_needs_approval'").get(a) as { details: string };
    expect(JSON.parse(event.details)).toMatchObject({ task: run.task, session: run.session_id, denial: denied.denial });
  });
  it('a refused step shows under For awareness with what was refused and where it is allowed, until the next run reports', async () => {
    const w = await world('wake-refused-pc'), a = w.agent('refused worker');
    const rows = async () => {
      const { body } = await api('GET', '/needs-you?limit=200');
      expect(body.items.some((r: any) => r.kind === 'run_refused')).toBe(false);
      return (body.awareness.items as any[]).filter((r) => r.kind === 'run_refused' && r.open.id === a);
    };
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r', session_id: 's-r' });
    expect(await rows()).toEqual([]);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', task: 'task_r', session_id: 's-r', denial: { tool: 'Write', path: 'C:/Elsewhere/notes.md' } });
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'run_refused', open: { kind: 'agent', id: a } });
    expect(row.reason).toContain('It tried to change C:/Elsewhere/notes.md.');
    expect(row.reason).toContain("Work folders on wake-refused-pc's connector screen");
    // A shell command says so, and points at Files and commands.
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r', session_id: 's-r' });
    expect(await rows()).toEqual([]);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', task: 'task_r', session_id: 's-r', denial: { tool: 'Bash' } });
    const [cmd] = await rows();
    expect(cmd.reason).toContain('It tried to run a shell command.');
    expect(cmd.reason).toContain('Files and commands');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r', session_id: 's-r' });
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', task: 'task_r', session_id: 's-r', denial: { tool: 'Glob', path: 'C:/Fixture' } });
    const [search] = await rows();
    expect(search.reason).toContain('It tried to search for files at C:/Fixture.');
    expect(search.reason).toContain('approved Work folders');
    expect(search.reason).not.toContain('Files and commands');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', task: 'task_r', session_id: 's-r' });
    expect(await rows()).toEqual([]);
    // A wake the connector held because the folder's settings changed (no run, no task): it names what changed and where to allow it.
    const changed = 'a hook on `SessionStart` in .claude/settings.json was added since you allowed this folder.';
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', denial: { tool: 'FolderSettings', path: changed } })).status).toBe(200);
    const [held] = await rows();
    expect(held).toMatchObject({ title: "refused worker's runs wait for its folder to be allowed again" });
    expect(held.reason).toContain(changed);
    const repair = { agent_id: a, state: 'needs_approval', denial: { tool: 'WorkPermissions', remote_control: false } };
    await cn('POST', '/wake/report', w.appKey, repair);
    const [damaged] = await rows();
    expect(damaged.reason).toContain('Restore work-access.json on wake-refused-pc');
    const beforeRepeat = audits(a, 'connector.wake_needs_approval');
    await cn('POST', '/wake/report', w.appKey, repair);
    expect(audits(a, 'connector.wake_needs_approval')).toBe(beforeRepeat);
    expect(held.reason).toContain("wake-refused-pc's connector screen");
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r2', session_id: 's-r2' });
    expect(await rows()).toEqual([]);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', task: 'task_r2', session_id: 's-r2' });
    const [unknown] = await rows();
    expect(unknown.reason).toContain('The connector did not report which step was refused.');
    expect(unknown.reason).not.toContain('approved Work folders');
  });
  it('keeps a run problem (Hermes: credentials, rate limit) in fixed words until a report without one clears it', async () => {
    const w = await world('wake-problem'), a = w.agent('hermes agent');
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', task: 'task_p', problem: 'model_credentials' })).status).toBe(200);
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'ended', problem: 'model_credentials' });
    expect(app.connector.status(w.pc).run_problems).toEqual([{ agent_id: a, problem: 'model_credentials', resumes_at: null }]);
    expect(app.connector.wakeStateOf(a)).toMatchObject({ problem: 'model_credentials' });
    const until = Date.now() + 600_000;
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'paused_usage', task: 'task_p', resumes_at: until, problem: 'rate_limited' });
    expect(app.connector.status(w.pc).run_problems).toEqual([{ agent_id: a, problem: 'rate_limited', resumes_at: until }]);
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', problem: 'your key is bad' })).status).toBe(400);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_p', last_activity: Date.now() });
    expect(app.connector.status(w.pc).run_problems).toEqual([]);
    expect(app.connector.wakeRuns(w.pc)[0]!.problem).toBeNull();
  });

  it('says why a run was refused inside its verified work folder, on the task and to the coordinator (fb_scad2lnubfjzm)', async () => {
    const w = await world('task-refusal-cause-pc');
    const coordinator = app.keys.createAgent('Cause coordinator', null, sys).id;
    const cred = app.keys.createSessionKey({ agentId: coordinator, label: 'Cause coordinator', machineId: w.pc }, sys).credential;
    const worker = app.keys.createAgent('Cause worker', null, sys).id;
    const workerKey = app.keys.createSessionKey({ agentId: worker, label: 'Cause worker', machineId: w.pc }, sys).credential;
    const reviewer = app.keys.createAgent('Cause reviewer', null, sys).id;
    const reviewKey = app.keys.createSessionKey({ agentId: reviewer, label: 'Cause reviewer', machineId: w.pc }, sys).credential;
    const team = app.teams.create({ name: 'Refusal cause fixture', goal: 'Check the refusal cause', members: [
      { agent_id: coordinator, role: 'coordinator', credential_id: cred.id }, { agent_id: worker, role: 'worker', credential_id: workerKey.id },
      { agent_id: reviewer, role: 'reviewer', credential_id: reviewKey.id },
    ] }, sys).id;
    app.teams.start(team, sys);
    const who = { agentId: coordinator, credId: cred.id, tokenHash: 'cause', rules: app.keys.rulesFor(cred.id), cap: [] };
    const lines = (id: string) => (app.db.prepare("SELECT note FROM task_events WHERE task_id=? AND tool='wake_refusal'").all(id) as { note: string }[]).map(r => r.note);
    const refuse = async (title: string, denial: Record<string, unknown>) => {
      const task = app.teams.create_task(who, { team_id: team, title, operator_request: { source: 'Fixture request', start_now: true } });
      app.teams.assign(who, { task_id: task.id, agent_id: worker });
      const run = { agent_id: worker, task: task.id, session_id: `s-${task.id}`, run: `r-${task.id}`, turn: app.teams.turns.current(task.id)!.id };
      expect((await cn('POST', '/wake/report', w.appKey, { ...run, state: 'running' })).status).toBe(200);
      app.teams.start_task({ agentId: worker, credId: workerKey.id, tokenHash: 'cause-worker', rules: app.keys.rulesFor(workerKey.id), cap: [] }, task.id);
      expect((await cn('POST', '/wake/report', w.appKey, { ...run, state: 'needs_approval', denial })).status).toBe(200);
      const notice = (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND ref_id=? AND kind='task_access_refused'").get(coordinator, task.id) as { body: string }).body;
      return { lines: lines(task.id), notice };
    };
    const shell = await refuse('Shell refused', { tool: 'Bash', cause: 'shell_off' });
    // The agent's name is marked as agent text (l2), so the line is checked around it.
    expect(shell.lines).toHaveLength(1);
    expect(shell.lines[0]).toMatch(/^A background run of .*Cause worker.* was refused a shell command inside its verified work folder: shell commands are off on that PC\. Its runs write through the edit tools; the PC user can set the agent to Files and commands\.$/);
    expect(shell.notice.startsWith(shell.lines[0]!)).toBe(true);
    const guarded = await refuse('Settings refused', { tool: 'Edit', path: 'C:/work/app/.claude/settings.json', cause: 'protected_path' });
    expect(guarded.lines).toHaveLength(1);
    expect(guarded.lines[0]).toContain('settings.json');
    expect(guarded.lines[0]).toMatch(/was refused an edit \(.*\) inside its verified work folder: \.claude\/, \.mcp\.json and \.codex\/ are always protected in background runs\.$/);
    const other = await refuse('Other refused', { tool: 'Write', path: 'C:/work/app/out.txt', cause: 'other' });
    expect(other.lines[0]).toMatch(/was refused .*Write.* \(.*out\.txt.*\) inside its verified work folder, by the PC's own permission settings for that run\.$/);
    // Without a cause (outside the folder, or an older connector) the task gets no line and the notice is as before.
    const plain = await refuse('Plain refused', { tool: 'Bash' });
    expect(plain.lines).toEqual([]);
    expect(plain.notice).toMatch(/^The PC of .*Cause worker.* refused .*Bash/);
    // A cause outside the fixed words is refused at the door.
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: worker, state: 'needs_approval', denial: { tool: 'Bash', cause: 'because' } })).status).toBe(400);
  });

  it('wakes the coordinator once after a refusal and lets it finish the same task', async () => {
    const w = await world('task-refusal-pc');
    const coordinator = app.keys.createAgent('Fixture coordinator', null, sys).id;
    const backup = w.agent('Fixture second coordinator');
    const cred = app.keys.createSessionKey({ agentId: coordinator, label: 'Fixture coordinator', machineId: w.pc }, sys).credential;
    const worker = app.keys.createAgent('Fixture worker', null, sys).id;
    const reviewer = app.keys.createAgent('Fixture reviewer', null, sys).id;
    const workerKey = app.keys.createSessionKey({ agentId: worker, label: 'Fixture worker', machineId: w.pc }, sys).credential;
    const reviewKey = app.keys.createSessionKey({ agentId: reviewer, label: 'Fixture reviewer', machineId: w.pc }, sys).credential;
    const team = app.teams.create({ name: 'Refusal task fixture', goal: 'Check the alert destination', members: [
      { agent_id: coordinator, role: 'coordinator', credential_id: cred.id },
      { agent_id: backup, role: 'coordinator' },
      { agent_id: worker, role: 'worker', credential_id: workerKey.id }, { agent_id: reviewer, role: 'reviewer', credential_id: reviewKey.id },
    ] }, sys).id;
    app.teams.start(team, sys);
    const who = { agentId: coordinator, credId: cred.id, tokenHash: 'fixture', rules: app.keys.rulesFor(cred.id), cap: [] };
    const task = app.teams.create_task(who, { team_id: team, title: 'Fixture task',
      operator_request: { source: 'Fixture request', start_now: true } });
    app.teams.assign(who, { task_id: task.id, agent_id: worker });
    const run = { agent_id: worker, task: task.id, session_id: 'fixture-run', run: 'fixture-refused-run', turn: app.teams.turns.current(task.id)!.id };
    expect((await cn('POST', '/wake/report', w.appKey, { ...run, state: 'running' })).status).toBe(200);
    app.teams.start_task({ agentId: worker, credId: workerKey.id, tokenHash: 'fixture-worker', rules: app.keys.rulesFor(workerKey.id), cap: [] }, task.id);
    const denial = { ...run, state: 'needs_approval', denial: { tool: 'Bash' } };
    expect((await cn('POST', '/wake/report', w.appKey, denial)).status).toBe(200);
    expect((await cn('POST', '/wake/report', w.appKey, denial)).status).toBe(200);
    const notices = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND ref_id=? AND kind='task_access_refused'")
      .all(coordinator, task.id) as { body: string }[];
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain('task_assign (agent_id: "me")');
    expect(app.db.prepare("SELECT 1 FROM agent_notices WHERE agent_id=? AND ref_id=? AND kind='task_access_refused'")
      .get(backup, task.id)).toBeUndefined();
    expect(app.db.prepare(`SELECT 1 FROM pc_actions p, json_each(p.payload,'$.items') i WHERE p.machine_id=? AND p.agent_id=?
      AND json_extract(i.value,'$.task')=? AND json_extract(i.value,'$.notice')='plan_request'`).get(w.pc, coordinator, task.id)).toBeTruthy();
    const row = async () => ((await api('GET', '/needs-you?limit=200')).body.awareness.items as any[])
      .find(r => r.kind === 'run_refused' && r.record === `runrefused:${worker}:${w.pc}`);
    expect(await row()).toMatchObject({ open: { kind: 'work_permission_question', team_id: team } });
    expect(app.connector.workPermissionQuestions(team)).toEqual(expect.arrayContaining([expect.objectContaining({ task_id: task.id, agent_id: worker })]));
    app.teams.assign(who, { task_id: task.id, agent_id: coordinator });
    expect(await row()).toBeUndefined();
    expect(app.teams.start_task(who, task.id)).toMatchObject({ status: 'in_progress', assignee_agent_id: coordinator });
    const takeover = { agent_id: coordinator, task: task.id, run: 'fixture-takeover-run', turn: app.teams.turns.current(task.id)!.id };
    expect((await cn('POST', '/wake/report', w.appKey, { ...takeover, state: 'running' })).status).toBe(200);
    expect((await cn('POST', '/wake/report', w.appKey, { ...takeover, state: 'needs_approval', denial: { tool: 'Bash' } })).status).toBe(200);
    expect(audits(task.id, 'task.wake_refusal_notified')).toBe(1);
    const submission = app.teams.submit(who, { task_id: task.id, summary: 'Recovered work' });
    expect(submission).toMatchObject({ status: 'in_review', reviewer_agent_id: reviewer, summary: 'Recovered work' });
    const review = app.teams.review({ agentId: reviewer, credId: reviewKey.id, tokenHash: 'fixture-reviewer', rules: app.keys.rulesFor(reviewKey.id), cap: [] },
      { task_id: task.id, version: submission.version, decision: 'approve', comments: 'Verified the recovered result.' });
    if (review.status === 'approved') app.teams.complete(who, { task_id: task.id });
    expect(app.teams.task(task.id)?.status).toBe('done');
  });
  it('raises one alert per PC while Claude Code is not signed in there, and closes it once no run of that PC says so', async () => {
    const w = await world('wake-signin'), a = w.agent('claude one'), b = w.agent('claude two');
    const alerts = () => (app.db.prepare("SELECT status, severity, details FROM security_alerts WHERE type='claude_signed_out' AND subject=? ORDER BY created_at, rowid").all(w.pc) as { status: string; severity: string; details: string }[])
      .map((r) => ({ ...r, details: JSON.parse(r.details) as { pc_name: string; message: string; agents: string[] } }));
    const out = (agent: string) => cn('POST', '/wake/report', w.appKey, { agent_id: agent, state: 'ended', problem: 'claude_signed_out' });
    const ok = (agent: string, state = 'ended') => cn('POST', '/wake/report', w.appKey, { agent_id: agent, state });
    expect((await out(a)).status).toBe(200);
    await out(b);
    await out(a);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ status: 'open', severity: 'warning', details: { pc_name: 'wake-signin', agents: ['claude one', 'claude two'] } });
    expect(alerts()[0]!.details.message).toContain("run Claude Code's auth login: the connector's log gives the exact command");
    expect(app.connector.status(w.pc).run_problems.map((p) => p.problem)).toEqual(['claude_signed_out', 'claude_signed_out']);
    await ok(a, 'running'); // a new try does not close it: only a run that ended without the problem does
    await ok(b);
    expect(alerts()[0]!.status).toBe('closed'); // no run of this PC reports it any more
    await out(a);
    await out(b);
    await ok(a);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]!.status).toBe('open'); // the other agent still reports it
  });
  it('shows "no activity" after 30 minutes without stopping anything', async () => {
    const w = await world('wake-quiet'), a = w.agent('quiet agent');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_q', last_activity: Date.now() });
    expect(app.connector.wakeRuns(w.pc)[0]!.no_activity).toBe(false);
    app.db.prepare('UPDATE wake_runs_by_pc SET last_activity_at=? WHERE agent_id=?').run(Date.now() - WAKE_QUIET_MS - 1000, a);
    const run = app.connector.wakeRuns(w.pc)[0]!;
    expect(run.no_activity).toBe(true);
    expect(run.state).toBe('running');
  });
  it('is accepted only from the agent\'s own PC, with fixed states and short ids', async () => {
    const w = await world('wake-own'), other = await world('wake-other'), a = w.agent('own agent');
    expect((await cn('POST', '/wake/report', other.appKey, { agent_id: a, state: 'running' })).status).toBe(404);
    expect((await cn('POST', '/wake/report', null, { agent_id: a, state: 'running' })).status).toBe(401);
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'thinking hard' })).status).toBe(400);
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'a path/../x' })).status).toBe(400);
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', note: 'text' })).status).toBe(400);
  });
});

describe('an item for another task during a run', () => {
  it('keeps the run running on its task and records the task the item waits behind', async () => {
    const w = await world('wake-behind'), a = w.agent('behind agent');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_run', last_activity: Date.now() });
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'waiting', waiting_on: 'task_run' });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', task: 'task_run', waiting_on: 'task_run' });
    expect(audits(a, 'connector.wake_waiting')).toBe(0);
  });
});

describe('one clean record per run', () => {
  const wakeAudits = (agent: string) => (app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE target_id=? AND action LIKE 'connector.wake_%'").get(agent) as { n: number }).n;
  const later = () => new Promise((r) => setTimeout(r, 5));
  it('a run that waits and resumes twice keeps one row, one start time and one audit entry', async () => {
    const w = await world('wake-flip'), a = w.agent('flip agent');
    const run = { agent_id: a, state: 'running', task: 'task_f', session_id: 'sess-f', last_activity: Date.now() };
    await cn('POST', '/wake/report', w.appKey, run);
    const started = app.connector.wakeRuns(w.pc)[0]!.started_at;
    for (let i = 0; i < 2; i++) {
      await later();
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'waiting', task: 'task_f', session_id: 'sess-f', waiting_on: 'task_f' });
      expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', task: 'task_f', waiting_on: 'task_f', started_at: started });
      await cn('POST', '/wake/report', w.appKey, { ...run, last_activity: Date.now() });
      expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', task: 'task_f', waiting_on: null, started_at: started });
    }
    expect((app.db.prepare('SELECT COUNT(*) n FROM wake_runs_by_pc WHERE agent_id=?').get(a) as { n: number }).n).toBe(1);
    expect(audits(a, 'connector.wake_running')).toBe(1);
    expect(wakeAudits(a)).toBe(1);
  });
  it('a usage pause is audited once, and running again in the same run is not a new start', async () => {
    const w = await world('wake-pause'), a = w.agent('pause agent');
    const run = { agent_id: a, state: 'running', run: 'run-p', task: 'task_p', session_id: 'sess-p' };
    await cn('POST', '/wake/report', w.appKey, run);
    const started = app.connector.wakeRuns(w.pc)[0]!.started_at;
    await later();
    await cn('POST', '/wake/report', w.appKey, { ...run, state: 'paused_usage', resumes_at: Date.now() + 60_000 });
    await cn('POST', '/wake/report', w.appKey, run);
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', started_at: started });
    expect(audits(a, 'connector.wake_running')).toBe(1);
    expect(audits(a, 'connector.wake_paused_usage')).toBe(1);
  });
  it('a late end of an earlier run never ends the run that followed it', async () => {
    const w = await world('wake-late'), a = w.agent('late agent');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', run: 'run-1', task: 'task_1', session_id: 'sess-1' });
    await later();
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', run: 'run-2', task: 'task_1', session_id: 'sess-1' });
    const second = app.connector.wakeRuns(w.pc)[0]!;
    expect(audits(a, 'connector.wake_running')).toBe(2);
    expect((await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', run: 'run-1', task: 'task_1', session_id: 'sess-1' })).body).toEqual({ ok: true });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', started_at: second.started_at });
    expect(audits(a, 'connector.wake_ended')).toBe(0);
    // Its own end does end it.
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', run: 'run-2', task: 'task_1', session_id: 'sess-1' });
    expect(app.connector.wakeRuns(w.pc)[0]!.state).toBe('ended');
    expect(audits(a, 'connector.wake_ended')).toBe(1);
  });

  it('does not replace the current run with a delayed heartbeat or wait from a superseded attempt', async () => {
    const w = await world('wake-delayed-heartbeat'), a = w.agent('heartbeat agent');
    const report = (body: Record<string, unknown>) => cn('POST', '/wake/report', w.appKey, { agent_id: a, ...body });
    const first = { run: 'run-before', task: 'task_before', session_id: 'session-before' };
    const second = { run: 'run-current', task: 'task_current', session_id: 'session-current' };
    const now = Date.now();
    expect((await report({ ...first, state: 'running', last_activity: now })).status).toBe(200);
    expect((await report({ ...second, state: 'running', last_activity: now + 5 })).status).toBe(200);
    expect((await report({ ...first, state: 'waiting', waiting_on: first.task })).status).toBe(200);
    expect((await report({ ...first, state: 'running', last_activity: now + 1 })).status).toBe(200);
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({
      state: 'running', run_id: second.run, task: second.task, waiting_on: null, last_activity_at: now + 5,
    });
    expect(audits(a, 'connector.wake_running')).toBe(2);
  });

  it('does not resurrect a stopped run when a heartbeat arrives before its replacement starts', async () => {
    const w = await world('wake-stopped-heartbeat'), a = w.agent('stopped agent');
    const data = { agent_id: a, run: 'run-stopped', task: 'task_current', session_id: 'session-current' };
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'running' });
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'stopped' });
    expect((await cn('POST', '/wake/report', w.appKey, { ...data, state: 'running' })).status).toBe(200);
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'stopped', run_id: data.run });
    expect(audits(a, 'connector.wake_running')).toBe(1);
  });

  it('keeps the existing pause deadline and most recent activity when another item queues', async () => {
    const w = await world('wake-paused-wait'), a = w.agent('paused agent');
    const data = { agent_id: a, run: 'run-paused', task: 'task_current', session_id: 'session-current' };
    const now = Date.now(), deadline = now + 60_000;
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'paused_usage', problem: 'rate_limited', last_activity: now, resumes_at: deadline });
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'waiting', waiting_on: 'task_next', last_activity: now - 20 });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({
      state: 'paused_usage', run_id: data.run, problem: 'rate_limited', last_activity_at: now, resumes_at: deadline, waiting_on: 'task_next',
    });
  });

  it('keeps a usage pause when an older heartbeat arrives for the same run', async () => {
    const w = await world('wake-paused-heartbeat'), a = w.agent('paused agent');
    const data = { agent_id: a, run: 'run-paused', task: 'task_current' };
    const now = Date.now(), deadline = now + 60_000;
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'running', last_activity: now - 20 });
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'paused_usage', problem: 'rate_limited', resumes_at: deadline });
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'running', last_activity: now - 30 });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'paused_usage', problem: 'rate_limited', resumes_at: deadline });
    await cn('POST', '/wake/report', w.appKey, { ...data, state: 'running', last_activity: now });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', problem: null, resumes_at: null });
  });

  it('keeps a bounded durable history of superseded attempt IDs per agent', async () => {
    const w = await world('wake-attempt-history'), a = w.agent('history agent');
    for (let i = 0; i < 68; i++) app.connector.wakeReport(w.pc, { agent_id: a, state: 'running', run: 'wake-history-' + i });
    const retired = app.db.prepare('SELECT run_id FROM retired_wake_attempts_by_pc WHERE agent_id=? ORDER BY sequence DESC')
      .all(a).map((row) => row.run_id);
    expect(retired).toHaveLength(64);
    expect(retired[0]).toBe('wake-history-66');
    app.connector.wakeReport(w.pc, { agent_id: a, state: 'paused_usage', run: 'wake-history-66', resumes_at: Date.now() + 60_000 });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ run_id: 'wake-history-67', state: 'running' });
  });
  it('without run ids, the task and session tell the runs apart', async () => {
    const w = await world('wake-late-old'), a = w.agent('old late agent');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_a', session_id: 'sess-a' });
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', task: 'task_a', session_id: 'sess-a' });
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_b', session_id: 'sess-b' });
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'stopped', task: 'task_a', session_id: 'sess-a' });
    expect(app.connector.wakeRuns(w.pc)[0]).toMatchObject({ state: 'running', task: 'task_b', session_id: 'sess-b' });
  });
});

describe('a connector too old for delivery orders', () => {
  it('is sent none: the order waits on the hub, the item reads connector too old, and it goes out once the PC updates', async () => {
    const w = await world('wake-old'), a = w.agent('old agent');
    expect((await cn('POST', '/check-in', w.appKey, { version: '0.9.3' })).status).toBe(200);
    const seen: { reason: string | null; tasks: (string | undefined)[] }[] = [];
    const saved = app.connector.onDelivery;
    app.connector.onDelivery = (agent, items, o) => { if (agent === a) seen.push({ reason: o.delivered ? null : o.reason, tasks: items.map((i) => i.task) }); saved?.(agent, items, o); };
    try {
      expect(app.connector.deliver(a, { notice: 'task_assigned', task: 'task_old' })?.order).toBeTruthy();
      expect(seen).toEqual([{ reason: 'connector_too_old', tasks: ['task_old'] }]);
    } finally { app.connector.onDelivery = saved; }
    expect((await cn('GET', '/orders', w.appKey)).body.orders.filter((o: any) => o.kind === 'deliver')).toEqual([]);
    expect((await cn('POST', '/check-in', w.appKey, { version: '0.9.3' })).body.orders).toBe(0);
    // A reset or a Stop is refused with the version to update to.
    const reset = await api('POST', `/agents/${a}/reset`, {});
    expect(reset.status).toBe(409);
    expect(reset.body.message).toContain('0.9.4');
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_old' });
    expect((await api('POST', `/agents/${a}/wake/stop`, {})).status).toBe(409);
    // The PC updates: the waiting order goes out on its next fetch.
    expect((await cn('POST', '/check-in', w.appKey, { version: '0.9.4' })).body.orders).toBe(1);
    expect((await cn('GET', '/orders', w.appKey)).body.orders.filter((o: any) => o.kind === 'deliver')).toHaveLength(1);
  });
});

describe("the operator's Stop", () => {
  it('sends one stop order to the PC of the run, audited, and refuses an agent with no live run', async () => {
    const w = await world('wake-stop'), a = w.agent('stop agent');
    expect((await api('GET', `/agents/${a}/wake`)).body).toEqual({ run: null, runs: [] });
    expect((await api('POST', `/agents/${a}/wake/stop`, {})).status).toBe(409);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_s', session_id: 'sess-s', last_activity: Date.now() });
    expect((await api('GET', `/agents/${a}/wake`)).body.run).toMatchObject({ agent_id: a, state: 'running', task: 'task_s', pc: w.pc, no_activity: false });
    const r = await api('POST', `/agents/${a}/wake/stop`, {});
    expect(r.status).toBe(200);
    // A second click while the order is open is the same order.
    expect((await api('POST', `/agents/${a}/wake/stop`, {})).body.order).toBe(r.body.order);
    const o = app.db.prepare('SELECT machine_id, kind, payload, created_by FROM pc_actions WHERE id=?').get(r.body.order) as { machine_id: string; kind: string; payload: string; created_by: string };
    expect(o).toMatchObject({ machine_id: w.pc, kind: 'deliver' });
    expect(JSON.parse(o.payload)).toEqual({ agent_id: a, items: [], reason: 'stop' });
    expect(o.created_by).toMatch(/^operator:/);
    expect(audits(a, 'connector.wake_stop')).toBe(1);
    // The connector fetches it like any order.
    expect((await cn('GET', '/orders', w.appKey)).body.orders.some((x: any) => x.id === r.body.order && x.payload.reason === 'stop')).toBe(true);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'stopped', task: 'task_s', session_id: 'sess-s' });
    expect((await api('POST', `/agents/${a}/wake/stop`, {})).status).toBe(409);
    expect((await api('POST', '/agents/agent_nobody/wake/stop', {})).status).toBe(404);
  });

  it('lets the operator retry the held assignment after a tool denial, without stopping an exited process', async () => {
    const w = await world('wake-denied-retry'), a = w.agent('permission retry agent');
    const saved = app.connector.turns;
    app.connector.turns = { held: () => [{ task_id: 'task_other', phase: 'queued' }, { task_id: 'task_denied', phase: 'queued' }], open: () => true };
    try {
      await cn('POST', '/check-in', w.appKey, { version: '1.0.16' });
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_denied' });
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'needs_approval', task: 'task_denied', denial: { tool: 'Write' } });
      expect(app.connector.runOf(a).live).toBe(false);
      expect((await api('POST', `/agents/${a}/wake/stop`, {})).status).toBe(409);
      const again = await api('POST', `/agents/${a}/wake/again`, {});
      expect(again.status).toBe(200);
      expect(again.body.task).toBe('task_denied');
      expect((await api('POST', `/agents/${a}/wake/again`, {})).body.order).toBe(again.body.order);
      expect((await cn('GET', '/orders', w.appKey)).body.orders).toMatchObject([
        { id: again.body.order, payload: { agent_id: a, items: [{ notice: 'task_assigned', task: 'task_denied' }] } },
      ]);
    } finally { app.connector.turns = saved; }
  });

  it('rejects a stale console Stop and keeps queued Stops scoped to the run the operator saw', async () => {
    const w = await world('wake-scoped-stop'), a = w.agent('stop attempt agent');
    await cn('POST', '/check-in', w.appKey, { version: '1.0.19' });
    const route = `/agents/${a}/wake`;
    const report = (run: string) => cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_scope', run });
    await report('run-first');
    expect((await api('GET', route)).body.run.run_id).toBe('run-first');
    expect((await api('POST', route + '/stop', { run_id: 'run-first' })).status).toBe(200);
    await report('run-second');
    expect((await api('POST', route + '/stop', { run_id: 'run-first' })).status).toBe(409);
    expect((await api('POST', route + '/stop', { run_id: 'run-second' })).status).toBe(200);
    const orders = (await cn('GET', '/orders', w.appKey)).body.orders;
    expect(orders.map((order: { payload: { run: string } }) => order.payload.run)).toEqual(['run-first', 'run-second']);
  });
});

describe('the delivery queue and pending operator requests', () => {
  it('does not fold a new notice into an expired order', async () => {
    const w = await world('wake-expired-fold'), a = w.agent('delivery expiry agent');
    await cn('POST', '/check-in', w.appKey, { version: '1.0.16' });
    const old = app.connector.deliver(a, { notice: 'request' })!;
    app.db.prepare('UPDATE pc_actions SET expires_at=? WHERE id=?').run(Date.now() - 1_000, old.order);
    const fresh = app.connector.deliver(a, { notice: 'request' })!;
    expect(fresh.folded).toBe(false);
    expect(fresh.order).not.toBe(old.order);
    const orders = (await cn('GET', '/orders', w.appKey)).body.orders;
    expect(orders.map((order: { id: string }) => order.id)).toEqual([fresh.order]);
  });

  it('spills a full batch, deduplicates retries, and keeps distinct task grants in separate orders', async () => {
    const w = await world('wake-spill'), a = w.agent('delivery burst agent');
    await cn('POST', '/check-in', w.appKey, { version: '1.0.16' });
    const previous = app.connector.contrib;
    app.connector.contrib = { ...previous, notices: new Map([...previous.notices,
      ['fixture_module_first', { wake: true }], ['fixture_module_second', { wake: true }]]) };
    try {
      const kinds = [...TURN_NOTICES, 'message', 'fixture_module_first', 'fixture_module_second'];
      for (const notice of kinds) expect(app.connector.deliver(a, { notice, from: 'operator' })).toBeTruthy();
      expect(app.connector.deliver(a, { notice: kinds[0]!, from: 'operator' })?.folded).toBe(true);
      const tasks = Array.from({ length: 22 }, (_, i) => 'task_' + i);
      for (const task of tasks) expect(app.connector.deliver(a, { notice: 'task_assigned', task })?.folded).toBe(false);
      const orders = (await cn('GET', '/orders', w.appKey)).body.orders;
      const batches = orders.map((o: { payload: { items: { notice: string; task?: string }[] } }) => o.payload.items) as { notice: string; task?: string }[][];
      const inbox = batches.filter((batch) => !batch[0]?.task);
      expect(inbox.map((batch) => batch.length)).toEqual([20, kinds.length - 20]);
      expect(inbox.flat().map((item) => item.notice)).toEqual(kinds);
      expect(batches.filter((batch) => batch[0]?.task)).toEqual(tasks.map((task) => [{ notice: 'task_assigned', task }]));
    } finally { app.connector.contrib = previous; }
  });

  it('retries an accepted request before any task exists and keeps another team’s pause out of its delivery', async () => {
    const w = await world('wake-first-request'), a = w.agent('shared request agent');
    const credential = app.db.prepare("SELECT id FROM credentials WHERE agent_id=? AND kind='session_key'").get(a) as { id: string };
    const make = (name: string) => {
      const id = app.teams.create({ name, goal: 'Check the sample', members: [{ agent_id: a, role: 'coordinator', credential_id: credential.id }] }, sys).id;
      app.teams.start(id, sys);
      return id;
    };
    await cn('POST', '/check-in', w.appKey, { version: '1.0.16' });
    const paused = make('Paused request team'), active = make('Active request team');
    app.teams.pause(paused, 'admin', sys);
    expect((await api('POST', '/asks', { team_id: active, text: 'Check the next receipt.' })).status).toBe(200);
    const first = (await cn('GET', '/orders', w.appKey)).body.orders[0];
    expect(first.payload.items).toEqual([{ notice: 'request' }]);
    await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', problem: 'claude_signed_out' });
    expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a })).body).toMatchObject({ pending_requests: 1, paused: false });
    expect((await api('POST', `/agents/${a}/wake/again`, { team_id: paused })).status).toBe(409);
    const retry = await api('POST', `/agents/${a}/wake/again`, { team_id: active });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ pc: w.pc, task: null });
    expect(retry.body.order).not.toBe(first.id);
  });
});

describe('the completion check after a run', () => {
  it('says what the agent still holds and whether the task is open, from the hub\'s task turns', async () => {
    const w = await world('wake-check'), a = w.agent('check agent');
    expect(app.connector.turns).not.toBeNull();
    const saved = app.connector.turns;
    app.connector.turns = { held: () => [{ task_id: 'task_open', phase: 'queued' }], open: (t) => t === 'task_open' };
    try {
      expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a, task: 'task_open' })).body).toEqual({ held: [{ task: 'task_open', phase: 'queued' }], pending: 0, pending_requests: 0, task_open: true, paused: false });
      expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a, task: 'task_done' })).body.task_open).toBe(false);
      expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a })).body.task_open).toBeNull();
    } finally { app.connector.turns = saved; }
    const other = await world('wake-check-other');
    expect((await cn('POST', '/wake/check', other.appKey, { agent_id: a })).status).toBe(404);
  });
  it('reads the real turns: a task nobody holds is not open, and an agent with none holds nothing', async () => {
    const w = await world('wake-real'), a = w.agent('real agent');
    expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a, task: 'task_nonexistent' })).body).toEqual({ held: [], pending: 0, pending_requests: 0, task_open: false, paused: false });
  });
  it('counts the work the agent was sent and has not confirmed, so a turn that ended early is followed by one more', async () => {
    const w = await world('wake-pending'), a = w.agent('pending agent');
    const add = (id: string) => app.db.prepare("INSERT INTO work_items(id,agent_id,team_id,kind,priority,ref_id,trust,created_at) VALUES (?,?,NULL,'message',2,?,'L2',?)").run(id, a, `ref_${id}`, Date.now());
    add('item_p1'); add('item_p2');
    expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a })).body.pending).toBe(2);
    app.db.prepare("UPDATE work_items SET acked_at=? WHERE id='item_p1'").run(Date.now());
    expect((await cn('POST', '/wake/check', w.appKey, { agent_id: a })).body.pending).toBe(1);
  });
  it('a run the connector started by itself (a refused item offered again) is a delivery: the "not delivered" reason of the task ends', async () => {
    const w = await world('wake-redeliver'), a = w.agent('redeliver agent');
    const seen: string[] = [], saved = app.connector.turns;
    app.connector.turns = { held: () => [], open: () => true, delivered: (t, ag) => { seen.push(`${t}:${ag}`); return true; } };
    try {
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r1', session_id: 's-1', last_activity: Date.now() });
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_r1', session_id: 's-1', last_activity: Date.now() + 1000 });
      expect(seen).toEqual([`task_r1:${a}`]); // once, at the start, not at each heartbeat
    } finally { app.connector.turns = saved; }
  });
});

describe("the operator's Wake again", () => {
  it('sends one delivery of the held task with its own notice, audited; refuses with nothing held or a live run; the failed state clears once a run reports', async () => {
    const w = await world('wake-again'), a = w.agent('again agent');
    const saved = app.connector.turns;
    let held: { task_id: string; phase: string }[] = [];
    app.connector.turns = { ...saved!, held: (x) => (x === a ? held : saved!.held(x)) };
    try {
      // Nothing held: nothing to wake it for.
      const none = await api('POST', `/agents/${a}/wake/again`, {});
      expect(none.status).toBe(409);
      expect(none.body.message).toContain('Nothing waits on this agent');
      // The last wake failed because Claude Code was signed out: the agent list says so.
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'ended', task: 'task_wa', problem: 'claude_signed_out' });
      expect((await api('GET', '/agents')).body.agents.find((x: any) => x.id === a).wake_block).toMatchObject({ problem: 'claude_signed_out', pc: w.pc, pc_name: 'wake-again' });
      held = [{ task_id: 'task_wa', phase: 'review' }];
      expect((await api('POST', `/agents/${a}/wake/again`, { task_id: 'task_other' })).status).toBe(409);
      expect((await api('POST', `/agents/${a}/wake/again`, { task_id: 'task_wa', extra: 1 })).status).toBe(400);
      const r = await api('POST', `/agents/${a}/wake/again`, {});
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ task: 'task_wa', pc: w.pc, pc_name: 'wake-again' });
      const o = app.db.prepare('SELECT machine_id, kind, payload, created_by FROM pc_actions WHERE id=?').get(r.body.order) as { machine_id: string; kind: string; payload: string; created_by: string };
      expect(o).toMatchObject({ machine_id: w.pc, kind: 'deliver' });
      expect(JSON.parse(o.payload).items).toEqual([expect.objectContaining({ notice: 'review_requested', task: 'task_wa' })]);
      expect(audits(a, 'connector.wake_again')).toBe(1);
      // The PC fetches it like any order.
      expect((await cn('GET', '/orders', w.appKey)).body.orders.some((x: any) => x.id === r.body.order)).toBe(true);
      // The wake runs: the failed state clears with that report, and a live run refuses another wake.
      await cn('POST', '/wake/report', w.appKey, { agent_id: a, state: 'running', task: 'task_wa', session_id: 'sess-wa', last_activity: Date.now() });
      expect((await api('GET', '/agents')).body.agents.find((x: any) => x.id === a).wake_block).toBeNull();
      const live = await api('POST', `/agents/${a}/wake/again`, {});
      expect(live.status).toBe(409);
      expect(live.body.message).toContain('woken turn now');
      // Admins only, and an unknown agent is not found.
      expect((await api('POST', '/agents/agent_nobody/wake/again', {})).status).toBe(404);
    } finally { app.connector.turns = saved; }
  });
});
