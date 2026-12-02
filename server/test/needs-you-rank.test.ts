/**
 * Needs you in impact order (docs/dashboard-ux.md, Needs you order): tier, then reach, then age; Pin to top per viewer;
 * every row kind has a tier.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Who } from '../src/teams/teams.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { NeedsYou, TIER, type Viewer } from '../src/admin/needsYou.js';
import { BUILTIN } from './builtins.js';
import { BpRouting } from '../src/admin/bpRouting.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', admin: { cookie: string; csrf: string };
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
type A = { id: string; cred: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  return { id: a.id, cred: k.credential.id };
};
const who = (a: A): Who => ({ agentId: a.id, credId: a.cred, tokenHash: `th_${a.id}`, rules: app.keys.rulesFor(a.cred), cap: [] });
const list = async () => (await call('GET', '/needs-you')).body;
const ids = (b: any) => b.items.map((i: any) => i.id);
const adminV: Viewer = { id: '', isAdmin: true, can: () => true };
let coord: A, one = '', backlogId = '', questionId = '';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrank-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = testConfig(dir);
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  adminV.id = (app.db.prepare("SELECT id FROM admin_users WHERE username='admin'").get() as { id: string }).id;
  coord = mk('rank-coord');
  const t = app.teams.create({ name: 'Rank One', goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: mk('rank-worker').id, role: 'worker' }] }, sys);
  app.teams.start(t.id, sys); one = t.id;
});
afterAll(async () => { await app?.close(); });

describe('Needs you is ranked by tier, reach and age', () => {
  it('puts a tier 1 row before older tier 2 and 3 rows, and reads the same at every entrance', async () => {
    // The oldest row is a tier 3 decision (a task proposed to the backlog), then a tier 2 question, then a tier 1 PC on an old connector.
    backlogId = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: one, title: 'Old idea', description: 'd' }).id;
    app.db.prepare("UPDATE tasks SET status='backlog', prep_stage='ready', created_at=? WHERE id=?").run(Date.now() - 3 * 86_400_000, backlogId);
    questionId = app.decisions.ask(who(coord), { team_id: one, question: 'Ship it?' }).id;
    app.db.prepare('UPDATE decisions SET created_at=? WHERE id=?').run(Date.now() - 86_400_000, questionId);
    const pc = 'pc-rank-old';
    app.db.prepare('INSERT INTO machines(id,name,created_at) VALUES (?,?,?)').run(pc, 'Old PC', Date.now());
    app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, coord.cred);
    const needs = new NeedsYou(app.db, { contrib: BUILTIN, approvals: app.approvals, blueprint: app.blueprint, teams: app.teams, onboarding: app.onboarding, bpRouting: new BpRouting(app.db, app.blueprint, app.approvals), connector: { pcsOnOldVersion: () => [{ machine_id: pc, name: 'Old PC', version: '0.9', since: null, auto_update: null }], approvedVersions: () => [], waitingPcs: () => [{ pc_id: pc, pc_name: 'Old PC', version: null, version_since: null, paths: [{ path: '/srv/x' }], paths_since: Date.now() }] } });
    const all = await needs.rows(adminV);
    // What waits for an approval on a PC is first, though it is the newest and stops no agent; then tier, reach and age.
    expect(all.map((r) => [r.kind, r.tier])).toEqual([['folders', 1], ['connector_old', 1], ['question', 2], ['backlog', 3]]);
    const rows = all.slice(1);
    expect(rows[0]).toMatchObject({ reach: 1, why: '1 agent run on a connector that is no longer supported' });
    expect(rows[1]).toMatchObject({ reach: 1, why: '1 agent waits for your answer' });
    expect(rows[2]).toMatchObject({ reach: 0, why: 'A decision: nothing is stopped' });
    // The hub's own list: the tier 2 row then the tier 3 row, though the tier 3 row is older; the team view agrees.
    const b = await list();
    expect(ids(b).filter((x: string) => x === `question:${questionId}` || x === `backlog:${one}`)).toEqual([`question:${questionId}`, `backlog:${one}`]);
    const t = (await call('GET', `/needs-you?team=${one}`)).body;
    expect(ids(t)).toEqual(ids(b).filter((x: string) => ids(t).includes(x)));
    expect(t.items[0]).toMatchObject({ tier: 2, reach: 1 });
  });

  it('orders equal tiers by reach, then by age, oldest first', async () => {
    // A paused team stops all its agents (reach 2); a question stops one (reach 1), though it is older. Equal tier and reach: the older row first.
    const q2 = app.decisions.ask(who(coord), { team_id: one, question: 'Newer?' }).id;
    app.db.prepare("UPDATE teams SET status='paused', paused_reason='operator', paused_at=? WHERE id=?").run(Date.now(), one);
    const b = await list(), order = ids(b);
    expect(b.items.find((i: any) => i.id === `pause:${one}`)).toMatchObject({ tier: 2, reach: 2, why: "2 agents can't work" });
    expect(order.indexOf(`pause:${one}`)).toBeLessThan(order.indexOf(`question:${questionId}`));
    const later = ids(await list());
    expect(later.indexOf(`question:${questionId}`)).toBeLessThan(later.indexOf(`question:${q2}`));
    app.db.prepare("UPDATE teams SET status='running', paused_reason=NULL, paused_at=NULL WHERE id=?").run(one);
  });

  it('Pin to top puts a row first for that viewer until its version changes; Later and a pin never hold one row together', async () => {
    const row = (await list()).items.find((i: any) => i.id === `backlog:${one}`);
    expect((await call('POST', '/needs-you/pin', { record: row.id, episode: 'stale' })).status).toBe(409);
    expect((await call('POST', '/needs-you/pin', { record: 'task:nope', episode: '1' })).status).toBe(404);
    expect((await call('POST', '/needs-you/pin', { record: row.id, episode: row.source.version })).status).toBe(200);
    const b = await list();
    expect(b.items[0]).toMatchObject({ id: row.id, pinned: true, tier: 3 });
    expect(b.total).toBe(b.items.length); // counts do not change
    // Setting it aside ends the pin; pinning a set-aside row ends its Later.
    expect((await call('POST', '/needs-you/dismiss', { record: row.id, episode: row.source.version, kind: 'later', until: null })).status).toBe(200);
    expect(ids(await list())).not.toContain(row.id);
    expect((await call('POST', '/needs-you/pin', { record: row.id, episode: row.source.version })).status).toBe(200);
    const again = await list();
    expect(again.items[0].id).toBe(row.id);
    expect(again.later.total).toBe(0);
    // A new version drops the pin.
    app.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(backlogId);
    const moved = await list();
    expect(moved.items.find((i: any) => i.id === row.id).pinned).toBeUndefined();
    expect(moved.items[0].id).not.toBe(row.id);
    // Unpin.
    const cur = moved.items.find((i: any) => i.id === row.id);
    expect((await call('POST', '/needs-you/pin', { record: cur.id, episode: cur.source.version })).status).toBe(200);
    expect((await call('POST', '/needs-you/unpin', { record: cur.id })).status).toBe(200);
    expect((await call('POST', '/needs-you/unpin', { record: cur.id })).status).toBe(404);
    expect((await list()).items[0].pinned).toBeUndefined();
  });

  it('gives every Needs you row kind a tier', () => {
    // Every kind a row is built with in needsYou.ts, found in its source: a kind added without a tier fails here.
    const src = readFileSync(join(__dirname, '../src/admin/needsYou.ts'), 'utf8');
    const rows = src.slice(src.indexOf('async rows('), src.indexOf('// ───── For awareness'));
    const kinds = new Set<string>();
    for (const m of rows.matchAll(/, kind: ([^{}]*?), source:/g)) for (const k of m[1]!.matchAll(/'(\w+)'/g)) kinds.add(k[1]!);
    expect(kinds.size).toBeGreaterThan(15);
    expect([...kinds].filter((k) => !(k in TIER))).toEqual([]);
    expect(Object.values(TIER).every((t) => t === 1 || t === 2 || t === 3)).toBe(true);
  });
});
