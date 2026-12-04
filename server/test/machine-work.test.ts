/**
 * Work on this machine (docs/connector.md, "Work on this machine"): an agent names the server in task_progress, and the PC
 * page lists the work with its start and expected or actual end. Only the assignee's report on a task in progress puts
 * work on a machine; names match registered machines (any letter case) or what a module resolves; machine holds and GPU
 * leases come from modules through the same list; silent rows say No report and close a day after their last report.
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
import { oneLine, ROWS, STALE_MS } from '../src/teams/machineWork.js';
import type { MachineWorkProvider, MachineWorkRow } from '../src/modules/registry.js';

const sys = { kind: 'system' as const, id: null };
const MIN = 60_000, HOUR = 60 * MIN;
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', cookie = '', csrf = '', appKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
async function mcp(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team with only the rights its team gives (coordinator, worker, reviewer) and one task in progress with the worker. */
async function team() {
  const name = `MW${++n}`;
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    return { id: a.id, cred: k.credential.id, label: `${name}-${label}`, call: await mcp(k.secret) };
  };
  const [c, w, r] = [await agent('coord'), await agent('worker'), await agent('rev')];
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  const task = ok(await c.call('task_create', { team_id: id, title: 'Release the example API', reviewer: r.id })).task.id as string;
  ok(await c.call('task_assign', { task_id: task, agent_id: w.id }));
  ok(await w.call('task_start', { task_id: task, until: Date.now() + 2 * HOUR }));
  return { id, name, c, w, r, task };
}
const server = async (name: string) => (await api('POST', '/pcs', { name })).body.pc.id as string;
const work = async (pc: string) => { const r = await api('GET', `/pcs/${pc}/work`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body as { work: any[]; open: number; ended: number }; };
const rows = (task: string) => app.db.prepare('SELECT * FROM machine_work WHERE task_id=? ORDER BY started_at').all(task) as any[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahmw-'));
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

describe('Work on this machine', () => {
  it('given SSH work on a server with no lease, the PC page lists it with its start and the agent\'s own expected end', async () => {
    const X = await team(), pc = await server('deploy-box-1');
    const until = Date.now() + 45 * MIN;
    const r = await X.w.call('task_progress', { task_id: X.task, machine: 'DEPLOY-BOX-1', note: 'Deploy the example API 2.4\nover SSH', machine_until: until });
    expect(text(r)).toContain('Shown on deploy-box-1 under Work on this machine.');
    const list = await work(pc);
    expect(list.open).toBe(1);
    expect(list.work[0]).toMatchObject({ source: 'report', state: 'running', what: 'Deploy the example API 2.4 over SSH', end: { at: until, kind: 'about' }, ended_at: null,
      agent: { id: X.w.id, label: X.w.label }, team: { id: X.id, name: X.name }, task: { id: X.task, title: 'Release the example API' } });
    const started = list.work[0].started_at;
    // A later report updates the same row: new words, the estimate kept when none is given, the start unchanged.
    await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-1', note: 'Restarting the service' });
    const again = await work(pc);
    expect(again.work).toHaveLength(1);
    expect(again.work[0]).toMatchObject({ what: 'Restarting the service', started_at: started, end: { at: until, kind: 'about' } });
  });

  it('without an estimate the time is the task\'s check-in time, labelled check in by, never ends about', async () => {
    const X = await team(), pc = await server('deploy-box-2');
    const checkIn = Date.now() + 3 * HOUR;
    const r = await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-2', note: 'Migrate the example database', until: checkIn });
    expect(text(r)).toMatch(/add machine_until for your own estimate/);
    expect((await work(pc)).work[0].end).toEqual({ at: checkIn, kind: 'check_in' });
  });

  it('an unknown name, a report from someone other than the assignee, and a bad estimate put nothing on a machine', async () => {
    const X = await team(), pc = await server('deploy-box-3');
    expect(text(await X.w.call('task_progress', { task_id: X.task, machine: 'no-such-box', note: 'x' }))).toMatch(/No machine named "no-such-box" on this hub/);
    expect(text(await X.c.call('task_progress', { task_id: X.task, machine: 'deploy-box-3', note: 'contributor note' }))).toMatch(/only the assignee's report on a task in progress/);
    const past = await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-3', machine_until: Date.now() - MIN });
    expect(past.isError).toBe(true);
    expect(text(past)).toMatch(/machine_until must be in the future/);
    expect(text(await X.w.call('task_progress', { task_id: X.task, machine_until: Date.now() + MIN }))).toMatch(/machine_until needs machine/);
    expect(rows(X.task)).toEqual([]);
    expect((await work(pc)).work).toEqual([]);
  });

  it('a row ends with machine_done, or when its task leaves in progress', async () => {
    const X = await team(), pc = await server('deploy-box-4'), pc2 = await server('deploy-box-5');
    await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-4', note: 'Rotate the certificate' });
    await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-5', note: 'Restart the worker pool' });
    expect(text(await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-4', machine_done: true }))).toContain('Work on deploy-box-4 marked ended.');
    expect((await work(pc)).work[0]).toMatchObject({ state: 'ended', last_heard: false });
    ok(await X.w.call('task_submit', { task_id: X.task, summary: 'Done.' }));
    const r = rows(X.task).find((x) => x.machine_id === pc2);
    expect(r).toMatchObject({ end_reason: 'task' });
    expect((await work(pc2)).work[0]).toMatchObject({ state: 'ended', ended_at: r.ended_at });
  });

  it('a silent row says No report once its expected time passes, and closes a day after its last report', async () => {
    const X = await team(), pc = await server('deploy-box-6');
    await X.w.call('task_progress', { task_id: X.task, machine: 'deploy-box-6', note: 'Long migration', machine_until: Date.now() + 30 * MIN });
    const now = Date.now();
    app.db.prepare('UPDATE machine_work SET ends_at=?, reported_at=?, started_at=? WHERE task_id=?').run(now - 10 * MIN, now - 2 * HOUR, now - 3 * HOUR, X.task);
    expect((await work(pc)).work[0]).toMatchObject({ state: 'no_report', due_at: now - 10 * MIN });
    const heard = now - STALE_MS - MIN;
    app.db.prepare('UPDATE machine_work SET reported_at=? WHERE task_id=?').run(heard, X.task);
    // It closes when the day is up, and the card says when it last heard: never an invented end.
    expect((await work(pc)).work[0]).toMatchObject({ state: 'ended', reported_at: heard, last_heard: true });
    expect(rows(X.task)[0]).toMatchObject({ end_reason: 'no_report' });
    expect(rows(X.task)[0].ended_at).toBeGreaterThanOrEqual(now);
    // Ended rows go with the usage days; open ones are closed by the same run first.
    app.db.prepare('UPDATE machine_work SET ended_at=? WHERE task_id=?').run(now - 1000 * 24 * HOUR, X.task);
    await app.maintenance.run(now);
    expect(rows(X.task)).toEqual([]);
  });

  it('merges machine holds and GPU leases from modules: open first by due time, then ended newest first, and a module may resolve a name', async () => {
    const X = await team(), pc = await server('gpu-box-1');
    const now = Date.now();
    const mod: MachineWorkRow[] = [
      { source: 'lease', agent_id: X.c.id, team_id: X.id, task_id: null, what: 'GPU lease, slot 1', started_at: now - HOUR, reported_at: null, ends_at: now - MIN, ends: 'fixed', ended_at: null },
      { source: 'hold', agent_id: X.r.id, team_id: X.id, task_id: X.task, what: 'Benchmark run', started_at: now - 2 * HOUR, reported_at: now - HOUR, ends_at: now + 20 * MIN, ends: 'about', ended_at: null },
      { source: 'hold', agent_id: null, team_id: null, task_id: null, what: 'Earlier hold', started_at: now - 5 * HOUR, reported_at: null, ends_at: null, ends: 'about', ended_at: now - 4 * HOUR },
      { source: 'hold', agent_id: null, team_id: null, task_id: null, what: 'Two days ago', started_at: now - 50 * HOUR, reported_at: null, ends_at: null, ends: 'about', ended_at: now - 49 * HOUR },
    ];
    const provider: MachineWorkProvider = { resolve: (_db, name, team) => (name === 'gpu-alias' && team === X.id ? pc : null), rows: (_db, machine) => (machine === pc ? mod : []) };
    const before = app.teams.machineWork!.providers;
    app.teams.machineWork!.providers = () => [provider];
    try {
      expect(text(await X.w.call('task_progress', { task_id: X.task, machine: 'gpu-alias', note: 'Deploy the model', machine_until: now + 10 * MIN }))).toContain('Shown on gpu-box-1');
      const list = await work(pc);
      // A lease past its fixed end is still running until the module ends it: it never says No report.
      expect(list.work.map((w) => [w.what, w.state])).toEqual([['GPU lease, slot 1', 'running'], ['Deploy the model', 'running'], ['Benchmark run', 'running'], ['Earlier hold', 'ended']]);
      expect(list.work[0]).toMatchObject({ source: 'lease', end: { kind: 'fixed' }, agent: { id: X.c.id }, task: null });
      expect(list.work[2]).toMatchObject({ source: 'hold', end: { kind: 'about' }, task: { id: X.task } });
      expect([list.open, list.ended]).toEqual([3, 1]);
    } finally { app.teams.machineWork!.providers = before; }
  });

  it('shows at most eight rows, keeps the work text to one line, and answers 404 for an unknown PC', async () => {
    const X = await team(), pc = await server('deploy-box-7');
    const now = Date.now();
    for (let i = 0; i < ROWS + 2; i++) app.db.prepare("INSERT INTO machine_work(id,machine_id,task_id,agent_id,team_id,what,started_at,reported_at,ended_at,end_reason) VALUES (?,?,?,?,?,?,?,?,?,'done')")
      .run(`mw_t${n}_${i}`, pc, X.task, X.w.id, X.id, `step ${i}`, now - HOUR, now - HOUR, now - (i + 1) * MIN);
    const list = await work(pc);
    expect(list.work).toHaveLength(ROWS);
    expect(list.ended).toBe(ROWS + 2);
    expect(list.work[0].what).toBe('step 0');
    expect(oneLine(`a\n\n b ${'x'.repeat(200)}`)).toHaveLength(120);
    expect(oneLine('<b>bold</b>')).toBe('<b>bold</b>'); // stored as written; the console escapes it
    expect((await api('GET', '/pcs/pc-none/work')).status).toBe(404);
  });
});
