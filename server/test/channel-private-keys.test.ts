/**
 * Data sent over a channel is checked for private keys of other systems as every other input is (docs/transfers.md,
 * "Secrets in transferred data"): an SSH, PEM or PuTTY private key fails the transfer with a plain sentence and suspends
 * nobody; text that only names the headers passes. Inline chunks, and the files one PC sends to an agent, the vault or a
 * share through real bridges. The keys here are made for the test and used nowhere else.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { Channels } from '../src/channels/channels.js';
import { LeakGuard } from '../src/guard/leakGuard.js';
import { sha256Hex } from '../src/util/crypto.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const BRIDGE = join(process.cwd(), '..', 'bridge', 'agent-hub-bridge.mjs');
const SENTENCE = 'What you sent contains a private key. The channel failed; your key stays active. Remove the private key and try again.';

const lines = (b64: string, w = 70) => b64.match(new RegExp(`.{1,${w}}`, 'g'))!.join('\n');
const block = (label: string, body: string) => `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
const OPENSSH = block('OPENSSH PRIVATE KEY', lines(Buffer.concat([Buffer.from('openssh-key-v1\0'), randomBytes(380)]).toString('base64')));
const PEM = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUTTY = [
  'PuTTY-User-Key-File-3: ssh-rsa', 'Encryption: none', 'Comment: test-only',
  'Public-Lines: 12', ...lines(randomBytes(560).toString('base64'), 64).split('\n'),
  'Private-Lines: 1', randomBytes(36).toString('base64'), `Private-MAC: ${randomBytes(32).toString('hex')}`,
].join('\n');
const PROSE = [
  'How to spot a key. An OpenSSH key file starts with -----BEGIN OPENSSH PRIVATE KEY----- and an old one with',
  '`-----BEGIN RSA PRIVATE KEY-----`. A PuTTY file has PuTTY-User-Key-File-3: and Private-Lines: 1.',
  '-----BEGIN PRIVATE KEY-----', '...', '-----END PRIVATE KEY-----',
  block('CERTIFICATE', lines(randomBytes(300).toString('base64'), 64)),
].join('\n');
const notes = (bytes: number) => 'a line of ordinary notes about the build\n'.repeat(Math.ceil(bytes / 41)).slice(0, bytes);

type Call = (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[] }>;
const RULES = [
  { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' },
  { effect: 'allow' as const, actions: ['message.send', 'message.receive'], resource: 'agent:*' },
  { effect: 'allow' as const, actions: ['channel.use'], resource: 'channel:*' },
  { effect: 'allow' as const, actions: ['channel.open', 'channel.accept'], resource: 'agent:*' },
  { effect: 'allow' as const, actions: ['share.create', 'share.upload', 'share.read'], resource: 'share:*' },
  { effect: 'allow' as const, actions: ['fs.list', 'fs.read', 'fs.create', 'fs.update'], resource: 'path:/vault/**' },
];

interface Pc { appKey: string; home: string; dir: string; proc?: ChildProcess; log: string[] }
let app: App, base = '', cookie = '', csrf = '', root = '', vaultDir = '';
let PC1: Pc, PC2: Pc;
const clients: Client[] = [];

async function makePc(name: string): Promise<Pc> {
  const r = await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name }) });
  const id = ((await r.json()) as { pc: { id: string } }).pc.id;
  const appKey = app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
  const dir = join(root, name), home = join(root, `${name}-home`);
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  app.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at,decided_at) VALUES (?,?,'approved',?,?)").run(id, dir, now, now);
  const letters = 'abcdefghijklmnopqrstuvwxyz234567';
  const code = Array.from(randomBytes(12), (b) => letters[b % 32]).join('');
  app.db.prepare('INSERT INTO setup_keys(id,machine_id,key_id,verifier,created_at,expires_at,pairing_hash,pairing_expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(`stp_${name}`, id, `kid${name}`, 'x', now, now + 3600_000, sha256Hex(code), now + 900_000);
  await promisify(execFile)(process.execPath, [BRIDGE, 'pair', base, code.toUpperCase()], { env: { ...process.env, AGENT_HUB_HOME: home } });
  return { appKey, home, dir, log: [] };
}
function startBridge(pc: Pc) {
  const p = spawn(process.execPath, [BRIDGE, 'run'], { env: { ...process.env, AGENT_HUB_HOME: pc.home, AGENT_HUB_THROTTLE_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout!.on('data', (d) => pc.log.push(String(d)));
  p.stderr!.on('data', (d) => pc.log.push(String(d)));
  pc.proc = p;
}
async function stopBridge(pc: Pc) {
  const p = pc?.proc;
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  p.kill('SIGKILL');
  await new Promise((r) => p.once('exit', r));
}
async function agent(pc: Pc, label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, RULES, 'test', sys);
  const c = new Client({ name: label, version: '1' });
  clients.push(c);
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pc.appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret } })) as any).structuredContent.session_token as string;
  const call: Call = async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
  return { id: a.id, cred: k.credential.id, call };
}
type Agent = Awaited<ReturnType<typeof agent>>;

const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const row = (id: string) => app.channels.get(id)!;
const result = (id: string) => JSON.parse(row(id).result ?? 'null') as { message?: string } | null;
async function finished(id: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!['done', 'failed', 'closed', 'expired'].includes(row(id).status)) {
    if (Date.now() > end) throw new Error(`channel still ${row(id).status}\nPC1 log: ${PC1.log.join('').slice(-1500)}\nPC2 log: ${PC2.log.join('').slice(-1500)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
  return row(id);
}
/** Opens an inline channel for the text. */
async function inline(S: Agent, to: string, text: string) {
  const data = Buffer.from(text);
  const o = await S.call('channel_open', { to, purpose: 'notes', size: data.length, sha256: sha(data) });
  expect(o.isError, JSON.stringify(o.structuredContent)).toBeFalsy();
  const cid = o.structuredContent.channel_id as string;
  return { cid, data };
}
/** Sends the data in the pieces the cuts make, up to the first refusal, and answers the last reply. */
async function send(S: Agent, cid: string, data: Buffer, cuts: number[]) {
  const at = [0, ...cuts, data.length];
  let last: Awaited<ReturnType<Call>> | null = null;
  for (let i = 0; i + 1 < at.length; i++) {
    last = await S.call('channel_send', { channel_id: cid, seq: i, data: data.subarray(at[i], at[i + 1]).toString('base64'), final: i + 2 === at.length });
    if (last.isError) break;
  }
  return last!;
}
/** The sender's key still works, and the alert is a warning. */
async function notSuspended(S: Agent, cid: string) {
  expect((await S.call('channel_status', { channel_id: cid })).structuredContent).toMatchObject({ status: 'failed', failure_reason: 'leak_guard', result: { message: SENTENCE } });
  expect(app.keys.effectiveStatus(app.keys.credential(S.cred)!)).toBe('active');
  // One alert for the key, however many of its transfers were refused (the audit folds repeats).
  const alerts = app.db.prepare('SELECT severity, type FROM security_alerts WHERE subject=?').all(S.cred);
  expect(alerts).toEqual([{ severity: 'warning', type: 'key_like_payload' }]);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'ah-chkeys-'));
  vaultDir = join(root, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  app = await buildApp(testConfig(root, { vaultDir, maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  PC1 = await makePc('pc1');
  PC2 = await makePc('pc2');
}, 60_000);
afterAll(async () => { await stopBridge(PC1); await stopBridge(PC2); for (const c of clients) await c.close().catch(() => {}); await app.close(); });

describe('a private key over an inline channel', () => {
  for (const [name, key] of [['OpenSSH', OPENSSH], ['PEM', PEM], ['PuTTY', PUTTY]] as const) {
    it(`${name}: refused with a plain sentence, and nobody is suspended`, async () => {
      const S = await agent(PC1, `in-${name}-s`), R = await agent(PC2, `in-${name}-r`);
      const { cid, data } = await inline(S, `agent:${R.id}`, `use this:\n${key}\n`);
      await R.call('channel_accept', { channel_id: cid });
      const sent = await send(S, cid, data, [30]); // cut, so that no one call holds the key
      expect(sent.isError).toBe(true);
      expect(sent.structuredContent).toMatchObject({ error: 'contains_key' });
      expect(JSON.stringify(sent.structuredContent)).toContain(SENTENCE);
      await notSuspended(S, cid);
      // the receiver got nothing, and is told the transfer failed
      const got = (await R.call('channel_receive', { channel_id: cid })).structuredContent;
      expect(got.status).toBe('failed');
      expect(got.chunks ?? []).toEqual([]);
    });
  }

  it('a chunk that holds a whole key is refused as the call itself is, and nothing is passed on', async () => {
    const S = await agent(PC1, 'whole-s'), R = await agent(PC2, 'whole-r');
    const { cid, data } = await inline(S, `agent:${R.id}`, `use this:\n${OPENSSH}\n`);
    await R.call('channel_accept', { channel_id: cid });
    const sent = await send(S, cid, data, []);
    expect(sent.structuredContent).toMatchObject({ error: 'contains_key' });
    expect(JSON.stringify(sent.structuredContent)).toContain('What you sent contains a private key. The call was rejected; your key stays active.');
    expect((await R.call('channel_receive', { channel_id: cid })).structuredContent.chunks).toEqual([]);
    expect(app.keys.effectiveStatus(app.keys.credential(S.cred)!)).toBe('active');
  });

  it('is found when a chunk cuts it: in the header, and between a PuTTY file\'s header and its private part', async () => {
    const S = await agent(PC1, 'cut-s'), R = await agent(PC2, 'cut-r');
    const head = notes(600);
    for (const [key, cut] of [[OPENSSH, 14], [OPENSSH, 45], [PEM, 30], [PUTTY, 40], [PUTTY, PUTTY.indexOf('Private-Lines') + 5], [PUTTY, PUTTY.indexOf('Private-Lines') + 30]] as const) {
      const { cid, data } = await inline(S, `agent:${R.id}`, `${head}${key}\n`);
      await R.call('channel_accept', { channel_id: cid });
      const sent = await send(S, cid, data, [head.length + cut]);
      expect(sent.structuredContent, `cut at ${cut}`).toMatchObject({ error: 'contains_key' });
      await notSuspended(S, cid);
    }
  });

  it('is refused for a vault file too, which is not written', async () => {
    const S = await agent(PC1, 'vault-s');
    const { cid, data } = await inline(S, 'vault:/vault/Inbox/key.md', `# box\n${OPENSSH}`);
    expect((await send(S, cid, data, [20])).structuredContent).toMatchObject({ error: 'contains_key' });
    await notSuspended(S, cid);
    expect(existsSync(join(vaultDir, 'Inbox', 'key.md'))).toBe(false);
  });

  it('text that only names the headers, a truncated example and a certificate go through', async () => {
    const S = await agent(PC1, 'prose-s');
    const text = `${PROSE}\n${notes(150_000)}${PROSE}`;
    const { cid, data } = await inline(S, 'vault:/vault/Inbox/prose.md', text);
    const sent = await send(S, cid, data, [20, 60_000, 120_000]);
    expect(sent.structuredContent).toMatchObject({ final: true, status: 'done' });
    expect(readFileSync(join(vaultDir, 'Inbox', 'prose.md'), 'utf8')).toBe(text);
  });

  it('a large transfer full of headers is still checked quickly', async () => {
    const S = await agent(PC1, 'big-s');
    const text = '-----BEGIN OPENSSH PRIVATE KEY-----\nPuTTY-User-Key-File-3: Private-Lines: 1\n'.repeat(13_000).slice(0, 960_000);
    const { cid, data } = await inline(S, 'vault:/vault/Inbox/headers.md', text);
    const cuts = Array.from({ length: Math.floor((data.length - 1) / 60_000) }, (_, i) => (i + 1) * 60_000);
    const began = Date.now();
    expect((await send(S, cid, data, cuts)).structuredContent).toMatchObject({ status: 'done' });
    expect(Date.now() - began).toBeLessThan(15_000);
  }, 30_000);

  it('a private key is reported even beside a key shape the hub never issued, which a channel lets through', () => {
    const g = new LeakGuard({ isIssued: () => false });
    const shape = app.keys.createSessionKey({ agentId: app.keys.createAgent('shape', null, sys).id, label: 'shape' }, sys).secret;
    expect(g.scanString(shape, 'channel')).toMatchObject({ issued: false });
    expect(g.scanString(shape, 'channel')!.kind).not.toBe('private_key');
    expect(g.scanString(`${shape}\n${OPENSSH}`, 'channel')).toMatchObject({ kind: 'private_key', issued: false });
  });
});

describe('the files of a framed stream', () => {
  const frame = (p: string, body: Buffer) => {
    const h = Buffer.from(JSON.stringify({ p, s: body.length }));
    const n = Buffer.alloc(4); n.writeUInt32BE(h.length);
    return Buffer.concat([n, h, body]);
  };
  /** Feeds the stream to the hub's frame reader in pieces of the given size; true when it stops it. */
  const stops = (stream: Buffer, piece: number) => {
    const g = new LeakGuard({ isIssued: () => false });
    const reader = Object.assign(Object.create(Channels.prototype), { leak: (_c: unknown, text: string) => (g.scanString(text, 'channel')?.kind === 'private_key' ? 'stopped' : null) });
    const r = { scanned: 0, tail: '' };
    for (let at = 0; at < stream.length; at += piece) if (reader.scanFramed({}, r, stream.subarray(at, at + piece))) return true;
    return false;
  };
  const end = Buffer.alloc(4);
  const binary = Buffer.concat([Buffer.from([0, 1, 2]), randomBytes(2000)]);

  it('each file is read on its own, however the blocks cut the stream', () => {
    const stream = Buffer.concat([frame('a.bin', binary), frame('empty', Buffer.alloc(0)), frame('b.md', Buffer.from(PROSE)), frame('keys/box', Buffer.from(OPENSSH)), end]);
    for (const piece of [1, 3, 7, 100, 4096, stream.length]) expect(stops(stream, piece), `pieces of ${piece}`).toBe(true);
    const clean = Buffer.concat([frame('a.bin', binary), frame('b.md', Buffer.from(PROSE)), end]);
    for (const piece of [1, 7, clean.length]) expect(stops(clean, piece), `pieces of ${piece}`).toBe(false);
  });

  it('a header in one file and a body in the next are not one key', () => {
    const [header, ...body] = OPENSSH.split('\n');
    expect(stops(Buffer.concat([frame('a.md', Buffer.from(`${header}\n`)), frame('b.txt', Buffer.from(body.join('\n'))), end]), 9)).toBe(false);
  });

  it('a stream that is not well formed is read as plain content', () => {
    expect(stops(Buffer.from(`not framed at all\n${OPENSSH}`), 64)).toBe(true);
    expect(stops(Buffer.concat([frame('a.md', Buffer.from('fine')), end, Buffer.from(OPENSSH)]), 11)).toBe(true);
  });
});

describe('a private key sent from a PC', () => {
  it('to another agent: refused, also when it sits across two blocks of a large file', async () => {
    const S = await agent(PC1, 'pc-s'), R = await agent(PC2, 'pc-r');
    startBridge(PC1); startBridge(PC2);
    const open = async (local: string, save: string) => {
      const o = await S.call('channel_open', { to: `agent:${R.id}`, purpose: 'project', local_path: local });
      expect(o.isError, JSON.stringify(o.structuredContent)).toBeFalsy();
      const cid = o.structuredContent.channel_id as string;
      const a = await R.call('channel_accept', { channel_id: cid, save_to: save });
      expect(a.isError, JSON.stringify(a.structuredContent)).toBeFalsy();
      return cid;
    };
    // a small folder with a binary file first and the key in a text file
    const folder = join(PC1.dir, 'withkey');
    mkdirSync(join(folder, 'deploy'), { recursive: true });
    writeFileSync(join(folder, 'a.bin'), Buffer.concat([Buffer.from([0, 0]), randomBytes(5000)]));
    writeFileSync(join(folder, 'deploy', 'box.txt'), OPENSSH);
    const small = await open(folder, join(PC2.dir, 'inbox', 'small'));
    expect(await finished(small)).toMatchObject({ status: 'failed', failure_reason: 'leak_guard' });
    await notSuspended(S, small);
    expect(existsSync(join(PC2.dir, 'inbox', 'small', 'deploy', 'box.txt'))).toBe(false);
    // the sender's channel event carries the sentence
    const events: any[] = [];
    for (let i = 0; i < 6; i++) { const n = (await S.call('work_next', { wait_seconds: 0 })).structuredContent; if (n.status !== 'item') break; events.push(n.item); await S.call('work_ack', { item_id: n.item.item_id }); }
    expect(events.find((e) => e.content.startsWith(`${small} failed: leak_guard`))?.channel.result.message).toBe(SENTENCE);
    // one large text file, the key cut by the first 1 MiB block
    const big = join(PC1.dir, 'big.log');
    writeFileSync(big, `${notes(1024 * 1024 - 150)}\n${OPENSSH}${notes(200_000)}`);
    const cut = await open(big, join(PC2.dir, 'inbox', 'big'));
    expect(await finished(cut)).toMatchObject({ status: 'failed', failure_reason: 'leak_guard' });
    await notSuspended(S, cut);
    // the same folder without the key arrives
    writeFileSync(join(folder, 'deploy', 'box.txt'), PROSE);
    const clean = await open(folder, join(PC2.dir, 'inbox', 'clean'));
    expect((await finished(clean)).status, row(clean).result ?? '').toBe('done');
  }, 90_000);

  it('to the vault and to a share: refused with the same sentence, and nothing is saved', async () => {
    await stopBridge(PC1); await stopBridge(PC2);
    startBridge(PC1);
    const S = await agent(PC1, 'save-s'), R = await agent(PC2, 'save-r');
    const file = join(PC1.dir, 'box.txt');
    writeFileSync(file, PUTTY);
    const o = await S.call('channel_open', { to: 'vault:/vault/Inbox/box.txt', purpose: 'note', local_path: file });
    expect(o.isError, JSON.stringify(o.structuredContent)).toBeFalsy();
    const v = o.structuredContent.channel_id as string;
    await finished(v);
    await notSuspended(S, v);
    expect(existsSync(join(vaultDir, 'Inbox', 'box.txt'))).toBe(false);
    const folder = join(PC1.dir, 'sharekey');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'id.pem'), PEM);
    const sid = (await S.call('share_create', { name: 'keys', with: [R.id] })).structuredContent.share_id as string;
    const up = await S.call('share_upload', { share_id: sid, local_folder: folder, note: 'v1' });
    expect(up.isError, JSON.stringify(up.structuredContent)).toBeFalsy();
    const s = up.structuredContent.channel_id as string;
    await finished(s);
    await notSuspended(S, s);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM share_versions WHERE share_id=? AND status='published'").get(sid)).toEqual({ n: 0 });
  }, 60_000);
});
