/**
 * Questions about a task (docs/task-questions.md): the operator asks the assignee, reviewer or creator; the agent is woken, reads the task with the thread and
 * answers; the question shows the idea-message status line; an undelivered one raises a Needs you row; access and audit.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { TURN_NOTICES } from '../src/connector/connector.js';
import { testConfig, adminLogin } from './hub.js';
import type { Who } from '../src/teams/teams.js';

const sys = { kind: 'system' as const, id: null };
type S = { cookie: string; csrf: string };
let app: App, base = '', admin: S, member: S, noGrant: S, appKey = '';
let n = 0;
const PW = 'task questions test password 1234';
const call = async (w: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: w.cookie, 'x-csrf-token': w.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
type Res = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
async function agent(label: string) {
  const a = app.keys.createAgent(`${label}-${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const raw = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as Res;
  const token = (await raw('session_login', { session_key: k.secret })).structuredContent.session_token as string;
  const S = (name: string, args: Record<string, unknown> = {}) => raw(name, { session_token: token, ...args });
  return { id: a.id, cred: k.credential.id, S };
}
type Agent = Awaited<ReturnType<typeof agent>>;
const who = (a: Agent): Who => ({ agentId: a.id, credId: a.cred, tokenHash: `th_${a.id}`, rules: app.keys.rulesFor(a.cred), cap: [] });

let coord: Agent, worker: Agent, reviewer: Agent, stranger: Agent, outsider: Agent;
let team = '', project = '', task = '';

const open = (title: string, description = 'd') => app.teams.create_task(who(coord), {
  team_id: team, title, description, operator_request: { source: 'Fixture request', start_now: true },
}).id;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahtaskq-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  const pc = ((await call(admin, 'POST', '/pcs', { name: 'pc' })).body as any).pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 30 }, sys).secret;
  coord = await agent('coord'); worker = await agent('worker'); reviewer = await agent('reviewer'); stranger = await agent('stranger'); outsider = await agent('outsider');
  team = app.teams.create({ name: 'Questions Lab', goal: 'g', members: [
    { agent_id: coord.id, role: 'coordinator', credential_id: coord.cred }, { agent_id: worker.id, role: 'worker', credential_id: worker.cred },
    { agent_id: reviewer.id, role: 'reviewer', credential_id: reviewer.cred }, { agent_id: stranger.id, role: 'worker', credential_id: stranger.cred }] }, sys).id;
  app.teams.start(team, sys);
  project = app.blueprint.projectOfTeam(team)!.id;
  task = open('Ship the thing', 'The brief.');
  app.teams.assign(who(coord), { task_id: task, agent_id: worker.id, reviewer: reviewer.id });
  if (HAS_ACCOUNT_PROVIDER) {
    // A member of the project with the Tasks component, and one without it.
    const mk = async (username: string, components: string[]) => {
      const c = await call(admin, 'POST', '/users', { username });
      const first = await adminLogin(base, username, c.body.password);
      expect((await call(first, 'POST', '/me/password', { current: c.body.password, new: PW })).status).toBe(200);
      expect((await call(admin, 'PUT', `/users/${c.body.user.id}/grants`, { grants: [{ project_id: project, components }] })).status).toBe(200);
      return adminLogin(base, username, PW);
    };
    member = await mk('tqmember', ['tasks', 'blueprint']); noGrant = await mk('tqblue', ['blueprint']);
  }
});
afterAll(async () => { await app?.close(); });

const path = (t = task) => `/teams/${team}/tasks/${t}/questions`;
const ask = (agentId: string, body = 'About Ship the thing: how is it going?', t = task) => call(admin, 'POST', path(t), { agent_id: agentId, body });
const thread = async (t = task) => (await call(admin, 'GET', path(t))).body.thread as any[];
const status = async (nth = 0, t = task) => (await thread(t)).filter((m) => m.author.kind === 'operator')[nth].status;
const notices = (agentId: string) => app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='task_question'").all(agentId) as { body: string }[];
const deliver = (agentId: string, ok: boolean, reason: string | null = null) => app.connector.onDelivery!(agentId, [{ notice: 'task_question' }], ok ? { delivered: true } : { delivered: false, reason });
let run: { state: string; updated_at: number } | null = null, online: boolean | null = true;
const fresh = () => open('Another');
const age = (t: string, ms: number) => app.db.prepare('UPDATE task_questions SET created_at=created_at-? WHERE task_id=?').run(ms, t);

describe('asking', () => {
  it('stores the question, wakes exactly that agent and attaches the task by name, never the text', async () => {
    const r = await ask(worker.id, 'About Ship the thing: is the secret-word ready?');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ task, agent: worker.id });
    expect(notices(worker.id)).toHaveLength(1);
    expect(notices(reviewer.id)).toHaveLength(0);
    expect(notices(coord.id)).toHaveLength(0);
    expect(notices(worker.id)[0].body).toContain(task);
    expect(notices(worker.id)[0].body).toContain('task_question_read');
    expect(notices(worker.id)[0].body).not.toContain('secret-word');
    expect(TURN_NOTICES.has('task_question')).toBe(true); // a turn on its PC, like an idea note
  });
  it('can go to the reviewer, and to the creator when that is an agent, and to nobody else', async () => {
    expect((await ask(reviewer.id)).status).toBe(200);
    expect((await ask(coord.id)).status).toBe(200); // the coordinator created the task
    const r = await ask(stranger.id);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(r.body)).toContain('assignee');
  });
  it('lists the people it can go to, and the thread in order with the addressee', async () => {
    const g = (await call(admin, 'GET', path())).body;
    expect(g.people.map((x: any) => x.what)).toEqual(expect.arrayContaining(['Assignee', 'Reviewer', 'Creator']));
    expect(g.thread.filter((m: any) => m.author.kind === 'operator').map((m: any) => m.to.id)).toEqual([worker.id, reviewer.id, coord.id]);
    expect(g.thread[0].author).toEqual({ kind: 'operator', label: 'Me' });
    expect(app.teams.questions!.thread(task, 'other-viewer')[0]!.author).toEqual({ kind: 'operator', label: 'Operator' });
  });
  it('refuses an empty or over-long question and a task of another team', async () => {
    expect((await ask(worker.id, '   ')).status).toBe(400);
    expect((await ask(worker.id, 'x'.repeat(4001))).status).toBeGreaterThanOrEqual(400);
    expect((await call(admin, 'POST', `/teams/${team}/tasks/task_nope/questions`, { agent_id: worker.id, body: 'hi' })).status).toBe(404);
  });
  it('is audited as task.question with the agent and never the text', async () => {
    const ev = app.db.prepare("SELECT * FROM audit_events WHERE action='task.question' AND target_id=?").all(task) as any[];
    expect(ev.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(ev)).not.toContain('secret-word');
    expect(JSON.stringify(ev)).toContain(worker.id);
  });
});

describe('the status of a question', () => {
  beforeAll(() => { app.teams.questions!.live = { pcOnline: () => online, wake: () => run }; });
  it('goes sent (with the reason) → delivered → seen → working → answered', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    online = false; run = null;
    expect((await ask(worker.id, 'About Another: status?', t)).status).toBe(200);
    expect(await status(0, t)).toMatchObject({ state: 'sent', why: "The agent's PC is offline." });
    deliver(worker.id, false, 'chat_in_use');
    expect(await status(0, t)).toMatchObject({ state: 'sent', why: "The agent's chat is in use." });
    online = true; deliver(worker.id, true);
    expect(await status(0, t)).toMatchObject({ state: 'delivered' });
    await new Promise((r) => setTimeout(r, 5));
    const read = await worker.S('task_question_read', { task_id: t });
    expect(read.isError).toBeFalsy();
    expect(read.content[0].text).toContain('About Another: status?');
    expect(read.content[0].text).toContain('Another');
    expect(await status(0, t)).toMatchObject({ state: 'seen' });
    run = { state: 'running', updated_at: Date.now() };
    expect(await status(0, t)).toMatchObject({ state: 'working' });
    run = null;
    expect((await worker.S('task_question_reply', { task_id: t, body: 'On track.' })).isError).toBeFalsy();
    expect(await status(0, t)).toMatchObject({ state: 'answered' });
    expect((await thread(t)).at(-1)).toMatchObject({ author: { kind: 'agent' }, body: 'On track.' });
  });
  it('links replies and follow-ups only to messages with the same agent on this task', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id, reviewer: reviewer.id });
    const first = (await ask(worker.id, 'First question', t)).body.id;
    const second = (await ask(worker.id, 'Second question', t)).body.id;
    const send = (agent_id: string, reply_to: string) => call(admin, 'POST', path(t), { agent_id, reply_to, body: 'Follow-up' });
    expect((await send(reviewer.id, first)).status).toBe(400);
    expect((await worker.S('task_question_reply', { task_id: t, body: 'Second answer', reply_to: 'taskq_missing' })).isError).toBe(true);
    expect((await worker.S('task_question_reply', { task_id: t, body: 'First answer', reply_to: first })).isError).toBeFalsy();
    const messages = await thread(t);
    expect(messages.find((m: any) => m.id === second)?.status.state).not.toBe('answered');
    const answer = messages.at(-1);
    expect(answer).toMatchObject({ reply_to: first, body: 'First answer' });
    const follow = await send(worker.id, answer.id);
    expect(follow.status).toBe(200);
    expect((await thread(t)).at(-1)).toMatchObject({ reply_to: answer.id, body: 'Follow-up' });
  });
  it('an answer from another agent does not answer a question to this one; a later question starts again at sent', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id, reviewer: reviewer.id });
    await ask(worker.id, 'one', t); await ask(reviewer.id, 'two', t);
    await new Promise((r) => setTimeout(r, 5));
    expect((await reviewer.S('task_question_reply', { task_id: t, body: 'mine' })).isError).toBeFalsy();
    expect(await status(0, t)).toMatchObject({ state: expect.not.stringMatching(/answered/) });
    expect(await status(1, t)).toMatchObject({ state: 'answered' });
    await new Promise((r) => setTimeout(r, 5));
    await ask(reviewer.id, 'three', t);
    expect(await status(2, t)).toMatchObject({ state: 'sent' });
  });
  it('reading the task before the question does not make it seen', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    await worker.S('task_question_read', { task_id: t });
    await new Promise((r) => setTimeout(r, 5));
    await ask(worker.id, 'later', t);
    expect((await status(0, t)).state).not.toBe('seen');
  });
});

describe('the agent side', () => {
  it('the assignee, reviewer, creator and a coordinator read; anyone else is told the task is not there', async () => {
    for (const a of [worker, reviewer, coord]) expect((await a.S('task_question_read', { task_id: task })).isError).toBeFalsy();
    for (const a of [stranger, outsider]) expect((await a.S('task_question_read', { task_id: task })).isError).toBe(true); // a worker of the team that is not on this task has no business here
  });
  it('replying needs a question put to you, and writes for the operator to read', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    const none = await worker.S('task_question_reply', { task_id: t, body: 'hello?' });
    expect(none.isError).toBe(true);
    await ask(worker.id, 'About Another: hi', t);
    expect((await worker.S('task_question_reply', { task_id: t, body: '' })).isError).toBe(true);
    expect((await worker.S('task_question_reply', { task_id: t, body: 'Hi back' })).isError).toBeFalsy();
    expect((await outsider.S('task_question_reply', { task_id: t, body: 'sneaky' })).isError).toBe(true);
    expect((await thread(t)).map((m) => m.body)).toEqual(['About Another: hi', 'Hi back']);
  });
  it('is an MCP tool pair every team member already holds under tool:task_*', () => {
    const src = readFileSync(join(__dirname, '../src/teams/teams.ts'), 'utf8');
    expect(src).toContain("'tool:task_*'");
  });
});

describe('access', () => {
  it.runIf(HAS_ACCOUNT_PROVIDER)('only the operator asks: a member with the Tasks component reads the thread but cannot ask', async () => {
    const seen = (await call(member, 'GET', path())).body;
    expect(seen.thread.length).toBeGreaterThan(0);
    const r = await call(member, 'POST', path(), { agent_id: worker.id, body: 'hi' });
    expect(r.status).toBe(403);
  });
  it.runIf(HAS_ACCOUNT_PROVIDER)('a member without the Tasks component sees no thread, as with the task', async () => {
    const r = await call(noGrant, 'GET', path());
    expect(r.status).toBe(200);
    expect(r.body.thread).toEqual([]);
    expect(r.body.people).toEqual([]);
    expect((await call(noGrant, 'POST', path(), { agent_id: worker.id, body: 'hi' })).status).toBe(403);
  });
  it('a question to an agent of another team task is not reachable through this team route', async () => {
    const other = app.teams.create({ name: 'Elsewhere', goal: 'g', members: [{ agent_id: outsider.id, role: 'coordinator', credential_id: outsider.cred }] }, sys).id;
    app.teams.start(other, sys);
    expect((await call(admin, 'POST', `/teams/${other}/tasks/${task}/questions`, { agent_id: worker.id, body: 'hi' })).status).toBe(404);
  });
});

describe('Needs you: a question that reached no agent', () => {
  const row = async (t: string) => (await call(admin, 'GET', '/needs-you')).body.items.find((r: any) => r.id.startsWith(`taskq:${t}:`));
  it('raises a tier 2 row after 10 minutes, not before, and clears when delivered', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    await ask(worker.id, 'About Another: stuck?', t);
    expect(await row(t)).toBeUndefined();
    age(t, 11 * 60_000);
    expect(await row(t)).toMatchObject({ kind: 'task_question_undelivered', tier: 2, open: { kind: 'task', id: t } });
    expect((await row(t)).title).toContain("hasn't reached");
    deliver(worker.id, true);
    expect(await row(t)).toBeUndefined();
  });
  it('clears when the agent reads the task or answers', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    await ask(worker.id, 'About Another: read?', t);
    app.db.prepare('UPDATE task_questions SET delivered_at=NULL WHERE task_id=?').run(t);
    age(t, 11 * 60_000);
    expect(await row(t)).toBeDefined();
    await worker.S('task_question_read', { task_id: t });
    expect(await row(t)).toBeUndefined();
  });
  it('lets the operator put a delivery warning aside or dismiss it without removing the question', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    const text = 'Can you check this result?';
    await ask(worker.id, text, t);
    age(t, 11 * 60_000);
    deliver(worker.id, false, 'chat_in_use');
    const notice = await row(t);
    expect(notice.reason).toContain('busy at the last delivery attempt');
    const ref = { record: notice.id, episode: notice.source.version };
    expect((await call(admin, 'POST', '/needs-you/dismiss', { ...ref, kind: 'later' })).status).toBe(200);
    expect(await row(t)).toBeUndefined();
    expect((await call(admin, 'POST', '/needs-you/dismiss', ref)).status).toBe(200);
    expect(await row(t)).toBeUndefined();
    expect(await thread(t)).toContainEqual(expect.objectContaining({ body: text }));
    await ask(worker.id, 'Can you check the new result?', t);
    age(t, 11 * 60_000);
    const next = await row(t);
    expect(next.id).toBe(notice.id);
    expect(next.source.version).not.toBe(notice.source.version);
    expect((await call(admin, 'POST', '/needs-you/dismiss', ref)).status).toBe(409);
  });
  it('keeps task messages visible during a pause and gives delivery time again on resume', async () => {
    const t = fresh();
    app.teams.assign(who(coord), { task_id: t, agent_id: worker.id });
    const text = 'About Another: please confirm the result.';
    expect((await ask(worker.id, text, t)).status).toBe(200);
    age(t, 11 * 60_000);
    expect(await row(t)).toBeDefined();
    expect((await call(admin, 'POST', `/teams/${team}/pause`, {})).status).toBe(200);
    expect(await row(t)).toBeUndefined();
    expect(await thread(t)).toContainEqual(expect.objectContaining({ body: text }));
    expect((await call(admin, 'POST', `/teams/${team}/resume`, {})).status).toBe(200);
    expect(await row(t)).toBeUndefined();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    try { expect(await row(t)).toMatchObject({ kind: 'task_question_undelivered' }); }
    finally { now.mockRestore(); }
  });
});

describe('the console', () => {
  const js = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
  const view = js.slice(js.indexOf('VIEWS.task = async'), js.indexOf('VIEWS.tstatus = async'));
  it('puts a Message button on the assignee, reviewer and creator rows, for the operator only', () => {
    expect(view).toContain("const canAsk = (aid) => S.me?.role === 'admin' && !!aid && (TQ.people || []).some((x) => x.agent_id === aid);");
    expect(view).toContain('data-tq="${esc(aid)}"');
    expect(view).toContain("trail: edit + askBtn(aid) })"); // the person rows
    expect(view).toContain("person(k.created_by, 'Created by', k.created_by_label)");
  });
  it('offers replies and follow-ups with a linked message in the chat composer', () => {
    expect(view).toContain('data-tq-reply');
    expect(view).toContain("'Follow up' : 'Reply'");
    expect(view).toContain('questionQuote(message)');
    expect(view).toContain('post(questionPath, { agent_id: to, body, ...(replyTo ? { reply_to: replyTo } : {}) })');
    expect(view).toContain('class="ql-chat tk-qthr"');
  });
  it('shows each question with the idea status line and refreshes it every 5 seconds', () => {
    expect(view).toContain('m.status ? deliveryLine(m)');
    expect(js).toContain('function taskQLive(arg, path, update)');
    expect(js).toMatch(/tqLiveT = setInterval\(async \(\) => \{[\s\S]*?\}, 5000\);/);
  });
  it('has a Needs you kind for it', () => {
    expect(js).toContain("task_question_undelivered: ['Question not delivered', 'clock']");
  });
});
