/**
 * Status notes on submitted work (docs/specification.md, task lifecycle): while a task is in review or approved, its
 * assignee and the coordinators add a note with task_progress. It goes on the timeline and changes nothing else.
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

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', appKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const refused = (r: Res) => { expect(r.isError, text(r)).toBe(true); return r.structuredContent?.error as string; };
async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team (coordinator, two workers, a reviewer) with one task the first worker has submitted. */
async function submitted({ coordinatorReviews = false } = {}) {
  const name = `SN${++n}`;
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, call: await session(k.secret) };
  };
  const [c, w, w2, r] = [await agent('coord'), await agent('worker'), await agent('worker2'), await agent('rev')];
  const team = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: w2.id, role: 'worker', credential_id: w2.cred }, { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(team, sys);
  if (coordinatorReviews) app.teams.update(team, { coordinator_reviews: true }, sys);
  const id = ok(await c.call('task_create', { team_id: team, title: 'Ship it', reviewer: coordinatorReviews ? c.id : r.id })).task.id as string;
  ok(await c.call('task_assign', { task_id: id, agent_id: w.id }));
  ok(await w.call('task_start', { task_id: id }));
  ok(await w.call('task_submit', { task_id: id, summary: 'Done.' }));
  const approve = async () => ok(await r.call('task_review', { task_id: id, decision: 'approve', comments: 'Good.', version: app.teams.task(id)!.version }));
  return { id, c, w, w2, r, approve };
}
const STILL = ['status', 'version', 'updated_at', 'lease_expires_at', 'progress_until', 'overdue_at', 'assignee_agent_id', 'summary', 'approval_requested'] as const;
const notes = (task: string) => app.db.prepare("SELECT actor_id, from_status, to_status, note FROM task_events WHERE task_id=? AND tool='task_progress' ORDER BY id").all(task) as { actor_id: string; from_status: string; to_status: string; note: string }[];
const snapshot = (task: string) => { const t = app.teams.task(task)! as unknown as Record<string, unknown>; return Object.fromEntries(STILL.map((k) => [k, t[k]])); };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahsn-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long');
  const r = await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) });
  appKey = app.keys.createAppKey({ machineId: ((await r.json()) as any).pc.id, appName: 'claude-code', maxLiveSessions: 80 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('status notes on submitted work', () => {
  it('the coordinator notes an approved task: it shows on the timeline and the task stays as it was', async () => {
    const X = await submitted();
    await X.approve();
    const before = snapshot(X.id);
    expect(ok(await X.c.call('task_progress', { task_id: X.id, note: 'Deployed in 1.0.13.' })).task.status).toBe('approved');
    expect(snapshot(X.id)).toEqual(before);
    expect(notes(X.id).at(-1)).toEqual({ actor_id: X.c.id, from_status: 'approved', to_status: 'approved', note: 'Deployed in 1.0.13.' });
    ok(await X.w.call('task_progress', { task_id: X.id, note: 'Checked on the live hub.' }));
    expect(snapshot(X.id)).toEqual(before);
  });

  it('the assignee and the coordinator note a task in review; the review goes on', async () => {
    const X = await submitted();
    const before = snapshot(X.id);
    ok(await X.w.call('task_progress', { task_id: X.id, note: 'Screenshots follow.' }));
    ok(await X.c.call('task_progress', { task_id: X.id, note: 'Wanted for the next release.' }));
    expect(snapshot(X.id)).toEqual(before);
    expect(notes(X.id).map((e) => e.actor_id)).toEqual([X.w.id, X.c.id]);
    await X.approve();
    expect(app.teams.task(X.id)!.status).toBe('approved');
  });

  it('marks the task seen when the note comes from the one it waits on', async () => {
    const X = await submitted({ coordinatorReviews: true });
    const turn = () => app.db.prepare('SELECT holder_agent_id h, seen_at s FROM task_turns WHERE task_id=? AND closed_at IS NULL').get(X.id) as { h: string; s: number | null };
    expect(turn()).toEqual({ h: X.c.id, s: null });
    ok(await X.w.call('task_progress', { task_id: X.id, note: 'Not the holder.' }));
    expect(turn().s).toBeNull();
    ok(await X.c.call('task_progress', { task_id: X.id, note: 'Reading it after the release.' }));
    expect(turn().s).toBeGreaterThan(0);
  });

  it('takes a note only: no check-in time and no empty call', async () => {
    const X = await submitted();
    for (const who of [X.w, X.c]) {
      expect(refused(await who.call('task_progress', { task_id: X.id }))).toBe('invalid_argument');
      expect(refused(await who.call('task_progress', { task_id: X.id, note: 'x', until: Date.now() + 60_000 }))).toBe('invalid_argument');
    }
    expect(notes(X.id)).toHaveLength(0);
  });

  it('is for the assignee and the coordinators only', async () => {
    const X = await submitted();
    for (const state of ['in_review', 'approved']) {
      if (state === 'approved') await X.approve();
      for (const who of [X.w2, X.r]) expect(refused(await who.call('task_progress', { task_id: X.id, note: 'x' }))).toBe('invalid_state');
    }
    expect(notes(X.id)).toHaveLength(0);
  });

  it('a done or cancelled task refuses it', async () => {
    const X = await submitted();
    await X.approve();
    for (const state of ['done', 'cancelled']) {
      app.db.prepare('UPDATE tasks SET status=? WHERE id=?').run(state, X.id);
      for (const who of [X.w, X.c]) expect(refused(await who.call('task_progress', { task_id: X.id, note: 'Late.' }))).toBe('invalid_state');
    }
    expect(notes(X.id)).toHaveLength(0);
  });

  it('a note does not read as the reviewer having approved', async () => {
    const X = await submitted();
    // A repeated approval returns the task only to who gave it. The reviewer changes hands after the approval here.
    await X.approve();
    app.teams.update(app.teams.task(X.id)!.team_id, { coordinator_reviews: true }, sys);
    app.db.prepare('UPDATE tasks SET reviewer_agent_id=? WHERE id=?').run(X.c.id, X.id);
    ok(await X.c.call('task_progress', { task_id: X.id, note: 'Deployed.' }));
    expect(refused(await X.c.call('task_review', { task_id: X.id, decision: 'approve', comments: 'x', version: app.teams.task(X.id)!.version }))).toBe('invalid_state');
  });
});
