/** Rooms, messages, delivery cursors and the in-process wake-up for bounded waits (SPECIFICATION F3, design/08 "Agents and messages"). */
import { EventEmitter } from 'node:events';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { hubMade, type Links } from '../links/links.js';
import type { Rule } from '../policy/engine.js';
import { authorize } from '../policy/engine.js';
import { beyondDirect, type OwnerScope } from '../policy/ownerScope.js';
import { randomToken } from '../util/crypto.js';

export const MAX_BODY_BYTES = 64 * 1024;
export const MESSAGE_KINDS = ['text', 'proposal', 'review_request', 'agreement', 'task_update'] as const;

export interface RoomRow { id: string; kind: 'direct' | 'group' | 'team'; team_id: string | null; name: string | null; direct_key: string | null; last_seq: number; archived_at: number | null; created_at: number }
export interface MessageRow {
  id: string; room_id: string; seq: number; sender_agent_id: string | null; /** The human admin who posted it from the console; null for an agent's message and for a hub message. Never set by an agent. */ sender_user_id: string | null; sender_credential_id: string | null; client_msg_id: string | null;
  kind: string; body: string; reply_to: string | null; size_bytes: number; created_at: number; redacted_at: number | null;
}

/** Who sent a message: an agent, the operator (a human admin's console post) or the hub (a system message). The one place that decides. */
export type Sender = { kind: 'agent'; id: string } | { kind: 'operator'; user_id: string } | { kind: 'hub' };
export const senderOf = (m: Pick<MessageRow, 'sender_agent_id' | 'sender_user_id'>): Sender =>
  m.sender_agent_id ? { kind: 'agent', id: m.sender_agent_id } : m.sender_user_id ? { kind: 'operator', user_id: m.sender_user_id } : { kind: 'hub' };
/** The `from` a reader sees: the agent's id, `operator` or `hub`. */
export const fromOf = (m: Pick<MessageRow, 'sender_agent_id' | 'sender_user_id'>): string => { const s = senderOf(m); return s.kind === 'agent' ? s.id : s.kind; };
/** An operator's words carry the operator's trust (L0, as an answer to team_ask does); an agent's and the hub's messages stay L2 data. */
export const trustOf = (m: Pick<MessageRow, 'sender_agent_id' | 'sender_user_id'>): 'L0' | 'L2' => (senderOf(m).kind === 'operator' ? 'L0' : 'L2');
export const OPERATOR_POST_MAX_CHARS = 8000;
export const OPERATOR_POSTS_PER_MINUTE = 10;
/** An agent is woken by operator posts at most once in this long; the posts still wait for it as unread messages. */
export const OPERATOR_WAKE_COALESCE_MS = 60_000;

export const envelope = (m: MessageRow) => ({
  trust: trustOf(m), from: fromOf(m), kind: m.kind, content: m.redacted_at ? '' : m.body, seq: m.seq, room_id: m.room_id,
  message_id: m.id, reply_to: m.reply_to, created_at: m.created_at, ...(m.redacted_at ? { redacted: true } : {}),
});

export class Messaging {
  private readonly em = new EventEmitter();
  private waiters = new Set<() => void>();
  private _closed = false;
  /** Set by Teams: fed every stored message so team members get it as a work item. */
  onInsert: ((m: MessageRow) => void) | null = null;
  /**
   * Set in app.ts: a stored message and the members it wakes, for the connector's delivery orders (an agent's are L2:
   * rate-limited there). See `wakes` for who that is.
   */
  onSent: ((m: MessageRow, recipients: string[]) => void) | null = null;
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly links: Links) { this.em.setMaxListeners(0); }

  // ───── permissions ─────
  /**
   * Implicit rules from links with grants_messaging: bidirectional send and receive, tagged "link:". The hub's Chief of Staff
   * links carry direct messages and nothing else, so they count only for 'direct' (the default): pass 'other' when deciding
   * what else follows from messaging someone (handing them a share, adding them to a room). For direct messages such a link
   * also brings the message tools, which a team without message grants gives its coordinator none of; a deny rule still wins.
   */
  linkRules(agentId: string, use: 'direct' | 'other' = 'direct'): Rule[] {
    const out: Rule[] = [];
    for (const l of this.links.list(agentId)) {
      if (!l.grants_messaging) continue;
      if (hubMade(l)) {
        if (use === 'other') continue;
        for (const tool of ['tool:message_*', 'tool:agent_list']) out.push({ id: `link:${l.id}`, effect: 'allow', actions: ['tool.invoke'], resource: tool, note: `link ${l.kind}` });
      }
      const other = l.from_agent_id === agentId ? l.to_agent_id : l.from_agent_id;
      out.push({ id: `link:${l.id}`, effect: 'allow', actions: ['message.send', 'message.receive'], resource: `agent:${other}`, note: `link ${l.kind}` });
    }
    return out;
  }
  /** May this agent (any of its usable session keys, plus links) do this? Used for the receiving side, which has no login in this request. */
  agentAllows(agentId: string, action: string, resource: string, use: 'direct' | 'other' = 'direct'): boolean {
    const link = this.linkRules(agentId, use), owners = use === 'other' ? beyondDirect(this.owners(agentId)) : this.owners(agentId);
    const creds = this.keys.credentials({ kind: 'session_key', agentId }).filter((c) => !['revoked', 'expired'].includes(this.keys.effectiveStatus(c)));
    return creds.some((c) => authorize([...this.keys.rulesFor(c.id), ...link], owners, action, resource).allowed);
  }
  /** Owner ceilings for the receiving side (docs/authorization.md#owner-enforcement); set by app.ts. */
  ownerScope: OwnerScope | null = null;
  private owners(agentId: string) { return this.ownerScope ? this.ownerScope.cap(agentId, []) : []; }

  /**
   * May this agent read this room: membership plus grants, as message_read decides. `login` gives a live login's
   * rules and app cap; without it, any usable session key of the agent counts (the receiving side, which has no
   * login in this request). Work-queue delivery checks this too, so a room member without read rights gets nothing.
   */
  mayRead(agentId: string, room: RoomRow, login?: { rules: Rule[]; cap: Rule[] }): boolean {
    if (!this.isMember(room.id, agentId)) return false;
    const link = this.linkRules(agentId), other = room.kind === 'direct' ? this.otherOf(room, agentId) : null;
    const ok = (rules: Rule[], cap: Rule[]) => {
      const all = [...rules, ...link];
      if (room.kind === 'direct') return !!other && (authorize(all, cap, 'message.receive', `agent:${other}`).allowed || authorize(all, cap, 'message.send', `agent:${other}`).allowed);
      return authorize(all, cap, 'room.read_history', `room:${room.id}`).allowed;
    };
    if (login) return ok(login.rules, login.cap);
    return this.keys.credentials({ kind: 'session_key', agentId }).filter((c) => !['revoked', 'expired'].includes(this.keys.effectiveStatus(c)))
      .some((c) => ok(this.keys.rulesFor(c.id), this.owners(agentId)));
  }

  // ───── rooms ─────
  room(id: string): RoomRow | null { return (this.db.prepare('SELECT * FROM rooms WHERE id=?').get(id) as unknown as RoomRow) ?? null; }
  isMember(roomId: string, agentId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM room_memberships WHERE room_id=? AND agent_id=? AND left_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(roomId, agentId, Date.now());
  }
  members(roomId: string): { agent_id: string; role: string; joined_at: number }[] {
    return this.db.prepare('SELECT agent_id, role, joined_at FROM room_memberships WHERE room_id=? AND left_at IS NULL ORDER BY joined_at').all(roomId) as never;
  }
  addMember(roomId: string, agentId: string, role: 'owner' | 'member', invitedBy: string | null): boolean {
    if (this.isMember(roomId, agentId)) return false;
    this.db.prepare('INSERT INTO room_memberships(room_id,agent_id,role,joined_at,invited_by) VALUES (?,?,?,?,?)').run(roomId, agentId, role, Date.now(), invitedBy);
    this.em.emit(`rooms:${agentId}`); // a waiting message_read of this agent also watches its new room
    return true;
  }
  directKey(a: string, b: string): string { return [a, b].sort().join('|'); }
  findDirect(a: string, b: string): RoomRow | null {
    return (this.db.prepare('SELECT * FROM rooms WHERE direct_key=?').get(this.directKey(a, b)) as unknown as RoomRow) ?? null;
  }
  ensureDirect(a: string, b: string): RoomRow {
    return tx(this.db, () => {
      let r = this.findDirect(a, b);
      if (!r) {
        const id = `room_${randomToken(10)}`;
        this.db.prepare("INSERT INTO rooms(id,kind,direct_key,created_by_agent,created_at) VALUES (?,'direct',?,?,?)").run(id, this.directKey(a, b), a, Date.now());
        r = this.room(id)!;
      }
      this.addMember(r.id, a, 'member', null); this.addMember(r.id, b, 'member', null);
      return r;
    });
  }
  createGroup(name: string, creator: string): RoomRow {
    const id = `room_${randomToken(10)}`;
    tx(this.db, () => {
      this.db.prepare("INSERT INTO rooms(id,kind,name,created_by_agent,created_at) VALUES (?,'group',?,?,?)").run(id, name, creator, Date.now());
      this.addMember(id, creator, 'owner', null);
    });
    return this.room(id)!;
  }
  /** The other participant of a direct room. */
  otherOf(room: RoomRow, me: string): string | null { return room.direct_key ? room.direct_key.split('|').find((x) => x !== me) ?? null : null; }
  memberRooms(agentId: string): RoomRow[] {
    return this.db.prepare(`SELECT r.* FROM rooms r JOIN room_memberships m ON m.room_id=r.id AND m.agent_id=? AND m.left_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>?)
      WHERE r.archived_at IS NULL ORDER BY r.created_at`).all(agentId, Date.now()) as never;
  }
  groupRooms(): RoomRow[] { return this.db.prepare("SELECT * FROM rooms WHERE kind='group' AND archived_at IS NULL ORDER BY created_at").all() as never; }
  leave(roomId: string, agentId: string): void { this.db.prepare('UPDATE room_memberships SET left_at=? WHERE room_id=? AND agent_id=? AND left_at IS NULL').run(Date.now(), roomId, agentId); }

  // ───── sending ─────
  findDuplicate(credId: string, clientMsgId: string): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE sender_credential_id=? AND client_msg_id=?').get(credId, clientMsgId) as unknown as MessageRow) ?? null;
  }
  /**
   * Who a stored message wakes through the connector (docs/connector.md, delivery orders). The operator's or the hub's message:
   * every member. An agent's message: in a direct room the other member; in any other room only the members it addresses, by
   * an @mention of their label (exact, any letter case, not inside a longer word or label) or by replying to their message.
   * Never the sender. The others still get the message as unread at their next prompt.
   */
  wakes(m: MessageRow): string[] {
    const members = this.members(m.room_id).map((x) => x.agent_id).filter((a) => a !== m.sender_agent_id);
    const sender = senderOf(m), room = this.room(m.room_id);
    if (sender.kind === 'hub') return members;
    if (room?.kind === 'team' && room.team_id) return this.teamWakes(m, members, room.team_id);
    if (sender.kind === 'operator') return []; // an operator post is for team rooms only
    if (room?.kind === 'direct') return members;
    return this.addressed(m, members);
  }
  /**
   * A message in a team's room (an operator's or an agent's) wakes only the members it concerns: those it addresses (an @mention of their
   * label, or a reply to their message) and the assignee and reviewer of every task of the team whose id it names. When it concerns no one, the
   * team's coordinators, so a plain message always reaches someone. The team's "wake everyone" switch wakes every member. The rest read it
   * at their next turn as unread.
   */
  private teamWakes(m: MessageRow, members: string[], teamId: string): string[] {
    if ((this.db.prepare('SELECT wake_all FROM teams WHERE id=?').get(teamId) as { wake_all: number } | undefined)?.wake_all) return members;
    const hit = new Set(this.addressed(m, members));
    for (const id of new Set(m.body.match(/(?<![a-z0-9_])task_[a-z0-9]{6,32}(?![a-z0-9_])/g) ?? [])) {
      const t = this.db.prepare('SELECT assignee_agent_id a, reviewer_agent_id r FROM tasks WHERE id=? AND team_id=?').get(id, teamId) as { a: string | null; r: string | null } | undefined;
      for (const x of [t?.a, t?.r]) if (x && members.includes(x)) hit.add(x);
    }
    if (hit.size) return members.filter((a) => hit.has(a));
    const coord = new Set((this.db.prepare("SELECT agent_id FROM team_members WHERE team_id=? AND role='coordinator' AND removed_at IS NULL").all(teamId) as { agent_id: string }[]).map((x) => x.agent_id));
    return members.filter((a) => coord.has(a));
  }
  /** The members a message addresses: by an @mention of their label, or by replying to their message (the one rule agents and the operator share). */
  addressed(m: MessageRow, members: string[]): string[] {
    const replied = m.reply_to ? this.message(m.reply_to)?.sender_agent_id ?? null : null;
    const body = m.body.toLowerCase();
    return members.filter((a) => {
      if (a === replied) return true;
      const label = this.keys.agent(a)?.label?.trim().toLowerCase();
      if (!label) return false;
      const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(String.raw`(^|[^\p{L}\p{N}_@-])@${esc}(?![\p{L}\p{N}_-])`, 'u').test(body);
    });
  }
  /** The operator's display name for a message (their sign-in name), or null when it is not an operator post. */
  operatorName(m: Pick<MessageRow, 'sender_user_id'>): string | null {
    if (!m.sender_user_id) return null;
    return (this.db.prepare('SELECT username FROM admin_users WHERE id=?').get(m.sender_user_id) as { username: string } | undefined)?.username ?? 'operator';
  }
  /** A retry of the same console post (same user, same client_msg_id) answers the message it already stored. */
  findOperatorDuplicate(userId: string, clientMsgId: string): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE sender_user_id=? AND client_msg_id=?').get(userId, clientMsgId) as unknown as MessageRow) ?? null;
  }
  private opPosts = new Map<string, number[]>();
  /** Counts one operator post against the user's per-minute allowance; seconds to wait when over it, else null. */
  operatorRate(userId: string, now = Date.now()): number | null {
    const recent = (this.opPosts.get(userId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= OPERATOR_POSTS_PER_MINUTE) { this.opPosts.set(userId, recent); return Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000)); }
    recent.push(now); this.opPosts.set(userId, recent);
    return null;
  }
  private opWoken = new Map<string, number>();
  /** Drops the agents an operator post already woke within the last minute (their unread count still shows the message). */
  private coalesce(m: MessageRow, to: string[], now = Date.now()): string[] {
    if (!m.sender_user_id) return to;
    return to.filter((a) => { const k = `${m.room_id}:${a}`; const last = this.opWoken.get(k); if (last !== undefined && now - last < OPERATOR_WAKE_COALESCE_MS) return false; this.opWoken.set(k, now); return true; });
  }
  message(id: string): MessageRow | null { return (this.db.prepare('SELECT * FROM messages WHERE id=?').get(id) as unknown as MessageRow) ?? null; }
  /** Count one message against the key's hourly allowance. Returns seconds to wait when over the limit, else null. */
  rateCheck(credId: string, limit: number, now = Date.now()): number | null {
    const H = 3600_000, w = Math.floor(now / H) * H, scope = `cred:${credId}`;
    const row = this.db.prepare("SELECT count FROM usage_counters WHERE scope=? AND metric='messages' AND window_start=?").get(scope, w) as { count: number } | undefined;
    if ((row?.count ?? 0) >= limit) return Math.max(1, Math.ceil((w + H - now) / 1000));
    this.db.prepare("INSERT INTO usage_counters(scope,metric,window_start,count) VALUES (?,'messages',?,1) ON CONFLICT(scope,metric,window_start) DO UPDATE SET count=count+1").run(scope, w);
    this.db.prepare("DELETE FROM usage_counters WHERE metric='messages' AND window_start<?").run(w - 2 * H);
    return null;
  }
  insert(o: { roomId: string; /** null: the operator or the hub wrote it */ agentId: string | null; /** The admin who posted it (the console route only); never from an agent's tool. */ userId?: string; credId: string | null; kind: string; body: string; replyTo: string | null; clientMsgId: string }): MessageRow {
    const m = tx(this.db, () => {
      const seq = (this.db.prepare('SELECT last_seq FROM rooms WHERE id=?').get(o.roomId) as { last_seq: number }).last_seq + 1;
      this.db.prepare('UPDATE rooms SET last_seq=? WHERE id=?').run(seq, o.roomId);
      const id = `msg_${randomToken(10)}`;
      this.db.prepare('INSERT INTO messages(id,room_id,seq,sender_agent_id,sender_user_id,sender_credential_id,client_msg_id,kind,body,reply_to,size_bytes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, o.roomId, seq, o.agentId, o.userId ?? null, o.credId, o.clientMsgId, o.kind, o.body, o.replyTo, Buffer.byteLength(o.body), Date.now());
      return this.message(id)!;
    });
    this.onInsert?.(m);
    try { this.onSent?.(m, this.coalesce(m, this.wakes(m))); } catch { /* delivery never blocks a message */ }
    this.em.emit(`message:${m.room_id}`);
    return m;
  }

  // ───── reading ─────
  /** Messages after each room's delivered position for this login (or after `since`), not my own. */
  pending(tokenHash: string, agentId: string, roomIds: string[], limit: number, since?: number): { items: MessageRow[]; more: boolean } {
    if (roomIds.length === 0) return { items: [], more: false };
    const ph = roomIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT m.* FROM messages m LEFT JOIN message_delivery_cursors c ON c.token_hash=? AND c.room_id=m.room_id
      WHERE m.room_id IN (${ph}) AND m.seq > ${since === undefined ? 'COALESCE(c.delivered_seq,0)' : '?'} AND m.sender_agent_id IS NOT ?
      ORDER BY m.rowid LIMIT ?`).all(tokenHash, ...roomIds, ...(since === undefined ? [] : [since]), agentId, limit + 1) as unknown as MessageRow[];
    return { items: rows.slice(0, limit), more: rows.length > limit };
  }
  advance(tokenHash: string, agentId: string, delivered: Record<string, number>): void {
    for (const [room, seq] of Object.entries(delivered)) {
      this.db.prepare(`INSERT INTO message_delivery_cursors(agent_id,token_hash,room_id,delivered_seq,acked_seq,updated_at) VALUES (?,?,?,?,0,?)
        ON CONFLICT(token_hash,room_id) DO UPDATE SET delivered_seq=MAX(delivered_seq,excluded.delivered_seq), updated_at=excluded.updated_at`).run(agentId, tokenHash, room, seq, Date.now());
    }
  }
  ack(tokenHash: string, agentId: string, acked: Record<string, number>): number {
    let n = 0;
    for (const [room, seq] of Object.entries(acked)) {
      const r = this.room(room);
      if (!r || !this.isMember(room, agentId)) continue;
      const s = Math.min(seq, r.last_seq);
      this.db.prepare(`INSERT INTO message_delivery_cursors(agent_id,token_hash,room_id,delivered_seq,acked_seq,updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(token_hash,room_id) DO UPDATE SET acked_seq=MAX(acked_seq,excluded.acked_seq), delivered_seq=MAX(delivered_seq,excluded.acked_seq), updated_at=excluded.updated_at`).run(agentId, tokenHash, room, s, s, Date.now());
      n++;
    }
    return n;
  }
  /** This login's delivered position in one room (0 when it has read nothing there). */
  deliveredSeq(tokenHash: string, roomId: string): number {
    return (this.db.prepare('SELECT delivered_seq s FROM message_delivery_cursors WHERE token_hash=? AND room_id=?').get(tokenHash, roomId) as { s: number } | undefined)?.s ?? 0;
  }
  /**
   * Delivered positions of this login in the rooms it has not acknowledged that far. A room acknowledged up to its
   * delivered position is left out: acknowledging it again changes nothing, and leaving it out keeps the cursor short.
   */
  cursorOf(tokenHash: string): Record<string, number> {
    const o: Record<string, number> = {};
    for (const r of this.db.prepare('SELECT room_id, delivered_seq FROM message_delivery_cursors WHERE token_hash=? AND delivered_seq>acked_seq').all(tokenHash) as { room_id: string; delivered_seq: number }[]) o[r.room_id] = r.delivered_seq;
    return o;
  }
  /**
   * The next_cursor for message_read: the positions inline while they stay short, otherwise a snapshot id bound to this
   * login (`s1.<id>`), so message_ack can always take its own cursor however many rooms the agent is in.
   */
  cursorFor(tokenHash: string): string {
    const rooms = this.cursorOf(tokenHash);
    const inline = encodeCursor(rooms);
    if (inline.length <= INLINE_CURSOR_MAX) return inline;
    const id = Number(this.db.prepare('INSERT INTO message_ack_snapshots(token_hash,rooms,created_at) VALUES (?,?,?)').run(tokenHash, JSON.stringify(rooms), Date.now()).lastInsertRowid);
    this.db.prepare('DELETE FROM message_ack_snapshots WHERE token_hash=? AND id NOT IN (SELECT id FROM message_ack_snapshots WHERE token_hash=? ORDER BY id DESC LIMIT ?)').run(tokenHash, tokenHash, SNAPSHOTS_KEPT);
    return `${SNAPSHOT_PREFIX}${id}`;
  }
  /** Positions a cursor stands for: an inline cursor (any login's, as before), or a snapshot of this login's. Null if neither. */
  resolveCursor(tokenHash: string, cursor: string): Record<string, number> | null {
    if (!cursor.startsWith(SNAPSHOT_PREFIX)) return decodeCursor(cursor);
    const id = cursor.slice(SNAPSHOT_PREFIX.length);
    if (!/^[1-9]\d{0,15}$/.test(id)) return null;
    const row = this.db.prepare('SELECT rooms FROM message_ack_snapshots WHERE id=? AND token_hash=?').get(Number(id), tokenHash) as { rooms: string } | undefined;
    return row ? positions(JSON.parse(row.rooms)) : null;
  }
  unread(tokenHash: string, agentId: string, roomId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) n FROM messages m LEFT JOIN message_delivery_cursors c ON c.token_hash=? AND c.room_id=m.room_id
      WHERE m.room_id=? AND m.seq>COALESCE(c.delivered_seq,0) AND m.sender_agent_id IS NOT ?`).get(tokenHash, roomId, agentId) as { n: number }).n;
  }
  history(roomId: string, before: number | undefined, limit: number): MessageRow[] {
    const rows = this.db.prepare(`SELECT * FROM messages WHERE room_id=? ${before === undefined ? '' : 'AND seq<?'} ORDER BY seq DESC LIMIT ?`)
      .all(roomId, ...(before === undefined ? [] : [before]), limit) as unknown as MessageRow[];
    return rows.reverse();
  }

  // ───── wake-up ─────
  /** Resolves when any message is stored, after `ms`, or when the server shuts down. */
  /** Wait for a message in one of these rooms or for the agent joining a room (only those waiters wake), or the timeout. */
  wait(ms: number, roomIds: string[], agentId: string): Promise<void> {
    return new Promise((resolve) => {
      const evs = [...roomIds.map((r) => `message:${r}`), `rooms:${agentId}`];
      const done = () => { clearTimeout(t); for (const e of evs) this.em.off(e, done); this.waiters.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      for (const e of evs) this.em.on(e, done);
      this.waiters.add(done);
    });
  }
  get closed(): boolean { return this._closed; }
  releaseAll(): void { this._closed = true; for (const w of [...this.waiters]) w(); }
}

/** Longest inline cursor; longer ones become snapshot ids. Well under message_ack's 4,000-character argument limit. */
export const INLINE_CURSOR_MAX = 2000;
/** Snapshot cursors kept per login; an older one is refused and the agent reads again. */
export const SNAPSHOTS_KEPT = 16;
const SNAPSHOT_PREFIX = 's1.';
export const encodeCursor = (m: Record<string, number>): string => Buffer.from(JSON.stringify(m)).toString('base64url');
export function decodeCursor(c: string): Record<string, number> | null {
  try { return positions(JSON.parse(Buffer.from(c, 'base64url').toString('utf8'))); } catch { return null; }
}
function positions(o: unknown): Record<string, number> | null {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(o)) { if (!Number.isInteger(v) || (v as number) < 0) return null; out[k] = v as number; }
  return out;
}
