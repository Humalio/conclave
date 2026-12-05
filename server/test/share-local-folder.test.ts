/**
 * share_upload with local_folder through the PC's connector (docs/transfers.md): the connector's real transfer loop reads
 * the calling agent's own folder, the hub stages it and publishes the next version of the share when the channel finishes,
 * and the uploader sees the channel's state with channel_status without any channel grant, as a task-file upload does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { uploadReason } from '../src/shares/taskAttachments.js';
import { intakeOpen } from './intake.js';
import { testConfig } from './hub.js';
import { runLoop } from '../../deploy/client/connector/transfers.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, root: string, connHome: string;
const clients: Client[] = [];
const loop = new AbortController();
/** Each agent's folder on the PC, as the connector registered it. */
const folders = new Map<string, string>();

/** A PC whose connector checked in (or not), with its app key. */
function pc(name: string, connector: boolean) {
  const m = app.keys.createMachine(name, null, sys);
  if (connector) app.db.prepare("INSERT INTO connector_reports(machine_id, platform, agents, first_check_in_at, last_check_in_at) VALUES (?, ?, '[]', ?, ?)")
    .run(m.id, `${process.platform}-${process.arch}`, Date.now(), Date.now());
  return { id: m.id, key: app.keys.createAppKey({ machineId: m.id, appName: 'conclave-connector', maxLiveSessions: 50 }, sys).secret };
}
let home: { id: string; key: string };

async function agent(label: string, via = home) {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${via.key}` } } }));
  const login = await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } });
  const token = login.structuredContent!.session_token;
  const folder = join(root, label);
  mkdirSync(folder, { recursive: true });
  folders.set(label, folder);
  return {
    id: a.id, label, folder,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: { session_token: token, ...args } });
      return { error: !!result.isError, data: result.structuredContent as Record<string, any>, text: (result.content as { text?: string }[]).map((c) => c.text ?? '').join(' ') };
    },
  };
}
type Agent = Awaited<ReturnType<typeof agent>>;

async function team(name: string, via = home) {
  const [coord, worker, reviewer] = await Promise.all(['coord', 'worker', 'reviewer'].map((l) => agent(`${name}-${l}`, via)));
  const t = app.teams.create({ name, goal: 'Local files', grant_messaging: true, members: [
    { agent_id: coord!.id, role: 'coordinator' }, { agent_id: worker!.id, role: 'worker' }, { agent_id: reviewer!.id, role: 'reviewer' },
  ] }, sys);
  app.teams.start(t.id, sys);
  return { t, coord: coord!, worker: worker!, reviewer: reviewer! };
}
type Team = Awaited<ReturnType<typeof team>>;
async function started(f: Team) {
  const c = await f.coord.call('task_create', { team_id: f.t.id, title: 'Show the screen', reviewer: f.reviewer.id });
  expect(c.error, c.text).toBe(false);
  const id = c.data.task.id as string;
  expect((await f.coord.call('task_assign', { task_id: id, agent_id: f.worker.id })).error).toBe(false);
  expect((await f.worker.call('task_start', { task_id: id })).error).toBe(false);
  return id;
}
/** A PNG of about `kb` KB: the signature, then noise. */
function png(path: string, kb: number) {
  writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(kb * 1024 - 8)]));
  return path;
}
const channel = (id: string) => app.db.prepare('SELECT status, failure_reason, result FROM data_channels WHERE id=?').get(id) as { status: string; failure_reason: string | null; result: string | null };
async function settled(id: string) {
  for (let i = 0; i < 300; i++) {
    const c = channel(id);
    if (!['offered', 'open'].includes(c.status)) return { ...c, result: c.result ? JSON.parse(c.result) as Record<string, any> : null };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`channel ${id} did not end`);
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-sharelocal-'));
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ah-sharelocal-pc-')));
  connHome = join(root, 'connector-home');
  mkdirSync(connHome);
  const vaultDir = join(dir, 'vault'); mkdirSync(vaultDir);
  app = await buildApp(testConfig(dir, { dbFile: join(dir, 'data', 'test.db'), vaultDir, pepper: 'test', publicUrl: 'http://fixture.test', adminPassword: 'fixture password' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  home = pc('share-pc', true);
  // The connector's service on that PC: its transfer loop, with the agents' registered folders and its own folder.
  void runLoop({ hub: base, key: home.key, signal: loop.signal, log: () => {}, agentFolders: (who: { agent: string }) => (folders.has(who.agent) ? [folders.get(who.agent)!] : []), refusedDirs: [connHome] });
});
afterAll(async () => { loop.abort(); await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('share_upload with local_folder through the connector', () => {
  it('publishes the version when the channel finishes, and the uploader sees the channel with channel_status', async () => {
    const f = await team('Folder');
    const made = await f.worker.call('share_create', { name: 'From disk', with: [f.reviewer.id] });
    expect(made.error, made.text).toBe(false);
    const sid = made.data.share_id as string;
    const dir = join(f.worker.folder, 'out');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'sub', 'b.bin'), Buffer.from([0, 255, 1, 2]));
    const up = await f.worker.call('share_upload', { share_id: sid, local_folder: dir, note: 'v1 from disk' });
    expect(up.error, up.text).toBe(false);
    const chn = up.data.channel_id as string;
    // The uploader asks how it is going; it holds no channel grant, and no other agent may see the channel.
    const early = await f.worker.call('channel_status', { channel_id: chn });
    expect(early.error, early.text).toBe(false);
    const done = await settled(chn);
    expect(done.status, JSON.stringify(done)).toBe('done');
    const st = await f.worker.call('channel_status', { channel_id: chn });
    expect(st.error, st.text).toBe(false);
    expect(st.data).toMatchObject({ channel_id: chn, status: 'done' });
    const other = await f.reviewer.call('channel_status', { channel_id: chn });
    expect(other.error).toBe(true);
    expect(other.text).toContain('tool:channel_status');
    // The version is published, not left a draft.
    const info = await f.reviewer.call('share_info', { share_id: sid });
    expect(info.error, info.text).toBe(false);
    expect(info.data).toMatchObject({ version: 1, note: 'v1 from disk' });
    expect(info.data.files.map((x: any) => x.path)).toEqual(['a.txt', 'sub/b.bin']);
    expect(app.shares.versions(sid, true).map((v) => [v.version, v.status])).toEqual([[1, 'published']]);
  });
  it('from_version keeps that version\'s files in the new one, from local_folder and from local_paths', async () => {
    const f = await team('Builds');
    const sid = (await f.worker.call('share_create', { name: 'Builds', with: [f.reviewer.id] })).data.share_id as string;
    const publish = async (args: Record<string, unknown>) => {
      const up = await f.worker.call('share_upload', { share_id: sid, ...args });
      expect(up.error, up.text).toBe(false);
      const done = await settled(up.data.channel_id);
      expect(done.status, JSON.stringify(done)).toBe('done');
    };
    const folder = (name: string, files: Record<string, string>) => {
      const dir = join(f.worker.folder, name);
      mkdirSync(dir, { recursive: true });
      for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
      return dir;
    };
    const content = async (v: number) => Object.fromEntries(await Promise.all(app.shares.manifestOf(app.shares.version(sid, v)!).map(async (e) => [e.path, (await app.shares.fileBytes(e)).toString()])));
    await publish({ local_folder: folder('one', { 'a.txt': 'a1', 'b.txt': 'b1' }) });
    await publish({ local_folder: folder('two', { 'a.txt': 'a2', 'c.txt': 'c2' }), from_version: 1 });
    expect(await content(2)).toEqual({ 'a.txt': 'a2', 'b.txt': 'b1', 'c.txt': 'c2' });
    // Version 3 is version 2's files plus the new one, named by path.
    await publish({ local_paths: [join(folder('three', { 'd.txt': 'd3' }), 'd.txt')], from_version: 2 });
    expect(await content(3)).toEqual({ 'a.txt': 'a2', 'b.txt': 'b1', 'c.txt': 'c2', 'd.txt': 'd3' });
    // Without it an upload from the PC is a version of its own.
    await publish({ local_folder: folder('four', { 'e.txt': 'e4' }) });
    expect(await content(4)).toEqual({ 'e.txt': 'e4' });
    // A version that does not exist is refused before anything moves.
    const before = app.db.prepare('SELECT COUNT(*) n FROM data_channels').get();
    const bad = await f.worker.call('share_upload', { share_id: sid, local_folder: folder('five', { 'f.txt': 'f' }), from_version: 9 });
    expect(bad.error).toBe(true);
    expect(bad.text).toContain('from_version does not exist');
    expect(app.db.prepare('SELECT COUNT(*) n FROM data_channels').get()).toEqual(before);
  });
  it('the author reads the upload state in share_info: uploading or published, or failed with the reason, with no channel grant', async () => {
    const f = await team('State');
    const sid = (await f.worker.call('share_create', { name: 'State', with: [f.reviewer.id] })).data.share_id as string;
    // A folder outside the agent's own folder: the connector refuses it and reports why; no version is ever published.
    const outside = join(root, 'elsewhere');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'x.txt'), 'x');
    const bad = await f.worker.call('share_upload', { share_id: sid, local_folder: outside });
    expect(bad.error, bad.text).toBe(false);
    expect((await settled(bad.data.channel_id)).status).toBe('failed');
    const failed = await f.worker.call('share_info', { share_id: sid });
    expect(failed.error, failed.text).toBe(false);
    expect(failed.data.version).toBeNull();
    expect(failed.data.uploads[0]).toMatchObject({ channel_id: bad.data.channel_id, state: 'failed' });
    expect(failed.data.uploads[0].failure_reason).toBeTruthy();
    expect(failed.text).toContain('failed');
    // A good upload shows as published, and only its author sees the uploads.
    const dir = join(f.worker.folder, 'out');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    const ok = await f.worker.call('share_upload', { share_id: sid, local_folder: dir });
    expect((await settled(ok.data.channel_id)).status).toBe('done');
    const info = await f.worker.call('share_info', { share_id: sid });
    expect(info.data.version).toBe(1);
    expect(info.data.uploads.map((u: any) => [u.channel_id, u.state])).toEqual([[ok.data.channel_id, 'published'], [bad.data.channel_id, 'failed']]);
    const theirs = await f.reviewer.call('share_info', { share_id: sid });
    expect(theirs.data.uploads).toBeUndefined();
  });
  it('a PC with only setup-proposed folders leaves the check to the connector: an upload from the agent\'s own folder is offered', async () => {
    const other = pc('setup-only-pc', true);
    const f = await team('Setup only', other);
    // Bridge setup proposed a folder that is not this agent's; no row names the agent.
    app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at) VALUES (?,?,'approved',?)").run(other.id, join(root, 'setup-folder'), Date.now());
    const sid = (await f.worker.call('share_create', { name: 'Setup only', with: [f.reviewer.id] })).data.share_id as string;
    const dir = join(f.worker.folder, 'out');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    const ok = await f.worker.call('share_upload', { share_id: sid, local_folder: dir });
    expect(ok.error, ok.text).toBe(false);
  });
  it('once the connector reported the agent\'s own folder, a path outside it is refused at once, before any channel opens', async () => {
    const other = pc('reported-pc', true);
    const f = await team('Reported', other);
    const row = app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at,agent_id) VALUES (?,?,'proposed',?,?)");
    row.run(other.id, f.worker.folder, Date.now(), f.worker.id);
    row.run(other.id, f.reviewer.folder, Date.now(), f.reviewer.id);
    const sid = (await f.worker.call('share_create', { name: 'Reported', with: [f.reviewer.id] })).data.share_id as string;
    const outside = join(root, 'elsewhere-reported');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'x.txt'), 'x');
    mkdirSync(join(f.reviewer.folder, 'theirs'), { recursive: true });
    writeFileSync(join(f.reviewer.folder, 'theirs', 'y.txt'), 'y');
    const before = app.db.prepare('SELECT COUNT(*) n FROM data_channels').get();
    // Outside every folder, and inside another agent's folder of the same PC.
    for (const p of [outside, join(f.reviewer.folder, 'theirs')]) {
      const bad = await f.worker.call('share_upload', { share_id: sid, local_folder: p });
      expect(bad.error).toBe(true);
      expect(bad.text).toContain('outside your agent folder on this PC');
    }
    expect(app.db.prepare('SELECT COUNT(*) n FROM data_channels').get()).toEqual(before);
    // Inside the reported folder the upload is offered as before, and the answer says where to follow it.
    const dir = join(f.worker.folder, 'out');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    const ok = await f.worker.call('share_upload', { share_id: sid, local_folder: dir });
    expect(ok.error, ok.text).toBe(false);
    expect(ok.text).toContain('share_info');
  });
});
