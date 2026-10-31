/**
 * Task tools for workers and proposals: the assignee blocks its own task (the coordinators are told, not the operator),
 * saves working files with task_progress (a draft of the submission the reviewer does not see, carried by the next
 * task_submit), and a task's creator or a coordinator withdraws a backlog task nobody accepted (discarded, the operator
 * told). docs/specification.md, "Task lifecycle".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, appKey: string, cookie: string;
const clients: Client[] = [];

async function agent(label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const login = await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } });
  const token = login.structuredContent!.session_token;
  return {
    id: a.id, label,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: { session_token: token, ...args } });
      return { error: !!result.isError, data: result.structuredContent as Record<string, any>, text: (result.content as { text?: string }[]).map((c) => c.text ?? '').join(' ') };
    },
  };
}
type Agent = Awaited<ReturnType<typeof agent>>;

async function team(name: string) {
  const [coord, worker, other, reviewer, backup] = await Promise.all(['coordinator', 'worker', 'other', 'reviewer', 'backup'].map((l) => agent(`${name} ${l}`)));
  const t = app.teams.create({ name, goal: 'Worker tools', grant_messaging: true, members: [
    { agent_id: coord!.id, role: 'coordinator' }, { agent_id: worker!.id, role: 'worker' }, { agent_id: other!.id, role: 'worker' }, { agent_id: reviewer!.id, role: 'reviewer' }, { agent_id: backup!.id, role: 'reviewer' },
  ] }, sys);
  app.teams.start(t.id, sys);
  return { t, coord: coord!, worker: worker!, other: other!, reviewer: reviewer!, backup: backup! };
}
type Team = Awaited<ReturnType<typeof team>>;
async function created(f: Team, title = 'A task', source: 'request' | 'team' = 'request') {
  const c = await f.coord.call('task_create', { team_id: f.t.id, title, reviewer: f.reviewer.id, ...(source === 'team' ? { found_from: 'team' } : {}) });
  expect(c.error, c.text).toBe(false);
  return c.data.task.id as string;
}
async function started(f: Team) {
  const id = await created(f);
  expect((await f.coord.call('task_assign', { task_id: id, agent_id: f.worker.id })).error).toBe(false);
  expect((await f.worker.call('task_start', { task_id: id })).error).toBe(false);
  return id;
}
const ok = async (a: Agent, name: string, args: Record<string, unknown>) => { const r = await a.call(name, args); expect(r.error, `${name}: ${r.text}`).toBe(false); return r; };
const refused = async (a: Agent, name: string, args: Record<string, unknown>, code: string, says?: RegExp) => {
  const r = await a.call(name, args);
  expect(r.error, `${name} should be refused: ${r.text}`).toBe(true);
  expect(r.data.error, r.text).toBe(code);
  if (says) expect(r.text).toMatch(says);
};
const notices = (agentId: string, kind: string) => (app.db.prepare('SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind=?').get(agentId, kind) as { n: number }).n;
const alerts = (type: string, subject: string) => app.db.prepare('SELECT details FROM security_alerts WHERE type=? AND subject=?').all(type, subject) as { details: string }[];
const needsYou = async () => (await fetch(`${base}/api/needs-you`, { headers: { cookie } })).text();
const file = (path: string, content: string) => ({ path, content });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-workertools-'));
  const vaultDir = join(dir, 'vault'); mkdirSync(vaultDir);
  app = await buildApp(testConfig(dir, { dbFile: join(dir, 'data', 'test.db'), vaultDir, pepper: 'test', publicUrl: 'http://fixture.test', adminPassword: 'fixture password' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  cookie = (await adminLogin(base, undefined, 'fixture password')).cookie;
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('a worker blocks its own task', () => {
  it('tells the coordinators and not the operator, and the worker lifts it', async () => {
    const f = await team('Own block');
    const id = await started(f);
    await refused(f.other, 'task_block', { task_id: id, reason: 'Not mine.' }, 'denied', /Only the team coordinator can block a task/);
    const before = notices(f.coord.id, 'task_blocked');
    const r = await ok(f.worker, 'task_block', { task_id: id, reason: 'The test PC does not answer.' });
    expect(r.data.task.status).toBe('blocked');
    expect(r.text).not.toContain('team_ask');
    expect(notices(f.coord.id, 'task_blocked')).toBe(before + 1);
    expect(alerts('task_blocked', id)).toHaveLength(0);
    expect(await needsYou()).not.toContain(id);
    await refused(f.worker, 'task_block', { task_id: id, reason: 'Again.' }, 'invalid_state', /already blocked/);
    const u = await ok(f.worker, 'task_unblock', { task_id: id });
    expect(u.data.task.status).toBe('in_progress');
  });

  it('is shown to the operator when the team has no coordinator, and the coordinator\'s block still alerts', async () => {
    const f = await team('No coordinator');
    const id = await started(f);
    await ok(f.worker, 'task_block', { task_id: id, reason: 'Waits for the lab.' });
    app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), f.t.id, f.coord.id);
    expect(await needsYou()).toContain(id);
    const g = await team('Coordinator block');
    const own = await started(g);
    await ok(g.coord, 'task_block', { task_id: own, reason: 'Waits for a decision.' });
    expect(alerts('task_blocked', own)).toHaveLength(1);
    expect(await needsYou()).toContain(own);
    await refused(g.worker, 'task_unblock', { task_id: own }, 'denied', /only a block you set yourself/);
  });

  it('stays the worker\'s own when the blocked task is edited, and an edit does not make a coordinator\'s block theirs', async () => {
    const f = await team('Edited block');
    const id = await started(f);
    await ok(f.worker, 'task_block', { task_id: id, reason: 'Waits for the lab.' });
    const edit = (reviewer: string) => ok(f.coord, 'task_update', { task_id: id, reviewer, version: app.teams.task(id)!.version });
    await edit(f.backup.id);
    app.teams.adminSetTags(f.t.id, id, ['lab'], undefined, { kind: 'admin', id: 'admin' });
    expect(app.db.prepare("SELECT COUNT(*) n FROM task_events WHERE task_id=? AND from_status='blocked' AND to_status='blocked'").get(id)).toEqual({ n: 2 });
    expect(await needsYou()).not.toContain(id);
    expect((await ok(f.worker, 'task_unblock', { task_id: id })).data.task.status).toBe('in_progress');
    // The other way round: a coordinator's block, then an edit in the history, is still the coordinator's.
    await ok(f.coord, 'task_block', { task_id: id, reason: 'Waits for a decision.' });
    await edit(f.reviewer.id);
    expect(await needsYou()).toContain(id);
    await refused(f.worker, 'task_unblock', { task_id: id }, 'denied', /only a block you set yourself/);
  });

  it('does not hide a later block of the task left without an assignee', async () => {
    const f = await team('Left blocked');
    const id = await started(f);
    await ok(f.worker, 'task_block', { task_id: id, reason: 'Waits for the lab.' });
    app.teams.removeMember(f.t.id, f.worker.id, sys);
    // As switchEffects.ts blocks a task its holder left and nobody could take: no history entry of its own.
    app.db.prepare("UPDATE tasks SET status='blocked', blocked_reason='Place it with someone.', blocked_from='open', assignee_agent_id=NULL WHERE id=? AND status='open'").run(id);
    expect(app.teams.task(id)!.status).toBe('blocked');
    expect(await needsYou()).toContain(id);
  });

  it('only a task it still works on', async () => {
    const f = await team('Block states');
    const id = await started(f);
    await ok(f.worker, 'task_submit', { task_id: id, summary: 'Done.' });
    await refused(f.worker, 'task_block', { task_id: id, reason: 'Too late.' }, 'invalid_state', /in review/);
  });
});

describe('working files with task_progress', () => {
  it('stay a draft the reviewer does not see, and the next task_submit carries them', async () => {
    const f = await team('Drafts');
    const id = await started(f);
    await ok(f.worker, 'task_progress', { task_id: id, note: 'First notes.', attachments: [file('notes.md', 'one'), file('log.txt', 'old log')] });
    const p = await ok(f.worker, 'task_progress', { task_id: id, attachments: [file('log.txt', 'new log')] });
    const draft = p.data.working_files as { share_id: string; version: number; files: { path: string }[] };
    expect(draft.files.map((x) => x.path)).toEqual(['log.txt', 'notes.md']);
    expect(app.teams.task(id)!.status).toBe('in_progress');
    expect(app.taskAttachments.consoleView(id).rounds).toHaveLength(0);
    for (const a of [f.worker, f.coord]) {
      expect((await ok(a, 'task_list', { task_id: id })).text).toContain('Working files, not submitted yet');
      await ok(a, 'share_read', { share_id: draft.share_id, version: draft.version, path: 'log.txt' });
    }
    for (const a of [f.reviewer, f.other]) {
      expect((await a.call('task_list', { task_id: id })).text).not.toContain('Working files');
      expect((await a.call('share_read', { share_id: draft.share_id, version: draft.version, path: 'log.txt' })).error, a.label).toBe(true);
    }
    const s = await ok(f.worker, 'task_submit', { task_id: id, summary: 'Done.' });
    expect(s.data.task.status).toBe('in_review');
    const t = app.teams.task(id)!;
    expect(app.taskAttachments.draft(id)).toBeNull();
    expect(app.taskAttachments.consoleView(id).rounds.map((r) => r.files.map((x) => x.path))).toEqual([['log.txt', 'notes.md']]);
    const read = await ok(f.reviewer, 'share_read', { share_id: t.share_id!, version: t.share_version!, path: 'log.txt' });
    expect(read.data.content).toBe('new log');
    await refused(f.worker, 'task_progress', { task_id: id, attachments: [file('late.txt', 'x')] }, 'invalid_state', /replace the submission with task_submit/);
  });

  it('go with files given at submission, which win on the same path', async () => {
    const f = await team('Merge');
    const id = await started(f);
    await ok(f.worker, 'task_progress', { task_id: id, attachments: [file('a.txt', 'draft a'), file('b.txt', 'draft b')] });
    await ok(f.worker, 'task_submit', { task_id: id, summary: 'Done.', attachments: [file('b.txt', 'final b'), file('c.txt', 'c')] });
    const t = app.teams.task(id)!;
    expect(app.taskAttachments.consoleView(id).rounds.at(-1)!.files.map((x) => x.path)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect((await ok(f.reviewer, 'share_read', { share_id: t.share_id!, version: t.share_version!, path: 'b.txt' })).data.content).toBe('final b');
    // Replacing the submission starts from nothing again: the draft was consumed.
    await ok(f.worker, 'task_submit', { task_id: id, summary: 'Again.', attachments: [file('d.txt', 'd')] });
    expect(app.taskAttachments.consoleView(id).rounds.at(-1)!.files.map((x) => x.path)).toEqual(['d.txt']);
  });

  it('wait for the next submission when a submission upload lands after the task left review', async () => {
    const f = await team('Late upload');
    const id = await started(f);
    await ok(f.worker, 'task_submit', { task_id: id, summary: 'Done.' });
    await ok(f.worker, 'task_withdraw', { task_id: id });
    await ok(f.worker, 'task_progress', { task_id: id, attachments: [file('newer.txt', 'newer')] });
    await app.taskAttachments.commitUpload({ target: `${id}#submission`, from_agent_id: f.worker.id, from_credential_id: 'none', from_machine_id: null }, [{ path: 'late.txt', bytes: Buffer.from('late') }]);
    const paths = () => app.taskAttachments.consoleView(id).rounds.map((r) => r.files.map((x) => x.path));
    expect(paths()).toEqual([['late.txt']]);
    expect(app.taskAttachments.draft(id)!.files.map((x) => x.path)).toEqual(['newer.txt']);
    // The draft still takes files, and the next submission carries all of them.
    await ok(f.worker, 'task_progress', { task_id: id, attachments: [file('more.txt', 'more')] });
    await ok(f.worker, 'task_submit', { task_id: id, summary: 'Again.' });
    expect(paths().at(-1)).toEqual(['more.txt', 'newer.txt']);
    expect(app.taskAttachments.draft(id)).toBeNull();
  });

  it('are the assignee\'s alone, and never go into another agent\'s submission', async () => {
    const f = await team('Handover');
    const id = await started(f);
    await refused(f.other, 'task_progress', { task_id: id, note: 'Here.', attachments: [file('x.txt', 'x')] }, 'denied', /Only the task's assignee/);
    await ok(f.worker, 'task_progress', { task_id: id, attachments: [file('first.txt', 'first')] });
    await ok(f.coord, 'task_assign', { task_id: id, agent_id: f.other.id });
    await ok(f.other, 'task_start', { task_id: id });
    expect((await f.other.call('task_list', { task_id: id })).text).not.toContain('Working files');
    await ok(f.other, 'task_progress', { task_id: id, attachments: [file('second.txt', 'second')] });
    await ok(f.other, 'task_submit', { task_id: id, summary: 'Done.' });
    expect(app.taskAttachments.consoleView(id).rounds.at(-1)!.files.map((x) => x.path)).toEqual(['second.txt']);
  });
});

describe('withdrawing a backlog task', () => {
  /** The same team with its project's intake on backlog, so an agent's task_create proposes. */
  async function proposing(name: string) {
    const f = await team(name);
    app.db.prepare("UPDATE projects SET task_intake='backlog' WHERE id=(SELECT project_id FROM teams WHERE id=?)").run(f.t.id);
    const id = await created(f, 'A proposal', 'team');
    expect(app.teams.task(id)!.status).toBe('backlog');
    return { ...f, id };
  }

  it('its creator discards it with the reason, and the operator is told', async () => {
    const f = await proposing('Withdraw');
    app.db.prepare('UPDATE tasks SET created_by_agent=? WHERE id=?').run(f.worker.id, f.id);
    await refused(f.other, 'task_cancel', { task_id: f.id, reason: 'Not mine.' }, 'denied', /Only the team coordinator can cancel a task/);
    const r = await ok(f.worker, 'task_cancel', { task_id: f.id, reason: 'Already covered by another task.' });
    expect(r.data.task.status).toBe('discarded');
    expect(r.text).toContain('the operator is told');
    const [alert] = alerts('task_withdrawn', f.id);
    expect(JSON.parse(alert!.details)).toMatchObject({ task: 'A proposal', agent: 'Withdraw worker', reason: 'Already covered by another task.' });
    expect(notices(f.coord.id, 'task_discarded')).toBe(1);
    expect(notices(f.worker.id, 'task_discarded')).toBe(0);
    await refused(f.worker, 'task_cancel', { task_id: f.id, reason: 'Twice.' }, 'denied');
  });

  it('a coordinator may, but not one the operator postponed or accepted before', async () => {
    const f = await proposing('Coordinator withdraw');
    expect((await ok(f.coord, 'task_cancel', { task_id: f.id, reason: 'Duplicate.' })).data.task.status).toBe('discarded');
    const postponed = await created(f, 'Later', 'team');
    app.teams.adminPostpone(f.t.id, postponed, null, undefined, { kind: 'admin', id: 'admin' });
    await refused(f.coord, 'task_cancel', { task_id: postponed, reason: 'No.' }, 'invalid_state', /postponed it/);
    const demoted = await created(f, 'Moved back', 'team');
    app.teams.adminAccept(f.t.id, demoted, null, { kind: 'admin', id: 'admin' });
    app.teams.adminDemote(f.t.id, demoted, null, { kind: 'admin', id: 'admin' });
    await refused(f.coord, 'task_cancel', { task_id: demoted, reason: 'No.' }, 'invalid_state', /moved it there/);
    expect(app.teams.task(demoted)!.status).toBe('backlog');
    await refused(f.coord, 'task_block', { task_id: demoted, reason: 'No.' }, 'invalid_state', /backlog/);
  });
});
