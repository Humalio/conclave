/**
 * The Directives screen's project node (docs/directives.md#the-directives-screen): GET /api/projects/:id/directives lists
 * what is in effect for one project, as GET /api/teams/:id/directives does for a team. Its agents are the members of its
 * live teams; the rules are this project's own, its teams' and roles', its agents' and the hub-wide ones. Another project's
 * and another team's rules are left out, and a rule kept off this project comes back with exempt_here so it can be applied
 * again.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: 'test' };

describe('what is in effect for one project', () => {
  let app: App, root = '', base = '', cookie = '', csrf = '';
  const api = async (method: string, path: string, body?: unknown, auth = true) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { cookie, 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'conclave-dpv-'));
    mkdirSync(join(root, 'vault'), { recursive: true });
    app = await buildApp(testConfig(root, { vaultDir: join(root, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    ({ cookie, csrf } = await adminLogin(base));
  });
  afterAll(async () => { await app?.close(); rmSync(root, { recursive: true, force: true }); });

  let n = 0;
  const agent = (label: string) => {
    const a = app.keys.createAgent(`${label}${++n}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
    return { id: a.id, cred: k.credential.id as string };
  };
  /** A team of its own (and so a project of its own) with these members, the first one coordinating. */
  const team = (name: string, ...m: { id: string; cred: string }[]) => {
    const t = app.teams.create({ name: `${name}${++n}`, goal: 'view', members: m.map((x, i) => ({ agent_id: x.id, role: i ? 'worker' : 'coordinator', credential_id: x.cred })) }, sys);
    return { id: t.id, project: app.blueprint.projectOfTeam(t.id)!.id };
  };
  const dir = (title: string, kind: 'hub' | 'project' | 'team' | 'role' | 'agent', ref: string | null = null) =>
    app.directives.create({ title, body: `${title} text.`, scope: { kind, ref } }, sys);

  it('lists the project\'s own rules, its teams\', roles\' and agents\', and the hub\'s; not another project\'s or team\'s', async () => {
    const onlyA = agent('onlya'), shared = agent('shared'), onlyB = agent('onlyb');
    const A = team('alpha', onlyA, shared), B = team('beta', onlyB, shared);
    const hub = dir('Hub rule', 'hub'), keptOff = dir('Hub rule kept off A', 'hub');
    const pa = dir('Project A rule', 'project', A.project), pb = dir('Project B rule', 'project', B.project);
    const ta = dir('Team A rule', 'team', A.id), tb = dir('Team B rule', 'team', B.id);
    const role = dir('Workers of A', 'role', `${A.id}|worker`), mine = dir('Only onlyA', 'agent', onlyA.id);
    app.directives.exempt(keptOff.id, { kind: 'project', ref: A.project }, sys);
    app.directives.read(onlyA.id, pa.id, { ack: true });

    const r = await api('GET', `/projects/${A.project}/directives`);
    expect(r.status).toBe(200);
    const v = r.body, by = new Map((v.directives as any[]).map((d) => [d.id, d]));
    expect(v.project.id).toBe(A.project);
    expect(v.agents).toBe(2);
    expect(Object.fromEntries([hub, keptOff, pa, ta, role, mine].map((d) => [d.title, by.get(d.id)?.group]))).toEqual({
      'Hub rule': 'hub', 'Hub rule kept off A': 'hub', 'Project A rule': 'project', 'Team A rule': 'team', 'Workers of A': 'role', 'Only onlyA': 'member' });
    expect(by.has(pb.id)).toBe(false);
    expect(by.has(tb.id)).toBe(false);
    // Kept off this project: listed, with this project's own exemption, so the screen can apply it again.
    expect(by.get(keptOff.id).exempt_here).toMatchObject({ kind: 'project', own: true });
    expect(by.get(hub.id).exempt_here).toBeNull();
    // Reach counts the project's agents only, with who read the current version.
    expect([by.get(pa.id).agents, by.get(pa.id).current]).toEqual([2, 1]);
    expect(by.get(hub.id).agents).toBe(2);
    expect(by.get(mine.id).agents).toBe(1);
    // count: rules set at the project or inside it and in force here; hub and hub_exempt: the hub-wide ones.
    expect([v.count, v.hub, v.hub_exempt]).toEqual([4, 1, 1]);
    expect(by.get(pa.id)).toMatchObject({ scope_kind: 'project', scope_ref: A.project, created_at: expect.any(Number) });
  });

  it('the team view carries scope_ref and created_at too', async () => {
    const a = agent('solo'), T = team('gamma', a);
    const t = dir('Gamma rule', 'team', T.id);
    const row = (await api('GET', `/teams/${T.id}/directives`)).body.directives.find((d: any) => d.id === t.id);
    expect(row).toMatchObject({ scope_kind: 'team', scope_ref: T.id, created_at: expect.any(Number) });
  });

  it('refuses an unknown project and anyone but the operator', async () => {
    expect((await api('GET', '/projects/prj_nope/directives')).status).toBeGreaterThanOrEqual(400);
    const a = agent('lone'), T = team('delta', a);
    expect((await api('GET', `/projects/${T.project}/directives`, undefined, false)).status).toBe(401);
  });
});
