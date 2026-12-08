/**
 * A team, its invite and its agents follow the project the team lives in (docs/specification.md "Creating a team",
 * docs/blueprint.md §3, docs/onboarding.md "An invite for a collaborator"): a team made inside a project gets no project
 * of its own and may start with no agent; every new team has a coordinator and a worker role; the invite and the join
 * read the project from the team when they are used, so a moved team invites into its new project.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error plain JS test helper
import { testCa } from './test-ca.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ORIGIN = 'https://hub.test';
type Sess = { cookie: string; csrf: string };
let app: App, base = '', admin: Sess = { cookie: '', csrf: '' }, caSha = '';
let ipSeq = 1;
const freshIp = () => `10.7.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

const call = async (who: Sess, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const api = (method: string, path: string, body?: unknown) => call(admin, method, path, body);
/** A call from the PC (the connector), through the trusted loopback proxy over HTTPS. */
const pcCall = async (method: string, path: string, o: { key?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': freshIp(), 'x-forwarded-proto': 'https' };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  const r = await fetch(`${base}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const pair = (code: string) => pcCall('POST', '/connector/v1/pair', { body: { pairing_code: code, hub_origin: ORIGIN, hub_ca_sha256: caSha, platform: 'linux-x64', version: '0.9.7' } });
const row = <T>(sql: string, ...a: unknown[]) => app.db.prepare(sql).get(...a as never[]) as T;
const count = (table: string) => row<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`).n;
const ok = async (method: string, path: string, body?: unknown) => {
  const r = await api(method, path, body);
  expect([200, 201], `${method} ${path} ${JSON.stringify(r.body)}`).toContain(r.status);
  return r.body;
};

let seq = 0;
const project = async (name: string, extra: Record<string, unknown> = {}) => (await ok('POST', '/projects', { key: `TP${String.fromCharCode(65 + (++seq % 26))}${String.fromCharCode(65 + Math.floor(seq / 26))}`, name, ...extra })).project as { id: string; name: string; key: string };
const newTeam = async (name: string, extra: Record<string, unknown> = {}) => (await ok('POST', '/teams', { name, goal: 'Do the research.', members: [], ...extra })).team as { id: string };
const agent = (name: string, tag: string) => {
  const sys = { kind: 'system' as const, id: null };
  const a = app.keys.createAgent(name, tag, sys);
  app.keys.createSessionKey({ agentId: a.id, label: name }, sys);
  return a.id;
};
const teamRow = (id: string) => row<{ project: string | null; project_id: string; status: string }>('SELECT project, project_id, status FROM teams WHERE id=?', id);
const label = (id: string) => row<{ project: string | null }>('SELECT project FROM agents WHERE id=?', id).project;
const roles = (id: string) => (app.db.prepare('SELECT role FROM team_roles WHERE team_id=? ORDER BY role').all(id) as { role: string }[]).map((r) => r.role);

/** A collaborator signed in with two-factor and Contribute on /Shared/Team/. */
const member = async () => {
  const name = `dana${++seq}`;
  const c = await ok('POST', '/users', { username: name, display_name: `Dana ${seq}`, role: 'member' });
  const id = c.user.id as string;
  await ok('PUT', `/users/${id}/folder-grants`, { grants: [{ path: '/Shared/Team/', mode: 'contribute' }] });
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: name, password: c.password }) });
  const b = (await r.json()) as any;
  app.db.prepare("UPDATE admin_users SET totp_secret='test' WHERE id=?").run(id);
  return { id, s: { cookie: r.headers.get('set-cookie')!.split(';')[0]!, csrf: b.csrf } as Sess };
};
const invite = async (teamId: string, ownerId: string) => (await ok('POST', '/invites', { team_id: teamId, team_role: 'worker', owner_id: ownerId })).invite as { id: string; project: string };
/** The collaborator opens the invite, their PC pairs and joins: the project each step shows, and the new agent. */
const join_ = async (m: { s: Sess }, inviteId: string) => {
  const mine = (await call(m.s, 'GET', '/me/invites')).body.invites.find((x: any) => x.id === inviteId);
  const code = (await call(m.s, 'POST', `/me/invites/${inviteId}/code`)).body.code as string;
  const key = (await pair(code)).body.app_key as string;
  const choices = (await pcCall('GET', '/onboard/choices', { key })).body;
  const r = await pcCall('POST', '/onboard/module-request', { key, body: { kind: 'accept_enrollment', record: inviteId } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const slot = row<{ agent_id: string }>('SELECT agent_id FROM onboarding_slots WHERE request_id=?', r.body.request_id);
  return { shown: [mine.project, choices.invite.project], agent: slot.agent_id };
};

/** The PC collects an approved request's keys, so it may file its next one. */
const collect = async (key: string, requestId: string) => {
  const up = await pcCall('POST', '/onboard/pickup', { key, body: { request_id: requestId } });
  expect(up.status, JSON.stringify(up.body)).toBe(200);
  expect((await pcCall('POST', '/onboard/pickup/confirm', { key, body: { pickup_id: up.body.pickup_id, written: up.body.agents.map((x: { session_var: string }) => x.session_var) } })).status).toBe(200);
};
/** A team onboarded the real way from a PC the operator added: its id and the PC's app key. */
const onboarded = async (projectName: string) => {
  const n = ++seq;
  const add = await ok('POST', '/pcs/add', { name: `tp-pc-${n}` });
  const key = (await pair(add.code)).body.app_key as string;
  const f = await pcCall('POST', '/onboard/requests', { key, body: {
    kind: 'new_team', project: { name: projectName, existing: false }, team: { name: `Onboarded ${n}`, goal: 'Keep the notes.' },
    roles: [{ name: 'lead', team_role: 'coordinator', count: 1, job: 'Plans.' }], prompt: 'a small team', client: { app: 'claude-code', os: 'linux' },
  } });
  expect(f.status, JSON.stringify(f.body)).toBe(200);
  await ok('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version });
  const teamId = row<{ t: string }>('SELECT team_id t FROM onboarding_requests WHERE id=?', f.body.request_id).t;
  await collect(key, f.body.request_id);
  return { teamId, key, lead: row<{ id: string }>('SELECT agent_id id FROM team_members WHERE team_id=?', teamId).id };
};
const addAgents = (key: string, teamId: string, projectName: string) => pcCall('POST', '/onboard/requests', { key, body: {
  kind: 'add_agents', project: { name: projectName, existing: true }, team: { id: teamId },
  roles: [{ name: 'writer', team_role: 'worker', count: 1, job: 'Writes.' }], prompt: 'one more', client: { app: 'claude-code', os: 'linux' },
} });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahteamproject-'));
  mkdirSync(join(dir, 'vault', 'Shared', 'Team'), { recursive: true });
  const ca = testCa();
  writeFileSync(join(dir, 'ca.pem'), ca.caPem);
  caSha = ca.caSha256;
  const config: Config = testConfig(dir, { publicUrl: ORIGIN, caCertFile: join(dir, 'ca.pem'), maintenanceSeconds: undefined });
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
});
afterAll(async () => { await app.close(); });

describe('a team made inside a project', () => {
  it('starts with no agent, makes no project of its own and takes a worker invite at once', async () => {
    const p = await project('Orion');
    const projects = count('projects');
    const t = await newTeam("Dana's research", { project_id: p.id });
    expect(count('projects')).toBe(projects);
    expect(teamRow(t.id)).toMatchObject({ project: 'Orion', project_id: p.id });
    expect(roles(t.id)).toEqual(['coordinator', 'worker']);
    expect(count('team_members WHERE team_id IN (SELECT id FROM teams WHERE name=\'Dana\'\'s research\')')).toBe(0);
    const listed = (await ok('GET', '/projects?limit=100')).projects.find((x: any) => x.id === p.id);
    expect(listed).toMatchObject({ contributing: 1, teams: [{ id: t.id, name: "Dana's research" }] });
    if (HAS_ACCOUNT_PROVIDER) {
      const m = await member(), inv = await invite(t.id, m.id);
      expect(inv.project).toBe('Orion');
      const joined = await join_(m, inv.id);
      expect(joined.shown).toEqual(['Orion', 'Orion']);
      expect(label(joined.agent)).toBe('Orion');
    }
  });

  it('stops only the teams of a project when it closes and preserves their history on reopen', async () => {
    const p = await project('Closing project');
    const member = (name: string) => [{ agent_id: agent(name, 'fixture'), role: 'coordinator' }];
    const running = await newTeam('Running team', { project_id: p.id, members: member('Running lead') });
    const paused = await newTeam('Paused team', { project_id: p.id, members: member('Paused lead') });
    const draft = await newTeam('Draft team', { project_id: p.id });
    const outside = await newTeam('Other project team', { members: member('Other lead') });
    await ok('POST', `/teams/${running.id}/start`, {});
    await ok('POST', `/teams/${paused.id}/start`, {});
    await ok('POST', `/teams/${paused.id}/pause`, {});
    await ok('POST', `/teams/${outside.id}/start`, {});
    await ok('PATCH', `/projects/${p.id}`, { lead_team_id: running.id });
    await ok('POST', '/asks', { team_id: running.id, text: 'Prepare the records.' });
    expect((await ok('PATCH', `/projects/${p.id}`, { status: 'closed' })).project)
      .toMatchObject({ status: 'closed', lead_team_id: null });
    expect([running, paused, draft, outside].map((t) => teamRow(t.id).status))
      .toEqual(['stopped', 'stopped', 'stopped', 'running']);
    expect((await api('POST', '/asks', { team_id: running.id, text: 'Prepare more records.' })).status).toBeGreaterThanOrEqual(400);
    expect((await ok('GET', `/asks?team=${running.id}`)).requests).toEqual([
      expect.objectContaining({ text: 'Prepare the records.', state: 'waiting', reason: 'team_ended' }),
    ]);
    await ok('PATCH', `/projects/${p.id}`, { status: 'active' });
    expect(teamRow(running.id).status).toBe('stopped');
  });

  it('is refused by a closed project, an ecosystem and a single-team project with a team, and nothing is created', async () => {
    const closed = await project('Closed work');
    await ok('PATCH', `/projects/${closed.id}`, { status: 'closed' });
    const eco = await project('Group');
    await project('Grouped', { parent_id: eco.id });
    const single = await project('One team only', { single_team: true });
    await newTeam('The one team', { project_id: single.id });
    const before = { teams: count('teams'), projects: count('projects'), rooms: count('rooms'), roles: count('team_roles') };
    for (const [id, status, words] of [[closed.id, 409, /closed/], [eco.id, 409, /ecosystem/], [single.id, 409, /single-team/], ['prj_nope', 404, /No such project/]] as const) {
      const r = await api('POST', '/teams', { name: 'Late team', goal: 'Join.', members: [], project_id: id });
      expect(r.status, JSON.stringify(r.body)).toBe(status);
      expect(r.body.message).toMatch(words);
    }
    expect({ teams: count('teams'), projects: count('projects'), rooms: count('rooms'), roles: count('team_roles') }).toEqual(before);
  });

  it('without a project still gets its own, and a team with members still needs a coordinator', async () => {
    const t = await newTeam('Own project team');
    expect(row<{ name: string }>('SELECT name FROM projects WHERE id=?', teamRow(t.id).project_id).name).toBe('Own project team');
    expect(roles(t.id)).toEqual(['coordinator', 'worker']);
    const r = await api('POST', '/teams', { name: 'Headless', goal: 'Work.', members: [{ agent_id: agent('only-worker', 'Own'), role: 'worker' }] });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/coordinator/);
  });
});

describe('a team moved into another project', () => {
  it('takes its open invite and its agents with it', async () => {
    const to = await project('Orion two');
    const lead = agent('tp-lead', 'Side research'), elsewhere = agent('tp-other', 'Another job');
    const t = (await ok('POST', '/teams', { name: 'Side research', goal: 'Look.', members: [{ agent_id: lead, role: 'coordinator' }, { agent_id: elsewhere, role: 'worker' }] })).team as { id: string };
    const own = teamRow(t.id).project_id;
    const invited = async () => {
      const m = await member(), inv = await invite(t.id, m.id);
      expect(inv.project).not.toBe('Orion two');
      return { m, inv };
    };
    const originalInvite = HAS_ACCOUNT_PROVIDER ? await invited() : null;
    await ok('PUT', `/teams/${t.id}/project`, { project_id: to.id });
    expect(teamRow(t.id)).toMatchObject({ project: 'Orion two', project_id: to.id });
    expect(own).not.toBe(to.id);
    // A label that named the old project moves; one that names something else stays.
    expect(label(lead)).toBe('Orion two');
    expect(label(elsewhere)).toBe('Another job');
    if (originalInvite) {
      const { m, inv } = originalInvite;
      expect((await ok('GET', '/invites')).invites.find((x: any) => x.id === inv.id).project).toBe('Orion two');
      const joined = await join_(m, inv.id);
      expect(joined.shown).toEqual(['Orion two', 'Orion two']);
      expect(label(joined.agent)).toBe('Orion two');
    }
  });

  it('leaves the label of an agent that has left the team', async () => {
    const o = await onboarded('Shared home'), to = await project('Elsewhere');
    // Its slot is confirmed: it is no longer being set up, and after its removal the team has no say in its label.
    await ok('DELETE', `/teams/${o.teamId}/members/${o.lead}`);
    expect(label(o.lead)).toBe('Shared home');
    await ok('PUT', `/teams/${o.teamId}/project`, { project_id: to.id });
    expect(teamRow(o.teamId).project).toBe('Elsewhere');
    expect(label(o.lead)).toBe('Shared home');
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)('joins the new project even when only the project link changed', async () => {
    // A team moved by an older hub keeps the old project name on its record: the invite and the join read the link.
    const to = await project('Linked');
    const t = await newTeam('Old record');
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(to.id, t.id);
    expect(teamRow(t.id).project).not.toBe('Linked');
    const m = await member(), inv = await invite(t.id, m.id);
    const joined = await join_(m, inv.id);
    expect([inv.project, ...joined.shown, label(joined.agent)]).toEqual(['Linked', 'Linked', 'Linked', 'Linked']);
  });

  it('is offered and joined under its new project by the PC that set it up, also for a request filed before the move', async () => {
    const o = await onboarded('First home');
    const filed = await addAgents(o.key, o.teamId, 'First home');
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    const to = await project("Ana's lab");
    await ok('PUT', `/teams/${o.teamId}/project`, { project_id: to.id });
    expect(label(o.lead)).toBe("Ana's lab");
    // The agent still waiting for approval is not made yet; approving makes it in the team's project now.
    await ok('POST', `/onboarding/${filed.body.request_id}/approve`, { version: filed.body.version });
    expect(label(row<{ agent_id: string }>('SELECT agent_id FROM onboarding_slots WHERE request_id=?', filed.body.request_id).agent_id)).toBe("Ana's lab");
    await collect(o.key, filed.body.request_id);
    const choices = (await pcCall('GET', '/onboard/choices', { key: o.key })).body.projects;
    expect(choices.find((p: any) => p.name === "Ana's lab").teams.map((t: any) => t.id)).toEqual([o.teamId]);
    const old = await addAgents(o.key, o.teamId, 'First home');
    expect(old.status, JSON.stringify(old.body)).toBe(400);
    expect(JSON.stringify(old.body)).toContain("Ana's lab");
    // A name only the operator could give a project (an apostrophe) is accepted when it is the team's own.
    const now = await addAgents(o.key, o.teamId, "Ana's lab");
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    await ok('POST', `/onboarding/${now.body.request_id}/approve`, { version: now.body.version });
    expect(label(row<{ agent_id: string }>('SELECT agent_id FROM onboarding_slots WHERE request_id=?', now.body.request_id).agent_id)).toBe("Ana's lab");
    // Nor does a name longer than a new project's 80 characters stop the team's own.
    await collect(o.key, now.body.request_id);
    const long = await project(`Long ${'research '.repeat(12)}home`);
    await ok('PUT', `/teams/${o.teamId}/project`, { project_id: long.id });
    const more = await addAgents(o.key, o.teamId, long.name);
    expect(more.status, JSON.stringify(more.body)).toBe(200);
    await ok('POST', `/onboarding/${more.body.request_id}/approve`, { version: more.body.version });
    expect(label(row<{ agent_id: string }>('SELECT agent_id FROM onboarding_slots WHERE request_id=?', more.body.request_id).agent_id)).toBe(long.name);
  });
});
