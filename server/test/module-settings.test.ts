/**
 * Module settings (modules design M4/M5): a sub-feature that is off switches off exactly what it names, and agents' instruction
 * lines are built only from what is on. Blueprint without meeting notes keeps every other Blueprint tool and route.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let pid0 = '', app: App, base = '', cookie = '', csrf = '', appKey = '', dir = '', worker = '', teamId = '', agentId = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const rpc = async (method: string, params: Record<string, unknown>, token?: string) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}`, ...(token ? { 'x-agent-hub-session': token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { body: (await r.json()) as any };
};
const names = async () => ((await rpc('tools/list', {}, worker)).body.result.tools as { name: string }[]).map((t) => t.name);
const set = (id: string, settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => api('PUT', `/modules/${id}/settings`, { settings, password: ADMIN_PASSWORD, ...extra });
const configured = (module: string) => (app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='module.configure' AND details LIKE ?").get(`%"module":"${module}"%`) as { n: number }).n;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahmodset-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pc = (await api('POST', '/pcs', { name: 'box' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
  const a = app.keys.createAgent('worker', null, sys);
  agentId = a.id;
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'worker' }, sys);
  app.keys.setRules(k.credential.policy_id, ['tool:file_*', 'tool:bp_*'].map((resource) => ({ effect: 'allow' as const, actions: ['tool.invoke'], resource })), 'test', sys);
  worker = (await rpc('tools/call', { name: 'session_login', arguments: { session_key: k.secret } })).body.result.structuredContent.session_token;
  teamId = app.teams.create({ name: 'Set', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
});
afterAll(async () => { await app?.close(); });

describe('the settings a module declares', () => {
  it('Blueprint and Vault list their sub-features with what each adds, all on by default', async () => {
    const mods = (await api('GET', '/modules')).body.modules as any[];
    const bp = mods.find((m) => m.id === 'blueprint'), vault = mods.find((m) => m.id === 'vault');
    expect(Object.keys(bp.setting_specs)).toEqual(['meetingNotes', 'papers', 'listAnalysis', 'reports']);
    expect(Object.keys(vault.setting_specs)).toEqual(['sync', 'contribute']);
    expect(bp.settings).toEqual({ meetingNotes: true, papers: true, listAnalysis: true, reports: true });
    expect(bp.setting_specs.reports.tools).toEqual(['bp_report']);
  });
  it('a preview says what leaves and changes nothing; a wrong password stores nothing; an unknown setting is refused', async () => {
    const p = (await api('POST', '/modules/blueprint/settings/preview', { settings: { reports: false } })).body.preview;
    expect(p.changes).toEqual([{ key: 'reports', label: 'Status reports', from: true, to: false }]);
    expect(p.tools_off).toEqual(['bp_report']);
    expect(p.routes_off).toEqual(['POST /api/projects/:id/report-request']);
    expect(await names()).toContain('bp_report');
    expect((await set('blueprint', { reports: false }, { password: 'not-the-password' })).status).toBeGreaterThanOrEqual(400);
    expect(await names()).toContain('bp_report');
    expect((await api('POST', '/modules/blueprint/settings/preview', { settings: { nope: true } })).status).toBe(400);
    expect(configured('Blueprint')).toBe(0);
  });
});

describe('Blueprint without status reports: the tool is gone and the other Blueprint tools work', () => {
  it('bp_report leaves the list and answers module_disabled; bp_read and bp_write stay; the change is audited', async () => {
    expect(await names()).toEqual(expect.arrayContaining(['bp_read', 'bp_write', 'bp_proposals', 'bp_report']));
    expect((await set('blueprint', { reports: false })).status).toBe(200);
    const list = await names();
    expect(list).not.toContain('bp_report');
    expect(list).toEqual(expect.arrayContaining(['bp_read', 'bp_write', 'bp_proposals']));
    const call = (await rpc('tools/call', { name: 'bp_report', arguments: { health: 'on_track', bullets: ['x'] } }, worker)).body.result;
    expect(JSON.stringify(call)).toMatch(/module_disabled|off in the Blueprint/);
    expect(configured('Blueprint')).toBe(1);
    expect(app.db.prepare("SELECT details FROM audit_events WHERE action='module.configure' ORDER BY rowid DESC LIMIT 1").get()).toMatchObject({ details: expect.stringContaining('"reports"') });
  });
  it('turning it back on brings the tool back', async () => {
    expect((await set('blueprint', { reports: true })).status).toBe(200);
    expect(await names()).toContain('bp_report');
  });
});

describe('meeting notes, papers and list analysis', () => {
  it('meeting notes off: the Meetings route answers 404 module_disabled and every other Blueprint route works', async () => {
    const created = await api('POST', '/projects', { key: 'ZQK', name: 'Settings project' });
    expect(created.status).toBe(200);
    pid0 = created.body.project.id;
    const pid = pid0;
    expect((await api('GET', `/projects/${pid}/meetings`)).status).toBe(200);
    expect((await set('blueprint', { meetingNotes: false })).status).toBe(200);
    const off = await api('GET', `/projects/${pid}/meetings`);
    expect(off.status).toBe(404);
    expect(off.body).toMatchObject({ error: 'module_disabled', message: expect.stringContaining('Meeting notes') });
    expect((await api('GET', `/projects/${pid}/overview`)).status).toBe(200);
    expect((await api('GET', `/projects/${pid}/browse`)).status).toBe(200);
    expect((await api('GET', '/modules')).body.modules.find((m: any) => m.id === 'blueprint').settings.meetingNotes).toBe(false);
    expect((await api('GET', '/me')).body.modules.find((m: any) => m.id === 'blueprint').features_off).toEqual(['meetingNotes']);
    await set('blueprint', { meetingNotes: true });
    expect((await api('GET', `/projects/${pid}/meetings`)).status).toBe(200);
  });
  it('papers off: a paper or claim item is refused with a plain reason, and other kinds are written', async () => {
    const p = { id: pid0 };
    await set('blueprint', { papers: false });
    const refused = await api('POST', `/projects/${p.id}/ops`, { version: app.blueprint.project(pid0)!.version, ops: [{ op: 'upsert', kind: 'paper', key: 'P1', title: 'A paper', body: 'x' }] });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(refused.body)).toContain('Papers and claims are off');
    const ok = await api('POST', `/projects/${p.id}/ops`, { version: app.blueprint.project(pid0)!.version, ops: [{ op: 'upsert', kind: 'hypothesis', key: 'H1', title: 'A hypothesis', body: 'x' }] });
    expect(JSON.stringify(ok.body)).not.toContain('Papers and claims are off');
    await set('blueprint', { papers: true });
  });
  it('list analysis off: filters by dimension, gaps and count tables are refused, the plain list works', async () => {
    const pid = pid0;
    await set('blueprint', { listAnalysis: false });
    expect((await api('GET', `/projects/${pid}/browse`)).status).toBe(200);
    const r = await api('GET', `/projects/${pid}/browse?gap=owner`);
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ error: 'module_disabled' });
    await set('blueprint', { listAnalysis: true });
  });
});

describe('Vault', () => {
  it('contribute off makes the vault read-only: write tools and write routes go, reads stay', async () => {
    expect(await names()).toEqual(expect.arrayContaining(['file_read', 'file_create', 'file_update']));
    expect((await set('vault', { contribute: false })).status).toBe(200);
    const list = await names();
    expect(list).toEqual(expect.arrayContaining(['file_read', 'file_list']));
    for (const t of ['file_create', 'file_update', 'file_patch', 'file_rename', 'file_delete', 'file_restore']) expect(list).not.toContain(t);
    const w = await api('POST', '/vault/files', { path: 'a.md', content: 'x' });
    expect(w.status).toBe(404);
    expect(w.body).toMatchObject({ error: 'module_disabled', message: expect.stringContaining('Contribute') });
    // Truly read-only: conflict resolution, links and the mirror import are gone too.
    for (const [m, p] of [['POST', '/vault/conflicts/x/resolve'], ['POST', '/vault/links'], ['POST', '/vault/mirror/import'], ['PUT', '/vault/files'], ['DELETE', '/vault/files']] as const) expect([m + ' ' + p, (await api(m, p, {})).status]).toEqual([m + ' ' + p, 404]);
    await set('vault', { contribute: true });
    expect(await names()).toContain('file_create');
  });
  it('sync off hides the Readers nav and answers the sync routes 404; on brings them back', async () => {
    await set('vault', { sync: false });
    const vault = (await api('GET', '/me')).body.modules.find((m: any) => m.id === 'vault');
    expect(vault).toMatchObject({ features_off: ['sync'], hidden_nav: ['vreaders'] });
    expect((await api('GET', '/vault-readers')).status).toBe(404);
    const hub = await fetch(`${base}/vault-sync/v1/files`);
    expect(hub.status).toBe(404);
    await set('vault', { sync: true });
    expect((await api('GET', '/vault-readers')).status).toBe(200);
  });
});

describe('agent instructions are built from what is on (M5)', () => {
  it('the lines of an enabled module and setting are in the text; what is off is named once, with its tools', async () => {
    const on = app.modules.instructionText();
    expect(on).toContain('Coordinators file a status report with bp_report');
    expect(on).not.toContain('Turned off, do not use');
    await set('blueprint', { reports: false });
    const off = app.modules.instructionText();
    expect(off).not.toContain('Coordinators file a status report');
    expect(off).toContain('Turned off, do not use:');
    expect(off).toContain('bp_report');
    await set('blueprint', { reports: true });
  });
  it('a module that is off is named with its tools, and its own lines go', async () => {
    await api('POST', '/modules/feedback', { on: false, password: ADMIN_PASSWORD });
    const t = app.modules.instructionText();
    expect(t).toMatch(/Feedback \(tools feedback_/);
    await api('POST', '/modules/feedback', { on: true, password: ADMIN_PASSWORD });
    expect(app.modules.instructionText()).not.toContain('Feedback (tools');
  });
  it('the playbook an agent gets carries the same lines, after the stored text', async () => {
    const plain = app.teams.playbook(teamId, 'coordinator');
    expect(plain).toContain('Coordinators file a status report with bp_report');
    await set('blueprint', { reports: false });
    const off = app.teams.playbook(teamId, 'coordinator');
    expect(off).not.toContain('Coordinators file a status report');
    expect(off).toContain('Turned off, do not use');
    expect(off.startsWith(plain.split('\n\n')[0]!)).toBe(true);
    await set('blueprint', { reports: true });
  });
});

describe('follow-ups: saved views, roles and team-level off', () => {
  it('list analysis off: a saved view cannot keep a dimension filter, a gap or a count table; a plain view is saved', async () => {
    await set('blueprint', { listAnalysis: false });
    const v = (extra: object) => ({ views: [{ project_id: pid0, section: 2, name: 'v', ...extra }] });
    const bad = await api('PUT', '/blueprint/views', v({ gap: 'no_ac' }));
    expect(bad.status).toBe(404);
    expect(bad.body).toMatchObject({ error: 'module_disabled' });
    expect((await api('PUT', '/blueprint/views', v({ q: 'text' }))).status).toBe(200);
    await set('blueprint', { listAnalysis: true });
  });
  it('a line for some roles reaches only those roles', () => {
    expect(app.modules.instructionText({ role: 'coordinator' })).toContain('Coordinators file a status report');
    expect(app.modules.instructionText({ role: 'worker' })).not.toContain('Coordinators file a status report');
    expect(app.modules.instructionText({ role: 'worker' })).toContain('Write vault files only with');
    expect(app.modules.instructionText({ role: 'reviewer' })).not.toContain('Write vault files only with');
    expect(app.teams.playbook(teamId, 'coordinator', agentId)).toContain('Coordinators file a status report');
  });
  it('a module a team has turned off is named as off for that agent, and its lines go', async () => {
    expect((await api('PUT', `/teams/${teamId}/modules/feedback`, { mode: 'off' })).status).toBe(200);
    const mine = app.modules.instructionText({ role: 'coordinator', agentId });
    expect(mine).toMatch(/Feedback \(tools feedback_[^)]*\), off for your team/);
    expect(app.modules.instructionText({ role: 'coordinator' })).not.toContain('off for your team');
    await api('PUT', `/teams/${teamId}/modules/feedback`, { mode: 'inherit' });
    expect(app.modules.instructionText({ role: 'coordinator', agentId })).not.toContain('off for your team');
  });
});
