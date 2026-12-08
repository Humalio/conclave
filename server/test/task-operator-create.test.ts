/**
 * Operator-created tasks may open immediately for a team or stay in its backlog until an explicit start.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const member = (label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  return { id: a.id, cred: k.credential.id };
};
function team(name: string, start: boolean) {
  const c = member(`${name}-coord`), w = member(`${name}-worker`);
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred }] }, sys).id;
  if (start) app.teams.start(id, sys);
  return { id, c, w };
}
const notices = (agent: string, kind: string, task: string) => app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? AND ref_task_id=?').all(agent, kind, task) as { body: string }[];
const audits = (action: string, id: string) => app.db.prepare('SELECT actor_kind FROM audit_events WHERE action=? AND target_id=?').all(action, id) as { actor_kind: string }[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahnt-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
});
afterAll(async () => { await app?.close(); });

describe('operator New task', () => {
  it('creates an open task for the team as the operator, wakes the coordinator, and audits it', async () => {
    const X = team('NT Op', true);
    const r = await api('POST', `/teams/${X.id}/tasks`, { title: '  Add the export page ', description: 'Under Settings.' });
    expect(r.status).toBe(200);
    const k = r.body.task;
    expect(k).toMatchObject({ status: 'open', title: 'Add the export page', description: 'Under Settings.', assignee: null, created_by: null, claimable: false });
    expect(notices(X.c.id, 'task_opened', k.id)).toHaveLength(1);
    expect(notices(X.w.id, 'task_opened', k.id)).toHaveLength(0);
    expect(audits('task.operator_create', k.id)).toMatchObject([{ actor_kind: 'admin' }]);
    // It is the operator's own task: it is not in the backlog and not in the relayed-requests list.
    const bl = (await api('GET', '/tasks/backlog')).body;
    expect((bl.relayed || []).some((x: any) => x.id === k.id)).toBe(false);
    expect((bl.tasks || []).some((x: any) => x.id === k.id)).toBe(false);
  });

  it('needs a title and refuses unknown fields and a draft team', async () => {
    const X = team('NT Bad', true), D = team('NT Draft', false);
    expect((await api('POST', `/teams/${X.id}/tasks`, { title: '   ' })).status).toBe(400);
    expect((await api('POST', `/teams/${X.id}/tasks`, { title: 'x', extra: 1 })).status).toBe(400);
    expect((await api('POST', `/teams/${D.id}/tasks`, { title: 'x' })).status).toBe(409);
  });

  it('rejects direct assignment before the wake when nobody can review, then assigns after review is available', async () => {
    const X = team('NT Review Readiness', true);
    const path = `/teams/${X.id}/tasks`;
    const brief = 'Keep `at` and `amount`.\r\n\r\n  Build <exactly> this.';
    const assignment = { title: 'Build the export', assignee: X.w.id, operator_brief: brief, description: 'Implementation notes.' };
    const before = app.teams.tasks(X.id).length;
    const blocked = await api('POST', path, assignment);
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/has no reviewer/);
    expect(app.teams.tasks(X.id)).toHaveLength(before);

    expect((await api('PATCH', `/teams/${X.id}`, { coordinator_reviews: true })).status).toBe(200);
    const ready = await api('POST', path, assignment);
    expect(ready.status).toBe(200);
    const k = ready.body.task;
    expect(k).toMatchObject({ status: 'assigned', assignee: X.w.id, description: 'Implementation notes.' });
    expect(k).not.toHaveProperty('operator_brief');
    expect((await api('GET', `${path}/${k.id}`)).body.task).toMatchObject({
      operator_brief: brief, description: 'Implementation notes.',
    });
    const board = (await api('GET', `/teams/${X.id}`)).body.team.board;
    expect(board.find((task: { id: string }) => task.id === k.id)).not.toHaveProperty('operator_brief');
  });

  it('keeps an operator draft in the backlog until its current Ready version is explicitly started', async () => {
    const X = team('NT Planning', true), Other = team('NT Other Planner', true);
    const teamPath = '/teams/' + X.id;
    const created = await api('POST', teamPath + '/tasks', { title: 'Build export', description: 'Outline', draft: true });
    expect(created.status).toBe(200);
    let task = created.body.task;
    const path = teamPath + '/tasks/' + task.id;
    const edit = teamPath + '/preparation/' + task.id;
    const launch = () => api('POST', teamPath + '/preparation/go', { cards: [{ id: task.id, version: task.version }] });
    const countNotices = () => app.db.prepare('SELECT COUNT(*) AS n FROM agent_notices WHERE ref_task_id=?').get(task.id);
    const countTurns = () => app.db.prepare('SELECT COUNT(*) AS n FROM task_turns WHERE task_id=?').get(task.id);
    const expectDraft = (stage: string) => {
      expect(task).toMatchObject({ status: 'backlog', assignee: null, reviewer: null, operator_draft: true, preparation: { stage } });
      expect(countNotices()).toMatchObject({ n: 0 });
      expect(countTurns()).toMatchObject({ n: 0 });
    };
    expectDraft('request');
    const who = { agentId: X.c.id, credId: X.c.cred } as Parameters<typeof app.teams.update_task>[0];
    expect(() => app.teams.update_task(who, { task_id: task.id, version: task.version, stage: 'design' })).toThrow('This draft is still with the operator');
    const backlog = (await api('GET', '/tasks/backlog?team=' + X.id)).body.tasks;
    expect(backlog.find((row: { id: string }) => row.id === task.id)).toMatchObject({ operator_draft: true, preparation: { stage: 'request' } });
    expect((await api('POST', teamPath + '/tasks', { title: 'Unsafe', draft: true, assignee: X.w.id })).status).toBe(400);
    expect((await api('PATCH', '/teams/' + Other.id + '/preparation/' + task.id, { version: task.version, ready: true })).status).toBe(404);
    expect((await launch()).status).toBe(409);

    const initial = task.version;
    const brief = '  Keep at and amount.\r\n\r\n  Build <exactly> this.  ';
    const changed = await api('PATCH', edit, { version: initial, title: 'Build the export', description: brief });
    expect(changed.status).toBe(200);
    task = changed.body.task;
    expectDraft('request');
    expect(task).toMatchObject({ title: 'Build the export', description: brief });
    expect((await api('PATCH', edit, { version: initial, ready: true })).status).toBe(409);

    const ready = await api('PATCH', edit, { version: task.version, ready: true });
    expect(ready.status).toBe(200);
    task = ready.body.task;
    expectDraft('ready');
    expect((await api('POST', path + '/accept', {})).status).toBe(409);
    const opened = await launch();
    expect(opened.status).toBe(200);
    expect(opened.body.cards[0].task).toMatchObject({ status: 'open', assignee: null });
    expect(opened.body.cards[0].task).not.toHaveProperty('operator_draft');
    expect((await api('GET', path)).body.task).toMatchObject({ operator_brief: brief });
    expect(notices(X.c.id, 'task_accepted', task.id)).toHaveLength(1);
    expect(audits('task.operator_draft_update', task.id)).toHaveLength(2);
    expect((await launch()).status).toBe(409);

    const demoted = await api('POST', path + '/demote', {});
    expect(demoted.status).toBe(200);
    expect(demoted.body.task).not.toHaveProperty('operator_draft');
    expect((await api('PATCH', edit, { version: demoted.body.task.version, description: 'Overwrite a released brief' })).status).toBe(409);
    expect((await api('GET', path)).body.task).toMatchObject({ operator_brief: brief });
  });

  it('handles a parked draft and returns an edited Ready card to drafts', async () => {
    const X = team('NT Parking', true);
    const teamPath = '/teams/' + X.id;
    const created = await api('POST', teamPath + '/tasks', { title: 'Draft a plan', draft: true });
    let task = created.body.task;
    const path = teamPath + '/tasks/' + task.id;
    const edit = teamPath + '/preparation/' + task.id;
    task = (await api('PATCH', edit, { version: task.version, ready: true })).body.task;
    const edited = await api('PATCH', edit, { version: task.version, title: 'Revise the plan' });
    expect(edited.body.task).toMatchObject({ preparation: { stage: 'request' } });
    expect((await api('GET', path)).body.task).toMatchObject({ title: 'Revise the plan' });

    const parked = await api('POST', path + '/postpone', { version: edited.body.task.version });
    expect(parked.status).toBe(200);
    expect(parked.body.task).toMatchObject({ operator_draft: true, postponed_at: expect.any(Number) });
    expect((await api('PATCH', edit, { version: parked.body.task.version, ready: true })).status).toBe(409);
    const restored = await api('POST', path + '/restore', { version: parked.body.task.version });
    expect(restored.status).toBe(200);
    expect(restored.body.task).toMatchObject({ operator_draft: true, postponed_at: null, preparation: { stage: 'request' } });
  });

  it('keeps team Ask and creates planned tasks through the shared menu', () => {
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(js).toContain("S.me?.role === 'admin' && ['running', 'paused'].includes(t0.status)");
    expect(js).toContain("else if (t === 'ask') homeAsk(null);");
    expect(js).toContain("['New task', available ? 'Plan work for an existing team.'");
    expect(js).toContain("{title, description, draft:true}");
  });
});
