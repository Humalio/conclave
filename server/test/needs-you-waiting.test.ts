/**
 * What waits for the operator's approval on a PC leads Needs you (docs/dashboard-ux.md, Needs you order; docs/connector.md, "Waiting for you"):
 * one row per PC for the folders it proposed and one per pending connector version, listed before every other row, in every team and project with
 * an agent on those PCs, and gone once decided. The folders are approved one by one from the row; the version has its one click.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (path: string, key: string, body: unknown) => (await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
const report = { version: '3.0.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };
const pc = async (name: string) => {
  const id = (await api('POST', '/pcs', { name })).body.pc.id as string;
  return { id, key: app.keys.createAppKey({ machineId: id, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret };
};
const agent = (label: string, machineId: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId }, sys); return a.id; };
const propose = (machineId: string, path: string) => app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at) VALUES (?,?,'proposed',?)").run(machineId, path, Date.now());
const list = async (q = '') => (await api('GET', `/needs-you${q}`)).body as { items: any[]; total: number; projects: Record<string, number> };
const held = async (q = '') => (await list(q)).items.filter((r) => r.holds).map((r) => r.id);

let a: { id: string; key: string }, b: { id: string; key: string }, old: { id: string; key: string };
let projects: string[] = [], teams: string[] = [];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nyw-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault') }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  // An old connector on a PC with three agents: a tier 1 row that stops more agents and has waited longer than what is added after it.
  await api('POST', '/connector/versions', { version: '1.0.0' }); await api('POST', '/connector/versions/1.0.0/approve');
  old = await pc('old-pc');
  expect(await cn('/check-in', old.key, { ...report, version: '1.0.0' })).toBe(200);
  for (const n of [1, 2, 3]) agent(`old-${n}`, old.id);
  await api('POST', '/connector/versions', { version: '2.0.0' }); await api('POST', '/connector/versions/2.0.0/approve');
  app.db.prepare("UPDATE connector_versions SET decided_at=? WHERE version='1.0.0'").run(Date.now() - 86_400_000);
  // PC a carries an agent of each of two teams in two projects; PC b runs the pending version too, with no agent.
  a = await pc('wait-pc'); b = await pc('spare-pc');
  const mine = [agent('Dana · Notes', a.id), agent('wait-two', a.id)];
  for (const [i, key] of ['WA', 'WB'].entries()) {
    const p = await api('POST', '/projects', { key, name: `Waiting ${key}` });
    expect(p.status, JSON.stringify(p.body)).toBeLessThan(300);
    projects.push((p.body.project ?? p.body).id);
    const t = await api('POST', '/teams', { name: `waiting team ${key}`, goal: 'ship it', project_id: projects[i], members: [{ agent_id: mine[i], role: 'coordinator' }] });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    teams.push(t.body.team.id);
  }
  const t = await api('POST', '/teams', { name: 'elsewhere', goal: 'ship it', members: [{ agent_id: agent('far', old.id), role: 'coordinator' }] });
  teams.push(t.body.team.id);
});
afterAll(async () => { await app.close(); });

describe('what waits for an approval leads Needs you', () => {
  it('lists nothing of the kind while nothing waits', async () => {
    expect(await held()).toEqual([]);
    expect((await list()).items.map((r) => r.id)).toContain(`connector_old:${old.id}`);
  });

  it('puts the proposed folders and the pending version first, ahead of a tier 1 row, each saying what is held', async () => {
    expect(await cn('/check-in', a.key, report)).toBe(200);
    expect(await cn('/check-in', b.key, report)).toBe(200);
    expect(await cn('/folders', a.key, { folders: [{ agent: 'dana-notes', path: '/work/wait/notes' }] })).toBe(200);
    propose(a.id, '/work/wait/setup');
    const L = await list(), two = L.items.slice(0, 2);
    expect(two.map((r) => r.kind).sort()).toEqual(['connector_version', 'folders']);
    expect(L.items[2].kind).toBe('connector_old');
    expect(L.total).toBe(L.items.length);
    const f = two.find((r) => r.kind === 'folders'), v = two.find((r) => r.kind === 'connector_version');
    expect(f).toMatchObject({ id: `folders:${a.id}`, tier: 1, reach: 0, holds: true, quick: null, title: 'Approve the 2 folders proposed on wait-pc',
      why: 'No file can be saved into them until then · 2 agents on this PC', open: { kind: 'pc_folders', id: a.id },
      detail: { kind: 'folders', pc: a.id, paths: [{ path: '/work/wait/notes', agent: 'Dana · Notes' }, { path: '/work/wait/setup' }] } });
    expect(f.actions).toEqual([{ id: 'review', label: 'Open PC', path: `/api/pcs/${a.id}`, input: true }]);
    expect(v).toMatchObject({ id: 'connector_version:3.0.0', tier: 1, reach: 0, holds: true, quick: 'approve', title: 'Approve the connector version 3.0.0 on 2 PCs',
      why: 'No PC can be updated to it until then', reason: 'Run by spare-pc, wait-pc' });
    expect(v.actions.map((x: any) => [x.id, x.path])).toEqual([['approve', '/api/connector/versions/3.0.0/approve'], ['refuse', '/api/connector/versions/3.0.0/refuse']]);
    // neither title carries the section's old prefix, and neither says an agent can't wake: neither stops a wake
    for (const r of two) expect(`${r.title} ${r.why}`).not.toMatch(/Waiting for you|wake/);
  });

  it('lists them, and counts them, in every team and project with an agent on the PC, and nowhere else', async () => {
    const ids = ['connector_version:3.0.0', `folders:${a.id}`];
    for (const q of [`?team=${teams[0]}`, `?team=${teams[1]}`, `?project=${projects[0]}`, `?project=${projects[1]}`]) expect((await held(q)).sort(), q).toEqual(ids);
    expect(await held(`?team=${teams[2]}`)).toEqual([]);
    const L = await list();
    expect(projects.map((p) => L.projects[p])).toEqual([2, 2]);
    expect((await list(`?team=${teams[0]}`)).items.slice(0, 2).every((r) => r.holds)).toBe(true);
  });

  it('a decided folder changes the row, which then names the one that is left, and the last one takes it away', async () => {
    const row = async () => (await list()).items.find((r) => r.kind === 'folders');
    const before = await row();
    // the folders are decided on the card or the PC page: the row itself has no one-click action
    const one = await api('POST', '/needs-you/act', { id: before.id, version: before.source.version, action: 'review' });
    expect(one.status).toBe(400);
    expect((await api('POST', `/pcs/${a.id}/folders/${encodeURIComponent('/work/wait/notes')}/approve`)).status).toBe(200);
    const after = await row();
    expect(after).toMatchObject({ title: 'Approve the folder proposed on wait-pc', why: 'No file can be saved into it until then · 2 agents on this PC' });
    expect(after.source.version).not.toBe(before.source.version);
    expect((await api('POST', `/pcs/${a.id}/folders/${encodeURIComponent('/work/wait/setup')}/reject`)).status).toBe(200);
    expect(await row()).toBeUndefined();
  });

  it('one click approves the version, and its row leaves every list', async () => {
    const r = (await list()).items.find((x) => x.kind === 'connector_version');
    const out = await api('POST', '/needs-you/act', { id: r.id, version: r.source.version, action: 'approve' });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(await held()).toEqual([]);
    expect(await held(`?team=${teams[0]}`)).toEqual([]);
  });

  it('a PC that is not active asks for nothing', async () => {
    propose(b.id, '/work/spare');
    expect(await held()).toEqual([`folders:${b.id}`]);
    expect((await list()).items[0]).toMatchObject({ why: 'No file can be saved into it until then', scope: { project_id: null, team_id: null } });
    app.db.prepare("UPDATE machines SET status='suspended' WHERE id=?").run(b.id);
    expect(await held()).toEqual([]);
  });
});
