/**
 * The operator's side of the Assistant (docs/assistant.md, "Operator routes"): who holds the role, the chat, Undo and
 * cards. Every route here is an administrator console route tagged never, so the Assistant cannot call one.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { ASSISTANT_LIMITS, type RequestRow, type RoleRow } from '../assistant/assistant.js';
import type { Operator } from '../assistant/changes.js';
import type { AssistantService } from '../assistant/service.js';
import { KeyError } from '../keys/keys.js';
import { sha256Hex } from '../util/crypto.js';
import { recheckAdmin, type ResetDeps } from './resetApi.js';

export type AssistantApiDeps = Pick<ResetDeps, 'db' | 'audit' | 'loginLimit' | 'users'> & { assistant: AssistantService };

const PAGE = 20;
const secondFactor = { password: z.string().max(1024), totp: z.string().max(20).optional() };

export function registerAssistantApi(api: FastifyInstance, d: AssistantApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { db, audit } = d;
  const { core, changes, cards, onboarding } = d.assistant;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  /** The operator's own console session, which an Undo and a confirmed card run with. */
  const operator = (req: FastifyRequest): Operator => ({ actor: actor(req), adminId: req.admin!.id,
    headers: { cookie: String(req.headers.cookie ?? ''), 'x-csrf-token': String(req.headers['x-csrf-token'] ?? '') } });

  const userName = (id: string) => (db.prepare('SELECT COALESCE(display_name, username) n FROM admin_users WHERE id=?').get(id) as { n: string } | undefined)?.n ?? id;
  /** The role as the operator reads it: where its power sits, and what to notice about that. */
  const roleView = (r: RoleRow, viewer: string) => {
    const agent = core.keys.agent(r.agent_id);
    // The PC its keys are bound to, and the PC of any app key it is signed in through now.
    const pcs = db.prepare(`SELECT m.id, m.name FROM credentials c JOIN machines m ON m.id=COALESCE(c.bound_machine_id, c.machine_id)
        WHERE c.agent_id=? AND c.status='active'
      UNION SELECT m.id, m.name FROM session_tokens t JOIN credentials c ON c.id=t.session_credential_id
        JOIN credentials a ON a.id=t.app_credential_id JOIN machines m ON m.id=a.machine_id
        WHERE c.agent_id=? AND t.revoked_at IS NULL AND t.expires_at>?
      ORDER BY 2, 1`).all(r.agent_id, r.agent_id, Date.now()) as { id: string; name: string }[];
    const warnings: string[] = [];
    if (agent?.owner_user_id && agent.owner_user_id !== r.granted_by) warnings.push(`This agent's owner is ${userName(agent.owner_user_id)}, not the administrator who gave the role. Whoever controls its PC can act through it.`);
    return { agent_id: r.agent_id, agent_label: agent?.label ?? r.agent_id, granted_by: r.granted_by, granted_by_name: userName(r.granted_by), granted_at: r.granted_at,
      renewed_at: r.renewed_at, expires_at: r.expires_at, yours: r.granted_by === viewer, standby: core.onStandby(r.agent_id), pcs, warnings };
  };
  const status = (viewer: string) => {
    const r = core.current();
    return { role: r ? roleView(r, viewer) : null, held: changes.held().map((c) => changes.view(c)), cards: cards.open().map((c) => cards.view(c)) };
  };

  const requestView = (q: RequestRow) => ({
    id: q.id, conversation_id: q.conversation_id, agent_id: q.agent_id, admin_id: q.admin_id, text: q.text, allow_changes: !!q.allow_changes, sent_at: q.created_at, delivered_at: q.delivered_at,
    usable_until: q.voided_at === null ? core.until(q) : null, voided: q.void_reason, changes_made: q.changes,
    replies: db.prepare('SELECT id, agent_id, text, created_at FROM assistant_replies WHERE request_id=? ORDER BY created_at, rowid').all(q.id),
    changes: changes.forRequest(q.id).map((c) => changes.view(c)), cards: cards.forRequest(q.id).map((c) => cards.view(c)),
    prompts: onboarding.forRequest(q.id).map((p) => ({ change_id: p.change_id, pc: p.pc, expires_at: p.expires_at })),
  });

  api.get('/api/assistant', async (req) => status(req.admin!.id));

  api.put('/api/assistant/role', async (req) => {
    const b = body(z.object({ agent_id: z.string().min(1).max(100), ...secondFactor }).strict(), req);
    await recheckAdmin(d, req, b.password, b.totp);
    core.give(b.agent_id, req.admin!.id, actor(req));
    return status(req.admin!.id);
  });
  api.post('/api/assistant/role/renew', async (req) => {
    const b = body(z.object(secondFactor).strict(), req);
    await recheckAdmin(d, req, b.password, b.totp);
    core.renew(req.admin!.id, actor(req));
    return status(req.admin!.id);
  });
  api.delete('/api/assistant/role', async (req) => {
    core.revoke(actor(req));
    return status(req.admin!.id);
  });

  // scope: current is the operator's open conversation; earlier is the operator's own requests outside it (cleared
  // conversations and their chats from before conversations), read-only in the console; without it, every request as before.
  api.get('/api/assistant/requests', async (req) => {
    const q = z.object({ before: z.coerce.number().int().optional(), before_id: z.string().min(1).max(100).optional(),
      scope: z.enum(['current', 'earlier']).optional() }).refine((p) => p.before_id === undefined || p.before !== undefined).parse(req.query ?? {});
    const where: string[] = [], args: (string | number)[] = [];
    if (q.scope) { where.push(q.scope === 'current' ? 'conversation_id=?' : 'admin_id=? AND (conversation_id IS NULL OR conversation_id<>?)'); args.push(...(q.scope === 'earlier' ? [req.admin!.id] : []), core.conversation(req.admin!.id).id); }
    if (q.before !== undefined) {
      if (q.before_id === undefined) { where.push('created_at<?'); args.push(q.before); }
      else {
        where.push('(created_at, rowid) < (?, COALESCE((SELECT rowid FROM assistant_requests WHERE id=? AND created_at=?), 0))');
        args.push(q.before, q.before_id, q.before);
      }
    }
    const rows = db.prepare(`SELECT * FROM assistant_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args, PAGE + 1) as unknown as RequestRow[];
    const page = rows.slice(0, PAGE);
    const boundary = rows.length > PAGE ? page.at(-1) : undefined;
    return { requests: page.map(requestView), before: boundary?.created_at ?? null, before_id: boundary?.id ?? null,
      request_minutes: ASSISTANT_LIMITS.requestMs / 60_000 };
  });
  // The only way a request comes to exist: a signed-in console session sends it.
  api.post('/api/assistant/requests', async (req) => {
    const b = body(z.object({ text: z.string().max(ASSISTANT_LIMITS.requestText), allow_changes: z.boolean(), conversation_id: z.string().min(1).max(100).optional(),
      submission_key: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/).optional(), recover_existing: z.literal(true).optional() }).strict(), req);
    const sid = req.cookies['ah_admin'];
    if (!sid) throw new KeyError('denied', 'Only a signed-in console session sends a request.');
    const q = core.send({ text: b.text, allowChanges: b.allow_changes, adminId: req.admin!.id, conversationId: b.conversation_id,
      submissionKey: b.submission_key, recoverExisting: b.recover_existing, sessionHash: Buffer.from(sha256Hex(sid), 'hex') }, actor(req));
    return { request: requestView(q) };
  });
  // The operator's open conversation (ADR-028), the same on every device, as one row of the Requests list: its last message
  // and the chip it shows. Needs you: a card of its waits for the operator; Waiting: its last message has no answer yet;
  // Done: answered, nothing pending. Working is not used for the Assistant. Like every route here, an administrator's only.
  const conversationView = (adminId: string) => {
    const c = core.conversation(adminId);
    const rows = db.prepare('SELECT * FROM assistant_requests WHERE conversation_id=? ORDER BY created_at, rowid').all(c.id) as unknown as RequestRow[];
    const last = rows.at(-1);
    const lastReply = last ? db.prepare('SELECT MAX(created_at) t FROM assistant_replies WHERE request_id=?').get(last.id) as { t: number | null } : { t: null };
    const needs = rows.some((q) => cards.forRequest(q.id).some((x) => x.status === 'open' && x.expires_at > core.clock()));
    const state = !last ? null : needs ? 'needs_you' : lastReply.t === null && last.voided_at === null ? 'waiting' : 'done';
    return { id: c.id, started_at: c.started_at, state, last_text: last?.text ?? null, last_at: last ? Math.max(last.created_at, lastReply.t ?? 0) : null,
      done_at: state === 'done' ? lastReply.t ?? last!.created_at : null, requests: rows.length,
      earlier: (db.prepare('SELECT COUNT(*) n FROM assistant_requests WHERE admin_id=? AND (conversation_id IS NULL OR conversation_id<>?)').get(adminId, c.id) as { n: number }).n };
  };
  api.get('/api/assistant/conversation', async (req) => ({ conversation: conversationView(req.admin!.id) }));
  // Clear: a new conversation for every device; the old one is hidden, never deleted, and requests to teams and agents stay.
  api.post('/api/assistant/conversation/clear', async (req) => {
    const b = body(z.object({ conversation_id: z.string().min(1).max(100).optional() }).strict(), req);
    if (!b.conversation_id) throw new KeyError('invalid_argument', 'Refresh the Assistant conversation before clearing it.');
    const { alreadyCleared } = core.clear(req.admin!.id, b.conversation_id, actor(req));
    return { conversation: conversationView(req.admin!.id), already_cleared: alreadyCleared };
  });

  // The PC prompts made for a request: each holds an enrolment code, so they are answered to the operator only.
  api.get('/api/assistant/requests/:id/prompt', async (req) => {
    if (!core.request(idOf(req))) throw new KeyError('not_found', 'No such request.');
    return { prompts: onboarding.forRequest(idOf(req)) };
  });

  api.post('/api/assistant/changes/:id/undo', async (req) => ({ change: changes.view(await changes.undo(idOf(req), operator(req))) }));
  api.post('/api/assistant/changes/:id/apply-now', async (req) => {
    const c = await changes.release(idOf(req));
    audit.event(actor(req), 'assistant.apply_now', { kind: 'assistant_change', id: c.id }, { summary: c.summary, request: c.request_id, agent: c.agent_id, status: c.status });
    return { change: changes.view(c) };
  });

  api.get('/api/assistant/cards', async () => ({ cards: cards.list().map((c) => cards.view(c)) }));
  api.post('/api/assistant/cards/:id/confirm', async (req) => {
    const x = await cards.confirm(idOf(req), operator(req));
    return { card: cards.view(x.card), result: x.result ?? null };
  });
  api.post('/api/assistant/cards/:id/decline', async (req) => ({ card: cards.view(cards.decline(idOf(req), operator(req))) }));
}
