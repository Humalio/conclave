import { tx, type Db } from '../db/db.js';
import { newId } from '../util/ids.js';
import { OFFLINE_ALERT, expected, waitingTurns } from '../connector/offlineWork.js';
import { attribution } from './attribution.js';
import { peopleOf } from '../modules/people.js';
import { auditEntry, mustHaveCategory } from './categories.js';

/** Under test (Vitest, or NODE_ENV=test) an action with no category throws. */
const STRICT = !!process.env['VITEST'] || process.env['NODE_ENV'] === 'test';
const UNCATEGORIZED = new Set<string>();

/** `via`: a routed act (TeamApprovals.act, modules/people.ts), recorded in the event details as `via` and `via_team`. */
type Via = { via: string; team: string };
/**
 * Who did it. A console user is kind 'admin' with a role ('admin' or 'member'): audit_events
 * keeps actor_kind 'admin' for every console user (the table is append-only); the Users module marks a member's rows (People.markMemberEvent). The
 * console always sets the role; a kind 'admin' actor without one is the admin. Service code tells the admin from a
 * member with isAdmin(), never with the kind alone.
 */
export type Actor = { kind: 'admin' | 'agent' | 'system'; id: string | null; role?: 'admin' | 'member'; via?: Via };

/** The admin: a console user who is not a member. A member (another person of the hub) is kind 'admin' too, with role 'member'. */
export const isAdmin = (a: Actor): boolean => a.kind === 'admin' && a.role !== 'member';

/** Conclave key and token shapes (exported for the vault copy's page filter, mirror.ts). */
export const SECRET = /ah[_\W]{0,4}(?:app|ses|tok|brg|set|dsc|rly)[_\W]{0,4}[a-z2-7_]{6,}/gi;
/** A fresh copy of SECRET for other modules (a shared /g regex keeps lastIndex between .test() calls). */
export const secretPattern = (): RegExp => new RegExp(SECRET.source, SECRET.flags);

/** Remove anything that looks like a key or token, and truncate long strings. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '…';
  if (typeof value === 'string') {
    const s = value.replace(SECRET, '[redacted]');
    return s.length > 300 ? `${s.slice(0, 300)}…(${s.length} chars)` : s;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /key|token|secret|password|totp/i.test(k) ? '[redacted]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export const ALERT_DEDUPE_MS = 3600_000;
/** At most this many entries in a digest alert's list; the count keeps going. */
export const DIGEST_MAX = 200;

/**
 * Alerts that wait for a decision (docs/security.md, Alerts): each type names the row it waits on, as a condition on the
 * alert's subject that holds while that row still waits. Once it no longer holds (the proposal is decided, the task is
 * unblocked, the row is gone) the alert has nothing left to ask, and settle() closes it.
 */
export const SETTLES: Record<string, string> = {
  bp_proposal: "SELECT 1 FROM bp_proposals WHERE id=a.subject AND status='open'",
  bp_replan: "SELECT 1 FROM bp_replans WHERE id=a.subject AND status='open'",
  onboarding_request: "SELECT 1 FROM onboarding_requests WHERE id=a.subject AND state='submitted'",
  recruit_request: "SELECT 1 FROM recruit_requests WHERE team_id=a.subject AND status='pending'",
  checkpoint: "SELECT 1 FROM tasks WHERE id=a.subject AND status='approved' AND approval_requested=1",
  task_blocked: "SELECT 1 FROM tasks WHERE id=a.subject AND status='blocked'",
  // Overdue until the assignee gives news (progress, submit) or the task moves on; a later lapse raises a new one. Only a
  // started task can be overdue: a queued one (assigned, changes_requested) has no deadline (migration 0107).
  task_overdue: "SELECT 1 FROM tasks WHERE id=a.subject AND status='in_progress' AND overdue_at IS NOT NULL",
  // A PC whose Claude Code is not signed in, while the latest run of any of its agents says so.
  claude_signed_out: "SELECT 1 FROM wake_runs_by_pc w WHERE w.machine_id=a.subject AND w.problem='claude_signed_out'",
  // A PC offline while its agents hold work, until it checks in again or none of that work waits on it any more.
  [OFFLINE_ALERT]: `SELECT 1 FROM connector_reports r WHERE r.machine_id=a.subject AND r.last_check_in_at<a.created_at AND ${expected('a.subject')}
    AND EXISTS (SELECT 1 ${waitingTurns('a.subject')})`,
  // A restoring checkout past due, until the operator finishes or cancels it.
  checkout_overdue: "SELECT 1 FROM checkouts WHERE id=a.subject AND status='restoring' AND overdue_at IS NOT NULL",
  // A stalled member, only while the reported team still has an overdue work turn and warnings enabled.
  stalled_member: `SELECT 1 FROM team_members m JOIN teams t ON t.id=m.team_id
    WHERE m.agent_id=a.subject AND m.removed_at IS NULL AND m.role<>'stakeholder'
      AND COALESCE(m.away_until,0)<=unixepoch('subsec')*1000 AND t.status='running' AND t.stall_warnings=1
      AND COALESCE(json_extract(a.details,'$.team_id')=t.id, json_extract(a.details,'$.team')=t.name, 1)
      AND EXISTS (SELECT 1 FROM task_turns u WHERE u.team_id=t.id AND u.holder_agent_id=m.agent_id
        AND u.phase='work' AND u.closed_at IS NULL AND u.overdue_at IS NOT NULL)`,
  // A PC that refused a connector update because a file did not match its signature, until its next update goes through.
  connector_update_refused: "SELECT 1 FROM connector_update_results u WHERE u.machine_id=a.subject AND u.ok=0",
  // An overlap can stop on logout, revocation or idle expiry. Keep the report in history once the live overlap ends.
  concurrent_use: `SELECT 1 FROM session_tokens s WHERE s.session_credential_id=a.subject
    AND s.revoked_at IS NULL AND s.suspended_at IS NULL AND s.expires_at>unixepoch('subsec')*1000
    LIMIT 1 OFFSET 1`,
  agent_two_live_bindings: `SELECT DISTINCT s.run_ref FROM session_tokens s JOIN credentials c ON c.id=s.session_credential_id
    WHERE c.agent_id=a.subject AND s.scope='turn' AND s.revoked_at IS NULL AND s.suspended_at IS NULL
      AND s.expires_at>unixepoch('subsec')*1000
    LIMIT 1 OFFSET 1`,
};

export class Audit {
  /** Set by the alert engine: sees every authentication event. */
  onAuth?: (e: { subject: string; outcome: string; source: string | null; keyId: string | null }) => void;
  constructor(private readonly db: Db) {}

  /** Told after each event is recorded (the vault copy schedules a team's pages). Must not throw or write. */
  onEvent?: (action: string, target: { kind: string; id: string } | null, details: unknown) => void;
  event(actor: Actor, action: string, target: { kind: string; id: string } | null, details?: unknown): void {
    // Every action has a category (categories.ts). Under test a missing one throws, so a suite catches it; a running hub
    // records the event anyway and says so once, because an audit row must never cost the action it records.
    if (!auditEntry(action)) {
      if (STRICT) mustHaveCategory(action);
      else if (!UNCATEGORIZED.has(action)) { UNCATEGORIZED.add(action); console.error(`audit: the action ${action} has no category`); }
    }
    try { this.onEvent?.(action, target, details); } catch { /* the vault copy must never break an action */ }
    const asObject = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : v === undefined ? {} : { details: v });
    if (actor.via) details = { ...asObject(details), via: actor.via.via, via_team: actor.via.team };
    // A call the hub makes for an agent (the Assistant): the agent did it, for the operator it ran as.
    const forAgent = attribution.getStore();
    if (forAgent && actor.kind === 'admin' && actor.id === forAgent.operatorId) {
      actor = { kind: 'agent', id: forAgent.agentId };
      details = { ...asObject(details), ...forAgent.details };
    }
    const insert = () => this.db.prepare('INSERT INTO audit_events(actor_kind,actor_id,action,target_kind,target_id,details,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(actor.kind, actor.id, action, target?.kind ?? null, target?.id ?? null, details === undefined ? null : JSON.stringify(redact(details)), Date.now());
    // A member's row and its mark are written together, so no member event is ever left unmarked.
    if (actor.kind === 'admin' && actor.role === 'member') tx(this.db, () => peopleOf(this.db).markMemberEvent(Number(insert().lastInsertRowid)));
    else insert();
  }

  auth(e: { subject: 'app_key' | 'session_key' | 'admin'; credentialId?: string | null; adminId?: string | null; keyId?: string | null; outcome: string; source?: string | null }): void {
    this.db.prepare('INSERT INTO authentication_events(id,subject_kind,credential_id,admin_id,key_id_presented,outcome,source,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(newId.event(), e.subject, e.credentialId ?? null, e.adminId ?? null, e.keyId ?? null, e.outcome, e.source ?? null, Date.now());
    try { this.onAuth?.({ subject: e.subject, outcome: e.outcome, source: e.source ?? null, keyId: e.keyId ?? null }); } catch { /* alerting must never break a login */ }
  }

  invocation(i: { credentialId: string | null; appCredentialId: string | null; agentId: string | null; machineId: string | null; tool: string; args: unknown; result: string; errorCode: string | null; durationMs: number; resultBytes?: number }): void {
    this.db.prepare('INSERT INTO tool_invocations(id,credential_id,app_credential_id,agent_id,machine_id,tool,args_summary,result,error_code,duration_ms,result_bytes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(newId.invocation(), i.credentialId, i.appCredentialId, i.agentId, i.machineId, i.tool, JSON.stringify(redact(i.args)), i.result, i.errorCode, Math.round(i.durationMs), i.resultBytes ?? null, Date.now());
  }

  access(a: { credentialId: string; agentId: string; path: string; action: string; allowed: boolean; ruleId: string | null; revision?: string | null }): void {
    this.db.prepare('INSERT INTO resource_access_events(id,credential_id,agent_id,path,action,decision,rule_id,revision,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(newId.event(), a.credentialId, a.agentId, a.path, a.action, a.allowed ? 'allow' : 'deny', a.ruleId, a.revision ?? null, Date.now());
  }

  /**
   * Raise an alert. A repeat of the same type and subject while one is still open or acknowledged
   * bumps its repeat count within an hour, or for the whole episode when a live condition settles the alert.
   */
  alert(severity: 'info' | 'warning' | 'critical', type: string, subject: string | null, details?: unknown, opts: { dedupeWhileOpen?: boolean; team?: { id: string; name: string } } = {}): { id: string; repeated: boolean } {
    const now = Date.now();
    const scope = opts.team;
    const prev = this.db.prepare(`SELECT id, details FROM security_alerts WHERE type=? AND subject IS ?
      AND status IN ('open','acknowledged') AND updated_at>?
      AND (? IS NULL OR COALESCE(json_extract(details,'$.team_id')=?, json_extract(details,'$.team')=?))
      ORDER BY updated_at DESC LIMIT 1`)
      .get(type, subject, opts.dedupeWhileOpen ? 0 : now - ALERT_DEDUPE_MS, scope?.id ?? null, scope?.id ?? null, scope?.name ?? null) as { id: string; details: string | null } | undefined;
    if (prev) {
      const d = prev.details ? JSON.parse(prev.details) as Record<string, unknown> : {};
      d.repeats = (typeof d.repeats === 'number' ? d.repeats : 1) + 1;
      d.last_seen_at = now;
      if (scope) { d.team_id = scope.id; d.team = scope.name; }
      this.db.prepare('UPDATE security_alerts SET details=?, updated_at=? WHERE id=?').run(JSON.stringify(d), now, prev.id);
      return { id: prev.id, repeated: true };
    }
    const id = newId.alert();
    this.db.prepare('INSERT INTO security_alerts(id,severity,type,subject,details,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, severity, type, subject, details === undefined ? null : JSON.stringify(redact(details)), 'open', now, now);
    return { id, repeated: false };
  }

  /**
   * A digest: one alert per type and subject (for example a team and a day) whose `details[field]` list grows. New entries
   * join the open or acknowledged one, without repeats; a closed one starts a new alert.
   */
  digest(severity: 'info' | 'warning' | 'critical', type: string, subject: string, details: Record<string, unknown>, field: string, add: string[]): string {
    const prev = this.db.prepare("SELECT id, details FROM security_alerts WHERE type=? AND subject=? AND status IN ('open','acknowledged') ORDER BY created_at DESC LIMIT 1").get(type, subject) as { id: string; details: string | null } | undefined;
    if (!prev) {
      const id = newId.alert(), now = Date.now();
      this.db.prepare('INSERT INTO security_alerts(id,severity,type,subject,details,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, severity, type, subject, JSON.stringify(redact({ ...details, [field]: [...new Set(add)].slice(0, DIGEST_MAX), count: new Set(add).size })), 'open', now, now);
      return id;
    }
    const d = prev.details ? JSON.parse(prev.details) as Record<string, unknown> : {};
    const had = Array.isArray(d[field]) ? (d[field] as string[]) : [];
    const fresh = add.filter((x) => !had.includes(x));
    const list = [...had, ...fresh];
    this.db.prepare('UPDATE security_alerts SET details=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(redact({ ...d, ...details, [field]: list.slice(0, DIGEST_MAX), count: (typeof d.count === 'number' ? d.count : had.length) + fresh.length })), Date.now(), prev.id);
    return prev.id;
  }

  /**
   * Close the open or acknowledged alerts of `type` (every type in SETTLES when left out), for `subject` only when given,
   * whose row no longer waits for a decision. Called where a decision is made, and once at start (the sweep). Returns
   * how many it closed.
   */
  settle(type?: string, subject?: string | null): number {
    let n = 0;
    for (const [t, waits] of Object.entries(SETTLES)) {
      if (type !== undefined && t !== type) continue;
      n += Number(this.db.prepare(`UPDATE security_alerts AS a SET status='closed', updated_at=? WHERE a.type=? AND a.status IN ('open','acknowledged') ${subject === undefined ? '' : 'AND a.subject IS ?'} AND NOT EXISTS (${waits})`)
        .run(Date.now(), t, ...(subject === undefined ? [] : [subject])).changes);
    }
    return n;
  }
}
