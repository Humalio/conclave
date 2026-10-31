/**
 * A fresh hub says what it is waiting for (docs/connector.md, "Waiting for you"): while a PC's connector version or the folders it proposed wait
 * for the operator, the team and each affected agent carry one entry per approval, naming the PC; both are listed when both wait, a folders
 * entry names each path and the agent that proposed it, and each goes when its approval is given. And an approval adopts only the rules the operator ticks (docs/onboarding.md), and names each one it did not apply.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (path: string, key: string, body: unknown) => (await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
const report = { version: '9.1.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahwait-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('the team and its agents say what the hub is waiting for', () => {
  it('lists the connector version and the proposed folders, each once with the PC, and each goes when it is approved', async () => {
    const pc = (await api('POST', '/pcs', { name: 'gw-demo' })).body.pc.id as string;
    const key = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    const mk = (label: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys); return a.id; };
    const c = mk('wait-coordinator'), w = mk('wait-writer');
    const t = await api('POST', '/teams', { name: 'wait team', goal: 'ship it', members: [{ agent_id: c, role: 'coordinator' }, { agent_id: w, role: 'worker' }] });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    const tid = t.body.team.id as string;
    // nothing waits yet
    expect((await api('GET', `/teams/${tid}`)).body.waiting_for).toBeUndefined();
    expect((await api('GET', `/sessions/${w}`)).body.waiting_for).toEqual([]);
    // the PC reports a version nobody approved, and proposes a folder
    expect(await cn('/check-in', key, report)).toBe(200);
    app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at) VALUES (?,?,'proposed',?)").run(pc, 'C:\\work\\wait', Date.now());
    const team = (await api('GET', `/teams/${tid}`)).body.waiting_for as any[];
    expect(team.map((x) => x.kind)).toEqual(['connector_version', 'folders']);
    expect(team[0]).toMatchObject({ text: 'Waiting for you: approve the connector version 9.1.0 on gw-demo', pc_id: pc, pc_name: 'gw-demo', agents: 2 });
    expect(team[1]).toMatchObject({ text: 'Waiting for you: approve the folder proposed on gw-demo', pc_id: pc, folders: 1, agents: 2 });
    const agent = (await api('GET', `/sessions/${w}`)).body.waiting_for as any[];
    expect(agent.map((x) => [x.kind, x.agents])).toEqual([['connector_version', 1], ['folders', 1]]);
    // the version is approved: its line goes, the folder's stays
    expect((await api('POST', '/connector/versions/9.1.0/approve')).status).toBe(200);
    expect(((await api('GET', `/teams/${tid}`)).body.waiting_for as any[]).map((x) => x.kind)).toEqual(['folders']);
    expect(((await api('GET', `/sessions/${w}`)).body.waiting_for as any[]).map((x) => x.kind)).toEqual(['folders']);
    // the folder is approved: nothing waits, the team has no line
    app.setup.decideFolder(pc, 'C:\\work\\wait', 'approved', sys);
    expect((await api('GET', `/teams/${tid}`)).body.waiting_for).toBeUndefined();
    expect((await api('GET', `/sessions/${w}`)).body.waiting_for).toEqual([]);
  });
  it('a folders entry names each waiting path and the agent it was proposed for, and a decision there takes the path off', async () => {
    const pc = (await api('POST', '/pcs', { name: 'gw-paths' })).body.pc.id as string;
    const key = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    const mk = (label: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys); return a.id; };
    const notes = mk('Dana · Notes'), docs = mk('paths-docs');
    const t = await api('POST', '/teams', { name: 'paths team', goal: 'ship it', members: [{ agent_id: notes, role: 'coordinator' }, { agent_id: docs, role: 'worker' }] });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    // the connector names one agent by its folder slug and one by its label; a third path came from a setup, which names no agent
    expect(await cn('/folders', key, { folders: [{ agent: 'dana-notes', path: '/work/paths/notes' }, { agent: 'paths-docs', path: '/work/paths/docs' }] })).toBe(200);
    app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at) VALUES (?,?,'proposed',?)").run(pc, '/work/paths/setup', Date.now());
    const entry = async () => ((await api('GET', `/teams/${t.body.team.id}`)).body.waiting_for as any[] | undefined)?.find((x) => x.kind === 'folders');
    expect((await entry()).paths).toEqual([{ path: '/work/paths/docs', agent: 'paths-docs' }, { path: '/work/paths/notes', agent: 'Dana · Notes' }, { path: '/work/paths/setup' }]);
    // the calls the buttons make: one approval, one rejection, and only the undecided path is left
    expect((await api('POST', `/pcs/${pc}/folders/${encodeURIComponent('/work/paths/docs')}/approve`)).status).toBe(200);
    expect((await api('POST', `/pcs/${pc}/folders/${encodeURIComponent('/work/paths/notes')}/reject`)).status).toBe(200);
    expect(await entry()).toMatchObject({ folders: 1, paths: [{ path: '/work/paths/setup' }], text: 'Waiting for you: approve the folder proposed on gw-paths' });
    expect((await api('POST', `/pcs/${pc}/folders/${encodeURIComponent('/work/paths/setup')}/approve`)).status).toBe(200);
    expect(await entry()).toBeUndefined();
  });
  it('the agent id a connector sends names who proposed a folder, whatever the PC calls that agent', async () => {
    const pc = (await api('POST', '/pcs', { name: 'gw-ids' })).body.pc.id as string;
    const key = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    const mk = (label: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys); return a.id; };
    mk('Coordinator');
    const blue = mk('Blue Coordinator');
    // the PC calls both "Coordinator": by name alone the line would show the other one
    expect(await cn('/folders', key, { folders: [{ agent: 'Coordinator', agent_id: blue, path: '/work/ids/blue' }] })).toBe(200);
    const mine = ((await api('GET', `/sessions/${blue}`)).body.waiting_for as any[]).find((x) => x.kind === 'folders');
    expect(mine.paths).toEqual([{ path: '/work/ids/blue', agent: 'Blue Coordinator' }]);
  });
  it('the console draws the lines on the agent page; the team page has no section of its own, they are its first Needs you rows', () => {
    const js = readFileSync(join(__dirname, '..', 'public', 'app.js'), 'utf8');
    expect(js).toContain('${waitingRows(d.waiting_for)}');
    expect(js).not.toContain('teamWaiting');
    expect(js).not.toContain('tmWaiting');
    expect(js).toContain('${teamRulesNot(t.setup)}${teamAttention(');
  });
});

describe('approving a team request names the rules it did not apply', () => {
  const RULES = [
    { title: 'Keep it small', source: 'user instruction', text: 'Prefer the smallest change that works.', category: 'process' },
    { title: 'Never push', source: 'repo CLAUDE.md', text: 'Do not push to GitHub.' },
  ];
  const ob = async (method: string, path: string, o: { key?: string; body?: unknown; from?: string } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-for': o.from ?? '10.8.0.1' };
    if (o.key) headers.authorization = `Bearer ${o.key}`;
    const r = await fetch(`${base}/onboard${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  let seq = 0, ip = 1;
  const filed = async () => {
    const add = await api('POST', '/pcs/add', { name: `rules-pc-${++seq}` });
    const n = `n${Math.random().toString(36).slice(2)}`.padEnd(22, 'x'), from = `10.9.1.${ip++}`;
    const e = await ob('POST', '/enrol', { body: { code: add.body.code, nonce: n }, from });
    expect((await ob('POST', '/enrol/confirm', { body: { nonce: n }, from })).status).toBe(200);
    const f = await ob('POST', '/requests', { key: e.body.app_key, body: {
      kind: 'new_team', project: { name: `Wait rules ${seq}`, existing: false }, team: { name: `Wait rules team ${seq}`, goal: 'Keep the calendar.' },
      roles: [{ name: 'coordinator', team_role: 'coordinator', count: 1, job: 'Plans.' }, { name: 'writer', team_role: 'worker', count: 1, job: 'Writes.' }], rules: RULES, prompt: 'a team' } });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    return f.body as { request_id: string; version: number };
  };
  const directives = (team: string) => app.db.prepare("SELECT title, tags FROM directives WHERE scope_kind='team' AND scope_ref=? AND tags LIKE '%onboarding%' AND tags NOT LIKE '%standard%' ORDER BY title").all(team) as { title: string; tags: string }[];

  it('an approval that sends no rule list adopts none, names each rule not applied, and the team page shows them', async () => {
    const f = await filed();
    const a = await api('POST', `/onboarding/${f.request_id}/approve`, { version: f.version });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.rules.kept).toBe(0);
    expect(a.body.rules.dropped.map((x: { title: string }) => x.title)).toEqual(['Keep it small', 'Never push']);
    expect(directives(a.body.request.team_id)).toHaveLength(0);
    const team = (await api('GET', `/teams/${a.body.request.team_id}`)).body;
    expect(team.setup.rules_not_applied).toEqual(['Keep it small', 'Never push']);
  });
  it('a list from the operator keeps exactly what it holds, and the approval names each rule it left out', async () => {
    const f = await filed();
    const a = await api('POST', `/onboarding/${f.request_id}/approve`, { version: f.version, edits: { rules: [RULES[0]] } });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.rules).toEqual({ kept: 1, dropped: [{ title: 'Never push', why: 'left out of the ticked rules' }] });
    const D = directives(a.body.request.team_id);
    expect(D.map((d) => d.title)).toEqual(['Keep it small']);
    expect(JSON.parse(D[0]!.tags)).toEqual(['onboarding']);
    const ev = app.db.prepare("SELECT details AS detail FROM audit_events WHERE action='onboarding.approve' ORDER BY rowid DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(ev.detail)).toMatchObject({ rules: 1, rules_dropped: ['Never push'] });
  });
  it('an empty list is the operator choosing none: all are named as left out', async () => {
    const f = await filed();
    const a = await api('POST', `/onboarding/${f.request_id}/approve`, { version: f.version, edits: { rules: [] } });
    expect(a.body.rules.kept).toBe(0);
    expect(a.body.rules.dropped.map((x: { title: string }) => x.title)).toEqual(['Keep it small', 'Never push']);
    expect(directives(a.body.request.team_id)).toHaveLength(0);
  });
});
