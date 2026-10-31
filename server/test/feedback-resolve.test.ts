/** feedback_resolve: a coordinator closes a report by naming the done task (docs/feedback.md). */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { HUB_VERSION } from '../src/version.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', cookie = '', csrf = '', appKey = '';
let n = 0;
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const code = (r: Res) => (r.isError ? /^(\w+)/.exec(text(r))?.[1] : 'ok');
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
async function agent(label: string) {
  const a = app.keys.createAgent(`${label}-${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret } })) as Res).structuredContent.session_token;
  const call: Call = async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
  return { id: a.id, cred: k.credential.id, call };
}
type Agent = Awaited<ReturnType<typeof agent>>;

/** A running team (coordinator, worker, reviewer) in its own project. */
async function team(name: string) {
  const c = await agent(`${name}-coord`), w = await agent(`${name}-worker`), r = await agent(`${name}-reviewer`);
  const id = app.teams.create({ name, goal: 'g', members: [
    { agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred }, { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  const project = app.blueprint.ensureTeamProject(id).id;
  return { id, project, c, w, r };
}
type T = Awaited<ReturnType<typeof team>>;

let filer: Agent, outsider: Agent, A: T, B: T;
const report = async (title: string, status: 'new' | 'accepted' = 'accepted', assignee?: string) => {
  const id = ok(await filer.call('feedback_file', { kind: 'bug', area: 'tasks', title, tried: 'tried it', happened: 'it failed', severity: 'minor' })).report_id as string;
  if (status === 'accepted') expect((await api('POST', `/feedback/${id}/status`, { status: 'accepted', note: 'Seen.' })).status).toBe(200);
  if (assignee) expect((await api('POST', `/feedback/${id}/assign`, { agent_id: assignee })).status).toBe(200);
  return id;
};
const row = (id: string) => app.db.prepare('SELECT status,fixed_in,fixed_after,closed_by_task,closed_from,status_note FROM feedback_reports WHERE id=?').get(id) as any;
const task = async (X: T, args: Record<string, unknown> = {}) => ok(await X.c.call('task_create', { team_id: X.id, title: `Fix ${Math.random().toString(36).slice(2, 7)}`, ...args })).task as { id: string; version: number };
/** Assign, start, submit, approve and complete a task. */
async function finish(X: T, id: string) {
  ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w.id, reviewer: X.r.id }));
  ok(await X.w.call('task_start', { task_id: id }));
  const s = ok(await X.w.call('task_submit', { task_id: id, summary: 'Done.' })).task;
  if (s.status === 'in_review') {
    const v = app.teams.task(id)!.version;
    ok(await X.r.call('task_review', { task_id: id, decision: 'approve', comments: 'Good.', version: v }));
  }
  if (app.teams.task(id)!.status === 'approved') ok(await X.c.call('task_complete', { task_id: id }));
  expect(app.teams.task(id)!.status).toBe('done');
}
const notices = (agentId: string, reportId: string) => app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='feedback_update' AND ref_feedback_id=? ORDER BY seq").all(agentId, reportId) as { body: string }[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahftl-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  const pc = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 60 }, sys).secret;
  app.feedback.setSettings({ limits: { reportsPerHour: 1000, reportsPerDay: 1000, openPerAgent: 1000 } }, sys);
  filer = await agent('filer'); outsider = await agent('outsider');
  A = await team('Alpha'); B = await team('Beta');
});
afterAll(async () => { await app?.close(); });

describe('feedback_resolve', () => {
  it('fixes a New report with a done, approved task of the coordinator\'s project: linked, noted, audited, notified; the console shows Fixed by', async () => {
    const id = await report('Fixed by hand', 'new');
    const t = await task(A); await finish(A, t.id);
    const r = await A.c.call('feedback_resolve', { feedback_id: id, task_id: t.id, note: 'Shipped in 0.10.8.' });
    expect(ok(r)).toMatchObject({ report_id: id, status: 'fixed', task_id: t.id });
    expect(row(id)).toMatchObject({ status: 'fixed', status_note: 'Shipped in 0.10.8.', closed_by_task: 0 });
    const d = (await api('GET', `/feedback/${id}`)).body;
    expect(d.linked_tasks).toEqual([expect.objectContaining({ task_id: t.id, status: 'done' })]);
    expect(d.history.some((h: any) => h.field === 'status' && h.new_value === 'fixed')).toBe(true);
    const aud = app.db.prepare("SELECT actor_id,details FROM audit_events WHERE action='feedback.resolve' AND target_id=?").all(id) as { actor_id: string; details: string }[];
    expect(aud.map((x) => [x.actor_id, JSON.parse(x.details)])).toEqual([[A.c.id, { from: 'new', to: 'fixed', task: t.id, outcome: 'fixed' }]]);
    expect(notices(filer.id, id).at(-1)!.body).toContain('now fixed');
    expect(await (await fetch(`${base}/app.js`)).text()).toContain("kv('Fixed by'");
  });

  it('works on an accepted report assigned to someone else; the operator can reopen it afterwards', async () => {
    const id = await report('Assigned elsewhere', 'accepted', B.w.id);
    const t = await task(A); await finish(A, t.id);
    expect(ok(await A.c.call('feedback_resolve', { feedback_id: id, task_id: t.id, note: 'Done.' })).status).toBe('fixed');
    expect((await api('POST', `/feedback/${id}/status`, { status: 'new' })).status).toBe(200);
    expect(row(id).status).toBe('new');
  });

  it('refuses a task that is not done, and another project\'s task', async () => {
    const id = await report('Refusals', 'accepted');
    const open = await task(A);
    expect(code(await A.c.call('feedback_resolve', { feedback_id: id, task_id: open.id, note: 'x' }))).toBe('invalid_state');
    const other = await task(B); await finish(B, other.id);
    expect(code(await A.c.call('feedback_resolve', { feedback_id: id, task_id: other.id, note: 'x' }))).toBe('denied');
    expect(row(id).status).toBe('accepted');
  });

  it('is refused for a worker, a reviewer and an outsider', async () => {
    const id = await report('Who may', 'accepted');
    const t = await task(A); await finish(A, t.id);
    for (const who of [A.w, A.r, outsider]) expect(code(await who.call('feedback_resolve', { feedback_id: id, task_id: t.id, note: 'x' }))).toBe('denied');
    expect(row(id).status).toBe('accepted');
  });

  it('won\'t fix needs a reason; not_live keeps the report accepted with the note and no link', async () => {
    const id = await report('Won\'t fix this', 'new');
    expect(code(await A.c.call('feedback_resolve', { feedback_id: id, outcome: 'wont_fix', note: ' ' }))).toBe('invalid_argument');
    expect(ok(await A.c.call('feedback_resolve', { feedback_id: id, outcome: 'wont_fix', note: 'By design.' })).status).toBe('wont_fix');
    const id2 = await report('Not live yet', 'new');
    const t = await task(A); await finish(A, t.id);
    expect(ok(await A.c.call('feedback_resolve', { feedback_id: id2, task_id: t.id, outcome: 'not_live', note: 'Ships with the next connector release.' })).status).toBe('accepted');
    expect(row(id2).status_note).toContain('not live yet');
    expect((await api('GET', `/feedback/${id2}`)).body.linked_tasks).toEqual([]);
  });
});
