import { accountFixture } from './accountFixture.js';
/**
 * Transfer members, Soul and data (docs/checkout.md §2.2): the target makes a transfer key, the member stops at a clean point
 * (or 10 minutes pass), its old key is held and its PC gets a pack order; the sealed chunks are staged in the blob store and
 * checked against the size and SHA-256 the source reports; the target's pickup waits for every pack, reads the chunks and
 * opens them; the chunks go at resume, cancel or 24 hours (that member's part then expires and the others carry on).
 * The two connectors are played over HTTP with the connector's own seal and open (deploy/client/connector/pack.mjs).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Credential } from '../src/keys/keys.js';
import { PACK_KEEP_MS, STOP_WAIT_MS, PACK_CHUNK_MAX } from '../src/checkout/packs.js';
import { RESTORE_TEMPLATE, scanClean } from './restoreTemplate.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error the connector is plain JavaScript (no types)
import { makeTransferKey, seal, open } from '../../deploy/client/connector/pack.mjs';

let app: App, base: string, cookie = '', csrf = '', dir = '';
const REPO = { url: 'git@git.example.org:team/core.git', branch: 'develop' };

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ob = async (method: string, path: string, o: { key?: string; body?: unknown; from?: string } = {}) => {
  if (method === 'POST' && path === '/pickup') scanClean(app.db, (o.body as { request_id?: unknown } | undefined)?.request_id);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.from) { headers['x-forwarded-for'] = o.from; headers['x-forwarded-proto'] = 'https'; }
  const r = await fetch(`${base}/onboard${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await r.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const putChunk = async (key: string, co: string, agent: string, idx: number, buf: Buffer) => {
  const r = await fetch(`${base}/connector/v1/packs/${co}/${agent}/${idx}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${key}` }, body: buf });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const getChunk = async (key: string, co: string, agent: string, idx: number) => {
  const r = await fetch(`${base}/connector/v1/packs/${co}/${agent}/${idx}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: r.status, bytes: Buffer.from(await r.arrayBuffer()) };
};
const nonce = () => `n${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 24).padEnd(20, 'x');
let ipSeq = 1;
const freshIp = () => `10.8.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const enrol = async (code: string) => {
  const n = nonce(), from = freshIp();
  const e = await ob('POST', '/enrol', { body: { code, nonce: n }, from });
  if (e.status === 200) await ob('POST', '/enrol/confirm', { body: { nonce: n }, from });
  return e.body.app_key as string;
};
let seq = 0;
/** A paired PC; `version` checks it in with that connector version (online). */
const pcOf = async (version: string | null = '1.0.6') => {
  const add = await api('POST', '/pcs/add', { name: `data-pc-${++seq}` });
  expect(add.status, JSON.stringify(add.body)).toBe(200);
  const p = { pc: add.body.pc.id as string, key: await enrol(add.body.code) };
  if (version) expect((await cn('POST', '/check-in', p.key, { version })).status).toBe(200);
  return p;
};
const collect = async (key: string, requestId: string) => {
  const p = await ob('POST', '/pickup', { key, body: { request_id: requestId } });
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const c = await ob('POST', '/pickup/confirm', { key, body: { pickup_id: p.body.pickup_id, written: p.body.agents.map((x: { session_var: string }) => x.session_var) } });
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  return p.body.agents as { agent_id: string; secret: string; session_var: string; folder: string }[];
};
/** A PC (connector 1.0.6, online) and a team of a coordinator and two workers onboarded from it. */
const onboarded = async (version: string | null = '1.0.6') => {
  const a = await pcOf(version);
  const n = ++seq;
  const f = await ob('POST', '/requests', { key: a.key, body: {
    kind: 'new_team', project: { name: `Data ${n}`, existing: false }, team: { name: `Packers ${n}`, goal: 'Move the work.' },
    roles: [{ name: 'lead', team_role: 'coordinator', count: 1, job: 'Plans.' }, { name: 'dev', team_role: 'worker', count: 2, job: 'Builds.' }],
    prompt: 'a small team', client: { app: 'claude-code', os: 'linux' },
  } });
  expect(f.status, JSON.stringify(f.body)).toBe(200);
  expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
  const got = await collect(a.key, f.body.request_id);
  const teamId = (app.db.prepare('SELECT team_id FROM team_members WHERE agent_id=?').get(got[0]!.agent_id) as { team_id: string }).team_id;
  const role = (id: string) => app.teams.members(teamId).find((m) => m.agent_id === id)!.role;
  const lead = got.find((x) => role(x.agent_id) === 'coordinator')!;
  return { ...a, teamId, lead, devs: got.filter((x) => x !== lead) };
};
const appCred = (secret: string): Credential => app.keys.verifyKey(secret, 'app_key');
const credOf = (secret: string) => app.db.prepare('SELECT id, key_id FROM credentials WHERE key_id=?').get(/^ah_ses_([a-z2-7]{12})_/.exec(secret)![1]!) as { id: string; key_id: string };
const err = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as { code: string }).code; } return 'ok'; };
const resumeAll = (targetKey: string, teamId: string, moved: { agent_id: string; secret: string }[]) => {
  const gate = app.teams.checkoutGate;
  app.teams.checkoutGate = () => app.teams.mustTeam(teamId);
  try {
    for (const a of moved) {
      app.keys.login(appCred(targetKey), a.secret);
      const credId = credOf(a.secret).id;
      const tok = app.db.prepare('SELECT token_hash FROM session_tokens WHERE session_credential_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(credId) as { token_hash: string };
      app.checkouts.resume({ agentId: a.agent_id, credId, tokenHash: tok.token_hash, rules: [], cap: [] });
    }
  } finally { app.teams.checkoutGate = gate; }
};
const member = (co: string, agent: string) => app.db.prepare('SELECT * FROM checkout_members WHERE checkout_id=? AND agent_id=?').get(co, agent) as any;
const orders = (pc: string, kind: string) => app.db.prepare('SELECT id, state, payload, agent_id, order_reason FROM pc_actions WHERE machine_id=? AND kind=? ORDER BY created_at, rowid').all(pc, kind) as { id: string; state: string; payload: string; agent_id: string | null; order_reason: string | null }[];
const chunkRows = (co: string) => app.db.prepare('SELECT idx, blob_hash FROM transfer_pack_chunks WHERE checkout_id=? ORDER BY agent_id, idx').all(co) as { idx: number; blob_hash: string }[];
const blobExists = (h: string) => !!app.db.prepare('SELECT 1 x FROM blobs WHERE hash=?').get(h);
/** The blob sweep, as the nightly maintenance runs it, past the grace period: it deletes the blobs nothing names. */
const sweepBlobs = () => app.maintenance.gcBlobs(Date.now() + 60_000);
const soul = (agentId: string) => ({ agent_id: agentId, mode: 'soul', provider: 'claude_code' });
const data = (agentId: string) => ({ agent_id: agentId, mode: 'soul_data', provider: 'claude_code' });
/** The target's connector answers its transfer_key order with a fresh key pair (the private half stays here, as on the PC). */
const answerKey = async (target: { pc: string; key: string }) => {
  await cn('POST', '/check-in', target.key, { version: '1.0.6' });
  const ci = await cn('GET', '/orders', target.key);
  const o = (ci.body.orders as { id: string; kind: string; payload: any }[]).find((x) => x.kind === 'transfer_key' && x.payload.action === 'make')!;
  expect(o).toBeTruthy();
  const k = makeTransferKey();
  expect((await cn('POST', `/orders/${o.id}/result`, target.key, { state: 'done', result: { public_key: k.public_key } })).status).toBe(200);
  return k as { public_key: string; private_pem: string };
};
/** The member's connector takes its pack order, seals `plain`, uploads the chunks and reports done (or a forged sha). */
const answerPack = async (src: { pc: string; key: string }, co: string, agent: string, plain: Buffer, o: { forge?: boolean; extra?: Record<string, unknown>; before?: (order: { payload: any }) => Promise<void> } = {}) => {
  await cn('POST', '/check-in', src.key, { version: '1.0.6' });
  const ci = await cn('GET', '/orders', src.key);
  const order = (ci.body.orders as { id: string; kind: string; payload: any }[]).find((x) => x.kind === 'pack' && x.payload.agent_id === agent)!;
  expect(order).toBeTruthy();
  const s = seal(plain, order.payload.recipient, { checkoutId: co, agentId: agent }) as { chunks: Buffer[]; ephemeral: string; salt: string; size: number; sha256: string };
  await o.before?.(order);
  for (const [i, c] of s.chunks.entries()) expect((await putChunk(src.key, co, agent, i, c)).status).toBe(200);
  const result = { size: s.size, sha256: o.forge ? 'f'.repeat(64) : s.sha256, chunks: s.chunks.length, ephemeral: s.ephemeral, salt: s.salt, branch: 'checkout/x', memory_files: 3, branches: 2, ...o.extra };
  const r = await cn('POST', `/orders/${order.id}/result`, src.key, { state: 'done', result });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { order, sealed: s };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahdata-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const client = join(dir, 'client');
  mkdirSync(client);
  writeFileSync(join(client, 'agent-hub-headers.mjs'), 'export const helper = 1;\n');
  writeFileSync(join(client, 'setup.mjs'), 'export const setup = 1;\n');
  writeFileSync(join(client, 'onboarding-prompt.md'), 'Hub {{HUB_URL}} code {{ENROL_CODE}}\n');
  writeFileSync(join(client, 'restore-prompt.md'), RESTORE_TEMPLATE);
  const config: Config = testConfig(dir, { publicUrl: 'https://hub.test', clientDir: client, repoHosts: ['git.example.org'] });
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
const clients: Client[] = [];
afterAll(async () => { for (const c of clients) await c.close().catch(() => {}); await app.close(); rmSync(dir, { recursive: true, force: true }); });
/** One MCP login with a session key through an app key, as an agent on that PC. */
async function mcpAs(appKey: string, secret: string) {
  const c = new Client({ name: 'claude-code', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  clients.push(c);
  const r = (await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as any;
  expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
  const token = r.structuredContent.session_token as string;
  return async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as any;
}

describe('Transfer members, Soul and data', () => {
  it('moves a member with its data from A to B: key, clean point, held key, sealed staged pack, pickup, open, resume deletes the pack', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const lead = await mcpAs(s.key, s.lead.secret);
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id), soul(d2!.agent_id)], repo: REPO });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const co = m.body.checkout.id as string;
    // The target gets its key order; the member its clean point; nothing is packed yet.
    expect(orders(b.pc, 'transfer_key').map((o) => JSON.parse(o.payload))).toEqual([{ checkout_id: co, action: 'make' }]);
    expect(orders(s.pc, 'deliver').filter((o) => o.order_reason === 'transfer_stop').map((o) => o.agent_id)).toEqual([d1!.agent_id]);
    expect(member(co, d1!.agent_id)).toMatchObject({ pack_state: 'stopping', stop_due: expect.any(Number) });
    expect(member(co, d2!.agent_id).pack_state).toBeNull();
    expect(m.body.checkout.packs).toEqual([expect.objectContaining({ agent_id: d1!.agent_id, state: 'stopping' })]);
    // Pickup on B waits for the pack.
    const early = await ob('POST', '/pickup', { key: b.key, body: { request_id: m.body.checkout.request_id } });
    expect(early.status, JSON.stringify(early.body)).toBe(409);
    expect(early.body.error).toBe('pack_pending');

    const k = await answerKey(b);
    expect(orders(s.pc, 'pack')).toHaveLength(0); // the member has not stopped and the 10 minutes have not passed
    // The member reports its clean point (an MCP call while its old key still works), then its old key is held.
    const one = await mcpAs(s.key, d1!.secret);
    const st = await one('checkout_progress', { status: 'stopped', checkout_id: co });
    expect(st.isError, JSON.stringify(st.structuredContent)).toBeFalsy();
    expect(member(co, d1!.agent_id)).toMatchObject({ pack_state: 'packing', held_credential_id: credOf(d1!.secret).id });
    const pack = orders(s.pc, 'pack');
    expect(pack.map((o) => JSON.parse(o.payload))).toEqual([{ checkout_id: co, agent_id: d1!.agent_id, key_id: credOf(d1!.secret).key_id, recipient: k.public_key, approve: 'no', full: 'no',
      clone_folder: expect.stringMatching(/^(|[A-Za-z0-9][A-Za-z0-9._-]*)$/), target_name: expect.stringMatching(/^data-pc-\d+$/) }]);
    expect(err(() => app.keys.login(appCred(s.key), d1!.secret))).toBe('suspended');
    expect(app.keys.login(appCred(s.key), d2!.secret).token).toMatch(/^ah_tok_/); // a Soul only member is not held
    expect((await one('session_whoami')).isError).toBeTruthy(); // its live login was suspended too
    expect((await lead('session_whoami')).isError).toBeFalsy();

    // Only the member's PC, only while its order is open, uploads; B can't read before the pack is staged.
    expect((await putChunk(b.key, co, d1!.agent_id, 0, randomBytes(64))).status).toBe(404);
    expect((await putChunk(s.key, co, d2!.agent_id, 0, randomBytes(64))).status).toBe(404);
    const plain = randomBytes(9 * 1024 * 1024 + 123);
    // The result keeps only its typed fields: free text and unsafe names are dropped before it is stored.
    const { sealed } = await answerPack(s, co, d1!.agent_id, plain, { extra: { memory_names: ['MEMORY.md', '../escape.md', 'a<b>.md'], left: ['.env'], left_count: 1, wip: true } });
    expect(sealed.chunks.length).toBe(3);
    const stored = JSON.parse(member(co, d1!.agent_id).pack);
    expect(stored).toMatchObject({ memory_names: ['MEMORY.md'], left: ['.env'], left_count: 1, wip: true });
    expect(JSON.parse((app.db.prepare("SELECT result FROM pc_actions WHERE machine_id=? AND kind='pack'").get(s.pc) as { result: string }).result).memory_names).toEqual(['MEMORY.md']);
    expect(member(co, d1!.agent_id)).toMatchObject({ pack_state: 'staged', staged_at: expect.any(Number) });
    expect((await putChunk(s.key, co, d1!.agent_id, 0, randomBytes(64))).status).toBe(404); // the order is done
    expect((await getChunk(s.key, co, d1!.agent_id, 0)).status).toBe(404); // the source is not the target

    // The restore view names the pack (numbers and the sender's public half), and pickup goes ahead.
    const view = await ob('GET', `/requests/${m.body.checkout.request_id}`, { key: b.key });
    const pv = (view.body.checkout.agents as any[]).find((a) => a.agent_id === d1!.agent_id).pack;
    expect(pv).toEqual({ state: 'staged', size: sealed.size, sha256: sealed.sha256, chunks: 3, ephemeral: sealed.ephemeral, salt: sealed.salt, branch: 'checkout/x', memory_files: 3, left_count: 1, no_git: false });
    expect((view.body.checkout.agents as any[]).find((a) => a.agent_id === d2!.agent_id).pack).toBeUndefined();
    const got: Buffer[] = [];
    for (let i = 0; i < pv.chunks; i++) { const r = await getChunk(b.key, co, d1!.agent_id, i); expect(r.status).toBe(200); got.push(r.bytes); }
    expect((open(got, { private_pem: k.private_pem, ...pv, checkoutId: co, agentId: d1!.agent_id }) as Buffer).equals(plain)).toBe(true);
    const moved = await collect(b.key, m.body.checkout.request_id);

    // At the member's resume its chunks and their blobs go; at restored the target's key goes and B is told to drop it.
    const hashes = chunkRows(co).map((r) => r.blob_hash);
    expect(hashes.every(blobExists)).toBe(true);
    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d1!.agent_id));
    expect(member(co, d1!.agent_id)).toMatchObject({ pack_state: 'unpacked', held_credential_id: null });
    expect(chunkRows(co)).toEqual([]);
    await sweepBlobs();
    expect(hashes.some(blobExists)).toBe(false);
    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d2!.agent_id));
    expect(app.checkouts.checkout(co)!.status).toBe('restored');
    expect(app.db.prepare('SELECT COUNT(*) n FROM transfer_keys WHERE checkout_id=?').get(co)).toEqual({ n: 0 });
    expect(orders(b.pc, 'transfer_key').map((o) => JSON.parse(o.payload).action)).toEqual(['make', 'drop']);
  });

  it('a pack whose SHA-256 does not match fails and is deleted; Go on as Soul only gives the old key back and lets pickup through', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1.agent_id, co);
    await answerPack(s, co, d1.agent_id, randomBytes(1000), { forge: true });
    expect(member(co, d1.agent_id)).toMatchObject({ pack_state: 'failed', pack_error: 'bad_pack' });
    expect(chunkRows(co)).toEqual([]);
    expect(err(() => app.keys.login(appCred(s.key), d1.secret))).toBe('suspended'); // still held until the operator decides
    expect((await ob('POST', '/pickup', { key: b.key, body: { request_id: m.body.checkout.request_id } })).body.error).toBe('pack_pending');
    const so = await api('POST', `/checkouts/${co}/members/${d1.agent_id}/soul-only`);
    expect(so.status, JSON.stringify(so.body)).toBe(200);
    expect(member(co, d1.agent_id).mode).toBe('soul');
    expect(app.keys.login(appCred(s.key), d1.secret).token).toMatch(/^ah_tok_/);
    expect((await collect(b.key, m.body.checkout.request_id)).map((x) => x.agent_id)).toEqual([d1.agent_id]);
    // Once its key is picked up, it can't be switched again.
    expect((await api('POST', `/checkouts/${co}/members/${d1.agent_id}/soul-only`)).status).toBe(409);
  });

  it.each(['denied', 'stop_failed'])('requests source approval when needed, rejects oversize chunks and reports a pack failure of %s', async (code) => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    if (HAS_ACCOUNT_PROVIDER) {
      // B was paired by a collaborator's invite: another person owns it.
      app.db.prepare("INSERT OR IGNORE INTO admin_users(id,username,password_hash,created_at) VALUES ('usr_packowner','pack-owner','x',1)").run();
      app.db.prepare("INSERT OR IGNORE INTO user_accounts(user_id,role) VALUES ('usr_packowner','member')").run();
      app.db.prepare("DELETE FROM onboarding_invites WHERE id='inv_pack'").run(); // the fixture's id is fixed, and this test runs once per case
      accountFixture.invitePc(app.db, s.teamId, b.pc);
    }
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)] });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.sweep(Date.now() + STOP_WAIT_MS - 60_000);
    expect(orders(s.pc, 'pack')).toHaveLength(0);
    app.checkouts.sweep(Date.now() + STOP_WAIT_MS + 1000);
    const p = orders(s.pc, 'pack').map((o) => JSON.parse(o.payload));
    expect(p).toEqual([expect.objectContaining({ agent_id: d1.agent_id, approve: HAS_ACCOUNT_PROVIDER ? 'yes' : 'no', full: 'yes' })]); // no repo cloned: the whole history
    expect(app.db.prepare("SELECT details FROM audit_events WHERE action='checkout.pack_sent' AND target_id=?").get(co)).toMatchObject({ details: expect.stringContaining('"timed_out":true') });
    await cn('POST', '/check-in', s.key, { version: '1.0.6' });
    expect((await cn('GET', '/orders', s.key)).body.orders.map((o: { kind: string }) => o.kind)).toContain('pack');
    // In process: over a socket the hub answers 413 before the body is read and closes the connection.
    const big = await app.fastify.inject({ method: 'PUT', url: `/connector/v1/packs/${co}/${d1.agent_id}/0`, headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${s.key}` }, payload: randomBytes(PACK_CHUNK_MAX + 1) });
    expect(big.statusCode).toBe(413);
    const order = orders(s.pc, 'pack')[0]!;
    expect((await cn('POST', `/orders/${order.id}/result`, s.key, { state: 'failed', result: { code } })).status).toBe(200);
    expect(member(co, d1.agent_id)).toMatchObject({ pack_state: 'failed', pack_error: code });
  });

  it('cancel deletes every staged pack and the target key and gives the held key back', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1.agent_id, co);
    await answerPack(s, co, d1.agent_id, randomBytes(5000));
    const hashes = chunkRows(co).map((r) => r.blob_hash);
    expect(hashes.length).toBe(1);
    expect((await api('POST', `/checkouts/${co}/cancel`, {})).status).toBe(200);
    expect(chunkRows(co)).toEqual([]);
    await sweepBlobs();
    expect(hashes.some(blobExists)).toBe(false);
    expect(app.keys.login(appCred(s.key), d1.secret).token).toMatch(/^ah_tok_/);
    expect(orders(b.pc, 'transfer_key').map((o) => JSON.parse(o.payload).action)).toEqual(['make', 'drop']);
    expect((await getChunk(b.key, co, d1.agent_id, 0)).status).toBe(404);
  });

  it('a pack older than 24 hours is gone and that member expires: its old key logs in again and the others carry on', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id), soul(d2!.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1!.agent_id, co);
    await answerPack(s, co, d1!.agent_id, randomBytes(5000));
    const moved = await collect(b.key, m.body.checkout.request_id);
    app.checkouts.sweep(Date.now() + PACK_KEEP_MS + 60_000);
    expect(member(co, d1!.agent_id).pack_state).toBe('expired');
    expect(chunkRows(co)).toEqual([]);
    expect(app.checkouts.handouts(co).find((h) => h.agent_id === d1!.agent_id)!.status).toBe('removed');
    expect(app.keys.credential(credOf(d1!.secret).id)!.status).toBe('active');
    expect(app.keys.login(appCred(s.key), d1!.secret).token).toMatch(/^ah_tok_/);
    expect(app.keys.credential(credOf(moved.find((x) => x.agent_id === d1!.agent_id)!.secret).id)!.status).toBe('revoked');
    expect(app.checkouts.checkout(co)!.status).toBe('restoring');
    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d2!.agent_id));
    expect(app.checkouts.checkout(co)!.status).toBe('restored');
    expect(app.db.prepare('SELECT team_id FROM team_members WHERE agent_id=? AND removed_at IS NULL').get(d1!.agent_id)).toEqual({ team_id: s.teamId });
  });

  it('a pack that expires before pickup leaves the transfer: the others pick up their keys', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id), soul(d2!.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1!.agent_id, co);
    await answerPack(s, co, d1!.agent_id, randomBytes(5000));
    app.checkouts.sweep(Date.now() + PACK_KEEP_MS + 60_000);
    expect(member(co, d1!.agent_id).pack_state).toBe('expired');
    // Its handout's body is purged too: the check must not count it as changed.
    app.db.prepare('UPDATE handouts SET body=NULL WHERE checkout_id=? AND agent_id=?').run(co, d1!.agent_id);
    expect(app.packs.pending(co)).toEqual([]);
    expect((await collect(b.key, m.body.checkout.request_id)).map((x) => x.agent_id)).toEqual([d2!.agent_id]);
  });

  it('a re-run pack\'s higher chunks from the first run are dropped', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1.agent_id, co);
    // A first run uploaded chunk 5; the re-run has fewer chunks and stages cleanly.
    await answerPack(s, co, d1.agent_id, randomBytes(5000), { before: async () => { expect((await putChunk(s.key, co, d1.agent_id, 5, randomBytes(100))).status).toBe(200); } });
    expect(member(co, d1.agent_id).pack_state).toBe('staged');
    expect(chunkRows(co).map((r) => r.idx)).toEqual([0]);
  });

  it('a chunk that arrives as the pack ends is not kept', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1.agent_id, co);
    await cn('POST', '/check-in', s.key, { version: '1.0.6' });
    await cn('GET', '/orders', s.key);
    // Soul only while a chunk's blob is being written: the chunk is refused and no row is left.
    const late = app.packs.putChunk(s.pc, co, d1.agent_id, 0, randomBytes(100));
    app.packs.soulOnly(co, d1.agent_id, { kind: 'system', id: null });
    await expect(late).rejects.toMatchObject({ code: 'not_found' });
    expect(chunkRows(co)).toEqual([]);
  });

  it('refuses Soul and data while the members\' PC is offline or a connector is older than 1.0.6', async () => {
    const off = await onboarded(null);
    const b = await pcOf();
    const r1 = await api('POST', `/teams/${off.teamId}/transfer`, { machine_id: b.pc, members: [data(off.devs[0]!.agent_id)] });
    expect(r1.body.error).toBe('source_offline');
    // The sheet greys Soul and data with the same reason.
    expect((await api('GET', `/teams/${off.teamId}/transfer`)).body.members.every((x: { data: string }) => /is offline, so its data can't be sent/.test(x.data))).toBe(true);
    const old = await onboarded('1.0.5');
    const r2 = await api('POST', `/teams/${old.teamId}/transfer`, { machine_id: b.pc, members: [data(old.devs[0]!.agent_id)] });
    expect(r2.body.error).toBe('connector_too_old');
    expect(r2.body.message).toMatch(/Update the connector on .+ to 1\.0\.6 or later/);
    const s = await onboarded();
    const c = await pcOf('1.0.5');
    expect((await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: c.pc, members: [data(s.devs[0]!.agent_id)] })).body.error).toBe('connector_too_old');
    expect(app.checkouts.openFor(s.teamId)).toBeNull();
    // A pack order is never handed to an older connector.
    expect(app.connector.takes(c.pc, 'pack')).toBe(false);
  });

  it('refuses Soul and data for a Claude Code member with Clone repo unticked when the team works in a clone; Soul only and Codex go ahead', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const latest = app.checkouts.latestRepo;
    app.checkouts.latestRepo = () => ({ url: REPO.url, clone_folder: 'core', branch: REPO.branch });
    try {
      const r = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id), soul(d2!.agent_id)] });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body.error).toBe('repo_needed');
      expect(r.body.message).toMatch(/needs Clone repo ticked/);
      expect(app.checkouts.openFor(s.teamId)).toBeNull();
      // With Clone repo ticked it starts.
      const ok = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id)], repo: REPO });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect((await api('POST', `/checkouts/${ok.body.checkout.id}/cancel`)).status).toBe(200);
      // With no branch known the sheet has no Clone repo to tick, so the refusal says Soul only.
      app.checkouts.latestRepo = () => ({ url: REPO.url, clone_folder: 'core', branch: null });
      const nb = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1!.agent_id)] });
      expect(nb.body.error).toBe('repo_needed');
      expect(nb.body.message).toMatch(/doesn’t know the repo’s branch to clone, so move it Soul only/);
    } finally { app.checkouts.latestRepo = latest; }
  });

  it('refuses Soul and data for a Claude Code member moving to Codex, with a plain reason; Soul only to Codex goes ahead', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const r = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [{ ...data(d1.agent_id), provider: 'codex' }], repo: REPO });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.error).toBe('data_to_codex');
    expect(r.body.message).toMatch(/Soul and data can’t move it to Codex\. Move it to Claude Code, or Soul only\./);
    expect(app.checkouts.openFor(s.teamId)).toBeNull();
    const ok = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [{ ...soul(d1.agent_id), provider: 'codex' }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('a pack that found no git work says so in the Checkout screen and the restore view', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [data(d1.agent_id)], repo: REPO });
    const co = m.body.checkout.id as string;
    await answerKey(b);
    app.checkouts.stopped(d1.agent_id, co);
    await answerPack(s, co, d1.agent_id, randomBytes(500), { extra: { no_git: true, branches: 0, branch: null } });
    expect(app.packs!.view(co)).toEqual([expect.objectContaining({ agent_id: d1.agent_id, state: 'staged', no_git: true, branches: 0 })]);
    const view = await ob('GET', `/requests/${m.body.checkout.request_id}`, { key: b.key });
    expect((view.body.checkout.agents as any[]).find((a) => a.agent_id === d1.agent_id).pack).toMatchObject({ state: 'staged', no_git: true });
  });
});
