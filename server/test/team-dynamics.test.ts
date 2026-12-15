/**
 * Team dynamics (docs/team-dynamics.md): the operator switches a team's way of working. Over the admin API, MCP and the
 * connector API: Broker's relayed task creation, standby (held wakes, reading only, held or returned tasks), the switch
 * back, models restored, the save checks, an open move, a team that never switched, and saved copies.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
// @ts-expect-error plain JS helper of the PC's connector
import { validateOrder } from '../../deploy/client/connector/orders.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, admin: { cookie: string; csrf: string };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ok200 = async (method: string, path: string, body?: unknown) => {
  const r = await api(method, path, body);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};

type Res = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
const clients: Client[] = [];
const code = (r: Res) => (!r.isError ? 'ok' : r.structuredContent?.error ?? (/^invalid_argument: |Input validation error/.test(r.content[0]?.text ?? '') ? 'invalid_argument' : 'error'));
const ok = (r: Res) => { expect(r.isError, JSON.stringify(r.structuredContent ?? r.content)).toBeFalsy(); return r.structuredContent; };

let n = 0;
interface Agent { id: string; call: Call }
/** A running team on one PC (connector 1.0.6), one agent per name, each logged in over MCP. `setUp`: the agent's role. */
const setup = async <K extends string>(roles: Record<K, [label: string, role: string, setUp?: string]>, o: { project?: string; start?: boolean } = {}) => {
  const i = ++n;
  const pc = (await ok200('POST', '/pcs', { name: `dyn-pc-${i}` })).pc.id as string;
  const appKey = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 20 }, sys).secret;
  expect((await cn('POST', '/check-in', appKey, { version: '1.0.6', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [], auto_update: true, remote_cleanup: true })).status).toBe(200);
  const agents = {} as Record<K, Agent>;
  const members: { agent_id: string; role: string }[] = [];
  for (const [name, [label, role, setUp]] of Object.entries(roles) as [K, [string, string, string?]][]) {
    const a = app.keys.createAgent(`T${i} · ${label}`, null, sys);
    if (setUp) await ok200('PATCH', `/agents/${a.id}`, { role: setUp });
    const secret = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys).secret;
    members.push({ agent_id: a.id, role });
    const c = new Client({ name: 'claude-code', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
    clients.push(c);
    const login = (await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as unknown as Res;
    const token = ok(login).session_token as string;
    agents[name] = { id: a.id, call: (async (tool, args = {}) => (await c.callTool({ name: tool, arguments: { session_token: token, ...args } })) as never) as Call };
  }
  const made = await ok200('POST', '/teams', { name: `dynamics ${i}`, goal: 'ship it', members, ...(o.project ? { project_id: o.project } : {}) });
  const id = made.team.id as string;
  if (o.start !== false) await ok200('POST', `/teams/${id}/start`);
  return { id, pc, appKey, project: app.teams.mustTeam(id).project_id!, ...agents };
};
const dev4 = { lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], dev2: ['Developer 2', 'worker'], rev: ['Code Reviewer', 'reviewer'] } as const satisfies Record<string, readonly [string, string]>;
const squad = () => setup(dev4 as unknown as Record<keyof typeof dev4, [string, string]>);

const switchTo = (teamId: string, choice: Record<string, unknown>) => ok200('POST', `/teams/${teamId}/dynamic`, choice);
const preview = async (teamId: string, choice: Record<string, unknown>) => (await ok200('POST', `/teams/${teamId}/dynamic/preview`, choice)).preview;
const task = (id: string) => app.db.prepare('SELECT status, assignee_agent_id, version FROM tasks WHERE id=?').get(id) as { status: string; assignee_agent_id: string | null; version: number };
/** A task the coordinator relays from the operator, assigned to a worker. */
const give = async (lead: Agent, teamId: string, to: Agent, title: string) => {
  const made = ok(await lead.call('task_create', { team_id: teamId, title, operator_request: { source: 'chat with operator', start_now: true } })).task;
  ok(await lead.call('task_assign', { task_id: made.id, version: made.version, agent_id: to.id }));
  return made.id as string;
};
const start = async (a: Agent, id: string) => a.call('task_start', { task_id: id, version: task(id).version });
const notices = (agentId: string, since = 0) => app.db.prepare('SELECT seq, kind, body FROM agent_notices WHERE agent_id=? AND seq>? ORDER BY seq').all(agentId, since) as { seq: number; kind: string; body: string }[];
const lastSeq = (agentId: string) => notices(agentId).at(-1)?.seq ?? 0;
/** The agent confirms its standby notice, which ends its time to write a handout. */
const ackStandby = async (a: Agent) => ok(await a.call('session_ack', { notice_seq: lastSeq(a.id) }));
const standbyState = (teamId: string, a: Agent) => app.teams.dynamics.state(teamId, a.id);
const orders = (agentId: string) => (app.db.prepare("SELECT state, payload FROM pc_actions WHERE kind='deliver' AND agent_id=?").all(agentId) as { state: string; payload: string }[]).map((r) => ({ state: r.state, ...(JSON.parse(r.payload) as { items: { notice: string }[] }) }));

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahdyn-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
});
afterAll(async () => { for (const c of clients) await c.close(); await app.close(); });

describe('a team that never switched', () => {
  it('set to Development, Balanced, changes no rule, setting, playbook or notice', async () => {
    const t = await squad();
    const rules = () => app.db.prepare('SELECT policy_id, effect, actions, resource FROM permission_rules WHERE team_id=? ORDER BY policy_id, resource, actions').all(t.id);
    const people = [t.lead, t.dev, t.dev2, t.rev];
    const snapshot = () => ({
      rules: rules(),
      settings: app.db.prepare('SELECT max_review_rounds, coordinator_reviews, close_on_approve, coordinator_decides_blueprint FROM teams WHERE id=?').get(t.id),
      playbooks: (['coordinator', 'worker', 'worker', 'reviewer'] as const).map((role, i) => app.teams.playbook(t.id, role, people[i]!.id)),
      notices: people.map((a) => notices(a.id).length),
      review: app.teams.reviewPolicy(t.id),
    });
    const before = snapshot();
    expect((await ok200('GET', `/teams/${t.id}/dynamic`)).dynamic).toMatchObject({ kind: 'development', pace: 'balanced', label: 'Development, Balanced', tuned: false, standby: 0 });
    const p = await preview(t.id, { kind: 'development', pace: 'balanced' });
    expect(p).toMatchObject({ blockers: [], standby: [], back: [], rights: [], settings: [], models: [], tasks: [] });
    await switchTo(t.id, { kind: 'development', pace: 'balanced' });
    expect(snapshot()).toEqual(before);
    expect(ok(await t.lead.call('team_info')).teams[0].playbook).toBe(before.playbooks[0]);
  });
});

describe('Broker', () => {
  it('lets the coordinator create tasks only from the operator\'s request, and propose nothing', async () => {
    const t = await squad();
    const version = () => ok(read).project.version as number;
    let read = await t.lead.call('bp_read', {});
    const proposal = { ops: [{ op: 'upsert', key: 'DYN', kind: 'module', title: 'Dynamics' }, { op: 'upsert', key: 'FR-DYN-01', kind: 'fr', parent_key: 'DYN', title: 'A new thing', status: 'agreed' }] };
    const asBefore = ok(await t.lead.call('bp_write', { version: version(), check: true, ...proposal }));
    expect(asBefore.outcome, JSON.stringify(asBefore)).toBe('propose');

    const r = await switchTo(t.id, { kind: 'broker', pace: 'balanced' });
    expect(r.preview.standby.map((m: { agent_id: string }) => m.agent_id)).toEqual([t.rev.id]);
    expect(r.team.dynamic.label).toBe('Broker, Balanced');

    const plain = await t.lead.call('task_create', { team_id: t.id, title: 'My own idea' });
    expect(code(plain)).toBe('denied');
    expect(plain.content[0]!.text).toContain('operator_request');
    const relayed = ok(await t.lead.call('task_create', { team_id: t.id, title: 'What the operator asked', operator_request: { source: 'chat with operator', start_now: true } }));
    expect(relayed.task.status).toBe('open');
    read = await t.lead.call('bp_read', {});
    const refused = await t.lead.call('bp_write', { version: version(), ...proposal });
    expect(code(refused)).toBe('denied');
    expect(refused.content[0]!.text).toContain('does not propose');
    expect(ok(await t.lead.call('bp_write', { version: version(), check: true, ...proposal })).outcome).toBe('refused');
    expect(ok(await t.lead.call('team_info')).teams[0].playbook).toContain('You are a broker');

    // Back in Development the coordinator works as before.
    await switchTo(t.id, { kind: 'development', pace: 'balanced' });
    ok(await t.lead.call('task_create', { team_id: t.id, title: 'My own idea', found_from: 'team' }));
    read = await t.lead.call('bp_read', {});
    expect(ok(await t.lead.call('bp_write', { version: version(), check: true, ...proposal })).outcome).toBe('propose');
  });
});

describe('Planning: standby', () => {
  it('puts the developers and the Release Manager on standby, holds their wakes and lets them only read; Development brings them back', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], rm: ['Release Manager', 'worker', 'release_manager'], spec: ['Specification Reviewer', 'reviewer', 'specification_reviewer'], rev: ['Code Reviewer', 'reviewer'] });
    const held = await give(t.lead, t.id, t.dev, 'Build the parser');
    ok(await start(t.dev, held));
    const queued = await give(t.lead, t.id, t.rm, 'Release it');
    const agentsBefore = app.db.prepare('SELECT id, status FROM agents ORDER BY id').all();

    const p = await preview(t.id, { kind: 'planning', pace: 'balanced' });
    expect(p.standby.map((m: { agent_id: string }) => m.agent_id).sort()).toEqual([t.dev.id, t.rm.id, t.rev.id].sort());
    expect(p.active.map((m: { agent_id: string }) => m.agent_id).sort()).toEqual([t.lead.id, t.spec.id].sort());
    expect(p.tasks.map((k: { id: string }) => k.id).sort()).toEqual([held, queued].sort());
    expect(p.blockers).toEqual([]);
    // Where one reviewer stays: who it can be, and the hub's pick (the Specification Reviewer).
    expect(p.choices).toEqual([{ role: 'reviewer', picked: t.spec.id, candidates: expect.arrayContaining([t.spec.id, t.rev.id].map((agent_id) => expect.objectContaining({ agent_id, last_activity_at: expect.any(Number) }))) }]);
    expect(p.nobody).toEqual([]);
    const since = lastSeq(t.dev.id);
    await switchTo(t.id, { kind: 'planning', pace: 'balanced' });
    expect(notices(t.dev.id, since).filter((x) => x.kind === 'standby_stop')).toHaveLength(1);

    // The time to write a handout: the one wake that asks for it goes, and the task still takes progress.
    expect(standbyState(t.id, t.dev)).toBe('stopping');
    const shown = async (a: Agent) => (await ok200('GET', `/teams/${t.id}`)).team.members.find((m: { agent_id: string }) => m.agent_id === a.id);
    expect(await shown(t.dev)).toMatchObject({ standby: true, standby_stopping: true, standby_deadline: expect.any(Number), standby_since: null, held_tasks: 1 });
    expect(await shown(t.lead)).toMatchObject({ standby: false, standby_deadline: null, standby_since: null, held_tasks: 0 });
    const first = (await cn('GET', '/orders', t.appKey)).body.orders as { payload: { agent_id: string; items: { notice: string }[] } }[];
    expect(first.filter((o) => o.payload.agent_id === t.dev.id).flatMap((o) => o.payload.items.map((i) => i.notice))).toContain('standby_stop');
    ok(await t.dev.call('task_progress', { task_id: held, note: 'Handout: the tokenizer is done, the tree is next.' }));
    await ackStandby(t.dev);
    expect(standbyState(t.id, t.dev)).toBe('standby');
    expect(await shown(t.dev)).toMatchObject({ standby_stopping: false, standby_deadline: null, standby_since: expect.any(Number), held_tasks: 1 });
    // The Release Manager never confirms: the time runs out.
    app.db.prepare('UPDATE team_members SET standby_deadline=? WHERE team_id=? AND agent_id=?').run(Date.now() - 1, t.id, t.rm.id);
    app.teams.tick();
    expect(standbyState(t.id, t.rm)).toBe('standby');

    for (const a of [t.dev, t.rm]) {
      // No wake, for a task, a message, Start team or a queued order.
      expect(app.connector.deliver(a.id, { notice: 'task_assigned', task: held })).toBeNull();
      expect(app.connector.deliver(a.id, { notice: 'message', from: 'operator' })).toBeNull();
      expect(app.connector.deliverReason(a.id, 'team_start')).toEqual({ order: null, why: 'standby' });
      expect((await cn('POST', '/wake/check', t.appKey, { agent_id: a.id })).body).toMatchObject({ paused: true, held: [], pending: 0 });
      // It reads its team, tasks and handout.
      const info = ok(await a.call('team_info')).teams[0];
      expect(info.way_of_working).toBe('Planning, Balanced');
      expect(info.members.find((m: { agent_id: string }) => m.agent_id === a.id).standby).toBe(true);
      expect(info.playbook).toContain('You are on standby');
      ok(await a.call('task_list'));
      ok(await a.call('task_list', { task_id: a === t.dev ? held : queued }));
      ok(await a.call('checkout_status'));
      ok(await a.call('session_whoami'));
      // Everything that changes the team is refused.
      for (const r of [await start(a, a === t.dev ? held : queued), await a.call('bp_write', { version: 1, ops: [{ op: 'upsert', key: 'FR-DYN-02', kind: 'fr', title: 'x' }] }), await a.call('task_progress', { task_id: held, note: 'more' })]) {
        expect(code(r)).toBe('invalid_state');
        expect(r.content[0]!.text).toContain('on standby in this dynamic');
      }
    }
    // An order queued before the switch is not handed out either.
    app.db.prepare("UPDATE pc_actions SET state='queued', handed_at=NULL, fetched_at=NULL WHERE kind='deliver' AND agent_id=?").run(t.dev.id);
    expect(((await cn('GET', '/orders', t.appKey)).body.orders as { payload: { agent_id: string } }[]).filter((o) => o.payload.agent_id === t.dev.id)).toEqual([]);
    // Held: the tasks stay theirs, no new work reaches them, and a checkout's return does not end a standby.
    expect(task(held)).toMatchObject({ status: 'in_progress', assignee_agent_id: t.dev.id });
    expect(task(queued)).toMatchObject({ assignee_agent_id: t.rm.id });
    app.teams.setAway(t.dev.id, null);
    expect(standbyState(t.id, t.dev)).toBe('standby');
    const other = ok(await t.lead.call('task_create', { team_id: t.id, title: 'A design', operator_request: { source: 'chat', start_now: true } })).task;
    const no = await t.lead.call('task_assign', { task_id: other.id, version: other.version, agent_id: t.dev.id });
    expect(code(no)).toBe('agent_away');
    expect(no.content[0]!.text).toContain('on standby');
    app.db.prepare('UPDATE tasks SET lease_expires_at=? WHERE id=?').run(Date.now() - 3600_000, held);
    app.teams.tick();
    expect(task(held)).toMatchObject({ status: 'in_progress', assignee_agent_id: t.dev.id });

    // Back to Development: one notice each, the held tasks are theirs again, and no agent was created or retired.
    const marks = { dev: lastSeq(t.dev.id), rm: lastSeq(t.rm.id), rev: lastSeq(t.rev.id) };
    const back = await switchTo(t.id, { kind: 'development', pace: 'balanced' });
    expect(back.preview.back.map((m: { agent_id: string }) => m.agent_id).sort()).toEqual([t.dev.id, t.rm.id, t.rev.id].sort());
    for (const k of ['dev', 'rm', 'rev'] as const) {
      const got = notices(t[k].id, marks[k]).filter((x) => x.kind !== 'permissions_changed');
      expect(got.map((x) => x.kind)).toEqual([k === 'rev' ? 'standby_ended' : 'standby_resumed']);
      expect(standbyState(t.id, t[k])).toBeNull();
    }
    expect(app.db.prepare('SELECT id, status FROM agents ORDER BY id').all()).toEqual(agentsBefore);
    expect(task(held)).toMatchObject({ status: 'in_progress', assignee_agent_id: t.dev.id });
    ok(await t.dev.call('task_progress', { task_id: held, note: 'Carrying on.' }));
    ok(await start(t.rm, queued));
    expect(orders(t.dev.id).flatMap((o) => o.items.map((i) => i.notice))).toContain('standby_resumed');
    const audit = (app.db.prepare("SELECT details FROM audit_events WHERE action='team.dynamic' AND target_id=? ORDER BY created_at, rowid").all(t.id) as { details: string }[]).map((r) => JSON.parse(r.details));
    expect(audit[0]).toMatchObject({ from: 'Development, Balanced', to: 'Planning, Balanced', tasks: 'hold', returned: [] });
    expect(audit[0].held.sort()).toEqual([held, queued].sort());
    expect(audit[1]).toMatchObject({ from: 'Planning, Balanced', to: 'Development, Balanced' });
  });

  it('returns the tasks to the open queue when the operator chooses so, and tells the coordinator', async () => {
    const t = await squad();
    const mine = await give(t.lead, t.id, t.dev2, 'Half done');
    ok(await start(t.dev2, mine));
    const since = lastSeq(t.lead.id);
    await switchTo(t.id, { kind: 'development', pace: 'balanced', active: [t.lead.id, t.dev.id, t.rev.id], tasks: 'return' });
    expect(task(mine)).toMatchObject({ status: 'in_progress', assignee_agent_id: t.dev2.id });
    await ackStandby(t.dev2);
    expect(task(mine)).toMatchObject({ status: 'open', assignee_agent_id: null });
    expect(notices(t.lead.id, since).some((x) => x.kind === 'task_released' && x.body.includes(mine))).toBe(true);
    ok(await t.lead.call('task_assign', { task_id: mine, version: task(mine).version, agent_id: t.dev.id }));
  });

  it('sends a review held by a member going on standby to one who stays', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], a: ['Reviewer A', 'reviewer'], b: ['Reviewer B', 'reviewer'] });
    const id = await give(t.lead, t.id, t.dev, 'Reviewed work');
    ok(await start(t.dev, id));
    ok(await t.dev.call('task_submit', { task_id: id, version: task(id).version, summary: 'Done.' }));
    const reviewer = () => (app.db.prepare('SELECT reviewer_agent_id r FROM tasks WHERE id=?').get(id) as { r: string }).r;
    const [holder, other] = reviewer() === t.a.id ? [t.a, t.b] : [t.b, t.a];
    const choice = { kind: 'development', pace: 'balanced', active: [t.lead.id, t.dev.id, other.id] };
    // The preview names who gets the review.
    expect((await preview(t.id, choice)).tasks).toEqual([expect.objectContaining({ id, agent_id: holder.id, as: 'reviewer', to: other.id })]);
    await switchTo(t.id, choice);
    expect(standbyState(t.id, holder)).toBe('stopping');
    expect(reviewer()).toBe(other.id);
  });
});

describe('models', () => {
  it('restores each agent\'s earlier model when a pace that names none comes back', async () => {
    const t = await squad();
    app.keys.setModel(t.dev.id, 'claude-sonnet', sys);
    const model = (a: Agent) => { const x = app.keys.agent(a.id)!; return [x.model_choice ?? null, x.model_chosen_at != null]; };
    const fast = await switchTo(t.id, { kind: 'development', pace: 'fast', models: { worker: 'claude-haiku' } });
    expect(fast.preview.settings).toContainEqual({ field: 'max_review_rounds', from: expect.any(Number), to: 2 });
    expect(model(t.dev)).toEqual(['claude-haiku', true]);
    expect(model(t.dev2)).toEqual(['claude-haiku', true]);
    expect(model(t.lead)).toEqual([null, false]);
    // A second switch that names a model keeps the first one remembered.
    await switchTo(t.id, { kind: 'development', pace: 'cost_saver', models: { worker: 'claude-opus' } });
    const p = await preview(t.id, { kind: 'development', pace: 'balanced' });
    expect(p.models.map((m: { agent_id: string; to: string | null; restores: boolean }) => [m.agent_id, m.to, m.restores]).sort()).toEqual([[t.dev.id, 'claude-sonnet', true], [t.dev2.id, null, true]].sort());
    await switchTo(t.id, { kind: 'development', pace: 'balanced' });
    expect(model(t.dev)).toEqual(['claude-sonnet', true]);
    expect(model(t.dev2)).toEqual([null, false]);
  });

  it('gives back the team\'s own review settings, and says "(tuned)" after a change by hand', async () => {
    const t = await squad();
    await ok200('PATCH', `/teams/${t.id}`, { max_review_rounds: 4 });
    const current = async () => (await ok200('GET', `/teams/${t.id}/dynamic`)).dynamic;
    await switchTo(t.id, { kind: 'development', pace: 'max_quality' });
    expect(app.teams.mustTeam(t.id)).toMatchObject({ max_review_rounds: 5, coordinator_reviews: 0, close_on_approve: 0 });
    await ok200('PATCH', `/teams/${t.id}`, { max_review_rounds: 7 });
    expect(await current()).toMatchObject({ label: 'Development, Max quality (tuned)', tuned: true, tuned_fields: ['max_review_rounds'] });
    await switchTo(t.id, { kind: 'development', pace: 'balanced' });
    expect(app.teams.mustTeam(t.id).max_review_rounds).toBe(4);
    expect(await current()).toMatchObject({ label: 'Development, Balanced', tuned: false });
  });
});

describe('when a team cannot switch', () => {
  it('refuses while a move is open', async () => {
    const t = await squad(), now = Date.now();
    app.db.prepare("INSERT INTO checkouts(id,team_id,status,created_at,updated_at,expires_at) VALUES (?,?,'rendered',?,?,?)").run(`cko_dyn${n}`, t.id, now, now, now + 86400_000);
    const p = await preview(t.id, { kind: 'planning', pace: 'balanced' });
    expect(p.blockers).toEqual([{ message: expect.stringContaining('open checkout or transfer'), checkout_id: `cko_dyn${n}` }]);
    const r = await api('POST', `/teams/${t.id}/dynamic`, { kind: 'planning', pace: 'balanced' });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.blockers).toEqual(p.blockers);
    expect(standbyState(t.id, t.dev)).toBeNull();
    expect((await ok200('GET', `/teams/${t.id}/dynamic`)).applied).toBeNull();
  });

  it('refuses a choice that leaves no coordinator, or nobody who may review', async () => {
    const t = await squad();
    for (const active of [[t.dev.id, t.rev.id], [t.lead.id, t.dev.id]]) {
      const r = await api('POST', `/teams/${t.id}/dynamic`, { kind: 'development', pace: 'balanced', active });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
    }
    expect((await ok200('GET', `/teams/${t.id}/dynamic`)).dynamic.standby).toBe(0);
  });

  it('refuses a preview that is out of date', async () => {
    const t = await squad(), choice = { kind: 'planning', pace: 'balanced' };
    const old = await preview(t.id, choice);
    expect((await preview(t.id, choice)).stamp).toBe(old.stamp);
    await give(t.lead, t.id, t.dev, 'Arrived after the preview');
    const r = await api('POST', `/teams/${t.id}/dynamic`, { ...choice, stamp: old.stamp });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.message).toContain('changed since this preview');
    expect(standbyState(t.id, t.dev)).toBeNull();
    await switchTo(t.id, { ...choice, stamp: (await preview(t.id, choice)).stamp });
    expect(standbyState(t.id, t.dev)).toBe('stopping');
  });
});

describe('role keys', () => {
  const ids = (list: { agent_id: string }[]) => list.map((m) => m.agent_id).sort();

  it('names members by the role they hold, never by their name or what they say about themselves; a role nobody holds is said', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], named: ['Release Manager', 'worker'], dev: ['Developer', 'worker'], rev: ['Reviewer', 'reviewer'] });
    ok(await t.dev.call('session_describe', { role: 'release_manager' }));
    const choice = { kind: 'research_develop', pace: 'balanced' };
    expect(await preview(t.id, choice)).toMatchObject({ standby: [], nobody: ['release_manager'] });
    // The operator gives the member the role: now it is the Release Manager.
    await ok200('PATCH', `/agents/${t.named.id}`, { role: 'Release Manager' });
    const p = await preview(t.id, choice);
    expect([ids(p.standby), p.nobody]).toEqual([[t.named.id], []]);
    expect((await ok200('GET', `/projects/${t.project}/dynamics`)).role_keys).toEqual(['coordinator', 'release_manager', 'reviewer', 'worker']);
    // A team role of that name holds it too.
    const own = await setup({ lead: ['Coordinator', 'coordinator'], rm: ['Shipper', 'release_manager'], rev: ['Reviewer', 'reviewer'] });
    expect(ids((await preview(own.id, choice)).standby)).toEqual([own.rm.id]);
  });

  it('refuses any other spelling of a role key, capitals included', async () => {
    const t = await squad(), url = `/projects/${t.project}/dynamics`;
    for (const roles of [{ Release_Manager: { active: 'all' } }, { 'release manager': { active: 'all' } }, { reviewer: { active: 'one', prefer: 'Specification_Reviewer' } }]) {
      const r = await api('POST', url, { name: 'Spelled', kind: 'development', pace: 'balanced', changes: { roles } });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
    }
    expect((await api('POST', `/teams/${t.id}/dynamic`, { kind: 'development', pace: 'balanced', models: { Worker: 'claude-haiku' } })).status).toBe(400);
    expect((await ok200('GET', url)).saved).toEqual([]);
  });

  it('gives the one reviewer place of a draft team to the preferred role when it joins last', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer', 'worker'], rev: ['Code Reviewer', 'reviewer'] }, { start: false });
    await switchTo(t.id, { kind: 'planning', pace: 'balanced' });
    expect(app.teams.dynamics.state(t.id, t.rev.id)).toBeNull();
    const spec = app.keys.createAgent(`T${n} · Specification Reviewer`, null, sys);
    await ok200('PATCH', `/agents/${spec.id}`, { role: 'specification_reviewer' });
    app.keys.createSessionKey({ agentId: spec.id, label: 'k', machineId: t.pc }, sys);
    await ok200('POST', `/teams/${t.id}/members`, { agent_id: spec.id, role: 'reviewer' });
    expect([app.teams.dynamics.state(t.id, spec.id), app.teams.dynamics.state(t.id, t.rev.id)]).toEqual([null, 'standby']);
  });

  it('gives a role\'s rights to the members who hold it, and follows when the operator changes a member\'s role', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], rm: ['Shipper', 'worker', 'release_manager'], dev: ['Developer', 'worker'], rev: ['Reviewer', 'reviewer'] });
    const url = `/projects/${t.project}/dynamics`;
    const saved = (await ok200('POST', url, { name: 'Releases', kind: 'development', pace: 'balanced', changes: { roles: { release_manager: { active: 'all', create: 'yes' } } } })).dynamic;
    expect((await preview(t.id, { dynamic_id: saved.id })).rights).toEqual([{ role: 'release_manager', gains: ['task.create'], loses: [] }]);
    await switchTo(t.id, { dynamic_id: saved.id });
    expect(ok(await t.rm.call('task_create', { team_id: t.id, title: 'A release', found_from: 'team' })).task)
      .toMatchObject({ status: 'backlog', preparation: { stage: 'request' } });
    expect(code(await t.rm.call('task_create', { team_id: t.id, title: 'Source omitted' }))).toBe('invalid_argument');
    expect(code(await t.rm.call('task_create', { team_id: t.id, title: 'Relayed request', operator_request: { source: 'chat', start_now: true } }))).toBe('denied');
    expect(code(await t.dev.call('task_create', { team_id: t.id, title: 'Not mine to add' }))).toBe('denied');
    await ok200('PATCH', `/agents/${t.dev.id}`, { role: 'release_manager' });
    ok(await t.dev.call('task_create', { team_id: t.id, title: 'Now it is', found_from: 'team' }));
    await ok200('PATCH', `/agents/${t.dev.id}`, { role: 'developer' });
    expect(code(await t.dev.call('task_create', { team_id: t.id, title: 'And not any more' }))).toBe('denied');
  });
});

describe('the operator\'s own ways of working', () => {
  it('cannot be saved without an active coordinator, or with review and nobody to review', async () => {
    const t = await squad(), url = `/projects/${t.project}/dynamics`;
    const bad = async (changes: unknown, words: string) => {
      const r = await api('POST', url, { name: 'Broken', kind: 'development', pace: 'balanced', changes });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.message).toContain(words);
    };
    await bad({ roles: { coordinator: { active: 'none' } } }, 'active coordinator');
    // Each save error names its field; a dynamic names role keys, never an agent.
    const fields = async (body: Record<string, unknown>) => ((await api('POST', url, { name: 'Broken', kind: 'development', pace: 'balanced', ...body })).body.errors as { field: string }[]).map((e) => e.field);
    expect(await fields({ changes: { roles: { coordinator: { active: 'none' } } } })).toEqual(['roles.coordinator.active']);
    expect(await fields({ changes: { max_review_rounds: 99 } })).toEqual(['changes.max_review_rounds']);
    expect(await fields({ changes: { roles: { 'T1 · Release Manager': { active: 'all' } } } })).toEqual([expect.stringContaining('changes.roles')]);
    expect(await fields({ name: ' ' })).toEqual(['name']);
    await bad({ review: 'required', coordinator_reviews: false, roles: { reviewer: { active: 'none' } } }, 'nobody active may review');
    app.db.prepare("UPDATE projects SET review_policy='required' WHERE id=?").run(t.project);
    await bad({ review: 'none' }, 'cannot set review to none');
    const offeredFields = (await ok200('GET', url)).fields as { field: string; enforced: boolean; values?: unknown[] }[];
    expect(offeredFields.find((f) => f.field === 'review')).toEqual({ field: 'review', enforced: true, values: ['project', 'required'] });
    expect(offeredFields.find((f) => f.field === 'rhythm')).toMatchObject({ enforced: false });
    expect((await ok200('GET', url)).saved).toEqual([]);
    // Where the project allows it, review may be set to none; the project's own policy is never weakened elsewhere.
    app.db.prepare("UPDATE projects SET review_policy='per_task' WHERE id=?").run(t.project);
    const none = (await ok200('POST', url, { name: 'No review', kind: 'development', pace: 'fast', changes: { review: 'none' } })).dynamic;
    await switchTo(t.id, { dynamic_id: none.id });
    expect(app.teams.reviewPolicy(t.id)).toBe('none');
    app.db.prepare("UPDATE projects SET review_policy='required' WHERE id=?").run(t.project);
    expect(app.teams.reviewPolicy(t.id)).toBe('required');
    expect((await api('POST', `/teams/${t.id}/dynamic/preview`, { dynamic_id: none.id })).body.preview.blockers).toEqual([{ field: 'review', message: expect.stringContaining('cannot set review to none') }]);
  });

  it('saves a copy under a name and offers it for every team of the project; editing it switches the teams that use it', async () => {
    const a = await squad();
    const b = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], rev: ['Code Reviewer', 'reviewer'] }, { project: a.project });
    const url = `/projects/${a.project}/dynamics`;
    const saved = (await ok200('POST', url, { name: 'Night shift', kind: 'development', pace: 'fast', changes: { max_review_rounds: 3, rhythm: 'Report in the morning.' } })).dynamic;
    expect((await api('POST', url, { name: 'night shift', kind: 'development', pace: 'fast' })).status).toBe(409);
    for (const team of [a, b]) {
      const offered = await ok200('GET', `/projects/${app.teams.mustTeam(team.id).project_id}/dynamics`);
      expect(offered.saved.map((s: { id: string }) => s.id)).toEqual([saved.id]);
      await switchTo(team.id, { dynamic_id: saved.id });
      expect((await ok200('GET', `/teams/${team.id}/dynamic`)).dynamic).toMatchObject({ label: 'Night shift', dynamic_id: saved.id });
      expect(app.teams.mustTeam(team.id).max_review_rounds).toBe(3);
    }
    expect(ok(await b.dev.call('team_info')).teams[0].playbook).toContain('Report in the morning.');
    expect((await api('DELETE', `${url}/${saved.id}`)).status).toBe(409);
    const edit = { changes: { max_review_rounds: 6, roles: { worker: { active: 'all', assign: false } } } };
    const shown = await ok200('POST', `${url}/${saved.id}/preview`, edit);
    expect(shown.teams.map((x: { team_id: string }) => x.team_id).sort()).toEqual([a.id, b.id].sort());
    expect(app.teams.mustTeam(a.id).max_review_rounds).toBe(3);
    // One team that cannot switch stops the edit for all.
    const now = Date.now();
    app.db.prepare("INSERT INTO checkouts(id,team_id,status,created_at,updated_at,expires_at) VALUES (?,?,'rendered',?,?,?)").run(`cko_edit${n}`, b.id, now, now, now + 86400_000);
    expect((await api('PUT', `${url}/${saved.id}`, edit)).status).toBe(409);
    expect(app.teams.mustTeam(a.id).max_review_rounds).toBe(3);
    app.db.prepare("UPDATE checkouts SET status='cancelled' WHERE id=?").run(`cko_edit${n}`);
    await ok200('PUT', `${url}/${saved.id}`, edit);
    for (const team of [a, b]) expect(app.teams.mustTeam(team.id).max_review_rounds).toBe(6);
    await switchTo(a.id, { kind: 'development', pace: 'balanced' });
    await switchTo(b.id, { kind: 'development', pace: 'balanced' });
    await ok200('DELETE', `${url}/${saved.id}`);
    expect((await ok200('GET', url)).saved).toEqual([]);
  });

  it('starts a new team with the project\'s default', async () => {
    const a = await squad();
    await ok200('PUT', `/projects/${a.project}/dynamics-default`, { default: { kind: 'research', pace: 'fast' } });
    const b = await setup({ lead: ['Coordinator', 'coordinator'], r1: ['Researcher', 'worker'], rev: ['Reviewer', 'reviewer'], spare: ['Second Reviewer', 'reviewer'] }, { project: a.project, start: false });
    expect((await ok200('GET', `/teams/${b.id}/dynamic`)).dynamic).toMatchObject({ label: 'Research, Fast', standby: 1 });
    // The default leaves the teams that were there as they are.
    expect((await ok200('GET', `/teams/${a.id}/dynamic`)).dynamic.label).toBe('Development, Balanced');
  });

  it('keeps the models a switch named when the saved copy is edited, unless the edit changes that role\'s model', async () => {
    const t = await squad(), url = `/projects/${t.project}/dynamics`;
    const saved = (await ok200('POST', url, { name: 'Models', kind: 'development', pace: 'balanced' })).dynamic;
    await switchTo(t.id, { dynamic_id: saved.id, models: { worker: 'claude-haiku' } });
    const model = () => app.keys.agent(t.dev.id)!.model_choice;
    const rhythm = { changes: { rhythm: 'Report daily.' } };
    expect((await ok200('POST', `${url}/${saved.id}/preview`, rhythm)).teams[0].models).toEqual([]);
    await ok200('PUT', `${url}/${saved.id}`, rhythm);
    expect(model()).toBe('claude-haiku');
    // The edit can name models for a team, as a switch does.
    await ok200('PUT', `${url}/${saved.id}`, { teams: { [t.id]: { models: { worker: 'claude-sonnet' } } } });
    expect(model()).toBe('claude-sonnet');
    // A role entry whose model the edit changes wins over the one the switch named.
    await ok200('PUT', `${url}/${saved.id}`, { changes: { roles: { worker: { active: 'all', model: 'claude-opus' } } } });
    expect(model()).toBe('claude-opus');
  });

  it('go with their project when an empty one is deleted', async () => {
    const project = (await ok200('POST', '/projects', { key: 'DYNX', name: 'Empty dynamics' })).project.id as string;
    await ok200('POST', `/projects/${project}/dynamics`, { name: 'Kept', kind: 'development', pace: 'fast' });
    const saved = () => app.db.prepare('SELECT COUNT(*) n FROM team_dynamics WHERE project_id=?').get(project) as { n: number };
    expect(saved().n).toBe(1);
    await ok200('DELETE', `/projects/${project}`);
    expect(saved().n).toBe(0);
  });
});

describe('work and wakes of a member on standby', () => {
  const row = (id: string) => app.db.prepare('SELECT status, assignee_agent_id, reviewer_agent_id, review_comments FROM tasks WHERE id=?').get(id) as { status: string; assignee_agent_id: string | null; reviewer_agent_id: string | null; review_comments: string | null };
  const submitted = async (lead: Agent, teamId: string, dev: Agent, title: string) => {
    const id = await give(lead, teamId, dev, title);
    ok(await start(dev, id));
    ok(await dev.call('task_submit', { task_id: id, version: task(id).version, summary: 'Done.' }));
    return id;
  };
  const verdict = async (a: Agent, id: string, decision: 'approve' | 'request_changes') => ok(await a.call('task_review', { task_id: id, version: task(id).version, decision, comments: 'Comments are dropped.' }));
  const about = (a: Agent, since: number, kind: string, id: string) => notices(a.id, since).filter((x) => x.kind === kind && x.body.includes(id));
  /** Switches with only `active` staying, and ends `out`'s time to write a handout. */
  const stand = async (teamId: string, out: Agent, active: Agent[], tasks: 'hold' | 'return') => {
    await switchTo(teamId, { kind: 'development', pace: 'balanced', active: active.map((a) => a.id), tasks });
    await ackStandby(out);
    expect(standbyState(teamId, out)).toBe('standby');
  };

  it('with "return", opens work that is sent back or reopened for its author, and tells the coordinator', async () => {
    const t = await squad();
    await ok200('PATCH', `/teams/${t.id}`, { close_on_approve: false });
    const sent = await submitted(t.lead, t.id, t.dev, 'Parser');
    const approved = await submitted(t.lead, t.id, t.dev, 'Printer');
    await verdict(t.rev, approved, 'approve');
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'return');
    expect(task(sent)).toMatchObject({ status: 'in_review', assignee_agent_id: t.dev.id });
    const marks = { lead: lastSeq(t.lead.id), dev: lastSeq(t.dev.id) };
    await verdict(t.rev, sent, 'request_changes');
    expect(row(sent)).toMatchObject({ status: 'open', assignee_agent_id: null, review_comments: 'Comments are dropped.' });
    ok(await t.lead.call('task_reopen', { task_id: approved, reason: 'The release test failed.' }));
    expect(row(approved)).toMatchObject({ status: 'open', assignee_agent_id: null, review_comments: 'The release test failed.' });
    for (const id of [sent, approved]) expect(about(t.lead, marks.lead, 'task_released', id)).toHaveLength(1);
    expect(notices(t.dev.id, marks.dev)).toEqual([]);
    ok(await t.lead.call('task_assign', { task_id: sent, version: task(sent).version, agent_id: t.dev2.id }));
  });

  it('with "held", leaves such work with its author and tells the coordinator it waits', async () => {
    const t = await squad();
    await ok200('PATCH', `/teams/${t.id}`, { close_on_approve: false });
    const sent = await submitted(t.lead, t.id, t.dev, 'Parser');
    const approved = await submitted(t.lead, t.id, t.dev, 'Printer');
    await verdict(t.rev, approved, 'approve');
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'hold');
    const since = lastSeq(t.lead.id);
    await verdict(t.rev, sent, 'request_changes');
    ok(await t.lead.call('task_reopen', { task_id: approved, reason: 'The release test failed.' }));
    for (const id of [sent, approved]) {
      expect(task(id)).toMatchObject({ status: 'changes_requested', assignee_agent_id: t.dev.id });
      expect(about(t.lead, since, 'task_undelivered', id)).toHaveLength(1);
    }
    // Nothing wakes it for that: the same item reaches a member who stays active.
    expect(app.connector.deliver(t.dev.id, { notice: 'changes_requested', task: sent })).toBeNull();
    expect(app.connector.deliver(t.dev2.id, { notice: 'changes_requested', task: sent })).not.toBeNull();
  });

  it('on unblock, opens the task with "return" and keeps it with its author with "held", telling the coordinator both times', async () => {
    for (const choice of ['return', 'hold'] as const) {
      const t = await squad();
      const id = await give(t.lead, t.id, t.dev, 'Waits for the format');
      ok(await start(t.dev, id));
      ok(await t.lead.call('task_block', { task_id: id, reason: 'Wait for the format.' }));
      await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], choice);
      expect(task(id)).toMatchObject({ status: 'blocked', assignee_agent_id: t.dev.id });
      const since = lastSeq(t.lead.id);
      ok(await t.lead.call('task_unblock', { task_id: id }));
      expect(task(id)).toMatchObject(choice === 'return' ? { status: 'open', assignee_agent_id: null } : { status: 'in_progress', assignee_agent_id: t.dev.id });
      expect(about(t.lead, since, choice === 'return' ? 'task_released' : 'task_undelivered', id)).toHaveLength(1);
    }
  });

  it('cannot be named reviewer, and a review it held while blocked goes to an active reviewer', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], a: ['Reviewer A', 'reviewer'], b: ['Reviewer B', 'reviewer'] });
    const id = await submitted(t.lead, t.id, t.dev, 'Reviewed later');
    const [holder, other] = row(id).reviewer_agent_id === t.a.id ? [t.a, t.b] : [t.b, t.a];
    ok(await t.lead.call('task_block', { task_id: id, reason: 'Wait.' }));
    await stand(t.id, holder, [t.lead, t.dev, other], 'hold');
    ok(await t.lead.call('task_unblock', { task_id: id }));
    expect(row(id)).toMatchObject({ status: 'in_review', reviewer_agent_id: other.id });
    for (const r of [
      await t.lead.call('task_update', { task_id: id, version: task(id).version, reviewer: holder.id }),
      await t.lead.call('task_create', { team_id: t.id, title: 'Next', reviewer: holder.id, operator_request: { source: 'chat', start_now: true } }),
    ]) {
      expect(code(r)).toBe('agent_away');
      expect(r.content[0]!.text).toContain('on standby');
    }
  });

  it('is never handed the review of a reviewer who is removed: an active one takes it, and with none it waits and the coordinator is told', async () => {
    const t = await setup({ lead: ['Coordinator', 'coordinator'], dev: ['Developer 1', 'worker'], a: ['Reviewer A', 'reviewer'], b: ['Reviewer B', 'reviewer'], c: ['Reviewer C', 'reviewer'] });
    const id = await submitted(t.lead, t.id, t.dev, 'Under review');
    // The member list's order decides who is taken first, so the one on standby comes before the active one.
    const [holder, away, active] = app.teams.members(t.id).filter((m) => m.role === 'reviewer')
      .map((m) => [t.a, t.b, t.c].find((r) => r.id === m.agent_id)!)
      .sort((x, y) => Number(y.id === row(id).reviewer_agent_id) - Number(x.id === row(id).reviewer_agent_id)) as [Agent, Agent, Agent];
    expect(row(id).reviewer_agent_id).toBe(holder.id);
    await stand(t.id, away, [t.lead, t.dev, holder, active], 'hold');
    const marks = { lead: lastSeq(t.lead.id), away: lastSeq(away.id) };
    await ok200('DELETE', `/teams/${t.id}/members/${holder.id}`);
    expect(row(id)).toMatchObject({ status: 'in_review', reviewer_agent_id: active.id });
    expect(about(t.lead, marks.lead, 'reviewer_missing', id)).toEqual([]);
    // With only the one on standby left, the review waits.
    await ok200('DELETE', `/teams/${t.id}/members/${active.id}`);
    expect(row(id)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    const told = about(t.lead, marks.lead, 'reviewer_missing', id);
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toContain('no other active agent may review it');
    expect(notices(away.id, marks.away).filter((x) => x.body.includes(id))).toEqual([]);
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)('as the only reviewer, does not keep a new submission from the team\'s Decider', async () => {
    const t = await squad();
    const id = await give(t.lead, t.id, t.dev, 'For a person');
    ok(await start(t.dev, id));
    const username = `dyn-decider-${n}`, password = 'correct horse battery staple 27';
    const user = await ok200('POST', '/users', { username });
    const first = await adminLogin(base, username, user.password);
    expect((await fetch(`${base}/api/me/password`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: first.cookie, 'x-csrf-token': first.csrf }, body: JSON.stringify({ current: user.password, new: password }) })).status).toBe(200);
    await ok200('PUT', `/users/${user.user.id}/grants`, { grants: [{ project_id: t.project, components: ['tasks'] }] });
    await ok200('PUT', `/teams/${t.id}/deciders`, { user_ids: [user.user.id] });
    await stand(t.id, t.rev, [t.lead, t.dev, t.dev2], 'hold');
    ok(await t.dev.call('task_submit', { task_id: id, version: task(id).version, summary: 'Done.' }));
    expect(row(id)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
  });

  it('raises no Needs you alert for a task it holds', async () => {
    const t = await squad();
    const id = await give(t.lead, t.id, t.dev, 'Never opened');
    app.db.prepare('UPDATE task_turns SET opened_at=opened_at-?, delivered_at=NULL, seen_at=NULL WHERE task_id=?').run(86400_000, id);
    const rows = async () => ((await ok200('GET', '/needs-you')).items as { id: string }[]).filter((r) => r.id === `delivery:${id}`);
    expect(await rows()).toHaveLength(1);
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'hold');
    expect(await rows()).toEqual([]);
  });

  it('says in a question\'s status and in Needs you that the agent is on standby', async () => {
    const t = await squad();
    const id = await give(t.lead, t.id, t.dev, 'Asked about');
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'hold');
    const path = `/teams/${t.id}/tasks/${id}/questions`;
    await ok200('POST', path, { agent_id: t.dev.id, body: 'How far is it?' });
    const asked = ((await ok200('GET', path)).thread as { author: { kind: string }; status?: unknown }[]).find((m) => m.author.kind === 'operator');
    expect(asked!.status).toMatchObject({ state: 'sent', why: expect.stringContaining('on standby') });
    app.db.prepare('UPDATE task_questions SET created_at=created_at-? WHERE task_id=?').run(3600_000, id);
    const alert = ((await ok200('GET', '/needs-you')).items as { id: string; reason: string }[]).find((r) => r.id === `taskq:${id}:${t.dev.id}`);
    expect(alert!.reason).toContain('on standby');
  });

  it('is woken for the handout and the resume of a checkout or transfer, and may write the vault only while one is open', async () => {
    const t = await squad(), now = Date.now();
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'hold');
    const own = app.db.prepare("SELECT policy_id FROM credentials WHERE kind='session_key' AND agent_id=?").get(t.dev.id) as { policy_id: string };
    app.keys.setRules(own.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' }], 'test', sys);
    const write = async () => (await t.dev.call('file_create', { path: `shared/handout-${n}.md`, content: 'Kept for later.' })).content[0]!.text;
    expect(await write()).toContain('on standby');
    app.db.prepare("INSERT INTO checkouts(id,team_id,status,created_at,updated_at,expires_at) VALUES (?,?,'rendered',?,?,?)").run(`cko_wake${n}`, t.id, now, now, now + 86400_000);
    expect(await write()).not.toContain('on standby');
    expect(code(await t.dev.call('bp_write', { version: 1, ops: [{ op: 'upsert', key: 'FR-DYN-09', kind: 'fr', title: 'x' }] }))).toBe('invalid_state');
    expect(app.connector.deliver(t.dev.id, { notice: 'task_assigned', task: 'none' })).toBeNull();
    expect(app.connector.deliverReason(t.dev.id, 'team_start')).toEqual({ order: null, why: 'standby' });
    expect(app.connector.deliver(t.dev.id, { notice: 'checkout_requested' })).not.toBeNull();
    const fetched = (await cn('GET', '/orders', t.appKey)).body.orders as { payload: { agent_id: string; reason?: string } }[];
    expect(fetched.filter((o) => o.payload.agent_id === t.dev.id).map((o) => o.payload.reason)).toContain('write_handout');
    // And once the move is restored on the target, for the resume that finishes it.
    expect(app.connector.deliverReason(t.dev.id, 'resume')).toMatchObject({ order: expect.any(String) });
    const after = (await cn('GET', '/orders', t.appKey)).body.orders as { payload: { agent_id: string; reason?: string } }[];
    expect(after.filter((o) => o.payload.agent_id === t.dev.id).map((o) => o.payload.reason)).toContain('resume');
    // While the move is open the completion check does not say "paused", so a resume that could not run is not dropped.
    const checked = async () => (await cn('POST', '/wake/check', t.appKey, { agent_id: t.dev.id })).body;
    app.db.prepare("UPDATE checkouts SET status='restoring' WHERE id=?").run(`cko_wake${n}`);
    expect(await checked()).toEqual({ held: [], pending: 0, pending_requests: 0, task_open: null, paused: false });
    app.db.prepare("UPDATE checkouts SET status='cancelled' WHERE id=?").run(`cko_wake${n}`);
    expect(await checked()).toMatchObject({ paused: true });
    expect(await write()).toContain('on standby');
  });

  /** A squad whose Developer 1 holds the Assistant role, with that role's wake fetched. */
  const withAssistant = async () => {
    const t = await squad();
    await ok200('POST', '/modules/assistant', { on: true, password: ADMIN_PASSWORD });
    await ok200('PUT', '/assistant/role', { agent_id: t.dev.id, password: ADMIN_PASSWORD });
    const ask = async (allow = false) => (await ok200('POST', '/assistant/requests', { text: 'How is the team set up?', allow_changes: allow })).request.id as string;
    type Order = { kind: string; payload: { agent_id: string; reason?: string; items: { notice: string }[] } };
    /** The item orders now handed to its PC for it. */
    const fetched = async () => ((await cn('GET', '/orders', t.appKey)).body.orders as Order[]).filter((o) => o.payload.agent_id === t.dev.id && !o.payload.reason);
    const check = async () => (await cn('POST', '/wake/check', t.appKey, { agent_id: t.dev.id })).body;
    const off = () => ok200('POST', '/modules/assistant', { on: false, password: ADMIN_PASSWORD });
    await fetched();
    return { t, ask, fetched, check, off };
  };

  it('wakes the Assistant once more for a request that reached a turn as it ended, in a running or a stopped team', async () => {
    const { t, ask, fetched, check, off } = await withAssistant();
    for (const stopped of [false, true]) {
      if (stopped) await ok200('POST', `/teams/${t.id}/pause`);
      const id = await ask();
      expect(await fetched()).toHaveLength(1); // taken by the turn that is ending, which never reads it
      expect(await check()).toMatchObject({ paused: stopped });
      expect((await fetched()).map((o) => o.payload.items)).toEqual([[{ notice: 'message' }]]);
      await check();
      expect(await fetched()).toEqual([]); // once for each request
      expect(ok(await t.dev.call('assistant_requests')).requests.map((q: { id: string }) => q.id)).toContain(id);
      ok(await t.dev.call('assistant_reply', { request_id: id, text: 'Here it is.' }));
    }
    // A request it has received, answered or not, makes no extra turn.
    await ask();
    await fetched();
    ok(await t.dev.call('assistant_requests'));
    await check();
    expect(await fetched()).toEqual([]);
    await ok200('DELETE', '/assistant/role');
    await off();
  });

  it('still lets the Assistant reach the member that holds its role, and nothing else', async () => {
    const { t, ask, fetched, check, off } = await withAssistant();
    const holder = async () => (await ok200('GET', '/assistant')).role as { agent_id: string; standby: boolean };
    // Queued before the switch: a task's wake, and a request in an order of its own.
    const held = await give(t.lead, t.id, t.dev, 'Build the lexer');
    const before = await ask();
    expect(await holder()).toMatchObject({ agent_id: t.dev.id, standby: false });
    await stand(t.id, t.dev, [t.lead, t.dev2, t.rev], 'hold');
    expect((await holder()).standby).toBe(true);
    const first = await fetched();
    expect(first.map((o) => o.payload)).toEqual([{ agent_id: t.dev.id, items: [{ notice: 'message' }] }]);
    expect(validateOrder(first[0]).ok).toBe(true);

    // A request sent to the member on standby makes an order too, and the end of a turn that read neither wakes it again.
    const after = await ask(true);
    expect((await fetched()).map((o) => o.payload.items)).toEqual([[{ notice: 'message' }]]);
    expect(await check()).toMatchObject({ paused: true, held: [], pending: 0 });
    expect((await fetched()).map((o) => o.payload.items)).toEqual([[{ notice: 'message' }]]);
    const open = ok(await t.dev.call('assistant_requests'));
    expect(open.requests.map((q: { id: string }) => q.id)).toEqual([before, after]);
    expect(await check()).toMatchObject({ paused: true, pending: 0 });
    ok(await t.dev.call('assistant_read', { path: `/api/teams/${t.id}/dynamic` }));
    ok(await t.dev.call('directives_explain', { team: t.id }));
    ok(await t.dev.call('assistant_change', { request_id: after, method: 'PATCH', path: `/api/teams/${t.id}`, body: { name: 'Renamed by the Assistant' }, summary: 'Rename the team' }));
    expect(app.teams.mustTeam(t.id).name).toBe('Renamed by the Assistant');
    ok(await t.dev.call('assistant_reply', { request_id: after, text: 'Renamed. You are on standby here.' }));

    // Its team tools and the team's wakes stay held.
    for (const r of [await t.dev.call('task_progress', { task_id: held, note: 'more' }), await start(t.dev, held)]) {
      expect(code(r)).toBe('invalid_state');
      expect(r.content[0]!.text).toContain('on standby in this dynamic');
    }
    expect(app.connector.deliver(t.dev.id, { notice: 'message', from: 'operator' })).toBeNull();
    // Another member on standby gains nothing from the mark.
    await switchTo(t.id, { kind: 'development', pace: 'balanced', active: [t.lead.id, t.rev.id], tasks: 'hold' });
    await ackStandby(t.dev2);
    expect(app.connector.deliver(t.dev2.id, { notice: 'message', from: 'operator', assistant: true })).toBeNull();
    expect((await t.dev2.call('assistant_requests')).content[0]!.text).toContain('do not hold it');

    // With the role ended, an order not yet handed out waits like any other.
    await ask();
    await ok200('DELETE', '/assistant/role');
    expect(await fetched()).toEqual([]);
    expect((await t.dev.call('assistant_requests')).content[0]!.text).toContain('do not hold it');
    expect(await check()).toMatchObject({ paused: true });
    expect(await fetched()).toEqual([]);
    await off();
  });
});
