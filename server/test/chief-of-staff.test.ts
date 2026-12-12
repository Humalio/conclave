import { accountFixture } from './accountFixture.js';
/**
 * The Chief of Staff (docs/authorization.md#chief-of-staff): the operator names one agent in Settings, and the hub keeps a
 * two-way message link between it and every coordinator of every team that has not ended. The link gives direct messages
 * and nothing else, changing or clearing the choice removes the hub's links only, and what the Chief of Staff writes is L2.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const KIND = 'hub:chief_of_staff';
let app: App, base = '', appKey = '', admin = { cookie: '', csrf: '' }, adminId = '';
const clients: Client[] = [];
let n = 0;

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const operator = () => ({ kind: 'admin' as const, id: adminId });
const choose = async (agentId: string | null) => {
  const r = await api('PUT', '/settings/chief-of-staff', { agent_id: agentId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

async function agent(label: string) {
  const a = app.keys.createAgent(`${label} ${++n}`, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = (await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } })).structuredContent!.session_token;
  return {
    id: a.id, label: a.label, cred: key.credential,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: { session_token: token, ...args } });
      return { error: r.isError, text: (r.content as { text?: string }[]).map((c) => c.text ?? '').join(' '), data: r.structuredContent as Record<string, any> };
    },
  };
}
type Agent = Awaited<ReturnType<typeof agent>>;
const send = (from: Agent, to: Agent, body: string) => from.call('message_send', { to: to.id, body, client_msg_id: `cid_${++n}` });
/** Both directions work, and the coordinator reads the Chief of Staff's message as L2 data. */
async function talk(chief: Agent, coord: Agent) {
  const body = `Status of the work, please (${++n})`;
  const out = await send(chief, coord, body);
  expect(out.error, out.text).toBeFalsy();
  const read = await coord.call('message_read', {});
  expect(read.error, read.text).toBeFalsy();
  expect(read.text).toContain(body);
  expect(read.text).toContain('L2 data');
  expect(read.data.messages.find((m: { content: string }) => m.content.includes(body)).trust).toBe('L2');
  const back = await send(coord, chief, `All on track (${n})`);
  expect(back.error, back.text).toBeFalsy();
}

/** A team with a coordinator and a worker, running unless `start` is false. */
async function team(o: { messaging?: boolean; start?: boolean } = {}) {
  const [coord, worker] = [await agent('coordinator'), await agent('worker')];
  const t = app.teams.create({ name: `Chief ${++n}`, goal: 'Report to the Chief of Staff', grant_messaging: o.messaging ?? true,
    members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: worker.id, role: 'worker' }] }, sys);
  if (o.start !== false) app.teams.start(t.id, sys);
  return { t, coord, worker };
}
/** The live links the hub made for the role, as "from>to". */
const hubLinks = () => app.links.list().filter((l) => l.kind === KIND).map((l) => `${l.from_agent_id}>${l.to_agent_id}`).sort();
const to = (chief: Agent, ...coords: Agent[]) => coords.map((c) => `${chief.id}>${c.id}`).sort();
const audits = (action: string) => app.db.prepare('SELECT actor_kind, actor_id, target_id, details FROM audit_events WHERE action=? ORDER BY id').all(action) as { actor_kind: string; actor_id: string | null; target_id: string | null; details: string }[];
const notices = (agentId: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY seq').all(agentId, kind) as { body: string }[]).map((r) => r.body);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-chief-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  adminId = (await api('GET', '/me')).body.id;
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 200 }, sys).secret;
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('naming the Chief of Staff', () => {
  it('links it to every coordinator of a team that has not ended, and each can answer', async () => {
    const running = await team(), quiet = await team({ messaging: false }), paused = await team(), draft = await team({ start: false }), stopped = await team();
    app.teams.pause(paused.t.id, 'admin', sys);
    app.teams.stop(stopped.t.id, sys);
    const chief = await agent('Chief of Staff');
    expect((await send(chief, running.coord, 'Too early.')).error).toBeTruthy();
    const rulesBefore = app.keys.rules(running.coord.cred.policy_id);

    const view = await choose(chief.id);
    const live = [running.coord, quiet.coord, paused.coord, draft.coord];
    expect(view).toMatchObject({ agent: { id: chief.id, label: chief.label }, coordinators: 4, problem: null });
    expect(view.choices.map((c: { id: string }) => c.id)).toContain(chief.id);
    expect(hubLinks()).toEqual(to(chief, ...live));
    expect((await api('GET', '/settings/chief-of-staff')).body).toMatchObject({ agent: { id: chief.id }, coordinators: 4 });
    for (const c of live) await talk(chief, c);
    expect((await send(chief, stopped.coord, 'Anyone there?')).error).toBeTruthy();
    expect((await send(chief, running.worker, 'And you?')).error).toBeTruthy();

    // agent_list shows who may be messaged, and message_history reads the conversation.
    const listed = await chief.call('agent_list', {});
    expect(listed.data.agents.map((a: { id: string }) => a.id).sort()).toEqual(live.map((c) => c.id).sort());
    const history = await quiet.coord.call('message_history', { with: chief.id });
    expect(history.error, history.text).toBeFalsy();

    // Both the choice and each link are audited, and the agents are told once.
    expect(audits('settings.chief_of_staff').at(-1)).toMatchObject({ actor_kind: 'admin', actor_id: adminId, target_id: chief.id });
    expect(audits('link.create').filter((a) => JSON.parse(a.details).kind === KIND)).toHaveLength(4);
    expect(notices(running.coord.id, 'link_added').filter((b) => b.includes('Chief of Staff') && b.includes('L2'))).toHaveLength(1);
    expect(notices(chief.id, 'link_added')).toEqual([expect.stringContaining('4 coordinators')]);

    // Saving the same choice again changes nothing.
    const settled = audits('link.create').length + audits('settings.chief_of_staff').length;
    await choose(chief.id);
    app.chiefOfStaff.sync();
    expect(audits('link.create').length + audits('settings.chief_of_staff').length).toBe(settled);

    // The link adds nothing to what the coordinator's key may do in its team.
    expect(app.keys.rules(running.coord.cred.policy_id)).toEqual(rulesBefore);
    await choose(null);
  });

  it('links the coordinator of a new team when it joins, and follows members and the end of a team', async () => {
    const chief = await agent('Chief of Staff');
    await choose(chief.id);
    const fresh = await team({ start: false });
    expect(hubLinks()).toContain(`${chief.id}>${fresh.coord.id}`);
    await talk(chief, fresh.coord);

    // A team approved through onboarding starts empty: the link appears when its coordinator joins.
    const late = await agent('late coordinator');
    const draft = app.teams.createDraftTeam({ name: `Draft ${++n}`, goal: 'Joins later', project: 'Later', close_on_approve: true, coordinator_reviews: false, lease_minutes: 30, max_review_rounds: 3 }, sys);
    expect(hubLinks()).not.toContain(`${chief.id}>${late.id}`);
    app.teams.joinOnboarded(draft.id, [{ agent_id: late.id, role: 'coordinator', credential_id: late.cred.id }], sys);
    expect(hubLinks()).toContain(`${chief.id}>${late.id}`);
    await talk(chief, late);

    // The coordinator is replaced: the link moves with the role.
    const next = await agent('next coordinator');
    app.teams.removeMember(fresh.t.id, fresh.coord.id, sys);
    expect(hubLinks()).not.toContain(`${chief.id}>${fresh.coord.id}`);
    app.teams.addMember(fresh.t.id, { agent_id: next.id, role: 'coordinator' }, sys);
    expect(hubLinks()).toContain(`${chief.id}>${next.id}`);
    expect((await send(chief, fresh.coord, 'Still there?')).error).toBeTruthy();

    // The team ends: its link goes. An archived coordinator's goes on the hub's regular check.
    app.teams.start(fresh.t.id, sys);
    app.teams.stop(fresh.t.id, sys);
    expect(hubLinks()).not.toContain(`${chief.id}>${next.id}`);
    app.keys.archiveAgent(late.id, sys);
    app.chiefOfStaff.sync();
    expect(hubLinks()).not.toContain(`${chief.id}>${late.id}`);
    await choose(null);
  });

  it('never links the Chief of Staff to itself', async () => {
    const own = await team();
    const view = await choose(own.coord.id);
    expect(hubLinks().some((l) => l === `${own.coord.id}>${own.coord.id}`)).toBe(false);
    expect(view.coordinators).toBe(hubLinks().length);
    await choose(null);
  });
});

describe('changing and clearing', () => {
  it('moves the hub-made links and leaves the ones made by hand', async () => {
    const a = await team();
    const first = await agent('first chief'), second = await agent('second chief');
    const byHand = await api('POST', '/links', { from_agent_id: first.id, to_agent_id: a.coord.id, kind: 'advises', grants_messaging: true });
    expect(byHand.status, JSON.stringify(byHand.body)).toBe(200);
    await choose(first.id);
    expect(hubLinks()).toContain(`${first.id}>${a.coord.id}`);
    const removedBefore = audits('link.remove').length, made = hubLinks().length;

    await choose(second.id);
    expect(hubLinks().every((l) => l.startsWith(`${second.id}>`))).toBe(true);
    expect(hubLinks()).toHaveLength(made);
    expect(audits('link.remove').length - removedBefore).toBe(made);
    expect(app.links.get(byHand.body.link.id).kind).toBe('advises');
    await talk(second, a.coord);

    const view = await choose(null);
    expect(view).toMatchObject({ agent: null, coordinators: 0, problem: null });
    expect(hubLinks()).toEqual([]);
    expect(audits('settings.chief_of_staff').at(-1)).toMatchObject({ target_id: null });
    expect(JSON.parse(audits('settings.chief_of_staff').at(-1)!.details)).toEqual({ from: second.id, to: null });
    expect(app.links.list(a.coord.id).map((l) => l.kind)).toContain('advises');
    expect((await send(second, a.coord, 'Gone?')).error).toBeTruthy();
    // The hand-made link still carries messages.
    const still = await send(a.coord, first, 'Still linked by hand.');
    expect(still.error, still.text).toBeFalsy();
  });

  it('only the hub makes, changes or removes its own links', async () => {
    const a = await team();
    const chief = await agent('Chief of Staff');
    await choose(chief.id);
    const link = app.links.list(a.coord.id).find((l) => l.kind === KIND)!;
    expect(link).toMatchObject({ created_by: null, grants_messaging: true });
    const del = await api('DELETE', `/links/${link.id}`);
    expect(del.status).toBe(409);
    expect(del.body.message).toContain('Settings');
    expect((await api('PATCH', `/links/${link.id}`, { grants_messaging: false })).status).toBe(409);
    expect((await api('POST', '/links', { from_agent_id: chief.id, to_agent_id: a.worker.id, kind: KIND, grants_messaging: true })).status).toBe(400);
    const mine = (await api('POST', '/links', { from_agent_id: chief.id, to_agent_id: a.worker.id, kind: 'advises' })).body.link;
    expect((await api('PATCH', `/links/${mine.id}`, { kind: 'hub:other' })).status).toBe(400);
    expect((await api('DELETE', `/links/${mine.id}`)).status).toBe(200);
    expect(app.links.get(link.id).grants_messaging).toBe(true);
    await choose(null);
  });
});

describe('the link gives direct messages and nothing else', () => {
  it('brings the message tools only while it stands, and a deny rule still wins', async () => {
    const quiet = await team({ messaging: false });
    const chief = await agent('Chief of Staff');
    expect((await quiet.coord.call('message_read', {})).error).toBeTruthy();
    await choose(chief.id);
    await talk(chief, quiet.coord);
    for (const [action, resource] of [['message.send', `agent:${quiet.coord.id}`], ['tool.invoke', 'tool:message_send']]) {
      expect((await chief.call('access_check', { action, resource })).data.allowed).toBe(true);
      const sim = await api('POST', '/simulate', { credential_id: chief.cred.id, action, resource });
      expect(sim.body.decision).toMatchObject({ allowed: true, source: 'link' });
    }
    // Another key rule refusing the tool is respected.
    app.keys.setRules(chief.cred.policy_id, [{ effect: 'deny', actions: ['tool.invoke'], resource: 'tool:message_send' }], 'test', sys);
    const denied = await send(chief, quiet.coord, 'Refused by my own key.');
    expect(denied.error).toBeTruthy();
    expect(denied.text).toContain('missing grant');
    expect((await chief.call('access_check', { action: 'tool.invoke', resource: 'tool:message_send' })).data.allowed).toBe(false);
    await choose(null);
    const after = await quiet.coord.call('message_read', {});
    expect(after.error).toBeTruthy();
    expect(after.text).toContain('missing grant');
  });

  it('gives no task or room right, no room invite and no share', async () => {
    const a = await team();
    const chief = await agent('Chief of Staff');
    app.keys.setRules(chief.cred.policy_id, [
      { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:room_create' }, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:share_create' },
      { effect: 'allow', actions: ['room.create'], resource: 'room:*' }, { effect: 'allow', actions: ['share.create'], resource: 'share:new' },
    ], 'test', sys);
    await choose(chief.id);
    for (const [action, resource] of [['task.create', `team:${a.t.id}`], ['task.assign', `team:${a.t.id}`], ['room.read_history', `room:${a.t.room_id}`], ['room.post', `room:${a.t.room_id}`], ['graph.read', 'graph:*']]) {
      const r = await chief.call('access_check', { action, resource });
      expect(r.data.allowed, `${action} on ${resource}: ${r.text}`).toBe(false);
    }
    const room = () => chief.call('room_create', { name: 'Come in', members: [a.coord.id] });
    const share = () => chief.call('share_create', { name: 'Files', with: [a.coord.id] });
    expect((await room()).error).toBeTruthy();
    expect((await share()).error).toBeTruthy();
    // A link the operator makes by hand carries both, as it did before.
    await api('POST', '/links', { from_agent_id: chief.id, to_agent_id: a.coord.id, kind: 'advises', grants_messaging: true });
    const made = [await room(), await share()];
    expect(made.map((r) => !!r.error), made.map((r) => r.text).join(' | ')).toEqual([false, false]);
    await choose(null);
  });
});

describe.runIf(HAS_ACCOUNT_PROVIDER)('who may hold the role, and owners', () => {
  /** A collaborator: a console member with a project grant that lets them work (not only view). */
  async function collaborator(projectId: string, grant: { components: string[]; delegation?: { teams: string[] } } = { components: ['tasks'] }) {
    const u = await api('POST', '/users', { username: `collab${++n}`, display_name: 'Dana', role: 'member' });
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    const g = await api('PUT', `/users/${u.body.user.id}/grants`, { grants: [{ project_id: projectId, ...grant }] });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    accountFixture.makeTeammate(app.db, u.body.user.id);
    return u.body.user.id as string;
  }

  it('refuses an agent that is not the operator\'s own to name', async () => {
    const a = await team();
    const dana = await collaborator(a.t.project_id!);
    const theirs = await agent('their agent'), old = await agent('old agent');
    app.keys.setOwner(theirs.id, dana, operator());
    app.keys.archiveAgent(old.id, sys);
    const refused = await api('PUT', '/settings/chief-of-staff', { agent_id: theirs.id });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain('belongs to another person');
    expect((await api('PUT', '/settings/chief-of-staff', { agent_id: old.id })).status).toBe(400);
    expect((await api('PUT', '/settings/chief-of-staff', { agent_id: 'agent-none' })).status).toBe(404);
    const view = (await api('GET', '/settings/chief-of-staff')).body;
    expect(view.agent).toBeNull();
    expect(view.choices.map((c: { id: string }) => c.id)).not.toContain(theirs.id);
    expect(view.choices.map((c: { id: string }) => c.id)).not.toContain(old.id);
    expect(hubLinks()).toEqual([]);
  });

  it('drops the links if the chosen agent stops qualifying, and says why', async () => {
    const a = await team();
    const dana = await collaborator(a.t.project_id!);
    const chief = await agent('Chief of Staff');
    await choose(chief.id);
    expect(hubLinks().length).toBeGreaterThan(0);
    app.keys.setOwner(chief.id, dana, operator());
    app.chiefOfStaff.sync();
    expect(hubLinks()).toEqual([]);
    const view = (await api('GET', '/settings/chief-of-staff')).body;
    expect(view).toMatchObject({ agent: { id: chief.id }, coordinators: 0 });
    expect(view.problem).toContain('belongs to another person');
    await choose(null);
  });

  it('lets a collaborator\'s coordinator and the Chief of Staff message each other, and nobody else through it', async () => {
    const a = await team();
    const dana = await collaborator(a.t.project_id!);
    app.keys.setOwner(a.coord.id, dana, operator());
    const chief = await agent('Chief of Staff'), other = await agent('another agent');
    // A hand-made link stays inside the owner's ceiling.
    await api('POST', '/links', { from_agent_id: other.id, to_agent_id: a.coord.id, kind: 'advises', grants_messaging: true });
    expect((await send(a.coord, other, 'Outside my owner\'s grant.')).error).toBeTruthy();
    await choose(chief.id);
    await talk(chief, a.coord);
    expect((await send(a.coord, other, 'Still outside.')).error).toBeTruthy();
    // Another agent of the same collaborator gains nothing: only the linked coordinator is excepted.
    app.keys.setOwner(a.worker.id, dana, operator());
    expect((await send(a.worker, chief, 'Not a coordinator.')).error).toBeTruthy();
    await choose(null);
    expect((await send(a.coord, chief, 'Closed again.')).error).toBeTruthy();
  });

  it('excepts a collaborator\'s coordinator for direct messages only, also one delegated the team\'s tasks and messages', async () => {
    const a = await team();
    const dana = await collaborator(a.t.project_id!, { components: ['tasks', 'messages'], delegation: { teams: [a.t.id] } });
    app.keys.setOwner(a.coord.id, dana, operator());
    const chief = await agent('Chief of Staff'), outsider = await agent('outsider');
    // Both sides' keys and links made by hand allow all of it, so only the owner's ceiling stands in the way.
    for (const x of [chief, a.coord]) app.keys.setRules(x.cred.policy_id, [
      { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }, { effect: 'allow', actions: ['room.create', 'room.invite'], resource: 'room:*' },
      { effect: 'allow', actions: ['share.create'], resource: 'share:new' },
    ], 'test', sys);
    for (const from of [chief, outsider]) await api('POST', '/links', { from_agent_id: from.id, to_agent_id: a.coord.id, kind: 'advises', grants_messaging: true });
    const own = await chief.call('room_create', { name: 'Reports' });
    expect(own.error, own.text).toBeFalsy();
    /** Every way to hand the other a share or a room, from both sides, and a message to an agent outside the team. */
    const attempts: [string, () => ReturnType<Agent['call']>][] = [
      ['coordinator shares with the Chief of Staff', () => a.coord.call('share_create', { name: 'Files', with: [chief.id] })],
      ['coordinator invites the Chief of Staff to the team room', () => a.coord.call('room_invite', { room_id: a.t.room_id, agent_id: chief.id })],
      ['coordinator opens a room with the Chief of Staff', () => a.coord.call('room_create', { name: 'Come in', members: [chief.id] })],
      ['coordinator messages another agent', () => send(a.coord, outsider, 'Outside my owner\'s grant.')],
      ['Chief of Staff shares with the coordinator', () => chief.call('share_create', { name: 'Files', with: [a.coord.id] })],
      ['Chief of Staff invites the coordinator to its room', () => chief.call('room_invite', { room_id: own.data.room_id, agent_id: a.coord.id })],
      ['Chief of Staff opens a room with the coordinator', () => chief.call('room_create', { name: 'Come in', members: [a.coord.id] })],
    ];
    const passed = async () => {
      const out: string[] = [];
      for (const [name, run] of attempts) if (!(await run()).error) out.push(name);
      return out;
    };
    /** The delegation is real: the same share and message pass towards a teammate. */
    const teammate = async () => {
      const shared = await a.coord.call('share_create', { name: 'Team files', with: [a.worker.id] });
      expect(shared.error, shared.text).toBeFalsy();
      const sent = await send(a.coord, a.worker, `For the team (${++n})`);
      expect(sent.error, sent.text).toBeFalsy();
    };
    // It has no invitation that could pass: a team room takes none, even for a teammate, and its owner's grant reaches no other room.
    expect((await a.coord.call('room_invite', { room_id: a.t.room_id, agent_id: a.worker.id })).error).toBeTruthy();

    expect(await passed(), 'without the link').toEqual([]);
    expect((await send(a.coord, chief, 'Before the link.')).error).toBeTruthy();
    await teammate();
    await choose(chief.id);
    await talk(chief, a.coord);
    expect(await passed(), 'with the link').toEqual([]);
    await teammate();
    await choose(null);
  });
});

describe('hub reset', () => {
  // Last: it empties the hub.
  it('forgets the Chief of Staff with the agents', async () => {
    await team();
    await choose((await agent('Chief of Staff')).id);
    const rows = () => (app.db.prepare("SELECT COUNT(*) n FROM system_settings WHERE key LIKE 'chief_of_staff.%'").get() as { n: number }).n;
    expect(rows()).toBe(1);
    const r = await api('POST', '/reset', { parts: ['all'], confirm: 'RESET', password: ADMIN_PASSWORD });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(rows()).toBe(0);
    expect(hubLinks()).toEqual([]);
  });
});
