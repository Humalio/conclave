/**
 * A task moved to another worker (docs/specification.md, "A task moves to another worker"): the previous worker is told so
 * when it acts on the task, its task_released notice stays current however far the new worker takes it and wakes it, and an
 * agent that never held the task is refused as before. A connector older than the release item is sent no order for it.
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
let app: App, base = '', cookie = '', csrf = '', appKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const refused = (r: Res) => { expect(r.isError, text(r)).toBe(true); return { code: r.structuredContent?.error as string, said: text(r) }; };
async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team: coordinator, two workers and a reviewer, each logged in. */
async function team(withAlternateReviewer = false) {
  const name = `RM${++n}`;
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, label: `${name}-${label}`, call: await session(k.secret) };
  };
  const [c, w, w2, r] = [await agent('coord'), await agent('worker'), await agent('worker2'), await agent('rev')];
  const alternate = withAlternateReviewer ? await agent('reviewer2') : null;
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: w2.id, role: 'worker', credential_id: w2.cred }, { agent_id: r.id, role: 'reviewer', credential_id: r.cred },
    ...(alternate ? [{ agent_id: alternate.id, role: 'reviewer', credential_id: alternate.cred }] : [])] }, sys).id;
  app.teams.start(id, sys);
  return { id, c, w, w2, r, alternate };
}
type T = Awaited<ReturnType<typeof team>>;
const started = async (X: T, who = X.w) => {
  const t = ok(await X.c.call('task_create', { team_id: X.id, title: `Task ${++n}`, reviewer: X.r.id })).task;
  ok(await X.c.call('task_assign', { task_id: t.id, agent_id: who.id }));
  ok(await who.call('task_start', { task_id: t.id }));
  return t.id as string;
};
const released = (agent: string, task: string) => app.db.prepare("SELECT id, body FROM agent_notices WHERE agent_id=? AND kind='task_released' AND ref_task_id=?").all(agent, task) as { id: string; body: string }[];
const orders = (agent: string) => (app.db.prepare("SELECT payload FROM pc_actions WHERE kind='deliver' AND agent_id=?").all(agent) as { payload: string }[]).flatMap((o) => JSON.parse(o.payload).items as { notice: string; task?: string }[]);
/** Put the agent's key on a PC (where delivery orders go) that reported `version`, or take it off again so its MCP session works as before. */
const bind = (cred: string, pc: string | null, version: string | null = '1.0.4') => {
  if (pc) app.db.prepare("INSERT OR IGNORE INTO machines (id, name, status, created_at) VALUES (?, ?, 'active', ?)").run(pc, pc, Date.now());
  if (pc && version) app.db.prepare('INSERT OR REPLACE INTO connector_reports (machine_id, version, first_check_in_at, last_check_in_at) VALUES (?, ?, ?, ?)').run(pc, version, Date.now(), Date.now());
  app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, cred);
};
const drain = async (call: Call) => {
  const seen: any[] = [];
  for (let i = 0; i < 20; i++) {
    const item = ok(await call('work_next', { wait_seconds: 0 })).item;
    if (!item) break;
    seen.push(item);
    ok(await call('work_ack', { item_id: item.item_id }));
  }
  return seen;
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrm-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  const r = await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) });
  appKey = app.keys.createAppKey({ machineId: ((await r.json()) as any).pc.id, appName: 'claude-code', maxLiveSessions: 80 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('a worker whose task was reassigned', () => {
  it('lets the operator edit each People role only before its work starts', async () => {
    const X = await team(true);
    const alternate = X.alternate!;
    const { id } = ok(await X.c.call('task_create', { team_id: X.id, title: 'Versioned role changes', reviewer: X.r.id })).task;
    const path = `${base}/api/teams/${X.id}/tasks/${id}`;
    const headers = { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf };
    const getTask = async () => (await (await fetch(path, { headers })).json()).task;
    const change = (role: string, agent_id: string, version: number) => fetch(path + '/reassign', {
      method: 'POST', headers, body: JSON.stringify({ role, agent_id, version }),
    });
    const open = await getTask();
    expect(open.people_changes.reviewer).toEqual([alternate.id]);
    expect((await change('assignee', X.w2.id, open.version)).status).toBe(200);
    const assigned = await getTask();
    expect(assigned.assignee).toBe(X.w2.id);
    expect((await change('reviewer', alternate.id, open.version)).status).toBe(409);
    ok(await X.w2.call('task_start', { task_id: id }));
    const startedTask = await getTask();
    expect(startedTask.people_changes.assignee).toBeNull();
    expect((await change('assignee', X.w.id, startedTask.version)).ok).toBe(false);
    expect((await change('reviewer', X.w2.id, startedTask.version)).ok).toBe(false);
    const updated = await change('reviewer', alternate.id, startedTask.version);
    expect(updated.status, await updated.text()).toBe(200);
    const changed = await getTask();
    expect(changed).toMatchObject({ status: 'in_progress', reviewer: alternate.id, assignee: X.w2.id });
    expect(changed.turn.holder).toBe(startedTask.turn.holder);
    ok(await X.w2.call('task_submit', { task_id: id, summary: 'Ready to review.' }));
    const review = await getTask();
    expect(review.status).toBe('in_review');
    expect(review.people_changes.reviewer).toBeNull();
    expect((await change('reviewer', X.r.id, review.version)).ok).toBe(false);
  });
  it('is told where the task went when it submits, starts or reports on it, whatever state the task is in', async () => {
    const X = await team();
    const id = await started(X);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    const said = new RegExp(`Task ${id} was reassigned to ${X.w2.label} on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC; stop working on it and keep your work on its branch\\.`);
    const check = async () => {
      for (const [tool, args] of [['task_submit', { summary: 'Done.' }], ['task_start', {}], ['task_progress', { note: 'Half way.' }], ['task_progress', { until: Date.now() + 3600_000 }]] as const) {
        const r = refused(await X.w.call(tool, { task_id: id, ...args }));
        expect(r.code, tool).toBe('invalid_state');
        expect(r.said, tool).toMatch(said);
      }
    };
    await check(); // queued with the new worker
    ok(await X.w2.call('task_start', { task_id: id }));
    await check(); // started by the new worker
    ok(await X.w2.call('task_submit', { task_id: id, summary: 'Mine.' }));
    await check(); // in review
    expect(app.teams.task(id)!.summary).toBe('Mine.');
    expect(app.db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND note='Half way.'").all(id)).toHaveLength(0);
  });

  it('is told the same after the operator reassigns the task', async () => {
    const X = await team();
    const id = await started(X);
    app.teams.adminReassign(X.id, id, X.w2.id, { kind: 'admin', id: 'admin' });
    expect(refused(await X.w.call('task_submit', { task_id: id, summary: 'Done.' })).said).toContain(`was reassigned to ${X.w2.label} on `);
  });

  it('keeps its release notice after the new worker starts and submits, and reads it from work_next', async () => {
    const X = await team();
    const id = await started(X);
    await drain(X.w.call);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    ok(await X.w2.call('task_start', { task_id: id }));
    ok(await X.w2.call('task_submit', { task_id: id, summary: 'Mine.' }));
    expect(app.keys.noticeCurrent(released(X.w.id, id)[0]!.id)).toBe(true);
    expect((await drain(X.w.call)).map((i) => i.notice_kind)).toContain('task_released');
  });

  it('stops being told once the task is its own again', async () => {
    const X = await team();
    const id = await started(X);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w.id }));
    expect(app.keys.noticeCurrent(released(X.w.id, id)[0]!.id)).toBe(false);
    ok(await X.w.call('task_start', { task_id: id }));
    expect(refused(await X.w2.call('task_submit', { task_id: id, summary: 'x' })).said).toContain(`was reassigned to ${X.w.label} on `);
  });

  it('is woken: the release makes a delivery order for its PC', async () => {
    const X = await team();
    const id = await started(X);
    bind(X.w.cred, `pc-rm-${++n}`);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    expect(orders(X.w.id)).toContainEqual({ notice: 'task_released', task: id });
    bind(X.w.cred, null);
  });

  it.each([['an older connector', '1.0.3'], ['a PC that never reported a version', null]])('on %s gets no order for it: the notice waits for the next turn', async (_what, version) => {
    const X = await team();
    const id = await started(X);
    await drain(X.w.call);
    bind(X.w.cred, `pc-rm-${++n}`, version);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    expect(orders(X.w.id)).toEqual([]);
    app.connector.deliver(X.w.id, { notice: 'task_question' });
    expect(orders(X.w.id)).toEqual([]);
    // A kind the connector has known all along still makes its order there.
    app.connector.deliver(X.w.id, { notice: 'task_assigned', task: id });
    expect(orders(X.w.id)).toEqual([{ notice: 'task_assigned', task: id }]);
    bind(X.w.cred, null);
    expect((await drain(X.w.call)).map((i) => i.notice_kind)).toContain('task_released');
  });
});

describe('an agent that never held the task', () => {
  it('is refused as before, and learns nothing about where it is', async () => {
    const X = await team(), other = await team();
    const id = await started(X);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w2.id }));
    for (const who of [X.r, other.w]) {
      const r = refused(await who.call('task_submit', { task_id: id, summary: 'x' }));
      expect(r.code).toBe('denied');
      expect(r.said).not.toContain('reassigned');
    }
  });

  it('a member who adds a note to shared work still may, and so may a coordinator who once held it', async () => {
    const X = await team();
    const id = await started(X, X.c);
    ok(await X.c.call('task_assign', { task_id: id, agent_id: X.w.id }));
    ok(await X.w2.call('task_progress', { task_id: id, note: 'I did the parser part.' }));
    ok(await X.c.call('task_progress', { task_id: id, note: 'Handed over.' }));
    expect(app.db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND note IN ('I did the parser part.','Handed over.')").all(id)).toHaveLength(2);
  });
});
