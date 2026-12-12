/**
 * Soul and data (docs/checkout.md §2.2): the hub's side of a transfer that brings a member's work. It asks the target for a
 * transfer key, asks each Soul and data member for a clean point, holds the member's old key and sends its PC the pack order,
 * stores the sealed chunks the source uploads (ciphertext only, in the blob store), checks their size and SHA-256 against
 * what the source reported, and hands them to the target's restore. The chunks go at resume, cancel or expiry, and at most
 * 24 hours after the pack was staged; that member's part of the transfer then expires and the others carry on.
 *
 * The hub never sees repo content in readable form: it stores what the source sealed to the target's public key.
 */
import { createHash } from 'node:crypto';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Checkouts, CheckoutRow } from './checkout.js';

/** A sealed chunk is at most 4 MiB of pack and its 16-byte tag (connector/pack.mjs). */
export const PACK_CHUNK_MAX = 4 * 1024 * 1024 + 16;
export const PACK_MEMBER_MAX = 200 * 1024 * 1024;
export const PACK_TRANSFER_MAX = 1024 * 1024 * 1024;
export const PACK_CHUNKS_MAX = Math.ceil(PACK_MEMBER_MAX / (4 * 1024 * 1024)) + 1;
/** The clean point: the hub goes on without the agent's report this long after the start. */
export const STOP_WAIT_MS = 10 * 60_000;
/** A staged pack is kept this long at most; then that member's part of the transfer expires. */
export const PACK_KEEP_MS = 24 * 3600_000;
export const PACK_MIN_VERSION = '1.0.6';
/** Why a pack failed: fixed words, never free text. The first six are the connector's, the rest the hub's own. */
export const PACK_ERRORS = ['not_bound', 'no_folder', 'too_big', 'denied', 'stop_failed', 'git_failed', 'upload_failed', 'bad_pack', 'no_key'] as const;
export type PackState = 'stopping' | 'packing' | 'staged' | 'unpacked' | 'failed' | 'expired';
const B64URL = /^[A-Za-z0-9_-]+$/;
export const validPublicKey = (k: unknown): k is string => typeof k === 'string' && k.length === 43 && B64URL.test(k);

export interface PackResult {
  size: number; sha256: string; chunks: number; ephemeral: string; salt: string;
  branch: string | null; memory_files: number; branches: number;
  files?: number; wip?: boolean; shared?: boolean; no_git?: boolean; memory_names?: string[]; left?: string[]; left_count?: number;
}
const int = (v: unknown, max = Number.MAX_SAFE_INTEGER) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null);
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
/** The pack order's `clone_folder`, as the connector checks it (connector/orders.mjs). */
const CLONE_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A file name the PC reports (a memory file, a file left behind): a relative path of plain characters, else dropped. */
const SAFE_NAME = /^[A-Za-z0-9 ._()@+,=-][A-Za-z0-9 ._()@+,=/-]{0,199}$/;
const names = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && SAFE_NAME.test(x) && !x.split('/').includes('..')).slice(0, 50);
/**
 * A key or pack order's result, cut to its typed fields before it is stored (connector.ts reportOrder): ids, numbers, a public
 * key, fixed words, and file names of plain characters. Anything else the PC sent is dropped; the leak guard then reads the rest.
 */
export function screenPackResult(kind: 'transfer_key' | 'pack', state: 'done' | 'failed', result: unknown): Record<string, unknown> | null {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  if (state === 'failed') {
    const code = (PACK_ERRORS as readonly string[]).includes(r.code as string) ? r.code as string : null;
    return { code, ...(int(r.size) !== null ? { size: int(r.size) } : {}) };
  }
  if (kind === 'transfer_key') return validPublicKey(r.public_key) ? { public_key: r.public_key } : r.dropped === true ? { dropped: true } : {};
  const b64 = (v: unknown) => (typeof v === 'string' && v.length <= 100 && B64URL.test(v) ? v : null);
  return {
    size: int(r.size), sha256: typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256) ? r.sha256 : null, chunks: int(r.chunks, PACK_CHUNKS_MAX),
    ephemeral: b64(r.ephemeral), salt: b64(r.salt),
    branch: typeof r.branch === 'string' && BRANCH.test(r.branch) && !r.branch.includes('..') ? r.branch : null,
    memory_files: int(r.memory_files) ?? 0, branches: int(r.branches) ?? 0, files: int(r.files) ?? 0,
    wip: r.wip === true, shared: r.shared === true, no_git: r.no_git === true, memory_names: names(r.memory_names), left: names(r.left), left_count: int(r.left_count) ?? 0,
  };
}
/** The Checkout screen's line per Soul and data member (§7): its state and what its pack holds and left behind. */
export interface PackView {
  agent_id: string; state: PackState | null; error: string | null; size: number | null; memory_files: number | null; branches: number | null;
  wip: boolean; no_git: boolean; memory_names: string[]; left: string[]; left_count: number; stop_due: number | null; staged_at: number | null; expires_at: number | null;
}
export interface PackMember {
  checkout_id: string; agent_id: string; mode: 'soul' | 'soul_data'; pack_state: PackState | null; pack_error: string | null;
  stop_due: number | null; stopped_at: number | null; pack_at: number | null; staged_at: number | null; held_credential_id: string | null; pack: string | null;
}
/** What the pack flow needs from the connector service (connector.ts), set in app.ts. */
export interface PackPorts {
  queue(machineId: string, kind: 'transfer_key' | 'pack', payload: { checkout_id: string; agent_id?: string } & Record<string, string>): string;
  cancel(checkoutId: string, kind: 'transfer_key' | 'pack', agentId: string | null, reason: string): void;
  /** The member's one turn to stop at a clean point (a `deliver` order with reason transfer_stop). */
  stop(agentId: string): void;
  online(machineId: string): boolean;
  takes(machineId: string, kind: 'transfer_key' | 'pack'): boolean;
  hasOpenPack(machineId: string, checkoutId: string, agentId: string): boolean;
}
export interface BlobPort {
  putBlob(buf: Buffer, limit: number): Promise<{ hash: string; stored: boolean }>;
  getBlob(hash: string): Promise<Buffer | null>;
}

const sys: Actor = { kind: 'system', id: null };
const err = (code: string, msg: string, extra?: Record<string, unknown>) => new KeyError(code, msg, extra);
const parse = <T>(s: string | null, d: T): T => { if (s === null) return d; try { return JSON.parse(s) as T; } catch { return d; } };
const mb = (n: number) => `${Math.ceil(n / (1024 * 1024))} MB`;
const holdTag = (checkoutId: string) => `pack:${checkoutId}`;

export class TransferPacks {
  now: () => number = Date.now;
  additionalAccounts = () => false;
  accountPcOwner: (machineId: string) => string | null = () => null;
  retainedLinkPc: (machineId: string | null) => boolean = () => false;
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly co: Checkouts, private readonly audit: Audit,
    private readonly store: BlobPort, private readonly ports: PackPorts) {
    // A held key can't log in (docs/checkout.md §2.2 step 3): another guard set before this one still runs.
    const prev = keys.loginGuard;
    keys.loginGuard = (credentialId) => {
      prev?.(credentialId);
      if (this.held(credentialId)) throw new KeyError('suspended', 'this session key is held while its agent is packed for a transfer');
    };
    co.onStopped = (c, agentId) => this.stopped(c, agentId);
    co.onSweep = (now) => this.sweep(now);
  }

  // ───── lookups ─────
  member(checkoutId: string, agentId: string): PackMember | null {
    return (this.db.prepare('SELECT * FROM checkout_members WHERE checkout_id=? AND agent_id=?').get(checkoutId, agentId) as unknown as PackMember) ?? null;
  }
  members(checkoutId: string): PackMember[] {
    return this.db.prepare("SELECT * FROM checkout_members WHERE checkout_id=? AND mode='soul_data' ORDER BY rowid").all(checkoutId) as unknown as PackMember[];
  }
  private held(credentialId: string): boolean {
    return !!this.db.prepare(`SELECT 1 x FROM checkout_members m JOIN checkouts c ON c.id=m.checkout_id WHERE m.held_credential_id=?
      AND m.pack_state IN ('packing','staged','failed') AND c.status IN ('collecting','ready','rendered','restoring')`).get(credentialId);
  }
  /** The person who owns a PC: the person whose agent link paired it, else the operator (null). */
  ownerOf(machineId: string): string | null {
    if (!this.additionalAccounts()) return null;
    return this.accountPcOwner(machineId);
  }
  /** The transfer sheet's refusal for Soul and data (§2.1): the members' PC offline, or a connector too old on either PC. */
  refusal(sourceId: string | null, targetId: string, label: (id: string) => string): KeyError | null {
    if (!sourceId) return null;
    if (!this.ports.online(sourceId)) return err('source_offline', `${label(sourceId)} is offline, so its data can't be sent. Soul only moves the agent without it.`, { pc: sourceId });
    for (const pc of new Set([sourceId, targetId])) {
      if (!this.ports.takes(pc, 'pack')) return err('connector_too_old', `Update the connector on ${label(pc)} to ${PACK_MIN_VERSION} or later to send data.`, { pc, min: PACK_MIN_VERSION });
    }
    return null;
  }

  // ───── the flow ─────
  /** Right after the transfer rendered: the target makes its key, each Soul and data member stops at a clean point. */
  begin(checkoutId: string): void {
    const c = this.co.mustCheckout(checkoutId), list = this.members(checkoutId);
    if (!list.length || !c.target_machine_id) return;
    const now = this.now();
    tx(this.db, () => {
      this.db.prepare("UPDATE checkout_members SET pack_state='stopping', stop_due=? WHERE checkout_id=? AND mode='soul_data' AND pack_state IS NULL").run(now + STOP_WAIT_MS, checkoutId);
      this.ports.queue(c.target_machine_id!, 'transfer_key', { checkout_id: checkoutId, action: 'make' });
      this.audit.event(sys, 'checkout.pack_begin', { kind: 'checkout', id: checkoutId }, { agents: list.map((m) => m.agent_id), target: c.target_machine_id });
    });
    for (const m of list) { try { this.ports.stop(m.agent_id); } catch { /* the 10 minutes still run */ } }
  }
  /** checkout_progress {status: stopped}: the member is at its clean point. */
  private stopped(c: CheckoutRow, agentId: string): void {
    const m = this.member(c.id, agentId);
    if (!m || m.mode !== 'soul_data') throw err('invalid_state', 'Only a member moving with its data reports stopped.');
    if (m.pack_state !== 'stopping') return; // already packing: nothing more is asked
    this.db.prepare('UPDATE checkout_members SET stopped_at=? WHERE checkout_id=? AND agent_id=?').run(this.now(), c.id, agentId);
    this.audit.event({ kind: 'agent', id: agentId }, 'checkout.pack_stopped', { kind: 'checkout', id: c.id }, { agent: agentId });
    this.advance(c.id);
  }
  /** The target answered its transfer_key order. */
  keyResult(machineId: string, payload: Record<string, unknown>, state: 'done' | 'failed', result: unknown): void {
    const checkoutId = typeof payload.checkout_id === 'string' ? payload.checkout_id : '';
    const c = this.co.checkout(checkoutId);
    if (!c || payload.action !== 'make' || c.target_machine_id !== machineId) return;
    const key = (result as { public_key?: unknown } | null)?.public_key;
    if (state === 'done' && validPublicKey(key)) {
      this.db.prepare('INSERT INTO transfer_keys(checkout_id,machine_id,public_key,created_at) VALUES (?,?,?,?) ON CONFLICT(checkout_id) DO UPDATE SET machine_id=excluded.machine_id, public_key=excluded.public_key, created_at=excluded.created_at')
        .run(checkoutId, machineId, key, this.now());
      this.audit.event(sys, 'checkout.pack_key', { kind: 'checkout', id: checkoutId }, { target: machineId });
      this.advance(checkoutId);
      return;
    }
    // No key, no pack: every member still waiting fails, and the operator moves them as Soul only or cancels.
    this.db.prepare("UPDATE checkout_members SET pack_state='failed', pack_error='no_key' WHERE checkout_id=? AND mode='soul_data' AND pack_state='stopping'").run(checkoutId);
    this.audit.event(sys, 'checkout.pack_failed', { kind: 'checkout', id: checkoutId }, { error: 'no_key' });
  }
  /** Members at their clean point (or past the 10 minutes) whose target key is known get their pack order; their old key is held. */
  advance(checkoutId: string, at?: number): void {
    const c = this.co.checkout(checkoutId);
    if (!c || !['ready', 'rendered', 'restoring'].includes(c.status)) return;
    const key = this.db.prepare('SELECT public_key FROM transfer_keys WHERE checkout_id=?').get(checkoutId) as { public_key: string } | undefined;
    if (!key) return;
    const now = at ?? this.now();
    // The team's clone a Claude Code member works in (beside its folder), and the target PC's name for the approval card.
    const cf = this.co.latestRepo(c.team_id)?.clone_folder ?? '';
    const cloneFolder = CLONE_FOLDER.test(cf) ? cf : '';
    const targetName = (this.keys.machine(c.target_machine_id!)?.name ?? '').replace(/[^A-Za-z0-9 ._()-]/g, '').trim().slice(0, 80) || 'another PC';
    for (const m of this.members(checkoutId)) {
      if (m.pack_state !== 'stopping' || (m.stopped_at === null && (m.stop_due ?? 0) > now)) continue;
      const src = this.co.memberMachine(c.team_id, m.agent_id);
      const cred = this.db.prepare('SELECT credential_id FROM team_members WHERE team_id=? AND agent_id=? AND removed_at IS NULL').get(c.team_id, m.agent_id) as { credential_id: string } | undefined;
      const k = cred ? this.keys.credential(cred.credential_id) : null;
      if (!src || !k) {
        this.db.prepare("UPDATE checkout_members SET pack_state='failed', pack_error='not_bound' WHERE checkout_id=? AND agent_id=?").run(checkoutId, m.agent_id);
        continue;
      }
      if (this.retainedLinkPc(src) || this.retainedLinkPc(c.target_machine_id)) {
        this.db.prepare("UPDATE checkout_members SET pack_state='failed', pack_error='account_provider_unavailable' WHERE checkout_id=? AND agent_id=? AND pack_state='stopping'").run(checkoutId, m.agent_id);
        continue;
      }
      tx(this.db, () => {
        const r = this.db.prepare("UPDATE checkout_members SET pack_state='packing', pack_at=?, held_credential_id=? WHERE checkout_id=? AND agent_id=? AND pack_state='stopping'").run(now, k.id, checkoutId, m.agent_id);
        if (!r.changes) return;
        // The old key's live logins stop now; cancel, expiry or Soul only gives them back (docs/checkout.md §2.2 step 3).
        const t = this.db.prepare('UPDATE session_tokens SET suspended_at=?, suspended_by=? WHERE session_credential_id=? AND revoked_at IS NULL AND suspended_at IS NULL AND expires_at>?')
          .run(now, holdTag(checkoutId), k.id, now);
        this.ports.queue(src, 'pack', { checkout_id: checkoutId, agent_id: m.agent_id, key_id: k.key_id, recipient: key.public_key,
          approve: this.ownerOf(src) !== this.ownerOf(c.target_machine_id!) ? 'yes' : 'no', full: c.clone_repo ? 'no' : 'yes', clone_folder: cloneFolder, target_name: targetName });
        this.audit.event(sys, 'checkout.pack_sent', { kind: 'checkout', id: checkoutId }, { agent: m.agent_id, pc: src, tokens_suspended: Number(t.changes), timed_out: m.stopped_at === null });
      });
    }
  }
  /** Release the member's held key: its suspended logins work again (cancel, expiry, Soul only). */
  private unhold(checkoutId: string, m: PackMember): void {
    if (!m.held_credential_id) return;
    this.keys.reinstateTokens(m.held_credential_id, holdTag(checkoutId));
    this.db.prepare('UPDATE checkout_members SET held_credential_id=NULL WHERE checkout_id=? AND agent_id=?').run(checkoutId, m.agent_id);
  }

  // ───── chunks ─────
  /** A sealed chunk from the member's PC, only while its pack order is open. Limits: 200 MB per member, 1 GB per transfer. */
  async putChunk(machineId: string, checkoutId: string, agentId: string, idx: number, buf: Buffer): Promise<{ ok: true }> {
    const m = this.member(checkoutId, agentId);
    if (!m || m.mode !== 'soul_data' || m.pack_state !== 'packing' || !this.ports.hasOpenPack(machineId, checkoutId, agentId)) throw err('not_found', 'No open pack for this agent.');
    if (!Number.isInteger(idx) || idx < 0 || idx >= PACK_CHUNKS_MAX) throw err('invalid_argument', `idx: 0 to ${PACK_CHUNKS_MAX - 1}`);
    if (!buf.length || buf.length > PACK_CHUNK_MAX) throw err('too_large', `A chunk is at most ${PACK_CHUNK_MAX} bytes.`);
    const sum = (sql: string, ...a: (string | number)[]) => (this.db.prepare(sql).get(...a) as { n: number | null }).n ?? 0;
    const mine = sum('SELECT SUM(size) n FROM transfer_pack_chunks WHERE checkout_id=? AND agent_id=? AND idx<>?', checkoutId, agentId, idx);
    const all = sum('SELECT SUM(size) n FROM transfer_pack_chunks WHERE checkout_id=? AND NOT (agent_id=? AND idx=?)', checkoutId, agentId, idx);
    if (mine + buf.length > PACK_MEMBER_MAX) throw err('too_large', `The pack is over ${mb(PACK_MEMBER_MAX)}.`);
    if (all + buf.length > PACK_TRANSFER_MAX) throw err('too_large', `The transfer's packs are over ${mb(PACK_TRANSFER_MAX)}.`);
    const p = await this.store.putBlob(buf, PACK_CHUNK_MAX);
    if (!p.stored) throw err('too_large', 'The chunk could not be stored.');
    // The pack may have ended while the blob was written (cancel, Soul only): checked again, in one step with the row.
    // A blob no row names is the blob sweep's (safety/retention.ts), which also checks every other use of a blob.
    tx(this.db, () => {
      const now = this.member(checkoutId, agentId);
      if (!now || now.mode !== 'soul_data' || now.pack_state !== 'packing' || !this.ports.hasOpenPack(machineId, checkoutId, agentId)) throw err('not_found', 'No open pack for this agent.');
      this.db.prepare('INSERT INTO transfer_pack_chunks(checkout_id,agent_id,idx,blob_hash,size) VALUES (?,?,?,?,?) ON CONFLICT(checkout_id,agent_id,idx) DO UPDATE SET blob_hash=excluded.blob_hash, size=excluded.size')
        .run(checkoutId, agentId, idx, p.hash, buf.length);
    });
    return { ok: true };
  }
  /** A staged chunk for the checkout's target PC only. */
  async getChunk(machineId: string, checkoutId: string, agentId: string, idx: number): Promise<Buffer> {
    const c = this.co.checkout(checkoutId), m = this.member(checkoutId, agentId);
    if (!c || c.target_machine_id !== machineId || !['rendered', 'restoring'].includes(c.status) || m?.mode !== 'soul_data' || m.pack_state !== 'staged') throw err('not_found', 'No staged pack for this agent.');
    const row = this.db.prepare('SELECT blob_hash FROM transfer_pack_chunks WHERE checkout_id=? AND agent_id=? AND idx=?').get(checkoutId, agentId, idx) as { blob_hash: string } | undefined;
    const buf = row ? await this.store.getBlob(row.blob_hash) : null;
    if (!buf) throw err('not_found', 'No such chunk.');
    return buf;
  }
  /**
   * Before a pack's "done" is recorded: the chunks the hub holds must be exactly 0..chunks-1, with the size and SHA-256 the
   * source reports. Returns null when they match, else the fixed word the pack then fails with.
   */
  async check(machineId: string, payload: Record<string, unknown>, r: PackResult): Promise<'bad_pack' | null> {
    const checkoutId = String(payload.checkout_id ?? ''), agentId = String(payload.agent_id ?? '');
    if (!this.ports.hasOpenPack(machineId, checkoutId, agentId)) return null; // not open: the result route answers not_found
    if (int(r.chunks, PACK_CHUNKS_MAX) === null || int(r.size) === null) return 'bad_pack';
    // A re-run pack may have left higher chunks from the first run: those rows go, the pack is 0..chunks-1.
    this.db.prepare('DELETE FROM transfer_pack_chunks WHERE checkout_id=? AND agent_id=? AND idx>=?').run(checkoutId, agentId, r.chunks);
    const rows = this.db.prepare('SELECT idx, blob_hash, size FROM transfer_pack_chunks WHERE checkout_id=? AND agent_id=? ORDER BY idx').all(checkoutId, agentId) as { idx: number; blob_hash: string; size: number }[];
    if (rows.length !== r.chunks || rows.some((x, i) => x.idx !== i) || rows.reduce((a, x) => a + x.size, 0) !== r.size) return 'bad_pack';
    const h = createHash('sha256');
    for (const x of rows) { const b = await this.store.getBlob(x.blob_hash); if (!b || b.length !== x.size) return 'bad_pack'; h.update(b); }
    return h.digest('hex') === r.sha256 ? null : 'bad_pack';
  }
  /** The member's PC answered its pack order (checked by check() first). */
  packResult(machineId: string, payload: Record<string, unknown>, state: 'done' | 'failed', result: unknown): void {
    const checkoutId = String(payload.checkout_id ?? ''), agentId = String(payload.agent_id ?? '');
    const m = this.member(checkoutId, agentId);
    if (!m || m.pack_state !== 'packing') return;
    if (state === 'done') {
      this.db.prepare("UPDATE checkout_members SET pack_state='staged', staged_at=?, pack=?, pack_error=NULL WHERE checkout_id=? AND agent_id=?").run(this.now(), JSON.stringify(screenPackResult('pack', 'done', result)), checkoutId, agentId);
      const r = result as PackResult;
      this.audit.event(sys, 'checkout.pack_staged', { kind: 'checkout', id: checkoutId }, { agent: agentId, pc: machineId, size: r.size, chunks: r.chunks, memory_files: r.memory_files, branches: r.branches });
      return;
    }
    const code = (result as { code?: unknown } | null)?.code;
    const why = (PACK_ERRORS as readonly string[]).includes(code as string) ? code as string : 'upload_failed';
    const size = (result as { size?: unknown } | null)?.size;
    this.db.prepare("UPDATE checkout_members SET pack_state='failed', pack_error=?, pack=? WHERE checkout_id=? AND agent_id=?")
      .run(why, typeof size === 'number' ? JSON.stringify({ size }) : null, checkoutId, agentId);
    this.dropChunks(checkoutId, agentId);
    this.audit.event(sys, 'checkout.pack_failed', { kind: 'checkout', id: checkoutId }, { agent: agentId, pc: machineId, error: why });
  }

  // ───── the end of a member's pack ─────
  /** At the member's accepted resume (inside the consume transaction): its chunks go. */
  resumed(c: CheckoutRow, agentId: string): void {
    const m = this.member(c.id, agentId);
    if (!m || m.mode !== 'soul_data') return;
    this.db.prepare("UPDATE checkout_members SET pack_state='unpacked', held_credential_id=NULL WHERE checkout_id=? AND agent_id=?").run(c.id, agentId);
    this.dropChunks(c.id, agentId);
  }
  /** Cancel or expiry of the transfer: every pack and the target's key go, the held keys of members that haven't resumed come back. */
  ended(c: CheckoutRow): void {
    for (const m of this.members(c.id)) {
      if (m.pack_state === 'unpacked') continue;
      this.unhold(c.id, m);
      this.dropChunks(c.id, m.agent_id);
    }
    this.ports.cancel(c.id, 'pack', null, 'The transfer ended, so this pack stopped.');
    this.dropKey(c);
  }
  /** The transfer restored: the target's key goes. */
  restored(c: CheckoutRow): void {
    for (const m of this.members(c.id)) this.dropChunks(c.id, m.agent_id);
    this.dropKey(c);
  }
  private dropKey(c: CheckoutRow): void {
    const k = this.db.prepare('SELECT machine_id FROM transfer_keys WHERE checkout_id=?').get(c.id) as { machine_id: string } | undefined;
    this.ports.cancel(c.id, 'transfer_key', null, 'The transfer ended.');
    if (!k) return;
    this.db.prepare('DELETE FROM transfer_keys WHERE checkout_id=?').run(c.id);
    try { this.ports.queue(k.machine_id, 'transfer_key', { checkout_id: c.id, action: 'drop' }); } catch { /* the connector deletes its key after 72 hours on its own */ }
  }
  /**
   * Go on as Soul only (§7): a member whose pack failed or isn't staged yet moves without its data. Its pack order ends, any
   * chunks go and its old key comes back until confirm; its unmerged work stays on its old PC. Refused once its restore picked up its key.
   */
  soulOnly(checkoutId: string, agentId: string, actor: Actor): void {
    tx(this.db, () => {
      const c = this.co.mustCheckout(checkoutId), m = this.member(checkoutId, agentId);
      if (!['ready', 'rendered', 'restoring'].includes(c.status)) throw err('invalid_state', `The checkout is ${c.status}.`);
      if (!m) throw err('not_found', 'That agent is not in this transfer.');
      if (m.mode !== 'soul_data' || m.pack_state === 'unpacked') throw err('invalid_state', 'This member already moves as Soul only, or has resumed.');
      const picked = c.request_id ? this.db.prepare("SELECT 1 x FROM onboarding_slots WHERE request_id=? AND agent_id=? AND credential_id IS NOT NULL AND status<>'closed'").get(c.request_id, agentId) : null;
      if (picked) throw err('invalid_state', "The member's restore has picked up its key; cancel the transfer to change it.");
      this.unhold(checkoutId, m);
      this.dropChunks(checkoutId, agentId);
      this.ports.cancel(checkoutId, 'pack', agentId, 'The operator moved this member as Soul only.');
      this.db.prepare("UPDATE checkout_members SET mode='soul' WHERE checkout_id=? AND agent_id=?").run(checkoutId, agentId);
      this.audit.event(actor, 'checkout.pack_soul_only', { kind: 'checkout', id: checkoutId }, { agent: agentId, was: m.pack_state, error: m.pack_error });
    });
  }
  /** The sweep (Teams.tick): members past the 10 minutes get their pack; a pack staged 24 hours ago expires that member. */
  sweep(now = this.now()): void {
    const open = this.db.prepare("SELECT DISTINCT m.checkout_id id FROM checkout_members m JOIN checkouts c ON c.id=m.checkout_id WHERE m.mode='soul_data' AND m.pack_state='stopping' AND m.stop_due<=? AND c.status IN ('ready','rendered','restoring')").all(now) as { id: string }[];
    for (const r of open) { try { this.advance(r.id, now); } catch (e) { console.error('pack advance failed', r.id, e); } }
    const old = this.db.prepare("SELECT m.checkout_id, m.agent_id FROM checkout_members m JOIN checkouts c ON c.id=m.checkout_id WHERE m.mode='soul_data' AND m.pack_state='staged' AND m.staged_at<=? AND c.status IN ('rendered','restoring')").all(now - PACK_KEEP_MS) as { checkout_id: string; agent_id: string }[];
    for (const r of old) {
      try {
        tx(this.db, () => {
          const m = this.member(r.checkout_id, r.agent_id);
          if (!m || m.pack_state !== 'staged') return;
          this.unhold(r.checkout_id, m);
          this.dropChunks(r.checkout_id, r.agent_id);
          this.db.prepare("UPDATE checkout_members SET pack_state='expired' WHERE checkout_id=? AND agent_id=?").run(r.checkout_id, r.agent_id);
          this.audit.event(sys, 'checkout.pack_expired', { kind: 'checkout', id: r.checkout_id }, { agent: r.agent_id });
          this.co.dropMember(r.checkout_id, r.agent_id, 'its pack was not picked up within 24 hours', sys);
        });
      } catch (e) { console.error('pack expiry failed', r.checkout_id, e); }
    }
  }
  /**
   * A member's chunk rows go; their blobs are left to the blob sweep (safety/retention.ts), which deletes a blob only once
   * nothing names it: files, shares, idea attachments, skills, conflicts and these rows. The bytes are ciphertext either way.
   */
  private dropChunks(checkoutId: string, agentId: string): void {
    this.db.prepare('DELETE FROM transfer_pack_chunks WHERE checkout_id=? AND agent_id=?').run(checkoutId, agentId);
  }

  // ───── what the target's restore and the console read ─────
  /** Per Soul and data member, what the target needs to fetch and open its pack (no secret: ids, numbers and the sender's public half). */
  restoreInfo(checkoutId: string): Record<string, { state: PackState | null; size?: number; sha256?: string; chunks?: number; ephemeral?: string; salt?: string; branch?: string | null; memory_files?: number; left_count?: number; no_git?: boolean }> {
    const out: Record<string, { state: PackState | null; size?: number; sha256?: string; chunks?: number; ephemeral?: string; salt?: string; branch?: string | null; memory_files?: number; left_count?: number; no_git?: boolean }> = {};
    for (const m of this.members(checkoutId)) {
      const p = m.pack_state === 'staged' ? parse<PackResult | null>(m.pack, null) : null;
      out[m.agent_id] = p ? { state: m.pack_state, size: p.size, sha256: p.sha256, chunks: p.chunks, ephemeral: p.ephemeral, salt: p.salt, branch: p.branch, memory_files: p.memory_files, left_count: p.left_count ?? 0, no_git: p.no_git === true } : { state: m.pack_state };
    }
    return out;
  }
  /** The Soul and data members whose pack isn't staged yet: pickup waits for them (pack_pending). */
  pending(checkoutId: string): string[] {
    // An expired member has left the transfer (dropMember): the others' pickup no longer waits for it.
    return this.members(checkoutId).filter((m) => m.pack_state !== 'staged' && m.pack_state !== 'unpacked' && m.pack_state !== 'expired').map((m) => m.agent_id);
  }
  /** The Checkout screen's line per member (§7). */
  view(checkoutId: string): PackView[] {
    return this.members(checkoutId).map((m) => {
      const p = parse<Partial<PackResult> | null>(m.pack, null);
      return { agent_id: m.agent_id, state: m.pack_state, error: m.pack_error, size: typeof p?.size === 'number' ? p.size : null, memory_files: typeof p?.memory_files === 'number' ? p.memory_files : null,
        branches: typeof p?.branches === 'number' ? p.branches : null, wip: p?.wip === true, no_git: p?.no_git === true, memory_names: Array.isArray(p?.memory_names) ? p.memory_names : [],
        left: Array.isArray(p?.left) ? p.left : [], left_count: typeof p?.left_count === 'number' ? p.left_count : 0,
        stop_due: m.stop_due, staged_at: m.staged_at, expires_at: m.staged_at ? m.staged_at + PACK_KEEP_MS : null };
    });
  }
}
