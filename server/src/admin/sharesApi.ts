/** Admin routes for outside shares (Vault module): metadata, versions and feedback, revoke and delete; never file bytes. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Shares } from '../shares/shares.js';
import type { AttachEntry } from '../shares/taskAttachments.js';
import type { Maintenance } from '../safety/retention.js';

/** A file's extension, lower case, without the dot: "" when it has none or it is not a short word (a.tar.gz gives "gz"). */
export const fileExt = (path: string): string => { const n = String(path).split('/').pop() || '', i = n.lastIndexOf('.'); const x = i > 0 ? n.slice(i + 1).toLowerCase() : ''; return /^[a-z0-9]{1,10}$/.test(x) ? x : ''; };

export interface SharesApiDeps { db: Db; keys: Keys; audit: Audit; shares: Shares; maintenance: Maintenance }

export function registerSharesApi(api: FastifyInstance, d: SharesApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { db, keys, audit, shares } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
  const label = (id: string | null) => (id ? keys.agent(id)?.label ?? id : null);
  // Who added a task set's version (share_versions.added_by): an agent, or the operator through the console.
  const adder = (by: string | null | undefined) => (!by ? null : by.startsWith('admin') ? 'The operator' : label(by));
  type TaskOf = { id: string; team_id: string | null; title: string; assignee_agent_id: string | null; reviewer_agent_id: string | null };
  const taskOf = (id: string) => {
    const k = db.prepare('SELECT id, team_id, title, assignee_agent_id, reviewer_agent_id FROM tasks WHERE id=?').get(id) as TaskOf | undefined;
    return k ? { id: k.id, team_id: k.team_id, title: k.title, assignee_label: label(k.assignee_agent_id), reviewer_label: label(k.reviewer_agent_id) } : null;
  };
  // ───── shares (metadata and feedback; never file bytes) ─────
  // A task's share is made by the hub with the task's creator as its author, so its author_label names who uploaded the
  // newest published version instead, and `task` names the task, its assignee and its reviewer.
  // exts: the file extensions in any of its versions, lower case, for the console's file-type filter (names stay out of the list).
  const shareView = (s: NonNullable<ReturnType<Shares['share']>>) => {
    const V = shares.versions(s.id, true), M = V.map((v) => shares.manifestOf(v));
    const uploader = s.task_id ? adder(V.filter((v) => v.status === 'published').at(-1)?.added_by) : null;
    return {
      ...s, author_label: uploader ?? label(s.author_agent_id), recipients: shares.targets(s.id), task: s.task_id ? taskOf(s.task_id) : null,
      versions: V.map((v, i) => ({ version: v.version, status: v.status, note: v.note, total_bytes: v.total_bytes, files: M[i]!.length, upload_kind: v.upload_kind, created_at: v.created_at })),
      exts: [...new Set(M.flat().map((e) => fileExt(e.path)).filter(Boolean))].sort(),
    };
  };
  const mustShare = (id: string) => { const s = shares.share(id); if (!s) throw new KeyError('not_found', 'share not found'); return s; };
  api.get('/api/shares', async (req) => {
    const { status, from, to } = q(req);
    const where: string[] = [], params: (string | number)[] = [];
    if (status) { where.push('status=?'); params.push(status); }
    const dated = from !== undefined || to !== undefined;
    if (dated) {
      if (!from || !to || !/^\d+$/.test(from) || !/^\d+$/.test(to) ||
        !Number.isSafeInteger(Number(from)) || !Number.isSafeInteger(Number(to)) || Number(from) > Number(to)) {
        throw new KeyError('invalid_argument', 'Choose a valid transfer date range.');
      }
      where.push('updated_at BETWEEN ? AND ?');
      params.push(Number(from), Number(to));
    }
    const rows = db.prepare(`SELECT id FROM shares${where.length ? ' WHERE '+where.join(' AND ') : ''}
      ORDER BY ${dated ? 'updated_at' : 'created_at'} DESC, id LIMIT 301`).all(...params) as { id: string }[];
    return { shares: rows.slice(0, 300).map((r) => shareView(shares.share(r.id)!)), ...(dated ? { truncated: rows.length > 300 } : {}) };
  });
  api.get('/api/shares/:id', async (req) => ({ share: shareView(mustShare(idOf(req))) }));
  api.get('/api/shares/:id/versions', async (req) => {
    const s = mustShare(idOf(req));
    return {
      versions: shares.versions(s.id, true).map((v) => ({
        version: v.version, status: v.status, note: v.note, total_bytes: v.total_bytes, upload_kind: v.upload_kind, created_at: v.created_at,
        added_by_label: s.task_id ? adder(v.added_by) : null,
        // A task's files carry the type sniffed from their bytes: the console shows them through the task's byte route.
        files: shares.manifestOf(v).map((e) => ({ path: e.path, size: e.size, ...(s.task_id ? { type: (e as AttachEntry).type ?? 'application/octet-stream' } : {}) })),
      })),
    };
  });
  api.get('/api/shares/:id/feedback', async (req) => ({
    feedback: (db.prepare('SELECT * FROM share_feedback WHERE share_id=? ORDER BY created_at DESC LIMIT 500').all(mustShare(idOf(req)).id) as Record<string, unknown>[]).map((f) => ({ ...f, author_label: label(f.author_agent_id as string), body_untrusted: true })),
  }));
  api.post('/api/shares/:id/revoke', async (req) => {
    const s = mustShare(idOf(req));
    if (s.status === 'revoked') return { share: shareView(s) };
    shares.close(s.id, 'revoked');
    audit.event(actor(req), 'share.revoke', { kind: 'share', id: s.id }, { name: s.name });
    keys.notify(s.author_agent_id, 'share_revoked', `The administrator revoked your share ${s.id}. Recipients can no longer read it.`);
    return { share: shareView(shares.share(s.id)!) };
  });
  api.delete('/api/shares/:id', async (req) => {
    const s = mustShare(idOf(req));
    db.exec('BEGIN IMMEDIATE');
    try { d.maintenance.deleteShareRows([s.id]); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    audit.event(actor(req), 'share.delete', { kind: 'share', id: s.id }, { name: s.name });
    return { ok: true };
  });
}
