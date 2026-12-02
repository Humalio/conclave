/**
 * Preparation (ADR-022, docs/specification.md "Intake"): the backlog with four stages. The coordinator moves a card one stage at a
 * time with task_update {stage}, never out of Ready (only the operator's Go starts it); Review needs a named reviewer who is not
 * the creator, and Ready needs that reviewer's linked review. A team finding opens at once under the floor: always reviewed,
 * a finding from feedback, a message or a share lands at Request, at most the project's cap (5 by default) wait unstarted and
 * the next one waits at Ready, and one that touches the specification goes to Preparation.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', appKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const code = (r: Res) => (r.isError ? /^(\w+)/.exec(text(r))?.[1] : 'ok');
async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}

/** A running team (coordinator, worker, reviewer) in its own project, with the given task intake. */
async function team(name: string, intake: 'open' | 'backlog') {
  const agent = (label: string) => {
    const a = app.keys.createAgent(label, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, secret: k.secret };
  };
  const c = agent(`${name}-coord`), w = agent(`${name}-worker`), r = agent(`${name}-reviewer`);
  const id = app.teams.create({ name, goal: 'g', members: [
    { agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  const project = app.blueprint.ensureTeamProject(id).id;
  app.db.prepare('UPDATE projects SET task_intake=? WHERE id=?').run(intake, project);
  return { id, project, c: { ...c, call: await session(c.secret) }, w: { ...w, call: await session(w.secret) }, r: { ...r, call: await session(r.secret) } };
}
type T = Awaited<ReturnType<typeof team>>;
const title = () => `Card ${Math.random().toString(36).slice(2, 7)}`;
/** A card the operator asked for: it waits in Preparation at Request. */
const card = async (X: T) => ok(await X.c.call('task_create', { team_id: X.id, title: title(), operator_request: { source: 'chat with operator' } })).task;
const stageOf = (id: string) => app.teams.task(id)!.prep_stage;
const move = (X: T, who: Call, id: string, args: Record<string, unknown>) => who('task_update', { task_id: id, version: app.teams.task(id)!.version, ...args });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahprep-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long');
  const pc = (await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as { pc: { id: string } };
  appKey = app.keys.createAppKey({ machineId: pc.pc.id, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('moving a card between stages (task_update {stage})', () => {
  it('goes one stage at a time, Request to Design to Review to Ready, with the reviewer named and the review linked', async () => {
    const X = await team('Stages', 'backlog');
    const k = await card(X);
    expect(k).toMatchObject({ status: 'backlog', preparation: { stage: 'request' } });
    // Only a coordinator prepares; never two stages at once.
    expect(code(await move(X, X.w.call, k.id, { stage: 'design' }))).toBe('denied');
    expect(text(await move(X, X.c.call, k.id, { stage: 'review' }))).toContain('Move the card to the next or previous stage.');
    const d = ok(await move(X, X.c.call, k.id, { stage: 'design', size: 'M' })).task;
    expect(d).toMatchObject({ status: 'backlog', preparation: { stage: 'design', size: 'M' } });
    // Review needs a named reviewer who is not the creator.
    expect(text(await move(X, X.c.call, k.id, { stage: 'review' }))).toContain('Name a reviewer who is not the task’s creator');
    ok(await move(X, X.c.call, k.id, { reviewer: X.r.id }));
    expect(ok(await move(X, X.c.call, k.id, { stage: 'review' })).task.preparation.stage).toBe('review');
    // Ready needs the reviewer's linked review, which only that reviewer records.
    expect(text(await move(X, X.c.call, k.id, { stage: 'ready' }))).toContain('Link the reviewer’s review before moving this card to Ready.');
    expect(code(await move(X, X.c.call, k.id, { review_ref: 'share:shr_x@v1' }))).toBe('denied');
    expect(code(await move(X, X.w.call, k.id, { review_ref: 'share:shr_x@v1' }))).toBe('denied');
    expect(ok(await move(X, X.r.call, k.id, { review_ref: 'share:shr_x@v1' })).task.preparation.review_ref).toBe('share:shr_x@v1');
    const ready = ok(await move(X, X.c.call, k.id, { stage: 'ready' })).task;
    expect(ready).toMatchObject({ status: 'backlog', preparation: { stage: 'ready', review_ref: 'share:shr_x@v1' } });
  });

  it('moves back one stage too, and a card back at Design loses its linked review', async () => {
    const X = await team('Back', 'backlog');
    const k = await card(X);
    ok(await move(X, X.c.call, k.id, { stage: 'design' }));
    ok(await move(X, X.c.call, k.id, { reviewer: X.r.id }));
    ok(await move(X, X.c.call, k.id, { stage: 'review' }));
    ok(await move(X, X.r.call, k.id, { review_ref: 'msg_review_1' }));
    const back = ok(await move(X, X.c.call, k.id, { stage: 'design' })).task;
    expect(back.preparation).toMatchObject({ stage: 'design', review_ref: null });
    expect(ok(await move(X, X.c.call, k.id, { stage: 'request' })).task.preparation.stage).toBe('request');
  });

  it('refuses a stale version, other task fields in the same call, and a parked card', async () => {
    const X = await team('Refusals', 'backlog');
    const k = await card(X);
    expect(code(await X.c.call('task_update', { task_id: k.id, version: k.version - 1 || 999, stage: 'design' }))).toBe('conflict');
    expect(stageOf(k.id)).toBe('request');
    expect(text(await move(X, X.c.call, k.id, { stage: 'design', title: 'New title' }))).toContain('Save Preparation fields separately');
    app.db.prepare('UPDATE tasks SET postponed_at=? WHERE id=?').run(Date.now(), k.id);
    expect(text(await move(X, X.c.call, k.id, { stage: 'design' }))).toContain('This task is not active in Preparation.');
    expect(stageOf(k.id)).toBe('request');
  });
});

describe('a Ready card', () => {
  it('cannot be moved out of Ready by the coordinator, forwards or back; it stays as it was', async () => {
    const X = await team('Ready', 'backlog');
    const k = await card(X);
    for (const s of ['design', 'review'] as const) {
      if (s === 'review') ok(await move(X, X.c.call, k.id, { reviewer: X.r.id }));
      ok(await move(X, X.c.call, k.id, { stage: s }));
    }
    ok(await move(X, X.r.call, k.id, { review_ref: 'msg_review_2' }));
    ok(await move(X, X.c.call, k.id, { stage: 'ready' }));
    const before = app.teams.task(k.id)!;
    for (const s of ['review', 'design', 'request'] as const) {
      const r = await move(X, X.c.call, k.id, { stage: s });
      expect(code(r)).toBe('denied');
      expect(text(r)).toContain('Only the operator can move a Ready card.');
    }
    const after = app.teams.task(k.id)!;
    expect(after).toMatchObject({ status: 'backlog', prep_stage: 'ready', version: before.version, prep_review_ref: 'msg_review_2' });
  });
});

describe('a team finding opens at once, under its floor', () => {
  const find = (X: T, who: Call, args: Record<string, unknown> = {}) => who('task_create', { team_id: X.id, title: title(), found_from: 'team', ...args });

  it('a coordinator\'s team finding opens at once and is always reviewed, even where the project lets a task go without review', async () => {
    const X = await team('Open findings', 'open');
    // The project's policy would let an ordinary task skip review, so only the finding's floor keeps it reviewed.
    app.db.prepare("UPDATE projects SET review_policy='none' WHERE id=?").run(X.project);
    expect(ok(await find(X, X.c.call)).task).toMatchObject({ status: 'open', review: 'required' });
    app.db.prepare("UPDATE projects SET review_policy='per_task' WHERE id=?").run(X.project);
    const t = ok(await find(X, X.c.call, { review: 'none' })).task;
    expect(t).toMatchObject({ status: 'open', review: 'required', found_from: 'team', preparation: null });
    const r = await X.c.call('task_update', { task_id: t.id, version: t.version, review: 'none', reason: 'small' });
    expect(code(r)).toBe('denied');
    expect(text(r)).toContain('Team findings require independent review.');
  });

  it('a finding from feedback, a message or a share lands at Request for the operator', async () => {
    const X = await team('Outside findings', 'open');
    for (const from of ['feedback', 'message', 'share'] as const) {
      const t = ok(await find(X, X.c.call, { found_from: from, found_ref: `${from}_1` })).task;
      expect(t, from).toMatchObject({ status: 'backlog', review: 'required', found_from: from, found_ref: `${from}_1`, preparation: { stage: 'request' } });
    }
    // Only the hub raises hub findings: the tool does not even take the value, and nothing is created.
    const n = () => (app.db.prepare('SELECT COUNT(*) n FROM tasks WHERE team_id=?').get(X.id) as { n: number }).n, before = n();
    expect((await find(X, X.c.call, { found_from: 'hub' })).isError).toBe(true);
    expect(n()).toBe(before);
  });

  it('at most 5 wait unstarted; the sixth waits at Ready with the reason, and a started one makes room', async () => {
    const X = await team('Cap', 'open');
    const open = [];
    for (let i = 0; i < 5; i++) open.push(ok(await find(X, X.c.call)).task);
    expect(open.map((t) => t.status)).toEqual(['open', 'open', 'open', 'open', 'open']);
    const sixth = await find(X, X.c.call);
    expect(ok(sixth).task).toMatchObject({ status: 'backlog', review: 'required', preparation: { stage: 'ready' } });
    expect(text(sixth)).toContain('5 team findings are already waiting to start (the project\'s limit is 5)');
    // A finding that started no longer counts against the cap.
    app.db.prepare('UPDATE tasks SET started_at=? WHERE id=?').run(Date.now(), open[0].id);
    expect(ok(await find(X, X.c.call)).task.status).toBe('open');
  });

  it('a finding that touches the specification goes to Preparation at Request, whatever the cap', async () => {
    const X = await team('Spec findings', 'open');
    const v = () => app.blueprint.project(X.project)!.version, op = { kind: 'operator' as const, id: 'adm_1' };
    app.blueprint.write(X.project, { version: v(), ops: [{ op: 'upsert', kind: 'module', key: 'PRP', title: 'Preparation', team_id: X.id }, { op: 'upsert', kind: 'fr', key: 'FR-PRP-01', parent_key: 'PRP', title: 'Stages' }] }, op);
    for (const args of [{ tags: ['spec'] }, { refs: [{ key: 'FR-PRP-01', changes: true }] }]) {
      const r = await find(X, X.c.call, args);
      expect(ok(r).task, JSON.stringify(args)).toMatchObject({ status: 'backlog', review: 'required', preparation: { stage: 'request' } });
    }
    // A finding that only serves the requirement, without changing it, still opens at once beside them.
    expect(ok(await find(X, X.c.call, { refs: ['FR-PRP-01'] })).task.status).toBe('open');
  });
});
