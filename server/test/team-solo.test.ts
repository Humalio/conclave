/**
 * Solo (docs/team-dynamics.md#solo): a way of working for a team of one. Its one member, the coordinator, creates, takes
 * and submits its own tasks; review stays the project's, a per-task project's new tasks start without it, only the operator
 * turns it off, and a reviewed task waits for the operator. The switch needs exactly one member, its coordinator; a Solo
 * team refuses a second member and a member who is not its coordinator. Invented names throughout.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { KINDS, compose } from '../src/teams/dynamics.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, admin: { cookie: string; csrf: string };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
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
const ok = (r: Res) => { expect(r.isError, JSON.stringify(r.structuredContent ?? r.content)).toBeFalsy(); return r.structuredContent; };
const refused = (r: Res) => { expect(r.isError).toBe(true); return `${r.structuredContent?.message ?? ''} ${r.content[0]?.text ?? ''}`; };

let n = 0, pcKey = '', pcId = '';
interface Agent { id: string; call: Call }
/** An agent with a key on the shared PC, logged in over MCP. */
const agent = async (label: string): Promise<Agent> => {
  const a = app.keys.createAgent(`Solo ${++n} · ${label}`, null, sys);
  const secret = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pcId }, sys).secret;
  const c = new Client({ name: 'claude-code', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pcKey}` } } }));
  clients.push(c);
  const token = ok((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as unknown as Res).session_token as string;
  return { id: a.id, call: (async (tool, args = {}) => (await c.callTool({ name: tool, arguments: { session_token: token, ...args } })) as never) as Call };
};
/** A running team of the given members, in a project of its own with the given review policy. */
const team = async (members: { a: Agent; role: string }[], policy: 'required' | 'per_task' | 'none') => {
  const made = await ok200('POST', '/teams', { name: `Lighthouse ${++n}`, goal: 'keep the light on', members: members.map((m) => ({ agent_id: m.a.id, role: m.role })) });
  const id = made.team.id as string, project = app.teams.mustTeam(id).project_id!;
  await ok200('PATCH', `/projects/${project}`, { review_policy: policy });
  await ok200('POST', `/teams/${id}/start`);
  return id;
};
const solo = async (policy: 'required' | 'per_task' | 'none') => {
  const keeper = await agent('Keeper');
  const id = await team([{ a: keeper, role: 'coordinator' }], policy);
  await ok200('POST', `/teams/${id}/dynamic`, { kind: 'solo', pace: 'balanced' });
  return { id, keeper };
};
const row = (id: string) => app.db.prepare('SELECT status, review, reviewer_agent_id, version FROM tasks WHERE id=?').get(id) as { status: string; review: string; reviewer_agent_id: string | null; version: number };
/** The agent creates a task, assigns it to itself and starts it. */
const ownTask = async (a: Agent, teamId: string, title: string, review?: 'required' | 'none') => {
  const made = ok(await a.call('task_create', { team_id: teamId, title, operator_request: { source: 'chat with operator', start_now: true }, ...(review ? { review } : {}) })).task;
  ok(await a.call('task_assign', { task_id: made.id, version: made.version, agent_id: a.id }));
  ok(await a.call('task_start', { task_id: made.id, version: row(made.id).version }));
  return made.id as string;
};
const submit = (a: Agent, id: string) => a.call('task_submit', { task_id: id, summary: 'Built it; ran the tests I touched, all green.' });
const needsYou = async (taskId: string) => ((await ok200('GET', '/needs-you')).items as { id: string; kind: string }[]).find((x) => x.id === `task:${taskId}`);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahsolo-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  pcId = (await ok200('POST', '/pcs', { name: 'solo-pc' })).pc.id;
  pcKey = app.keys.createAppKey({ machineId: pcId, appName: 'conclave-connector', maxLiveSessions: 40 }, sys).secret;
  const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${pcKey}` }, body: JSON.stringify({ version: '1.0.6', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [], auto_update: true, remote_cleanup: true }) });
  expect(r.status).toBe(200);
});
afterAll(async () => { for (const c of clients) await c.close(); await app.close(); });

describe('Solo: the kind', () => {
  it('is one more kind of work, after Broker, whose coordinator never reviews at any pace and keeps the project\'s review', () => {
    expect(KINDS.at(-1)).toBe('solo');
    for (const pace of ['balanced', 'fast', 'max_quality', 'cost_saver'] as const) {
      const d = compose('solo', pace);
      expect(d).toMatchObject({ review: 'project', coordinator_reviews: false, others: 'all', coordinator_proposes: true });
      expect(d.roles.coordinator!.wording).toContain('Never approve or close your own work');
    }
  });
  it('is offered in the catalog, with its line', async () => {
    const keeper = await agent('Keeper');
    const id = await team([{ a: keeper, role: 'coordinator' }], 'per_task');
    const cat = await ok200('GET', `/projects/${app.teams.mustTeam(id).project_id}/dynamics`);
    expect(cat.kinds.at(-1)).toMatchObject({ id: 'solo', label: 'Solo', purpose: 'One agent plans, builds, checks its own work and reports to you' });
  });
});

describe('Solo: one agent works as the whole team', () => {
  it('takes an operator assignment directly and hands its submission back to the operator', async () => {
    const { id, keeper } = await solo('required');
    const brief = '  Return the count as `total`.\r\n';
    const { task } = await ok200('POST', `/teams/${id}/tasks`, { title: 'Count the steps', assignee: keeper.id, operator_brief: brief });
    expect(task).toMatchObject({ status: 'assigned', assignee: keeper.id });
    const read = ok(await keeper.call('task_list', { task_id: task.id })).tasks[0];
    expect(read.operator_brief).toBe(brief);
    ok(await keeper.call('task_start', { task_id: task.id, version: read.version }));
    ok(await submit(keeper, task.id));
    expect(row(task.id)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    expect((await needsYou(task.id))?.kind).toBe('task_review');
    await ok200('POST', `/teams/${id}/tasks/${task.id}/verdict`, { decision: 'approve', version: row(task.id).version });
    expect(['approved', 'done']).toContain(row(task.id).status);
  });

  it('creates, takes and submits its own task; with review off it closes', async () => {
    const { id, keeper } = await solo('per_task');
    const t = await ownTask(keeper, id, 'Polish the lens');
    expect(row(t).review).toBe('none'); // a per-task project: a Solo team's new task starts without review
    ok(await submit(keeper, t));
    expect(row(t).status).toBe('done');
  });
  it('a task the operator switched review on for waits for the operator, who approves it or asks for changes', async () => {
    const { id, keeper } = await solo('per_task');
    const t = await ownTask(keeper, id, 'Replace the wick');
    await ok200('POST', `/teams/${id}/tasks/${t}/review`, { review: 'required', reason: 'I want to see this one' });
    ok(await submit(keeper, t));
    expect(row(t)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    expect((await needsYou(t))?.kind).toBe('task_review');
    await ok200('POST', `/teams/${id}/tasks/${t}/verdict`, { decision: 'request_changes', comments: 'Trim it shorter.', version: row(t).version });
    expect(row(t).status).toBe('changes_requested');
    ok(await keeper.call('task_start', { task_id: t, version: row(t).version }));
    ok(await submit(keeper, t));
    expect(row(t)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    await ok200('POST', `/teams/${id}/tasks/${t}/verdict`, { decision: 'approve', comments: '', version: row(t).version });
    expect(['approved', 'done']).toContain(row(t).status);
  });
  it('the agent may switch review on, but only the operator switches it off', async () => {
    const { id, keeper } = await solo('per_task');
    const t = await ownTask(keeper, id, 'Log the storm');
    ok(await keeper.call('task_update', { task_id: t, version: row(t).version, review: 'required', reason: 'worth a second look' }));
    expect(row(t).review).toBe('required');
    expect(refused(await keeper.call('task_update', { task_id: t, version: row(t).version, review: 'none', reason: 'changed my mind' }))).toMatch(/only the operator turns a task's review off/);
    expect(row(t).review).toBe('required');
    await ok200('POST', `/teams/${id}/tasks/${t}/review`, { review: 'none', reason: 'not needed after all' });
    expect(row(t).review).toBe('none');
  });
  it('in a project that requires review, every task waits for the operator; the agent is never its own reviewer', async () => {
    const { id, keeper } = await solo('required');
    const t = await ownTask(keeper, id, 'Paint the gallery');
    expect(row(t).review).toBe('required');
    expect(refused(await keeper.call('task_update', { task_id: t, version: row(t).version, reviewer: keeper.id }))).toMatch(/reviewer/i);
    ok(await submit(keeper, t));
    expect(row(t)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    expect((await needsYou(t))?.kind).toBe('task_review');
  });
  it('a task already waiting for the operator keeps waiting after the team leaves Solo', async () => {
    const { id, keeper } = await solo('required');
    const t = await ownTask(keeper, id, 'Count the steps');
    ok(await submit(keeper, t));
    await ok200('POST', `/teams/${id}/dynamic`, { kind: 'development', pace: 'fast' });
    expect(row(t)).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
    expect((await needsYou(t))?.kind).toBe('task_review');
    await ok200('POST', `/teams/${id}/tasks/${t}/verdict`, { decision: 'approve', comments: '', version: row(t).version });
    expect(['approved', 'done']).toContain(row(t).status);
  });
  it('outside Solo, a team with nobody to review refuses assignment before work starts', async () => {
    const keeper = await agent('Keeper');
    const id = await team([{ a: keeper, role: 'coordinator' }], 'required');
    const t = ok(await keeper.call('task_create', { team_id: id, title: 'Wind the clock',
      operator_request: { source: 'chat with operator', start_now: true } })).task;
    expect(refused(await keeper.call('task_assign', { task_id: t.id, version: t.version, agent_id: keeper.id }))).toMatch(/This team has no reviewer/);
    expect(row(t.id).status).toBe('open');
  });
});

describe('Solo: for a team of one', () => {
  it('a switch to Solo is blocked with two members, and with one member who is not the coordinator', async () => {
    const [a, b] = [await agent('Keeper'), await agent('Helper')];
    const two = await team([{ a, role: 'coordinator' }, { a: b, role: 'worker' }], 'per_task');
    const p = (await ok200('POST', `/teams/${two}/dynamic/preview`, { kind: 'solo', pace: 'balanced' })).preview;
    expect(p.blockers.map((x: { message: string }) => x.message)).toContain('Solo is for a team of one. This team has 2 members.');
    expect((await api('POST', `/teams/${two}/dynamic`, { kind: 'solo', pace: 'balanced' })).status).toBe(409);

    // A team with members needs a coordinator when it is made: the lone worker is what is left when the coordinator leaves.
    const lone = await team([{ a: await agent('Lead'), role: 'coordinator' }, { a: await agent('Watcher'), role: 'worker' }], 'per_task');
    await ok200('DELETE', `/teams/${lone}/members/${app.teams.members(lone).find((m) => m.role === 'coordinator')!.agent_id}`);
    const q = (await ok200('POST', `/teams/${lone}/dynamic/preview`, { kind: 'solo', pace: 'balanced' })).preview;
    expect(q.blockers.map((x: { message: string }) => x.message)).toContain('Solo needs the team\'s one member to be its coordinator.');
  });
  it('a lone coordinator switches; in a per-task project the preview says new tasks start without review', async () => {
    const keeper = await agent('Keeper');
    const id = await team([{ a: keeper, role: 'coordinator' }], 'per_task');
    const p = (await ok200('POST', `/teams/${id}/dynamic/preview`, { kind: 'solo', pace: 'balanced' })).preview;
    expect(p.blockers).toEqual([]);
    expect(p.settings).toContainEqual({ field: 'new_task_review', from: true, to: false });
    await ok200('POST', `/teams/${id}/dynamic`, { kind: 'solo', pace: 'balanced' });
    expect((await ok200('GET', `/teams/${id}/dynamic`)).dynamic).toMatchObject({ kind: 'solo', label: 'Solo, Balanced' });
    expect(ok(await keeper.call('team_info')).teams[0].playbook).toContain('You are a team of one');
  });
  it('a Solo team refuses a second member, and a lone member who is not its coordinator; after a switch away the member joins', async () => {
    const { id, keeper } = await solo('per_task');
    const helper = await agent('Helper');
    const r = await api('POST', `/teams/${id}/members`, { agent_id: helper.id, role: 'worker' });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('works Solo, for a team of one. Switch its way of working first.');
    expect(app.teams.members(id).map((m) => m.agent_id)).toEqual([keeper.id]);
    // A team role does not change in place: removing the coordinator and adding it back as a worker is refused too.
    await ok200('DELETE', `/teams/${id}/members/${keeper.id}`);
    expect((await api('POST', `/teams/${id}/members`, { agent_id: keeper.id, role: 'worker' })).status).toBe(409);
    await ok200('POST', `/teams/${id}/members`, { agent_id: keeper.id, role: 'coordinator' });
    await ok200('POST', `/teams/${id}/dynamic`, { kind: 'development', pace: 'balanced' });
    await ok200('POST', `/teams/${id}/members`, { agent_id: helper.id, role: 'worker' });
    expect(app.teams.members(id)).toHaveLength(2);
  });
});
