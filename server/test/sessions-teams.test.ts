/**
 * The session list carries each agent's teams (operator only), and the chat list carries each team room's team and project;
 * a member sees only team rooms of their granted projects, so only their own projects' teams (docs/dashboard-ux.md, Sessions and Chats).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { totp } from '../src/util/crypto.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '';
type S = { cookie: string; csrf: string };
let admin: S, ana: S;
const PW = 'sessions teams password 1234';
const call = async (who: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
let pa = '', pb = '', teamA = '', teamB = '', roomA = '', roomB = '', agentA = '';

const mkTeam = async (name: string, project: string) => {
  const a = app.keys.createAgent(`${name}-coord`, null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: `${name} key` }, sys);
  const t = app.teams.create({ name, goal: 'goal', members: [{ agent_id: a.id, role: 'coordinator' }] }, sys);
  app.teams.start(t.id, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project, t.id);
  return { agent: a.id, team: t.id, room: app.teams.team(t.id)!.room_id! };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahsessteams-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  pa = (await call(admin, 'POST', '/projects', { key: 'AAA', name: 'Alpha' })).body.project.id;
  pb = (await call(admin, 'POST', '/projects', { key: 'BBB', name: 'Beta' })).body.project.id;
  const A = await mkTeam('Team Alpha', pa), B = await mkTeam('Team Beta', pb);
  ({ team: teamA, room: roomA, agent: agentA } = A); ({ team: teamB, room: roomB } = B);
  if (HAS_ACCOUNT_PROVIDER) {
    const c = await call(admin, 'POST', '/users', { username: 'ana' });
    const first = await adminLogin(base, 'ana', c.body.password);
    if (c.body.user.totp_required) {
      const secret = (await call(first, 'POST', '/totp/enroll', {})).body.secret as string;
      await call(first, 'POST', '/totp/confirm', { code: totp(secret, Date.now()) });
    }
    await call(first, 'POST', '/me/password', { current: c.body.password, new: PW });
    await call(admin, 'PUT', `/users/${c.body.user.id}/grants`, { grants: [{ project_id: pa, components: ['messages'], vault_folders: [], may_export: false }] });
    ana = await adminLogin(base, 'ana', PW);
  }
});
afterAll(async () => { await app?.close(); });

describe('sessions and chats carry teams', () => {
  it('gives every session row its teams, for the operator', async () => {
    const rows = (await call(admin, 'GET', '/sessions?all=1')).body.sessions as { agent: { id: string }; teams: { id: string; name: string }[] }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(Array.isArray(r.teams)).toBe(true);
    expect(rows.find((r) => r.agent.id === agentA)!.teams).toEqual([{ id: teamA, name: 'Team Alpha' }]);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(ana, 'GET', '/sessions')).status).toBe(403);
  });

  it('gives every team room its team and project, for the operator', async () => {
    const list = (await call(admin, 'GET', '/conversations')).body.conversations as any[];
    expect(list.find((r) => r.id === roomA)).toMatchObject({ team: { id: teamA, name: 'Team Alpha' }, project: { id: pa, key: 'AAA', name: 'Alpha' } });
    expect(list.find((r) => r.id === roomB)).toMatchObject({ team: { id: teamB, name: 'Team Beta' }, project: { id: pb, key: 'BBB', name: 'Beta' } });
    for (const r of list.filter((x) => x.kind !== 'team' && ![roomA, roomB].includes(x.id))) expect(r.team).toBeNull();
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)("shows a member only a room's team inside their own projects", async () => {
    const list = (await call(ana, 'GET', '/conversations')).body.conversations as any[];
    expect(list.map((r) => r.id)).toEqual([roomA]);
    expect(list[0]).toMatchObject({ team: { id: teamA, name: 'Team Alpha' }, project: { id: pa } });
    expect(JSON.stringify(list)).not.toContain('Team Beta');
  });
});
