/** Phase 3 admin routes: conversation monitor (F3). Registered inside the authenticated /api scope; read-only. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import { Audit, type Actor } from '../audit/audit.js';
import type { Messaging } from '../messaging/messaging.js';
import { fromOf, OPERATOR_POST_MAX_CHARS, type MessageRow } from '../messaging/messaging.js';
import { isAdmin } from '../audit/audit.js';
import { adminOnly } from './scopes.js';

/** The newest messages a room export carries; an older tail is left out and the export says so. */
export const EXPORT_MAX_MESSAGES = 20000;

export interface Phase3Deps { db: Db; keys: Keys; messaging: Messaging }

type Msg = { id: string; room_id: string; seq: number; sender_agent_id: string | null; sender_user_id?: string | null; kind: string; body: string; reply_to: string | null; size_bytes: number; created_at: number; redacted_at: number | null; client_msg_id: string | null };
const msgView = (m: Msg, operator: string | null = null) => ({ id: m.id, room_id: m.room_id, seq: m.seq, from: fromOf({ sender_agent_id: m.sender_agent_id, sender_user_id: m.sender_user_id ?? null }), ...(m.sender_user_id ? { operator } : {}), kind: m.kind, content: m.redacted_at ? '' : m.body, reply_to: m.reply_to, size_bytes: m.size_bytes, created_at: m.created_at, redacted: !!m.redacted_at });

export function registerPhase3(api: FastifyInstance, d: Phase3Deps, actor: (r: FastifyRequest) => Actor): void {
  const { db, keys, messaging } = d;
  // Audit only inserts into the append-only table, so an instance over the same db records exactly like the hub's.
  const audit = new Audit(db);
  const view = (m: Msg) => msgView(m, messaging.operatorName({ sender_user_id: m.sender_user_id ?? null }));
  const label = (id: string | null) => (id ? keys.agent(id)?.label ?? null : null);
  const roomView = (r: { id: string; kind: string; name: string | null; direct_key: string | null; last_seq: number; created_at: number; archived_at: number | null }, member: { room(id: string): string | null } | null = null) => {
    const members = messaging.members(r.id).map((m) => ({ agent_id: m.agent_id, label: label(m.agent_id), role: m.role }));
    const last = db.prepare('SELECT * FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT 1').get(r.id) as unknown as Msg | undefined;
    const c = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(size_bytes),0) b FROM messages WHERE room_id=?').get(r.id) as { n: number; b: number };
    const names = r.direct_key ? r.direct_key.split('|').map((a) => label(a) ?? a).join(' / ') : null;
    // A team room says its team and project. A member reaches only rooms of teams in their granted projects, so what they see here is inside their scope.
    const tm = db.prepare('SELECT t.id, t.name, p.id pid, p.key pkey, p.name pname FROM teams t LEFT JOIN projects p ON p.id=t.project_id WHERE t.room_id=?').get(r.id) as { id: string; name: string; pid: string | null; pkey: string | null; pname: string | null } | undefined;
    const team = tm && (!member || member.room(r.id)) ? { id: tm.id, name: tm.name } : null;
    const project = team && tm!.pid ? { id: tm!.pid, key: tm!.pkey, name: tm!.pname } : null;
    return { id: r.id, kind: r.kind, name: r.name ?? names, team, project, participants: r.direct_key ? r.direct_key.split('|') : null, members, message_count: c.n, bytes: c.b, last_message: last ? msgView(last) : null, created_at: r.created_at, archived: !!r.archived_at };
  };
  // A room a member may not see answers exactly like an unknown room (§2).
  const roomOr404 = (id: string, req?: FastifyRequest) => { const r = messaging.room(id); if (!r || (req?.member && !req.member.room(r.id))) throw new KeyError('not_found', 'conversation not found'); return r; };
  const q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
  const int = (v: string | undefined, def: number, min: number, max: number) => { const n = Number(v); return Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : def; };

  api.get('/api/conversations', async (req) => {
    const seen = req.member ? req.member.rooms() : null;
    const only = seen ? (seen.length ? `WHERE r.id IN (${seen.map(() => '?').join(',')})` : 'WHERE 0') : '';
    const rooms = db.prepare(`SELECT r.* FROM rooms r LEFT JOIN (SELECT room_id, MAX(created_at) t FROM messages GROUP BY room_id) m ON m.room_id=r.id ${only} ORDER BY COALESCE(m.t, r.created_at) DESC`).all(...(seen ?? [])) as never[];
    return { conversations: rooms.map((r) => roomView(r, req.member ?? null)) };
  });

  api.get('/api/conversations/:roomId/messages', async (req) => {
    const r = roomOr404((req.params as { roomId: string }).roomId, req);
    const before = q(req).before ? int(q(req).before, 0, 1, Number.MAX_SAFE_INTEGER) : undefined, limit = int(q(req).limit, 50, 1, 200);
    const rows = messaging.history(r.id, before, limit + 1) as unknown as Msg[];
    const more = rows.length > limit;
    const items = more ? rows.slice(1) : rows;
    return { room: roomView(r), messages: items.map(view), more, next_before: more ? items[0]!.seq : null };
  });

  // The operator posts in a team room (docs/connector.md, "The operator posts in a team room"). A human admin only, with CSRF (the /api hook): an agent never
  // reaches this route, and no agent tool sets sender_user_id. Team rooms only: a direct room is two agents' own conversation.
  const postable = (req: FastifyRequest) => {
    const a = actor(req);
    if (!isAdmin(a) || req.member) throw adminOnly();
    const r = messaging.room((req.params as { roomId: string }).roomId);
    if (!r) throw new KeyError('not_found', 'conversation not found');
    if (r.kind !== 'team') throw new KeyError('invalid_argument', "The operator posts in team rooms only. To reach one agent, mention its @label in the team room.");
    if (r.archived_at) throw new KeyError('invalid_state', 'This conversation is archived.');
    return { a, r };
  };
  const bodyOf = (req: FastifyRequest) => {
    const b = (req.body ?? {}) as { body?: unknown; reply_to?: unknown; client_msg_id?: unknown };
    const text = typeof b.body === 'string' ? b.body.split(String.fromCharCode(13, 10)).join(String.fromCharCode(10)).trim() : '';
    if (!text) throw new KeyError('invalid_argument', 'Write a message first.');
    if ([...text].length > OPERATOR_POST_MAX_CHARS) throw new KeyError('invalid_argument', `A post takes at most ${OPERATOR_POST_MAX_CHARS} characters.`);
    const reply = typeof b.reply_to === 'string' && b.reply_to ? b.reply_to : null;
    const cid = typeof b.client_msg_id === 'string' ? b.client_msg_id : '';
    return { text, reply, cid };
  };
  const preview = (roomId: string, text: string, reply: string | null) => {
    const m = { id: 'preview', room_id: roomId, seq: 0, sender_agent_id: null, sender_user_id: 'preview', sender_credential_id: null, client_msg_id: null, kind: 'system', body: text, reply_to: reply, size_bytes: 0, created_at: 0, redacted_at: null } as MessageRow;
    const ids = messaging.wakes(m);
    const total = messaging.members(roomId).length;
    return { wakes: ids.map((id) => ({ agent_id: id, label: label(id) })), all: ids.length === total, members: total };
  };
  api.post('/api/conversations/:roomId/messages', async (req) => {
    const { a, r } = postable(req);
    const { text, reply, cid } = bodyOf(req);
    if (!/^[A-Za-z0-9_.:-]{8,100}$/.test(cid)) throw new KeyError('invalid_argument', 'client_msg_id is required (8 to 100 letters, digits or . : _ -).');
    const dup = messaging.findOperatorDuplicate(a.id!, cid);
    if (dup) return { message: view(dup), duplicate: true, ...preview(r.id, dup.body, dup.reply_to) };
    if (reply) { const to = messaging.message(reply); if (!to || to.room_id !== r.id) throw new KeyError('invalid_argument', 'reply_to is not a message in this conversation.'); }
    const wait = messaging.operatorRate(a.id!);
    if (wait !== null) throw new KeyError('rate_limited', `Too many posts. Try again in ${wait} second${wait === 1 ? '' : 's'}.`);
    const m = messaging.insert({ roomId: r.id, agentId: null, userId: a.id!, credId: null, kind: 'system', body: text, replyTo: reply, clientMsgId: cid });
    // The room and the length, never the text.
    audit.event(a, 'message.operator_post', { kind: 'room', id: r.id }, { message_id: m.id, length: [...text].length });
    return { message: view(m as unknown as Msg), duplicate: false, ...preview(r.id, text, reply) };
  });
  // Whom a post would wake, before it is sent (each wake is a paid agent turn).
  api.post('/api/conversations/:roomId/wake-preview', async (req) => {
    const { r } = postable(req);
    const b = (req.body ?? {}) as { body?: unknown; reply_to?: unknown };
    return preview(r.id, typeof b.body === 'string' ? b.body : '', typeof b.reply_to === 'string' && b.reply_to ? b.reply_to : null);
  });

  api.get('/api/messages/search', async (req) => {
    const text = (q(req).q ?? '').trim();
    if (!text) throw new KeyError('invalid_argument', 'q is required');
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // A member's search runs inside the rooms they see, before the limit (§2).
    const seen = req.member ? req.member.rooms() : null;
    const only = seen ? (seen.length ? ` AND room_id IN (${seen.map(() => '?').join(',')})` : ' AND 0') : '';
    const rows = db.prepare(`SELECT * FROM messages WHERE redacted_at IS NULL AND body LIKE ? ESCAPE '\\'${only} ORDER BY created_at DESC, rowid DESC LIMIT 200`).all(like, ...(seen ?? [])) as unknown as Msg[];
    return { query: text, messages: rows.map(view) };
  });

  api.get('/api/conversations/:roomId/export', async (req, reply) => {
    const r = roomOr404((req.params as { roomId: string }).roomId, req);
    // Exports need may_export on the room's project (§1.2).
    const project = req.member ? req.member.room(r.id) : null;
    if (req.member && !req.member.mayExport(project)) throw new KeyError('export_denied', 'Exports are not part of your access to this project.');
    const rows = (db.prepare('SELECT * FROM messages WHERE room_id=? ORDER BY seq DESC LIMIT ?').all(r.id, EXPORT_MAX_MESSAGES + 1) as unknown as Msg[]).reverse();
    const truncated = rows.length > EXPORT_MAX_MESSAGES;
    if (truncated) rows.shift(); // the oldest one past the cap
    // A member's export is audited (see the optional module documentation); the admin's is not.
    if (req.member) audit.event(actor(req), 'export.read', { kind: 'room', id: r.id }, { what: 'conversation', project_id: project, messages: rows.length, truncated });
    reply.header('content-disposition', `attachment; filename="${r.id}.json"`);
    return { exported_at: Date.now(), room: roomView(r), messages: rows.map(view), truncated, ...(truncated ? { note: `Only the newest ${EXPORT_MAX_MESSAGES} messages are exported; older ones are left out.` } : {}) };
  });
}
