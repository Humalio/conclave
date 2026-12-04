/** Admin routes for access requests, temporary grants, lockdown scopes, alert actions, shares and channels, and the audit export. */
import { AUDIT_CSV_COLUMNS, auditCsvCell, EXPORT_CAP, exportScope, readLog, sendLogExport } from '../audit/list.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Audit, Actor } from '../audit/audit.js';
import { redact } from '../audit/audit.js';
import type { Access } from '../access/access.js';
import type { Lockdown } from '../safety/lockdown.js';
import { LOCK_KINDS } from '../safety/lockdown.js';
import type { Alerts } from '../safety/alerts.js';
import type { Shares } from '../shares/shares.js';
import type { Channels } from '../channels/channels.js';
import type { Maintenance } from '../safety/retention.js';
import type { TeamApprovals } from '../modules/people.js';
import { parseDuration, DEFAULT_GRANT_S, MAX_GRANT_S } from '../access/access.js';
import { pathMatches } from '../policy/engine.js';
import { VaultError, type Vault } from '../vault/vault.js';

export interface Phase5Deps { approvals?: TeamApprovals; db: Db; keys: Keys; audit: Audit; access: Access; vault: Vault; lockdown: Lockdown; alerts: Alerts; shares: Shares; channels: Channels; maintenance: Maintenance }

const dur = z.union([z.string().max(10), z.number()]).optional();
const READ_ACTIONS = new Set(['fs.read', 'fs.list', 'fs.search', 'fs.download']);
const UNAVAILABLE_PATH = 'The hub cannot open this exact vault path. Check the name or sync the file, then try again.';
const q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
const when = (v: string | undefined, name: string): number | null => {
  if (v === undefined || v === '') return null;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (Number.isNaN(n)) throw new KeyError('invalid_argument', `${name} must be a timestamp (ms) or an ISO date`);
  return n;
};

export function registerPhase5(api: FastifyInstance, d: Phase5Deps, actor: (req: FastifyRequest) => Actor): void {
  const { db, keys, audit, access, vault, lockdown, alerts, shares, channels } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const label = (id: string | null) => (id ? keys.agent(id)?.label ?? id : null);

  // ───── access requests and temporary grants ─────
  // Only an administrator may learn this about an agent-supplied path. Patterns and grants that can create a file
  // describe future access too. A literal read-only approval should point to something the hub can open now.
  const targetUnavailable = async (resource: string, actions: string[]) => {
    if (!resource.startsWith('path:') || resource.includes('*') || !actions.length || !actions.every((a) => READ_ACTIONS.has(a))) return false;
    try {
      const requestedPath = resource.slice(5);
      const { path, rel } = vault.normalise(requestedPath);
      if (!pathMatches(requestedPath, path)) return true;
      await vault.resolve(rel);
      return false;
    } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      return true;
    }
  };
  /** A request as the console shows it. A member gets no key id and no console user id: whoever decided shows as `operator`. */
  const reqView = (req: FastifyRequest, r: ReturnType<Access['get']> & object) => ({
    ...r, agent_label: label(r.agent_id), justification_untrusted: true,
    // Where it was asked from, for the approver: a connector turn names its PC.
    machine_name: r.machine_id ? keys.machine(r.machine_id)?.name ?? null : null,
    ...(req.member ? { credential_id: null, decided_by: r.decided_by ? 'operator' : null } : {}),
  });
  /**
   * Who decides a request (TeamApprovals): the approvers of its team, inside the team's ceiling, checked again at decision time
   * with the grant the approval would create; anything else is the admin's. A member sees only requests routed to them.
   */
  const requestActor = (req: FastifyRequest, id: string, seconds?: number): Actor => {
    const r = access.get(id);
    if (!r) throw new KeyError('not_found', 'request not found');
    if (!d.approvals) return actor(req);
    if (req.member) {
      if (!d.approvals.mayApproveRequest(req.member.userId, r, seconds)) {
        // Visible (routed to them) but the approval asked for more than the ceiling: refuse plainly; anything else reads as unknown.
        if (seconds !== undefined && d.approvals.mayApproveRequest(req.member.userId, r)) throw d.approvals.refusal('That duration is beyond the team ceiling: only an admin can approve it.');
        throw new KeyError('not_found', 'request not found');
      }
      return d.approvals.act(actor(req), req.member, r.team_id ?? null, 'request not found');
    }
    return d.approvals.act(actor(req), undefined, r.team_id && d.approvals.withinCeiling(r) ? r.team_id : null);
  };
  api.get('/api/requests', async (req) => {
    if (!req.member || !d.approvals) return { requests: await Promise.all(access.list(q(req).status).map(async (r) => {
      const warn = req.admin?.role === 'admin' && r.status === 'pending'
        && await targetUnavailable(r.resource, r.actions.filter((a) => !r.unknown_actions.includes(a)));
      return { ...reqView(req, r), ...(warn ? { resource_warning: UNAVAILABLE_PATH } : {}) };
    })) };
    // A member's list: requests of the teams they decide for (in SQL), inside the ceiling, filtered before the limit.
    access.expirePending();
    return { requests: d.approvals.requestsFor(req.member.userId, q(req).status, 200).map((r) => reqView(req, r)) };
  });
  api.post('/api/requests/:id/approve', async (req) => {
    const b = z.object({ duration: dur, narrowed_resource: z.string().max(1024).optional(), actions: z.array(z.string().max(60)).min(1).optional() }).parse(req.body ?? {});
    let who = actor(req);
    if (req.member) {
      const cur = access.get(idOf(req));
      const seconds = parseDuration(b.duration) ?? Math.min(cur?.requested_duration_s ?? DEFAULT_GRANT_S, MAX_GRANT_S);
      who = requestActor(req, idOf(req), seconds);
    } else who = requestActor(req, idOf(req));
    const r = await access.approve(idOf(req), b, who, req.admin?.role === 'admin' ? async (resource, actions) => {
      if (await targetUnavailable(resource, actions)) throw new KeyError('invalid_argument', UNAVAILABLE_PATH);
    } : undefined);
    return { request: reqView(req, r.request), grant_id: r.grant_id, not_after: r.not_after };
  });
  api.post('/api/requests/:id/deny', async (req) => {
    const b = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    return { request: reqView(req, access.deny(idOf(req), b.note ?? null, requestActor(req, idOf(req)))) };
  });
  api.get('/api/grants', async (req) => ({ grants: access.grants(q(req).all === '1') }));
  api.delete('/api/grants/:id', async (req) => { access.revoke(idOf(req), actor(req)); return { ok: true }; });

  // ───── lockdown ─────
  api.get('/api/lockdown', async () => lockdown.list());
  api.post('/api/lockdown', async (req) => {
    const b = z.object({ writes_disabled: z.boolean().optional(), scope: z.enum(LOCK_KINDS as [string, ...string[]]).optional(), id: z.string().max(100).optional(), on: z.boolean().optional() }).parse(req.body ?? {});
    const scope = (b.scope ?? 'writes') as (typeof LOCK_KINDS)[number], on = b.on ?? b.writes_disabled;
    if (on === undefined) throw new KeyError('invalid_argument', 'on (or writes_disabled) is required');
    if (scope === 'agent' && b.id && !keys.agent(b.id)) throw new KeyError('not_found', 'agent not found');
    if (scope === 'pc' && b.id && !keys.machine(b.id)) throw new KeyError('not_found', 'PC not found');
    lockdown.set(scope, b.id, on, actor(req).id);
    audit.event(actor(req), on ? 'lockdown.on' : 'lockdown.off', { kind: 'system', id: scope === 'writes' ? 'emergency.writes_disabled' : `emergency.${scope}_disabled.${b.id}` }, { scope, id: b.id ?? null });
    return lockdown.list();
  });

  // ───── alerts ─────
  api.post('/api/alerts/:id/suspend-key', async (req) => ({ suspended: alerts.suspendKey(idOf(req), actor(req)) }));

  // ───── channels (metadata only) ─────
  api.get('/api/channels', async (req) => {
    const st = q(req).status;
    const rows = (st ? db.prepare('SELECT * FROM data_channels WHERE status=? ORDER BY created_at DESC LIMIT 300').all(st) : db.prepare('SELECT * FROM data_channels ORDER BY created_at DESC LIMIT 300').all()) as unknown as Parameters<Channels['view']>[0][];
    return { channels: rows.map((c) => ({ ...channels.view(c), from_label: label(c.from_agent_id), to_label: label(c.to_agent_id), bytes_moved: c.bytes_moved, created_at: c.created_at, finished_at: c.finished_at })) };
  });
  api.post('/api/channels/:id/close', async (req) => {
    const c = channels.adminClose(idOf(req));
    audit.event(actor(req), 'channel.admin_close', { kind: 'channel', id: c.id }, { status: c.status });
    return { channel: { ...channels.view(c) } };
  });

  // ───── audit export ─────
  api.get('/api/audit/export', async (req, reply) => {
    const query = q(req);
    if (query.paged === '1')
      return sendLogExport(reply,'audit',query.format,(cursor,limit) => readLog(db, 'audit', { ...query, fold:'0', cursor, limit }),query.cursor,
        (sent) => audit.event(actor(req),'audit.export',null,{ log:'audit',format:query.format ?? 'json',...exportScope(query),...sent }));
    const { format = 'json' } = query;
    if (format !== 'json' && format !== 'csv') throw new KeyError('invalid_argument', 'format must be json or csv');
    const from = when(q(req).from, 'from'), to = when(q(req).to, 'to');
    const found = db.prepare('SELECT * FROM audit_events WHERE (? IS NULL OR created_at>=?) AND (? IS NULL OR created_at<=?) ORDER BY id LIMIT ?').all(from, from, to, to, EXPORT_CAP + 1) as Record<string, unknown>[];
    const capped = found.length > EXPORT_CAP, rows = found.slice(0, EXPORT_CAP);
    // details were redacted when written; redact again so nothing slips through an older row.
    const out: Record<string, unknown>[] = rows.map((r) => ({ ...r, details: r.details ? JSON.stringify(redact(JSON.parse(r.details as string))) : null }));
    audit.event(actor(req), 'audit.export', null, { from, to, format, rows: out.length, capped });
    reply.header('x-audit-capped', capped ? 'yes' : 'no');
    if (format === 'json') return reply.header('content-disposition', 'attachment; filename="audit.json"').send({ events: out, capped });
    const csv = [AUDIT_CSV_COLUMNS.join(','), ...out.map((r) => AUDIT_CSV_COLUMNS.map((c) => auditCsvCell(r[c])).join(',')),
      ...(capped ? ['# capped: yes; the first ' + EXPORT_CAP.toLocaleString('en') + ' rows. Narrow from and to, or use the paged export.'] : [])].join('\n') + '\n';
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="audit.csv"').send(csv);
  });
}
