/**
 * The console's routes for a task's attachments (docs/specification.md, Tasks "Attachments"; docs/threat-model.md): the
 * list a review shows and the byte route. The operator, and a member only while the task waits for their review as an
 * approver (TeamApprovals); agents read through the share tools. The hub decides
 * how a file is shown from its bytes, never from its name or a type an author gave: PNG, JPEG, GIF and WebP inline;
 * HTML inline only for `as=mockup`, under a CSP that allows no script, network or form; everything else (SVG
 * included) and HTML without `as=mockup` as a download. Every answer carries nosniff, a same-origin resource policy, a
 * private cache and a CSP `sandbox` (an opaque origin even when the URL is opened alone at top level).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Actor, Audit } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { Teams } from '../teams/teams.js';
import type { TeamApprovals } from '../modules/people.js';
import type { TaskAttachments } from '../shares/taskAttachments.js';
import { IMAGE_TYPES, sniff } from '../shares/taskAttachments.js';
import type { VaultStore } from '../vault/store.js';
import { disposition } from '../vault/media.js';

const NOT_FOUND = () => new KeyError('not_found', 'No such attachment.');
const NO_TASK = () => new KeyError('not_found', 'task not found');
const SANDBOX = "sandbox; default-src 'none'";
/** A mockup is static: inline styles, and images and fonts that are data in the file itself. Never script, network, forms or a base URL. */
const MOCKUP_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'";

export interface AttachmentApiDeps { knowledge?: import('../teams/taskKnowledge.js').TaskKnowledge; attachments: TaskAttachments; store: VaultStore; teams: Teams; approvals: TeamApprovals; audit: Audit }

export function registerAttachmentApi(api: FastifyInstance, d: AttachmentApiDeps, actor: (req: FastifyRequest) => Actor): void {
  /**
   * A member reads a task's files only while the task waits for their review: in review, no agent reviewer, and the
   * member an active approver of its team. Checked on every request, so a verdict or a removed seat ends it at once;
   * anything else answers like an unknown task. Returns the actor the read is recorded with (routed), or null for
   * the operator, whose reads are not recorded.
   */
  const reader = (req: FastifyRequest, taskId: string, missing = NOT_FOUND): Actor | null => {
    if (!req.member) return null;
    const t = d.teams.task(taskId);
    if (!t?.team_id || t.status !== 'in_review' || t.reviewer_agent_id || !d.approvals.isApprover(req.member.userId, t.team_id) || d.teams.operatorsReview(taskId)) throw missing();
    return d.approvals.act(actor(req), req.member, t.team_id);
  };

  // The original brief and files appear together in this task's review. A member gets no name of the share a version was copied from.
  api.get('/api/teams/:id/tasks/:taskId/review-files', async (req: FastifyRequest) => {
    const { id, taskId } = req.params as { id: string; taskId: string };
    const t = d.teams.task(taskId);
    if (!t || t.team_id !== id) throw NO_TASK();
    const by = reader(req, t.id, NO_TASK);
    const view = d.attachments.consoleView(t.id), operator_brief = t.operator_brief ?? null;
    const relevant_knowledge = d.knowledge?.console(t.id,t.team_id,req.member,d.approvals) ?? [];
    if (!by) return { attachments: view, operator_brief, relevant_knowledge };
    for (const [role, versions] of [['brief', view.brief ? [view.brief] : []], ['submission', view.rounds]] as const) {
      const share = d.attachments.setOf(t.id, role);
      if (share && versions.length) d.audit.event(by, 'share.read', { kind: 'share', id: share.id }, { task: t.id, role, versions: versions.map((v) => v.version) });
    }
    const own = <V extends { copied_from: unknown }>(v: V) => ({ ...v, copied_from: null });
    return { attachments: { brief: view.brief && own(view.brief), rounds: view.rounds.map(own) }, operator_brief, relevant_knowledge };
  });

  api.get('/api/tasks/:id/attachments/:role/file', async (req: FastifyRequest, reply) => {
    const { id, role } = req.params as { id: string; role: string };
    const query = req.query as Record<string, string | undefined>;
    const by = reader(req, id);
    if (role !== 'brief' && role !== 'submission') throw NOT_FOUND();
    const file = d.attachments.entry(id, role, query.path ?? '', query.v);
    if (!file) throw NOT_FOUND();
    const etag = `"${file.entry.blob_hash}"`;
    const base = (csp: string, kind: 'inline' | 'attachment') => reply.header('Cache-Control', 'private, no-cache').header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'same-origin').header('Content-Security-Policy', csp).header('ETag', etag)
      .header('Content-Disposition', disposition(kind, file.entry.path.split('/').at(-1) ?? 'file'));
    const inm = req.headers['if-none-match'];
    const bytes = await d.store.getBlob(file.entry.blob_hash);
    if (!bytes) throw NOT_FOUND();
    const type = sniff(bytes);
    const inline = IMAGE_TYPES.includes(type) ? type : type === 'text/html' && query.as === 'mockup' ? 'text/html; charset=utf-8' : null;
    base(inline === 'text/html; charset=utf-8' ? MOCKUP_CSP : SANDBOX, inline ? 'inline' : 'attachment');
    if (by && req.method !== 'HEAD') d.audit.event(by, 'task.attachment_read', { kind: 'task', id }, { role, path: file.entry.path, version: file.version });
    if (inm && inm.split(',').map((s) => s.trim().replace(/^W\//, '')).some((t) => t === etag || t === '*')) return reply.code(304).send();
    return reply.code(200).type(inline ?? 'application/octet-stream').header('Content-Length', String(bytes.length)).send(req.method === 'HEAD' ? '' : bytes);
  });
}
