/**
 * Two task fixes from feedback.
 * - An overdue notice stops once the check-in time is renewed: it settles while the task is no longer flagged overdue,
 *   and a later flag makes a notice of its own, so the old one never comes back (keys.ts NOTICE_SETTLERS).
 * - An assignee adds Blueprint refs to its own task with task_progress (while in progress) or task_submit: keys of the
 *   task's project, or of an open proposal of its team (kept pending). Refs already there stay; removing one is the
 *   coordinator's (task_update).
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
let app: App, base = '', appKey = '', adminId = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const client = async () => {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  return c;
};
async function session(secret: string): Promise<Call> {
  const c = await client();
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team with its own project: a coordinator, a worker, a second worker and a reviewer, each logged in. */
async function team(name: string) {
  const agent = async (label: string) => {
    const a = app.keys.createAgent(`${name} ${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, call: await session(k.secret) };
  };
  const [c, w, w2, r] = [await agent('Coordinator'), await agent('Developer 1'), await agent('Developer 2'), await agent('Reviewer')];
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: w2.id, role: 'worker', credential_id: w2.cred }, { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  const project = app.blueprint.ensureTeamProject(id).id;
  return { id, project, c, w, w2, r };
}
type T = Awaited<ReturnType<typeof team>>;
const started = async (X: T, refs?: string[]) => {
  const t = ok(await X.c.call('task_create', { team_id: X.id, title: `Task ${++n}`, reviewer: X.r.id, ...(refs ? { refs } : {}) })).task;
  ok(await X.c.call('task_assign', { task_id: t.id, agent_id: X.w.id }));
  ok(await X.w.call('task_start', { task_id: t.id }));
  return t.id as string;
};
const opr = () => ({ kind: 'operator' as const, id: adminId });
const write = (project: string, ops: unknown[]) => app.blueprint.write(project, { version: app.blueprint.project(project)!.version, ops: ops as never }, opr());
const row = (id: string) => app.teams.task(id)!;
const view = (id: string) => app.teams.taskView(row(id));

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahcheckin-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long');
  const pc = (await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json() as any).pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string } | undefined)?.id ?? '';
});
afterAll(async () => { await app?.close(); });

describe('overdue notices stop after a check-in renewal', () => {
  /** Current task_overdue notices of an agent about one task (what the agent would still be shown). */
  const overdueNotices = (agentId: string, task: string) => app.keys.pendingNotices('no-such-login', agentId).filter((x) => x.kind === 'task_overdue' && x.body.includes(task));
  const passCheckIn = (id: string) => {
    app.db.prepare('UPDATE tasks SET lease_expires_at=? WHERE id=?').run(Date.now() - 60_000, id);
    app.db.prepare('UPDATE task_turns SET due_at=? WHERE task_id=? AND closed_at IS NULL').run(Date.now() - 60_000, id);
    app.teams.tick(true);
  };

  it('a renewal before the check-in time passes leaves no overdue notice', async () => {
    const X = await team('Harbor Works');
    const id = await started(X);
    ok(await X.w.call('task_progress', { task_id: id, note: 'Halfway.', until: Date.now() + 3_600_000 }));
    app.teams.tick(true);
    expect(row(id).overdue_at).toBeNull();
    expect(overdueNotices(X.w.id, id)).toHaveLength(0);
    expect(overdueNotices(X.c.id, id)).toHaveLength(0);
  });

  it('a renewal after the check-in time passed settles the queued notices, and no new one follows', async () => {
    const X = await team('Lantern Desk');
    const id = await started(X);
    passCheckIn(id);
    expect(row(id).overdue_at).toBeGreaterThan(0);
    expect(overdueNotices(X.w.id, id)).toHaveLength(1);
    expect(overdueNotices(X.c.id, id)).toHaveLength(1);
    // The renewal: the task stays in progress, but the overdue notices no longer describe it.
    ok(await X.w.call('task_progress', { task_id: id, note: 'Back on it.', until: Date.now() + 3_600_000 }));
    expect(row(id)).toMatchObject({ status: 'in_progress', overdue_at: null });
    expect(overdueNotices(X.w.id, id)).toHaveLength(0);
    expect(overdueNotices(X.c.id, id)).toHaveLength(0);
    app.teams.tick(true);
    expect(overdueNotices(X.w.id, id)).toHaveLength(0);
    // The settled notice stays in the store (the console Inbox shows it as no longer current).
    expect(app.keys.recentNotices(X.w.id).filter((x) => x.kind === 'task_overdue' && x.body.includes(id)).map((x) => x.current)).toEqual([0]);
  });

  it('a later check-in that passes again gives one new notice, and the old one stays settled', async () => {
    const X = await team('Quarry Signals');
    const id = await started(X);
    passCheckIn(id);
    ok(await X.w.call('task_progress', { task_id: id, until: Date.now() + 3_600_000 }));
    app.db.prepare('UPDATE tasks SET overdue_at=NULL WHERE id=?').run(id);
    await new Promise((r) => setTimeout(r, 5)); // the second flag comes strictly after the first notice
    passCheckIn(id);
    expect(app.keys.recentNotices(X.w.id).filter((x) => x.kind === 'task_overdue' && x.body.includes(id)).map((x) => x.current)).toEqual([1, 0]);
    expect(overdueNotices(X.w.id, id)).toHaveLength(1);
  });

  it('other task notices still settle by the task state alone', async () => {
    const X = await team('Ines Works');
    const t = ok(await X.c.call('task_create', { team_id: X.id, title: 'Queued', reviewer: X.r.id })).task;
    ok(await X.c.call('task_assign', { task_id: t.id, agent_id: X.w.id }));
    const assigned = app.keys.pendingNotices('no-such-login', X.w.id).filter((x) => x.kind === 'task_assigned' && x.body.includes(t.id));
    expect(assigned).toHaveLength(1);
  });
});

describe('an assignee adds Blueprint refs to their own task', () => {
  let X: T, Q: T;
  beforeAll(async () => {
    X = await team('Lantern Builders');
    write(X.project, [{ op: 'upsert', kind: 'module', key: 'LAN', title: 'Lantern', team_id: X.id },
      { op: 'upsert', kind: 'fr', key: 'FR-LAN-01', parent_key: 'LAN', title: 'Light the hall' },
      { op: 'upsert', kind: 'fr', key: 'FR-LAN-02', parent_key: 'LAN', title: 'Dim at night' },
      { op: 'upsert', kind: 'fr', key: 'FR-LAN-03', parent_key: 'LAN', title: 'Report a broken bulb' }]);
    Q = await team('Quarry Crew');
    write(Q.project, [{ op: 'upsert', kind: 'module', key: 'QRY', title: 'Quarry', team_id: Q.id },
      { op: 'upsert', kind: 'fr', key: 'FR-QRY-01', parent_key: 'QRY', title: 'Weigh the stone' }]);
  });

  it('adds refs at submit next to the coordinator\'s, and the reviewer sees them', async () => {
    const id = await started(X, ['FR-LAN-01']);
    const t = ok(await X.w.call('task_submit', { task_id: id, summary: 'Done: the hall is lit.', refs: ['FR-LAN-02', 'FR-LAN-01'] })).task;
    expect(t).toMatchObject({ status: 'in_review', refs: ['FR-LAN-01', 'FR-LAN-02'] });
    const seen = ok(await X.r.call('task_list', { task_id: id })).tasks[0];
    expect(seen.refs).toEqual(['FR-LAN-01', 'FR-LAN-02']);
    const ev = app.db.prepare("SELECT tool, note FROM task_events WHERE task_id=? AND note LIKE 'Blueprint refs added%'").all(id) as { tool: string; note: string }[];
    expect(ev).toEqual([{ tool: 'task_submit', note: 'Blueprint refs added by the assignee: FR-LAN-02' }]);
    // Replacing the submission may add more.
    const again = ok(await X.w.call('task_submit', { task_id: id, summary: 'Done, and it dims.', refs: ['FR-LAN-03'] })).task;
    expect(again.refs).toEqual(['FR-LAN-01', 'FR-LAN-02', 'FR-LAN-03']);
  });

  it('adds refs with task_progress while the task is in progress, and raises the version', async () => {
    const id = await started(X);
    const before = row(id).version;
    const t = ok(await X.w.call('task_progress', { task_id: id, note: 'This also covers dimming.', refs: ['FR-LAN-02'] })).task;
    expect(t.refs).toEqual(['FR-LAN-02']);
    expect(row(id).version).toBe(before + 1);
    // Naming it again changes nothing.
    ok(await X.w.call('task_progress', { task_id: id, refs: ['FR-LAN-02'] }));
    expect(row(id).version).toBe(before + 1);
  });

  it('keeps a key of an open proposal of the team as pending', async () => {
    const id = await started(X);
    const r = app.blueprint.submit(X.project, { version: app.blueprint.project(X.project)!.version, ops: [
      // A new module needs the operator, so this stays a proposal.
      { op: 'upsert', kind: 'module', key: 'FAD', title: 'Fading', team_id: X.id },
      { op: 'upsert', kind: 'fr', key: 'FR-FAD-01', parent_key: 'FAD', title: 'Fade in slowly', fields: { priority: 'must' } }] } as never, X.c.id);
    expect(r.status).toBe('proposed');
    ok(await X.w.call('task_submit', { task_id: id, summary: 'Fades in.', refs: ['FR-FAD-01', 'FR-LAN-01'] }));
    expect(view(id)).toMatchObject({ refs: ['FR-LAN-01'], pending_refs: ['FR-FAD-01'] });
  });

  it('refuses a key of another project, and the task stays as it was', async () => {
    const id = await started(X);
    const r = await X.w.call('task_submit', { task_id: id, summary: 'Weighed.', refs: ['FR-QRY-01'] });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('FR-QRY-01');
    expect(view(id)).toMatchObject({ status: 'in_progress', refs: [], pending_refs: [] });
    const p = await X.w.call('task_progress', { task_id: id, refs: ['FR-LAN-01', 'FR-QRY-01'] });
    expect(p.isError).toBe(true);
    expect(view(id).refs).toEqual([]);
  });

  it('refuses a removal: the assignee cannot replace the refs, only the coordinator can', async () => {
    const id = await started(X, ['FR-LAN-01']);
    const r = await X.w.call('task_update', { task_id: id, version: row(id).version, refs: [] });
    expect(r.isError).toBe(true);
    expect(view(id).refs).toEqual(['FR-LAN-01']);
    // Naming other keys only adds: the coordinator's ref stays.
    ok(await X.w.call('task_progress', { task_id: id, refs: ['FR-LAN-03'] }));
    expect(view(id).refs).toEqual(['FR-LAN-01', 'FR-LAN-03']);
    ok(await X.c.call('task_update', { task_id: id, version: row(id).version, refs: ['FR-LAN-03'] }));
    expect(view(id).refs).toEqual(['FR-LAN-03']);
  });

  it('refuses refs from a member who is not the assignee, and before the task is started', async () => {
    const id = await started(X);
    const other = await X.w2.call('task_progress', { task_id: id, note: 'Helping.', refs: ['FR-LAN-02'] });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain('Only the assignee');
    const t = ok(await X.c.call('task_create', { team_id: X.id, title: 'Not started', reviewer: X.r.id })).task;
    ok(await X.c.call('task_assign', { task_id: t.id, agent_id: X.w.id }));
    const early = await X.w.call('task_progress', { task_id: t.id, refs: ['FR-LAN-02'] });
    expect(early.isError).toBe(true);
    expect(text(early)).toContain('in progress');
    expect(view(t.id).refs).toEqual([]);
  });

  it('says so in the task_progress and task_submit descriptions', async () => {
    const tools = (await (await client()).listTools()).tools;
    for (const name of ['task_progress', 'task_submit']) {
      const tool = tools.find((x) => x.name === name)!;
      expect(tool.description).toContain('removing one stays with the coordinator');
      expect(JSON.stringify((tool.inputSchema as { properties: Record<string, unknown> }).properties.refs)).toContain('only the coordinator removes one');
    }
  });
});
