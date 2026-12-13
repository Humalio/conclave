/**
 * Folders every coordinator reads (docs/authorization.md): every team's coordinator lists, reads, searches and downloads
 * the shared folders the operator names (90 Templates by default), as team rules, with no access request; workers get
 * nothing, nothing is written, deny rules still win, and a task naming such a note gives its assignee nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { COORDINATOR_FOLDER_NOTE } from '../src/teams/teams.js';
import { testConfig, adminLogin } from './hub.js';
import { intakeOpen } from './intake.js';

const sys = { kind: 'system' as const, id: null };
const BIN = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10, 0x80]); // a .pptx starts like a zip: not text
let app: App, base: string, appKey: string, op: { cookie: string; csrf: string };
const clients: Client[] = [];

async function agent(label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const login = await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } });
  const token = login.structuredContent!.session_token;
  return {
    id: a.id, policy: key.credential.policy_id as string,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: { session_token: token, ...args } });
      return { error: !!r.isError, data: r.structuredContent as Record<string, any>, text: (r.content as { text?: string }[]).map((c) => c.text ?? '').join(' ') };
    },
  };
}
type Agent = Awaited<ReturnType<typeof agent>>;
let n = 0;
async function team() {
  const [coord, worker, reviewer] = await Promise.all(['coordinator', 'worker', 'reviewer'].map((r) => agent(`T${++n} ${r}`)));
  const t = app.teams.create({ name: `Team ${n}`, goal: 'Templates', grant_messaging: true, members: [
    { agent_id: coord!.id, role: 'coordinator' }, { agent_id: worker!.id, role: 'worker' }, { agent_id: reviewer!.id, role: 'reviewer' },
  ] }, sys);
  app.teams.start(t.id, sys);
  return { t, coord: coord!, worker: worker!, reviewer: reviewer! };
}
const grant = (a: Agent, ...rules: { effect: 'allow' | 'deny'; actions: string[]; resource: string }[]) => app.keys.setRules(a.policy, [...app.keys.rules(a.policy), ...rules] as never, 'test', sys);
const reads = async (a: Agent, path: string) => !(await a.call('file_read', { path })).error;
const folderRules = (a: Agent) => app.keys.rules(a.policy).filter((r) => (r as { note?: string | null }).note?.endsWith(COORDINATOR_FOLDER_NOTE));
const put = async (folders: string[]) => {
  const r = await fetch(`${base}/api/settings/coordinator-folders`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie: op.cookie, 'x-csrf-token': op.csrf }, body: JSON.stringify({ folders }) });
  return { status: r.status, body: (await r.json()) as any };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-coordfolders-'));
  const vaultDir = join(dir, 'vault');
  for (const d of ['90 Templates/Private', 'Shared/Forms', 'Private']) mkdirSync(join(vaultDir, d), { recursive: true });
  writeFileSync(join(vaultDir, '90 Templates', 'Slides.md'), '# How to use the slide template');
  writeFileSync(join(vaultDir, '90 Templates', 'Template PPT.pptx'), BIN);
  writeFileSync(join(vaultDir, '90 Templates', 'Private', 'kept.md'), '# Kept');
  writeFileSync(join(vaultDir, 'Shared', 'Forms', 'leave.md'), '# Leave form');
  writeFileSync(join(vaultDir, 'Private', 'secret.md'), '# Secret');
  app = await buildApp(testConfig(dir, { vaultDir }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 100 }, sys).secret;
  op = await adminLogin(base);
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('folders every coordinator reads', () => {
  it('a coordinator with no file rules of its own lists, reads, searches and downloads 90 Templates', async () => {
    const f = await team();
    expect(app.keys.rules(f.coord.policy).some((r) => r.resource.startsWith('path:') && !(r as { team_id?: string | null }).team_id)).toBe(false);
    const top = await f.coord.call('file_list', { path: '/vault' });
    expect(top.error, top.text).toBe(false);
    expect(JSON.stringify(top.data)).toContain('90 Templates');
    expect(JSON.stringify(top.data)).not.toContain('Shared');
    const inside = await f.coord.call('file_list', { path: '/vault/90 Templates' });
    expect(inside.error, inside.text).toBe(false);
    expect(JSON.stringify(inside.data)).toContain('Template PPT.pptx');
    expect(await reads(f.coord, '/vault/90 Templates/Slides.md')).toBe(true);
    const dl = await f.coord.call('file_download', { path: '/vault/90 Templates/Template PPT.pptx' });
    expect(dl.error, dl.text).toBe(false);
    const got = await f.coord.call('channel_receive', { channel_id: dl.data.channel_id });
    expect(got.error, got.text).toBe(false);
    expect(Buffer.from(got.data.chunks[0].data, 'base64')).toEqual(BIN);
    expect(got.data).toMatchObject({ final: true, verified: true });
    // No access request was needed or made.
    expect((app.db.prepare('SELECT COUNT(*) c FROM access_requests WHERE agent_id=?').get(f.coord.id) as { c: number }).c).toBe(0);
  });

  it('read only: no write in the folder, and the rest of the vault stays closed', async () => {
    const f = await team();
    const w = await f.coord.call('file_create', { path: '/vault/90 Templates/new.md', content: 'x' });
    expect(w.error).toBe(true);
    expect(await reads(f.coord, '/vault/Private/secret.md')).toBe(false);
    expect(await reads(f.coord, '/vault/Shared/Forms/leave.md')).toBe(false);
  });

  it('a deny rule on a folder inside still wins', async () => {
    const f = await team();
    grant(f.coord, { effect: 'deny', actions: ['fs.*'], resource: 'path:/vault/90 Templates/Private/**' });
    expect(await reads(f.coord, '/vault/90 Templates/Private/kept.md')).toBe(false);
    expect(await reads(f.coord, '/vault/90 Templates/Slides.md')).toBe(true);
  });

  it('workers and reviewers get nothing, even with the file tools', async () => {
    const f = await team();
    expect(folderRules(f.worker)).toEqual([]);
    expect(folderRules(f.reviewer)).toEqual([]);
    for (const a of [f.worker, f.reviewer]) {
      grant(a, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' });
      expect(await reads(a, '/vault/90 Templates/Slides.md')).toBe(false);
    }
  });

  it('a task cannot name a template note, so its assignee and reviewer get no read of it', async () => {
    const f = await team();
    grant(f.worker, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' });
    const c = await f.coord.call('task_create', { team_id: f.t.id, title: 'Use the template', reviewer: f.reviewer.id });
    expect(c.error, c.text).toBe(false);
    const id = c.data.task.id as string;
    expect((await f.coord.call('task_assign', { task_id: id, agent_id: f.worker.id })).error).toBe(false);
    const u = await f.coord.call('task_update', { task_id: id, version: app.teams.task(id)!.version, notes: ['/vault/90 Templates/Slides.md'] });
    // The coordinator reads it, but it is not one of the team's own folders.
    expect(u.error).toBe(true);
    expect(u.text).toContain('outside the paths this team is given');
    expect(app.teams.noteReader(f.worker.id, '/vault/90 Templates/Slides.md', app.keys.rules(f.worker.policy) as never, [] as never)).toBeNull();
    expect(app.teams.teamPathAllows(f.t.id, '/vault/90 Templates/Slides.md')).toBe(false);
    expect(await reads(f.worker, '/vault/90 Templates/Slides.md')).toBe(false);
  });

  it('a key save of the coordinator keeps them; a start puts back what is missing', async () => {
    const f = await team();
    const had = folderRules(f.coord).length;
    expect(had).toBeGreaterThan(0);
    app.keys.setRules(f.coord.policy, app.keys.rules(f.coord.policy).filter((r) => !(r as { team_id?: string | null }).team_id) as never, 'test', sys);
    expect(folderRules(f.coord).length).toBe(had);
    app.db.prepare('DELETE FROM permission_rules WHERE team_id=? AND note LIKE ?').run(f.t.id, `%${COORDINATOR_FOLDER_NOTE}`);
    expect(folderRules(f.coord)).toEqual([]);
    expect(app.teams.refreshGrants()).toBeGreaterThan(0);
    expect(folderRules(f.coord).length).toBe(had);
    expect(await reads(f.coord, '/vault/90 Templates/Slides.md')).toBe(true);
  });

  it('the operator changes the list in Settings, and every live team follows at once', async () => {
    const f = await team();
    const g = await fetch(`${base}/api/settings/coordinator-folders`, { headers: { cookie: op.cookie } });
    expect(await g.json()).toEqual({ folders: ['90 Templates'], defaults: ['90 Templates'], vault_alias: 'vault' });
    const r = await put(['/vault/Shared/Forms/', 'Shared\\Forms', '90 Templates']);
    expect(r.status).toBe(200);
    expect(r.body.folders).toEqual(['Shared/Forms', '90 Templates']);
    expect(r.body.teams).toBeGreaterThan(0);
    expect(await reads(f.coord, '/vault/Shared/Forms/leave.md')).toBe(true);
    const audit = app.db.prepare("SELECT details FROM audit_events WHERE action='settings.coordinator_folders' ORDER BY id DESC").get() as { details: string };
    expect(JSON.parse(audit.details)).toMatchObject({ before: ['90 Templates'], after: ['Shared/Forms', '90 Templates'] });
    // An empty list takes them away again.
    expect((await put([])).body.folders).toEqual([]);
    expect(folderRules(f.coord)).toEqual([]);
    expect(await reads(f.coord, '/vault/90 Templates/Slides.md')).toBe(false);
    // The whole vault, the reserved folder and odd paths are refused.
    for (const bad of [['/vault'], ['99 Conclave'], ['99 Conclave/Teams'], ['a/../Private'], ['Notes/*']]) expect((await put(bad)).status, bad[0]).toBe(400);
    expect((await put(['90 Templates'])).status).toBe(200);
    expect(await reads(f.coord, '/vault/90 Templates/Slides.md')).toBe(true);
  });

  it('only the operator sets it', async () => {
    const r = await fetch(`${base}/api/settings/coordinator-folders`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie: op.cookie }, body: JSON.stringify({ folders: [] }) });
    expect(r.status).toBe(403); // no CSRF token
    expect((await fetch(`${base}/api/settings/coordinator-folders`)).status).toBe(401);
  });
});
