/**
 * Requests as the one place to ask anyone (ADR-028), the hub side: a request to one agent needs that agent running in an
 * unpaused team; the Assistant's messages belong to a conversation kept on the hub, which Clear hides without deleting
 * anything; the sending session's safeguards stay strict when a conversation follows the operator to another device; and
 * Assistant rows are an administrator's only, refused to a member by the server.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
type Auth = { cookie: string; csrf: string };
let app: App, base = '', admin: Auth;
const api = async (method: string, path: string, body?: unknown, auth: Auth = admin) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-csrf-token': auth.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ok = async (method: string, path: string, body?: unknown, auth?: Auth) => {
  const r = await api(method, path, body, auth);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
};
const agent = (label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  return { id: a.id, cred: app.keys.createSessionKey({ agentId: a.id, label }, sys).credential.id };
};
const notices = (agentId: string, kind: string) => app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY rowid').all(agentId, kind) as { body: string }[];

let lead: ReturnType<typeof agent>, worker: ReturnType<typeof agent>, holder: ReturnType<typeof agent>, team = '';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahreq1-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  lead = agent('Lead'); worker = agent('Worker'); holder = agent('Helper');
  team = app.teams.create({ name: 'Builders', goal: 'g', members: [{ agent_id: lead.id, role: 'coordinator', credential_id: lead.cred }, { agent_id: worker.id, role: 'worker', credential_id: worker.cred }] }, sys).id;
  app.teams.start(team, sys);
  await ok('POST', '/modules/assistant', { on: true, password: ADMIN_PASSWORD });
  await ok('PUT', '/assistant/role', { agent_id: holder.id, password: ADMIN_PASSWORD });
});
afterAll(async () => { await app?.close(); });

describe('a request to one agent', () => {
  it('reaches a member running in a running team', async () => {
    const r = (await ok('POST', '/asks', { team_id: team, agent_id: worker.id, text: 'Check the build' })).request;
    expect(r).toMatchObject({ agent_id: worker.id, team_id: team });
  });
  it('filters a team history and its counts by recipient before applying the limit', async () => {
    const coordinator = (await ok('POST', '/asks', { team_id: team, text: 'Coordinator history entry' })).request;
    await ok('POST', '/asks', { team_id: team, agent_id: worker.id, text: 'Worker history entry' });
    const history = await ok('GET', `/asks?team=${team}&agent=${lead.id}&limit=1`);
    expect(history.requests.map((request: { id: string }) => request.id)).toEqual([coordinator.id]);
    expect(history.counts.all).toBe(1);
  });
  it('is refused, in plain words, while the team is paused; the coordinator still takes it and reads it on resume', async () => {
    app.teams.pause(team, 'test', sys);
    const r = await api('POST', '/asks', { team_id: team, agent_id: worker.id, text: 'Check the build' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Builders is paused, so Worker can't take a request now/);
    expect((await ok('POST', '/asks', { team_id: team, text: 'For the coordinator' })).request.agent_id).toBe(lead.id);
    app.teams.resume(team, sys);
  });
  it('a team that is not running is never called paused: one not started yet says to start it', async () => {
    const a = agent('Planner'), b = agent('Drafter');
    const draft = app.teams.create({ name: 'Northwind', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: a.cred }, { agent_id: b.id, role: 'worker', credential_id: b.cred }] }, sys).id;
    const r = await api('POST', '/asks', { team_id: draft, agent_id: b.id, text: 'Check the build' });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe('A request goes to a running or paused team: start this team first.');
    expect(readFileSync(join(process.cwd(), 'src', 'teams', 'requests.ts'), 'utf8')).toContain("if (team.status === 'paused') throw fail('invalid_state', `${team.name} is paused, so");
  });
  it('is refused when the agent is not running in the team: its team key is off', async () => {
    app.keys.setStatus(worker.cred, 'suspended', 'test', sys);
    const r = await api('POST', '/asks', { team_id: team, agent_id: worker.id, text: 'Check the build' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Worker isn't running in Builders/);
    app.keys.setStatus(worker.cred, 'active', null, sys);
  });
  it('keeps the membership check: an agent outside the team is refused as before', async () => {
    expect((await api('POST', '/asks', { team_id: team, agent_id: holder.id, text: 'x' })).body.message).toBe('Ask a member of this team.');
  });
});

describe('the Assistant conversation', () => {
  let conv = '';
  it('is kept on the hub: every request carries its id, and the Assistant is told it', async () => {
    conv = (await ok('GET', '/assistant/conversation')).conversation.id;
    expect(conv).toMatch(/^conv_/);
    const q = (await ok('POST', '/assistant/requests', { text: 'First question', allow_changes: false, conversation_id: conv })).request;
    expect(q.conversation_id).toBe(conv);
    expect(notices(holder.id, 'assistant_request').at(-1)!.body).toContain(`conversation ${conv}, its first message: start fresh`);
    await ok('POST', '/assistant/requests', { text: 'Second question', allow_changes: false });
    expect(notices(holder.id, 'assistant_request').at(-1)!.body).toContain(`conversation ${conv}, a question`);
    expect(app.assistant.requests(holder.id).requests.map((x) => x.conversation_id)).toEqual([conv, conv]);
  });
  it('shows as one row: Waiting until a reply comes, then Done; Working is never used', async () => {
    let c = (await ok('GET', '/assistant/conversation')).conversation;
    expect(c).toMatchObject({ id: conv, state: 'waiting', last_text: 'Second question', requests: 2 });
    const last = app.db.prepare('SELECT id FROM assistant_requests WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(conv) as { id: string };
    app.assistant.core.reply(app.assistant.core.current()!, last.id, 'Here is the answer');
    c = (await ok('GET', '/assistant/conversation')).conversation;
    expect(c.state).toBe('done');
    expect(c.done_at).toBeGreaterThan(0);
  });
  it('follows the operator to another device, while each request stays bound to the session that sent it', async () => {
    const phone = await adminLogin(base);
    expect((await ok('GET', '/assistant/conversation', undefined, phone)).conversation.id).toBe(conv);
    const fromPhone = (await ok('POST', '/assistant/requests', { text: 'From the phone', allow_changes: true, conversation_id: conv }, phone)).request.id as string;
    const desk = await adminLogin(base);
    const fromDesk = (await ok('POST', '/assistant/requests', { text: 'From the desk', allow_changes: true, conversation_id: conv }, desk)).request.id as string;
    await ok('POST', '/logout', {}, phone);
    const role = app.assistant.core.current()!;
    // Same conversation, but the phone's session ended: its request no longer works, and the desk's still does.
    expect(() => app.assistant.core.cite(role, fromPhone, true)).toThrow(/signed out of the console session that sent it/);
    expect(app.assistant.core.cite(role, fromDesk, true).id).toBe(fromDesk);
  });
  it('Clear starts a new conversation for every device, hides the old one and deletes nothing', async () => {
    const before = (app.db.prepare('SELECT COUNT(*) n FROM assistant_requests').get() as { n: number }).n;
    const replies = (app.db.prepare('SELECT COUNT(*) n FROM assistant_replies').get() as { n: number }).n;
    const asks = (app.db.prepare('SELECT COUNT(*) n FROM requests').get() as { n: number }).n;
    expect((await api('POST', '/assistant/conversation/clear', {})).status).toBe(400);
    expect((await api('POST', '/assistant/conversation/clear', { conversation_id: 'conv_unknown' })).status).toBe(404);
    expect((await ok('GET', '/assistant/conversation')).conversation.id).toBe(conv);
    const cleared = await ok('POST', '/assistant/conversation/clear', { conversation_id: conv });
    expect(cleared.already_cleared).toBe(false);
    const next = cleared.conversation;
    expect(next.id).not.toBe(conv);
    expect(next).toMatchObject({ state: null, requests: 0, earlier: before });
    // Nothing deleted: requests, replies, and requests to teams and agents are all still there.
    expect((app.db.prepare('SELECT COUNT(*) n FROM assistant_requests').get() as { n: number }).n).toBe(before);
    expect((app.db.prepare('SELECT COUNT(*) n FROM assistant_replies').get() as { n: number }).n).toBe(replies);
    expect((app.db.prepare('SELECT COUNT(*) n FROM requests').get() as { n: number }).n).toBe(asks);
    // The Assistant is told the next request starts fresh, and the clear is audited.
    expect(notices(holder.id, 'assistant_clear').at(-1)!.body).toContain(`starts a new conversation (${next.id})`);
    expect(app.db.prepare("SELECT target_id FROM audit_events WHERE action='assistant.conversation_clear'").all()).toEqual([{ target_id: conv }]);
    // The popup's list holds the new conversation only; the old one reads under earlier chats.
    expect((await ok('GET', '/assistant/requests?scope=current')).requests).toEqual([]);
    expect((await ok('GET', '/assistant/requests?scope=earlier')).requests.every((q: any) => q.conversation_id === conv)).toBe(true);
    // A device still showing the old conversation cannot add to it.
    const late = await api('POST', '/assistant/requests', { text: 'Late', allow_changes: false, conversation_id: conv });
    expect(late.status).toBe(409);
    expect(late.body.message).toMatch(/This conversation was cleared/);
    const q = (await ok('POST', '/assistant/requests', { text: 'Fresh start', allow_changes: false })).request;
    expect(q.conversation_id).toBe(next.id);
    expect(notices(holder.id, 'assistant_request').at(-1)!.body).toContain('its first message: start fresh');
    const clearNotices = notices(holder.id, 'assistant_clear').length;
    const replay = await ok('POST', '/assistant/conversation/clear', { conversation_id: conv }, await adminLogin(base));
    expect(replay).toMatchObject({ conversation: { id: next.id, requests: 1 }, already_cleared: true });
    expect(notices(holder.id, 'assistant_clear')).toHaveLength(clearNotices);
    expect(app.db.prepare("SELECT target_id FROM audit_events WHERE action='assistant.conversation_clear'").all()).toEqual([{ target_id: conv }]);
    expect((await ok('GET', '/assistant/requests?scope=current')).requests.map((r: any) => r.id)).toEqual([q.id]);
  });
  it('earlier chats are the operator\'s own: another administrator\'s requests are neither listed nor counted', async () => {
    const cols = (app.db.prepare('PRAGMA table_info(assistant_requests)').all() as { name: string }[]).map((c) => c.name);
    const pick = cols.map((c) => (c === 'id' ? "'asr_other_admin'" : c === 'admin_id' ? "'adm_someone_else'" : c === 'conversation_id' ? 'NULL' : c === 'text' ? "'Not yours'" : c)).join(',');
    app.db.exec('PRAGMA foreign_keys=OFF');
    try { app.db.prepare(`INSERT INTO assistant_requests (${cols.join(',')}) SELECT ${pick} FROM assistant_requests LIMIT 1`).run(); } finally { app.db.exec('PRAGMA foreign_keys=ON'); }
    const earlier = (await ok('GET', '/assistant/requests?scope=earlier')).requests;
    expect(earlier.length).toBeGreaterThan(0);
    expect(earlier.map((q: any) => q.text)).not.toContain('Not yours');
    const mine = (app.db.prepare("SELECT COUNT(*) n FROM assistant_requests WHERE admin_id<>'adm_someone_else'").get() as { n: number }).n;
    const c = (await ok('GET', '/assistant/conversation')).conversation;
    expect(c.earlier).toBe(mine - c.requests);
  });
  it('pages Assistant messages sent at the same time without skipping or duplicating them', async () => {
    const clock = app.assistant.core.clock;
    const at = clock() + 1;
    const { conversation } = await ok('GET', '/assistant/conversation');
    const ids: string[] = [];
    app.assistant.core.clock = () => at;
    try {
      for (let i = 0; i < 23; i++) {
        const { request } = await ok('POST', '/assistant/requests', {
          text: `History fixture ${i + 1}`, allow_changes: false, conversation_id: conversation.id,
        });
        ids.unshift(request.id);
      }
    } finally { app.assistant.core.clock = clock; }
    const path = '/assistant/requests?scope=current';
    const first = await ok('GET', path);
    expect(first.requests.map((q: any) => q.id)).toEqual(ids.slice(0, 20));
    expect(first).toMatchObject({ before: at, before_id: ids[19] });
    const legacy = await ok('GET', `${path}&before=${first.before}`);
    const next = await ok('GET', `${path}&before=${first.before}&before_id=${first.before_id}`);
    expect(next.requests.map((q: any) => q.id)).toEqual([...ids.slice(20), ...legacy.requests.map((q: any) => q.id)]);
    expect(next).toMatchObject({ before: null, before_id: null });
  });
});

describe('Assistant rows are an administrator\'s only', () => {
  it('the Requests list (/api/asks) never carries them', async () => {
    const list = await ok('GET', '/asks');
    expect(list.requests.every((r: any) => r.id && r.team_id)).toBe(true);
    expect(JSON.stringify(list)).not.toContain('Fresh start');
  });
  it.runIf(HAS_ACCOUNT_PROVIDER)('a member with a team grant is refused every Assistant route by the server', async () => {
    const PW = 'requests member password 1234';
    const c = await ok('POST', '/users', { username: 'rhea' });
    const first = await adminLogin(base, 'rhea', c.password);
    await ok('POST', '/me/password', { current: c.password, new: PW }, first);
    const project = app.blueprint.projectOfTeam(team)!.id;
    await ok('PUT', `/users/${c.user.id}/grants`, { grants: [{ project_id: project, components: ['tasks'], vault_folders: [], may_export: false }] });
    const member = await adminLogin(base, 'rhea', PW);
    // A signed-in member, so each refusal below is the route's, not a missing sign-in.
    expect((await api('GET', '/me', undefined, member)).status).toBe(200);
    for (const [m, p] of [['GET', '/assistant/conversation'], ['GET', '/assistant/requests'], ['GET', '/assistant/requests?scope=earlier'], ['POST', '/assistant/conversation/clear']] as const) {
      expect((await api(m, p, m === 'POST' ? {} : undefined, member)).status, `${m} ${p}`).toBe(403);
    }
    // The Requests list, whether or not it is open to members yet, never carries an Assistant row.
    const asks = await api('GET', '/asks', undefined, member);
    expect([200, 403]).toContain(asks.status);
    expect(JSON.stringify(asks.body)).not.toContain('Fresh start');
  });
});
