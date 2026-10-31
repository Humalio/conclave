/**
 * A message read once stays read: message_read confirms what it returns, so a new login, room_list and the wake all see
 * it as read. And finished uploads stop coming back as work: the uploader gets no event for its own finished upload, an
 * event older than an hour is dropped, and an event carries counts, not file lists (docs/mcp.md, docs/transfers.md).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { CHANNEL_EVENT_MS } from '../src/teams/teams.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string }[];
const RULES: Rules = [
  { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' },
  { effect: 'allow', actions: ['room.read_history', 'room.post'], resource: 'room:*' },
  { effect: 'allow', actions: ['channel.use'], resource: 'channel:*' },
  { effect: 'allow', actions: ['channel.open', 'channel.accept'], resource: 'agent:*' },
  { effect: 'allow', actions: ['fs.create', 'fs.update'], resource: 'path:/vault/Up/**' },
];
let app: App, base = '', appKey = '', pc = '';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahread-'));
  mkdirSync(join(dir, 'vault', 'Up'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  pc = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as { pc: { id: string } }).pc.id;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 50 }, sys).secret;
  // Every PC here has a connector.
  app.channels.connectorPc = () => true;
});
afterAll(async () => { await app.close(); });

/** An agent whose key is bound to the PC, so the hub answers the connector's questions about it. */
const mk = (label: string) => {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, RULES, 'test', sys);
  app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, k.credential.id);
  const login = async () => {
    const c = new Client({ name: label, version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
    const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret } })).structuredContent as { session_token: string }).session_token;
    const call = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })).structuredContent as Record<string, any>;
    return Object.assign(call, { token });
  };
  return { id: agent.id, cred: k.credential.id, login };
};
let n = 0;
const group = (from: { id: string }, to: { id: string }) => {
  const r = app.messaging.createGroup(`group ${++n}`, from.id);
  app.messaging.addMember(r.id, to.id, 'member', from.id);
  return r.id;
};
const post = (room: string, from: { id: string; cred: string }, body: string) =>
  app.messaging.insert({ roomId: room, agentId: from.id, credId: from.cred, kind: 'text', body, replyTo: null, clientMsgId: `c${++n}` });
const bodies = (r: Record<string, any>) => (r.messages as { content: string }[]).map((m) => m.content);
const unreadIn = async (call: (name: string) => Promise<Record<string, any>>, room: string) =>
  ((await call('room_list')).rooms as { room_id: string; unread: number }[]).find((r) => r.room_id === room)!.unread;

describe('a message read once stays read', () => {
  it('a new login does not get it again without any message_ack, and room_list and the wake agree', async () => {
    const S = mk('sender'), R = mk('reader'), room = group(S, R);
    post(room, S, 'once');
    expect(app.connector.unreadSummary(pc, R.id).total).toBe(1);
    const first = await R.login();
    expect(bodies(await first('message_read'))).toEqual(['once']);
    expect(app.connector.unreadSummary(pc, R.id).total).toBe(0);
    expect(app.connector.messageStates(R.id, room)[0]).toMatchObject({ delivered_seq: 1, acked_seq: 1 });
    const second = await R.login();
    expect(await unreadIn(second, room)).toBe(0);
    expect(bodies(await second('message_read'))).toEqual([]);
    expect(((await second('message_history', { room_id: room })).messages as unknown[]).length).toBe(1);
  });

  it('confirms only what it returned, and message_ack with its next_cursor still answers as before', async () => {
    const S = mk('sender-limit'), R = mk('reader-limit'), room = group(S, R);
    post(room, S, 'one'); post(room, S, 'two');
    const first = await R.login();
    const read = await first('message_read', { limit: 1 });
    expect(bodies(read)).toEqual(['one']);
    expect(await first('message_ack', { cursor: read.next_cursor })).toMatchObject({ acked_rooms: 1 });
    const second = await R.login();
    expect(bodies(await second('message_read'))).toEqual(['two']);
  });

  it('a "since" that jumps over unread messages only looks: nothing later marks them read unseen', async () => {
    const S = mk('sender-since'), R = mk('reader-since'), room = group(S, R);
    for (const b of ['one', 'two', 'three']) post(room, S, b);
    const first = await R.login();
    const look = await first('message_read', { room_id: room, since: 2 });
    expect(bodies(look)).toEqual(['three']);
    expect(await first('message_ack', { cursor: look.next_cursor })).toMatchObject({ acked_rooms: 0, noop: true });
    expect(app.connector.messageStates(R.id, room)[0]).toMatchObject({ delivered_seq: 0, acked_seq: 0 });
    expect(await unreadIn(first, room)).toBe(3);
    post(room, S, 'four');
    expect(app.connector.unreadSummary(pc, R.id).total).toBe(4);
    // A new login still gets the jumped ones, and so does the next normal read of the login that jumped them.
    const second = await R.login();
    expect(bodies(await second('message_read', { limit: 2 }))).toEqual(['one', 'two']);
    expect(bodies(await first('message_read'))).toEqual(['one', 'two', 'three', 'four']);
    // From the confirmed position on, nothing is jumped over, so that read confirms.
    post(room, S, 'five');
    expect(bodies(await first('message_read', { room_id: room, since: 4 }))).toEqual(['five']);
    expect(bodies(await (await R.login())('message_read'))).toEqual([]);
  });

  it('a waiting read whose connection drops takes nothing', async () => {
    const S = mk('sender-drop'), R = mk('reader-drop'), room = group(S, R);
    const first = await R.login();
    const gone = new AbortController();
    const waiting = fetch(`${base}/mcp`, {
      method: 'POST', signal: gone.signal, headers: { authorization: `Bearer ${appKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'message_read', arguments: { session_token: first.token, wait_seconds: 20 } } }),
    }).catch(() => 'dropped');
    await new Promise((r) => setTimeout(r, 500));
    gone.abort();
    expect(await waiting).toBe('dropped');
    await new Promise((r) => setTimeout(r, 300));
    post(room, S, 'after the drop');
    await new Promise((r) => setTimeout(r, 300));
    expect(app.connector.messageStates(R.id, room)[0]).toMatchObject({ delivered_seq: 0, acked_seq: 0 });
    expect(bodies(await first('message_read'))).toEqual(['after the drop']);
  });
});

describe('transfer events', () => {
  const bytes = Buffer.from('uploaded');
  const sha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const events = (agentId: string) => (app.db.prepare("SELECT ref_id FROM work_items WHERE agent_id=? AND kind='channel_event'").all(agentId) as { ref_id: string }[]).map((r) => r.ref_id);
  /** An upload from the agent's PC into the vault, as a connector runs it. */
  const upload = (a: { id: string; cred: string }, path: string) => app.channels.open({
    from: { agentId: a.id, credId: a.cred, machineId: pc, appId: (app.db.prepare("SELECT id FROM credentials WHERE kind='app_key' AND machine_id=?").get(pc) as { id: string }).id },
    openedWith: 'channel_open', targetKind: 'vault', target: path, direction: 'send', mode: 'bridge', fromLocalPath: '/work/out', framing: 'raw', size: bytes.length, sha256: sha, purpose: 'test',
  });
  /** Every channel_event work_next gives this login. */
  const taken = async (call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>) => {
    const out: Record<string, any>[] = [];
    for (let i = 0; i < 30; i++) {
      const r = await call('work_next', { wait_seconds: 0 });
      if (r.status !== 'item') return out;
      if (r.item.kind === 'channel_event') out.push(r.item);
      await call('work_ack', { item_id: r.item.item_id });
    }
    throw new Error('too many items');
  };

  it('the uploader gets no item for its own finished upload, and still hears of one that did not finish', async () => {
    const A = mk('uploader');
    const done = upload(A, '/vault/Up/done.txt');
    expect((await app.channels.put(pc, done.id, 0, bytes, bytes.length)).status).toBe(200);
    await app.channels.done(pc, done.id, 'send', { sha256: sha });
    await expect.poll(() => app.channels.get(done.id)!.status).toBe('done');
    expect(events(A.id)).toEqual([]);
    const stopped = upload(A, '/vault/Up/stopped.txt');
    app.channels.fail(stopped.id, 'hash_mismatch');
    expect(events(A.id)).toEqual([`${stopped.id}#failed`]);
  });

  it('an event older than an hour is dropped when picked and counts for no wake', async () => {
    const A = mk('late');
    const old = upload(A, '/vault/Up/old.txt'), fresh = upload(A, '/vault/Up/fresh.txt');
    app.channels.fail(old.id, 'hash_mismatch');
    app.channels.fail(fresh.id, 'hash_mismatch');
    app.db.prepare("UPDATE work_items SET created_at=? WHERE agent_id=? AND ref_id=?").run(Date.now() - CHANNEL_EVENT_MS - 1000, A.id, `${old.id}#failed`);
    const call = await A.login();
    const pending = () => app.connector.wakeCheck(pc, A.id).pending;
    const notices = (app.db.prepare("SELECT COUNT(*) n FROM work_items WHERE agent_id=? AND acked_at IS NULL AND kind<>'channel_event'").get(A.id) as { n: number }).n;
    expect(pending()).toBe(notices + 1);
    expect((await taken(call)).map((e) => e.channel.channel_id)).toEqual([fresh.id]);
    expect(app.db.prepare('SELECT COUNT(*) n FROM work_items WHERE agent_id=? AND acked_at IS NULL').get(A.id)).toEqual({ n: 0 });
  });

  it('an event carries counts instead of file lists, and channel_status keeps the list', async () => {
    const A = mk('counts');
    const c = upload(A, '/vault/Up/many.txt');
    const received = [{ name: 'a.txt', size: 1 }, { name: 'b.txt', size: 2 }];
    app.channels.fail(c.id, 'commit_failed', { received, files: 2, message: 'stopped' });
    const call = await A.login();
    const [event] = await taken(call);
    expect(event!.channel.result).toEqual({ received: 2, files: 2, message: 'stopped' });
    expect((await call('channel_status', { channel_id: c.id })).result.received).toEqual(received);
  });
});
