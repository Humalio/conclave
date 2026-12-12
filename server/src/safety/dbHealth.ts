/**
 * Database health (docs/operations.md): the clean-up rules on top of Reset's foreign-key walk, backup first, the audit
 * archive and its forward-only horizon, key tombstones, integrity checks, compaction, daily counts and the run history.
 *
 * Each rule names the tables it may touch. A seed table carries a predicate (what is old and finished); a follower table
 * (null) is any row that hangs off a removed row. A row is a candidate only if every row that points at it is in a table
 * the rule may touch and is itself removable (the guard, built from the schema's own foreign keys). The walk then marks
 * exactly what goes; if it still reaches a table the rule may not touch, the rule is refused, never trimmed.
 */
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import type { ModuleManifest } from '../modules/registry.js';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Keys } from '../keys/keys.js';
import { isTeamCopy, withoutDuplicateRules } from '../keys/keys.js';
import type { Lockdown } from './lockdown.js';
import { diskReading, hubResources } from './hubResources.js';
import { KEEP, RESET_PARTS, Reset } from './reset.js';
import { DEFAULT_RETENTION, type RetentionConfig } from './retention.js';
import { peopleOf } from '../modules/people.js';
import { summarizeContextHistory } from '../connector/contextRollup.js';

const DAY = 86400_000;
export const AUDIT_MIN_DAYS = 365;
const SYSTEM: Actor = { kind: 'system', id: 'db-health' };

export class HealthError extends Error {
  constructor(readonly code: 'invalid_argument' | 'not_found' | 'conflict' | 'locked' | 'refused', message: string) { super(message); }
}

type Pred = (a: string, cutoff: number, now: number) => string;
interface RuleDef {
  key: string; label: string; detail: string; keeps: string; dflt: number; min: number; optIn?: boolean;
  /** No switch and never scheduled: only an operator runs it, from its preview. */
  manual?: boolean;
  /** Tables the rule may touch: a predicate for a seed table, null for a follower. */
  tables?: Record<string, Pred | null>;
  /** Tables whose predicate only limits which rows may go along with a removed parent; they never seed a removal of their own. */
  guardOnly?: string[];
}

const openAlert = (a: string) => `NOT EXISTS (SELECT 1 FROM security_alerts s WHERE s.subject=${a}.id AND s.status='open')`;
const revokedKey: Pred = (a, c) => `${a}.status='revoked' AND ${a}.revoked_at<${c} AND ${openAlert(a)}`;

export const RULES: RuleDef[] = [
  { key: 'audit', label: 'Audit trail', dflt: 365, min: AUDIT_MIN_DAYS,
    detail: 'Audit rows older than this go to a compressed archive beside the backups, with a hash chain that proves it whole, then leave the hub.',
    keeps: 'The last 365 days, and every audit.trimmed record.' },
  { key: 'activity', label: 'Activity log', dflt: 180, min: 30,
    detail: 'Sign-in events, tool calls, file access events, and alerts that are no longer open.',
    keeps: 'Open alerts.',
    tables: {
      authentication_events: (a, c) => `${a}.created_at<${c}`,
      tool_invocations: (a, c) => `${a}.created_at<${c}`,
      resource_access_events: (a, c) => `${a}.created_at<${c}`,
      security_alerts: (a, c) => `${a}.status<>'open' AND ${a}.updated_at<${c}`,
    } },
  { key: 'revoked_keys', label: 'Revoked keys', dflt: 90, min: 30,
    detail: 'Keys revoked longer ago than this, with their logins, read positions and key rules.',
    keeps: 'A tombstone of each key, so its reuse is still refused as revoked and audited; keys with anything they wrote, a pending handover, a checkout successor or an open alert.',
    tables: {
      credentials: revokedKey,
      permission_policies: (a, c) => `${a}.kind='credential' AND ${a}.id IN (SELECT k.policy_id FROM credentials k WHERE ${revokedKey('k', c, 0)})`,
      session_tokens: null, message_delivery_cursors: null, message_ack_snapshots: null, permission_rules: null, policy_versions: null,
    } },
  { key: 'suspended_keys', label: 'Suspended keys', dflt: 180, min: 30, optIn: true, manual: true,
    detail: 'By hand only: you revoke the keys suspended longer than this, each as your own key revoke. They then follow the Revoked keys rule.',
    keeps: 'Keys moved by a checkout, with a pending handover, or with an open alert.' },
  { key: 'finished', label: 'Finished items', dflt: 90, min: 30,
    detail: 'Decided onboarding requests, ended checkouts with their handouts, used or expired enrolment, setup and pairing codes, and key pickups and collections.',
    keeps: 'Anything still open.',
    tables: {
      onboarding_requests: (a, c) => `${a}.state IN ('collected','denied','withdrawn','cancelled') AND ${a}.updated_at<${c}`,
      onboarding_events: null, onboarding_slots: null,
      checkouts: (a, c) => `${a}.status IN ('restored','cancelled','expired') AND ${a}.updated_at<${c}`,
      handouts: null, checkout_scans: null, checkout_members: null,
      enrolment_codes: (a, c, n) => `(${a}.status IN ('confirmed','revoked') OR COALESCE(${a}.expires_at, ${n})<${n}) AND ${a}.created_at<${c}`,
      setup_keys: (a, c) => `${a}.expires_at<${c} AND COALESCE(${a}.pairing_expires_at, 0)<${c}`,
      key_pickups: (a, c, n) => `(${a}.status IN ('used','void') OR ${a}.expires_at<${n}) AND ${a}.created_at<${c}`,
      key_collections: (a, c) => `${a}.status<>'open' AND ${a}.created_at<${c}`,
      key_collect_polls: (a, c) => `${a}.last_at<${c}`,
    } },
  { key: 'stale', label: 'Stale PCs and agents', dflt: 180, min: 90,
    detail: 'Retired PCs with no keys, agents or open orders, and archived agents in no team that never wrote anything.',
    keeps: 'Any agent with a record it wrote: it stays as a named record.',
    tables: {
      machines: (a, c) => `${a}.status='retired' AND COALESCE(${a}.bridge_last_seen_at, ${a}.created_at)<${c}`,
      machine_folders: null, connector_reports: null, connector_update_results: null, connector_usage: null, machine_work: null, message_shown: null, agent_context: null, agent_context_history: null,
      pc_actions: (a) => `${a}.state IN ('done','failed','expired','removed')`,
      agents: (a, c) => `${a}.status='archived' AND COALESCE(${a}.archived_at, ${a}.last_seen_at, ${a}.created_at)<${c} AND COALESCE(${a}.last_seen_at, 0)<${c}`,
      agent_notices: null, agent_links: null, directive_acks: null, directive_reads: null, room_memberships: null,
      credentials: (a) => `${a}.kind='session_key' AND ${a}.first_used_at IS NULL`,
    },
    guardOnly: ['pc_actions', 'credentials'] },
];

/**
 * How many days each Auditing stream keeps its records on the hub, from these rules (docs/operations.md, Auditing): the Audit
 * trail rule for audit events (older ones go to the audit archive), the Activity log rule for tool calls and file access, and
 * none for file revisions, which no rule removes. null while the rule is off. The hourly counts are trimmed with it, and the
 * Auditing footer says it.
 */
export type StreamHorizons = { audit: number | null; calls: number | null; access: number | null; revisions: null };
export function streamHorizons(db: Db): StreamHorizons {
  const days = (key: 'audit' | 'activity') => {
    const r = RULES.find((x) => x.key === key)!;
    const row = db.prepare('SELECT value FROM system_settings WHERE key=?').get(`retention.rule.${key}`) as { value: string } | undefined;
    let s: { enabled?: boolean; days?: number } = {};
    try { s = row ? JSON.parse(row.value) as typeof s : {}; } catch { /* unreadable: the rule's default, off */ }
    return s.enabled ? Math.max(r.min, Number(s.days) || r.dflt) : null;
  };
  const activity = days('activity');
  return { audit: days('audit'), calls: activity, access: activity, revisions: null };
}

/** The rules the hub always ran: their days can be raised, never lowered below the hub's defaults. */
export const BUILTIN = [
  { key: 'shares', label: 'Closed shares', setting: 'retention.shares_days', cfg: 'sharesDays' },
  { key: 'channels', label: 'Finished transfer channels', setting: 'retention.channels_days', cfg: 'channelsDays' },
  { key: 'work_items', label: 'Acknowledged work items', setting: 'retention.work_items_days', cfg: 'workItemsDays' },
  { key: 'usage', label: 'Daily connector usage', setting: 'retention.usage_days', cfg: 'usageDays' },
] as const;

export interface RuleState { key: string; label: string; detail: string; keeps: string; enabled: boolean; days: number; min: number; opt_in: boolean; builtin: boolean; manual: boolean }
export interface Preview {
  rule: string; days: number; cutoff: number; total: number;
  tables: { table: string; rows: number }[];
  range: { from: number | null; to: number | null };
  keeps: string;
  /** Set when the walk reaches a table the rule may not touch: the rule is refused. */
  refused: string | null;
  /** Suspended keys only: each key the run would revoke. */
  items?: { id: string; label: string; agent: string | null; suspended_at: number | null }[];
}
export interface RunResult extends Preview { backup: string | null; preview_total: number | null; difference: number | null; archive?: string | null }

/** One agent in Remove PC's preview: removed, archived and kept (it wrote something), or only detached (used from another PC too). */
export interface PcAgent { id: string; label: string; outcome: 'removed' | 'kept' | 'detached'; wrote: boolean; blocks: boolean; teams: { id: string; name: string; role: string; status: string }[] }
export interface PcPreview extends Preview {
  pc: { id: string; name: string; status: 'active' | 'suspended' | 'disconnected' | 'retired'; since: number | null; by: string | null };
  agents: PcAgent[];
  /** Keys not revoked yet that the run revokes first, each as the operator's own revoke. */
  revoke: number;
  /** Every reason the PC cannot be removed now; refused is their sum. */
  refusals: string[];
  warnings?: string[];
}

/** Rows of the PC and its agents that follow a removal, on top of the Stale rule's own tables (docs/operations.md, "Remove a PC"). */
const PC_FOLLOWERS = ['session_tokens', 'message_delivery_cursors', 'message_ack_snapshots', 'permission_rules', 'policy_versions', 'temporary_grants',
  'setup_keys', 'bridge_keys', 'enrolment_codes', 'key_pickups', 'key_collections', 'key_collect_polls', 'connector_pairings',
  'vault_readers', 'onboarding_requests', 'onboarding_events', 'onboarding_slots', 'checkouts', 'handouts', 'checkout_scans', 'checkout_members'];
const ONLINE_MS = 90_000;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

export interface DbHealthDeps { db: Db; audit: Audit; keys: Keys; lockdown: Lockdown; dbFile: string; backupDir: string; blobsDir?: string; retention?: RetentionConfig; pcStorage?: readonly NonNullable<ModuleManifest['pcStorage']>[]; /** Modules that are not loaded but whose data is kept, so a refusal can name them. */ retained?: () => readonly { id: string; name: string; tables: readonly string[] }[] }

export class DbHealth {
  private readonly reset: Reset;
  private busy: string | null = null;
  constructor(private readonly d: DbHealthDeps) { this.reset = new Reset(d.db); }

  private get db(): Db { return this.d.db; }
  private setting<T>(key: string): T | undefined {
    const r = this.db.prepare('SELECT value FROM system_settings WHERE key=?').get(key) as { value: string } | undefined;
    if (!r) return undefined;
    try { return JSON.parse(r.value) as T; } catch { return undefined; }
  }
  private put(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(key, JSON.stringify(value), Date.now());
  }

  // ───────────── Rules ─────────────

  rules(): RuleState[] {
    const cfg = this.d.retention ?? DEFAULT_RETENTION;
    const own = RULES.map((r) => {
      const s = this.setting<{ enabled?: boolean; days?: number }>(`retention.rule.${r.key}`) ?? {};
      return { key: r.key, label: r.label, detail: r.detail, keeps: r.keeps, enabled: !r.manual && !!s.enabled, days: Math.max(r.min, Number(s.days) || r.dflt), min: r.min, opt_in: !!r.optIn, builtin: false, manual: !!r.manual };
    });
    const built = BUILTIN.map((b) => {
      const floor = cfg[b.cfg];
      return { key: b.key, label: b.label, detail: 'Always on.', keeps: '', enabled: true, days: Math.max(floor, Number(this.setting<number>(b.setting)) || floor), min: floor, opt_in: false, builtin: true, manual: false };
    });
    return [...own, ...built];
  }
  rule(key: string): RuleState {
    const r = this.rules().find((x) => x.key === key);
    if (!r) throw new HealthError('not_found', `No clean-up rule named ${key}.`);
    return r;
  }

  /** Change a rule: on or off, and its days (never below its lowest; a built-in rule only upward). Audited as retention.rule_set. */
  setRule(key: string, change: { enabled?: boolean; days?: number }, actor: Actor): RuleState {
    const before = this.rule(key);
    if (change.days !== undefined && (!Number.isInteger(change.days) || change.days < before.min || change.days > 3650)) {
      throw new HealthError('invalid_argument', before.builtin ? `${before.label}: days can only be raised, to at least ${before.min}.` : `${before.label}: days must be ${before.min} to 3650.`);
    }
    if (before.manual && change.enabled !== undefined) throw new HealthError('invalid_argument', `${before.label} has no switch: it runs only when you run it.`);
    if (before.builtin && change.enabled === false) throw new HealthError('invalid_argument', `${before.label} always runs; only its days can be raised.`);
    const b = BUILTIN.find((x) => x.key === key);
    if (b) { if (change.days !== undefined) this.put(b.setting, change.days); }
    else this.put(`retention.rule.${key}`, { enabled: change.enabled ?? before.enabled, days: change.days ?? before.days });
    const after = this.rule(key);
    const now = Date.now();
    this.d.audit.event(actor, 'retention.rule_set', { kind: 'retention_rule', id: key }, { before: { enabled: before.enabled, days: before.days }, after: { enabled: after.enabled, days: after.days } });
    this.record('rule_set', key, actor.kind === 'system' ? 'scheduled' : 'manual', true, 0, null, { before: { enabled: before.enabled, days: before.days }, after: { enabled: after.enabled, days: after.days } }, actor.id, now);
    return after;
  }

  /** The guard: rows pointing at a row of `table` (alias a) are all in tables the rule may touch, and removable themselves. */
  private guard(def: RuleDef, table: string, a: string, cutoff: number, now: number, depth = 0, n = { i: 0 }): string {
    const parts: string[] = [];
    for (const fk of this.reset.childrenOf(table)) {
      const x = `g${++n.i}`;
      const on = fk.from.map((f, i) => `${x}."${f}"=${a}."${fk.to[i]}"`).join(' AND ');
      const allowed = def.tables![fk.child] !== undefined && !KEEP.has(fk.child) && fk.child !== table && depth < 4;
      if (!allowed) { parts.push(`NOT EXISTS (SELECT 1 FROM "${fk.child}" ${x} WHERE ${on})`); continue; }
      const pred = def.tables![fk.child];
      const inner = [pred ? pred(x, cutoff, now) : '', this.guard(def, fk.child, x, cutoff, now, depth + 1, n)].filter(Boolean).join(' AND ');
      if (inner) parts.push(`NOT EXISTS (SELECT 1 FROM "${fk.child}" ${x} WHERE ${on} AND NOT (${inner}))`);
    }
    return parts.join(' AND ');
  }

  private seeds(def: RuleDef, cutoff: number, now: number): { table: string; where: string }[] {
    return Object.entries(def.tables!).filter(([t, p]) => p && !def.guardOnly?.includes(t)).map(([table, p]) => {
      const a = `"${table}"`;
      const where = [p!(a, cutoff, now), this.guard(def, table, a, cutoff, now)].filter(Boolean).join(' AND ');
      return { table, where };
    });
  }

  /** Mark (inside the caller's transaction) and count. Tables a rule may not touch refuse it. */
  private mark(def: RuleDef, cutoff: number, now: number): { counts: Map<string, number>; refused: string | null } {
    const counts = this.reset.walk(this.seeds(def, cutoff, now));
    const outside = [...counts].filter(([t, n]) => n > 0 && def.tables![t] === undefined).map(([t]) => t);
    return { counts, refused: outside.length ? `It would also remove rows from ${outside.join(', ')}, which this rule never touches, so it was refused.` : null };
  }

  private suspendedCandidates(cutoff: number): { id: string; label: string; agent: string | null; suspended_at: number }[] {
    return this.db.prepare(`SELECT c.id, c.label, (SELECT a.label FROM agents a WHERE a.id=c.agent_id) agent, c.suspended_at FROM credentials c WHERE c.status='suspended' AND COALESCE(c.suspended_at, c.created_at)<?
      AND c.succession IS NULL AND ${openAlert('c')}
      AND NOT EXISTS (SELECT 1 FROM key_pickups p WHERE p.credential_id=c.id AND p.status='open')
      AND NOT EXISTS (SELECT 1 FROM key_collections k WHERE k.credential_id=c.id AND k.status='open')
      AND NOT EXISTS (SELECT 1 FROM credentials s WHERE s.replaces_credential_id=c.id AND s.status<>'revoked') ORDER BY c.suspended_at`).all(cutoff) as { id: string; label: string; agent: string | null; suspended_at: number }[];
  }

  private auditRows(cutoff: number): { n: number; from: number | null; to: number | null } {
    const r = this.db.prepare("SELECT COUNT(*) n, MIN(created_at) f, MAX(created_at) t FROM audit_events WHERE created_at<? AND action<>'audit.trimmed'").get(cutoff) as { n: number; f: number | null; t: number | null };
    return { n: r.n, from: r.f, to: r.t };
  }

  private def(key: string): RuleDef {
    const d = RULES.find((r) => r.key === key);
    if (!d) throw new HealthError(this.rules().some((r) => r.key === key) ? 'invalid_argument' : 'not_found', `${key} runs on its own each hour; it has no preview.`);
    return d;
  }

  /** What a run would remove now. Nothing changes. */
  preview(key: string, now = Date.now(), days?: number): Preview {
    const def = this.def(key);
    const state = this.rule(key);
    const d = Math.max(def.min, days ?? state.days), cutoff = now - d * DAY;
    if (key === 'audit') {
      const a = this.auditRows(cutoff);
      return { rule: key, days: d, cutoff, total: a.n, tables: a.n ? [{ table: 'audit_events', rows: a.n }] : [], range: { from: a.from, to: a.to }, keeps: def.keeps, refused: null };
    }
    if (key === 'suspended_keys') {
      const c = this.suspendedCandidates(cutoff);
      return { rule: key, days: d, cutoff, total: c.length, tables: c.length ? [{ table: 'credentials (to revoke)', rows: c.length }] : [], range: this.range(c.map((x) => x.suspended_at)), keeps: def.keeps, refused: null,
        items: c.map((x) => ({ id: x.id, label: x.label, agent: x.agent, suspended_at: x.suspended_at })) };
    }
    return tx(this.db, () => {
      const { counts, refused } = this.mark(def, cutoff, now);
      return { rule: key, days: d, cutoff, ...this.summary(counts), keeps: def.keeps, refused };
    });
  }

  private range(times: (number | null)[]): { from: number | null; to: number | null } {
    const t = times.filter((x): x is number => typeof x === 'number');
    return { from: t.length ? Math.min(...t) : null, to: t.length ? Math.max(...t) : null };
  }

  /** Counts per table and the date range of the seed rows that go. */
  private summary(counts: Map<string, number>): { total: number; tables: { table: string; rows: number }[]; range: { from: number | null; to: number | null } } {
    const tables = [...counts].filter(([, n]) => n > 0).map(([table, rows]) => ({ table, rows })).sort((a, b) => b.rows - a.rows);
    const times: number[] = [];
    for (const { table } of tables) {
      const cols = (this.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
      const col = ['created_at', 'filed_at', 'first_at'].find((c) => cols.includes(c));
      if (!col) continue;
      const r = this.db.prepare(`SELECT MIN("${col}") f, MAX("${col}") t FROM "${table}" WHERE rowid IN (SELECT rid FROM "_rs_${table}")`).get() as { f: number | null; t: number | null };
      if (r.f !== null) times.push(r.f); if (r.t !== null) times.push(r.t);
    }
    return { total: tables.reduce((s, t) => s + t.rows, 0), tables, range: this.range(times) };
  }

  private refuseIfLocked(): void {
    const l = this.d.lockdown.list();
    if (l.writes_disabled || l.vaults.length || l.agents.length || l.pcs.length || l.teams.length) throw new HealthError('locked', 'A lockdown is active, so database clean-up is refused until it is lifted.');
  }
  private async exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new HealthError('conflict', `The database is busy with ${this.busy}. Try again when it has finished.`);
    this.busy = what;
    try { return await fn(); } finally { this.busy = null; }
  }

  /** Back up, then run one rule: counted again in its transaction, removed, checked, audited and recorded. */
  async run(key: string, actor: Actor, opts: { scheduled?: boolean; previewTotal?: number | null; now?: number } = {}): Promise<RunResult> {
    const def = this.def(key);
    if (def.manual && (opts.scheduled || actor.kind === 'system')) throw new HealthError('refused', `${def.label} runs only when an operator runs it.`);
    this.refuseIfLocked();
    return this.exclusive(`the ${def.label} rule`, async () => {
      const started = Date.now(), now = opts.now ?? started;
      const state = this.rule(key);
      const cutoff = now - Math.max(def.min, state.days) * DAY;
      const pre = this.preview(key, now);
      if (pre.refused) { this.record('rule', key, opts.scheduled ? 'scheduled' : 'manual', false, 0, null, { refused: pre.refused }, actor.id, started); throw new HealthError('refused', pre.refused); }
      const backup = pre.total > 0 ? await this.backup(opts.scheduled ? 'daily' : 'always', now) : null;
      let result: RunResult;
      if (key === 'audit') result = await this.trimAudit(pre, cutoff, actor, backup);
      else if (key === 'suspended_keys') {
        const ids = this.suspendedCandidates(cutoff).map((c) => c.id);
        for (const id of ids) this.d.keys.setStatus(id, 'revoked', `suspended over ${state.days} days`, actor);
        result = { ...pre, total: ids.length, tables: ids.length ? [{ table: 'credentials (revoked)', rows: ids.length }] : [], backup, preview_total: opts.previewTotal ?? null, difference: null };
      } else {
        result = tx(this.db, () => {
          const { counts, refused } = this.mark(def, cutoff, now);
          if (refused) throw new HealthError('refused', refused);
          const s = this.summary(counts);
          if (key === 'revoked_keys' && counts.get('credentials')) {
            this.db.prepare(`INSERT OR REPLACE INTO key_tombstones(key_id,kind,verifier,credential_id,agent_id,machine_id,label,status_reason,revoked_at,removed_at)
              SELECT key_id, kind, verifier, id, agent_id, machine_id, label, status_reason, revoked_at, ? FROM credentials WHERE rowid IN (SELECT rid FROM "_rs_credentials")`).run(Date.now());
          }
          this.reset.deleteMarked(counts, `the ${def.label} rule`);
          return { ...pre, ...s, backup, preview_total: opts.previewTotal ?? null, difference: null };
        });
      }
      const base = opts.previewTotal ?? pre.total;
      result.preview_total = base;
      result.difference = result.total - base;
      const byTable = Object.fromEntries(result.tables.map((t) => [t.table, t.rows]));
      this.d.audit.event(actor, 'retention.run', { kind: 'retention_rule', id: key },
        // A list, not an object: the audit redacts any field named like a key or token (session_tokens, key_pickups).
        { rule: key, days: result.days, rows: result.total, tables: result.tables, backup, scheduled: !!opts.scheduled, ...(result.difference ? { difference: result.difference } : {}), ...(result.archive ? { archive: result.archive } : {}) });
      this.record('rule', key, opts.scheduled ? 'scheduled' : 'manual', true, result.total, backup, { days: result.days, by_table: byTable, difference: result.difference, archive: result.archive ?? null }, actor.id, started);
      return result;
    });
  }

  // ───────────── Remove a PC ─────────────
  // The Stale rule for one PC, now (docs/operations.md, "Remove a PC"): the same guard, walk, backup and run record, with
  // the PC's own codes and keys as followers. Its keys are revoked, its agents archived and the PC retired first.

  /**
   * Agents of the PC: a session key bound to it or a login through one of its app keys, and never a login through another
   * PC's app key. One that also worked from another PC is only detached (pcDetached).
   */
  private pcAgents(id: string): string[] {
    const via = (cmp: string) => `SELECT 1 FROM session_tokens t JOIN credentials s ON s.id=t.session_credential_id JOIN credentials ap ON ap.id=t.app_credential_id WHERE s.agent_id=a.id AND COALESCE(ap.machine_id,'')${cmp}?1`;
    return (this.db.prepare(`SELECT a.id FROM agents a WHERE (EXISTS (SELECT 1 FROM credentials k WHERE k.agent_id=a.id AND k.kind='session_key' AND k.bound_machine_id=?1)
      OR EXISTS (${via('=')})) AND NOT EXISTS (${via('<>')}) ORDER BY a.label`).all(id) as { id: string }[]).map((r) => r.id);
  }
  /** Agents that also worked from another PC but left rows on this one: only those rows go. */
  private pcDetached(id: string, own: string[]): string[] {
    const not = own.length ? `AND a.id NOT IN (${own.map(lit).join(',')})` : '';
    return (this.db.prepare(`SELECT a.id FROM agents a WHERE (EXISTS (SELECT 1 FROM credentials k WHERE k.agent_id=a.id AND k.kind='session_key' AND k.bound_machine_id=?)
      OR EXISTS (SELECT 1 FROM session_tokens t JOIN credentials s ON s.id=t.session_credential_id JOIN credentials ap ON ap.id=t.app_credential_id WHERE s.agent_id=a.id AND ap.machine_id=?)
      OR EXISTS (SELECT 1 FROM agent_context x WHERE x.agent_id=a.id AND x.machine_id=?) OR EXISTS (SELECT 1 FROM agent_context_history x WHERE x.agent_id=a.id AND x.machine_id=?) OR EXISTS (SELECT 1 FROM message_shown x WHERE x.agent_id=a.id AND x.machine_id=?)
      OR EXISTS (SELECT 1 FROM vault_readers x WHERE x.agent_id=a.id AND x.machine_id=?)) ${not} ORDER BY a.label`).all(id, id, id, id, id, id) as { id: string }[]).map((r) => r.id);
  }
  private pcCred(id: string, agents: string[]): (a: string) => string {
    const A = agents.length ? agents.map(lit).join(',') : 'NULL';
    return (a) => `(${a}.machine_id=${lit(id)} OR ${a}.bound_machine_id=${lit(id)} OR ${a}.agent_id IN (${A})) AND ${a}.status='revoked' AND ${openAlert(a)}`;
  }
  private pcDef(id: string, agents: string[]): RuleDef {
    const stale = RULES.find((r) => r.key === 'stale')!, cred = this.pcCred(id, agents);
    const A = agents.length ? agents.map(lit).join(',') : 'NULL';
    return { key: 'remove_pc', label: 'Remove PC', detail: '', dflt: 0, min: 0,
      keeps: 'The audit trail, every agent that wrote anything (archived), and teams, projects, tasks and vault content.',
      tables: { ...stale.tables, ...Object.fromEntries([...PC_FOLLOWERS, ...(this.d.pcStorage ?? []).flatMap((entry) => entry.followsRemoval ?? [])].map((t) => [t, null])),
        machines: (a) => `${a}.id=${lit(id)}`, pc_actions: null,
        agents: (a) => `${a}.id IN (${A}) AND ${a}.status='archived'`,
        credentials: cred,
        permission_policies: (a) => `${a}.kind='credential' AND ${a}.id IN (SELECT k.policy_id FROM credentials k WHERE ${cred('k')})` } };
  }

  /** Clear the links to the PC that stay (kept keys, the connector version it first reported), then mark what goes. */
  private markPc(id: string, agents: string[], now: number): { counts: Map<string, number>; refused: string | null } {
    const def = this.pcDef(id, agents), cred = this.pcCred(id, agents);
    this.db.prepare('UPDATE connector_versions SET first_seen_pc=NULL WHERE first_seen_pc=?').run(id);
    for (const storage of this.d.pcStorage ?? []) storage.clearSoftReferences?.(this.db, id);
    this.db.prepare(`UPDATE credentials SET machine_id=CASE WHEN machine_id=?1 AND kind<>'app_key' THEN NULL ELSE machine_id END, bound_machine_id=CASE WHEN bound_machine_id=?1 THEN NULL ELSE bound_machine_id END
      WHERE (machine_id=?1 OR bound_machine_id=?1) AND NOT (${cred('"credentials"')} AND ${this.guard(def, 'credentials', '"credentials"', now, now) || '1'})`).run(id);
    const g = (t: string) => this.guard(def, t, `"${t}"`, now, now) || '1';
    const counts = this.reset.walk([
      { table: 'machines', where: `id=${lit(id)}` },
      { table: 'agents', where: `${def.tables!.agents!('"agents"', now, now)} AND ${g('agents')}` },
      { table: 'credentials', where: `${cred('"credentials"')} AND ${g('credentials')}` },
      { table: 'permission_policies', where: `${def.tables!.permission_policies!('"permission_policies"', now, now)} AND ${g('permission_policies')}` },
    ]);
    const outside = [...counts].filter(([t, n]) => n > 0 && def.tables![t] === undefined).map(([t]) => t);
    if (!outside.length) return { counts, refused: null };
    // Records a module that is not loaded keeps for this PC: only that module may remove them, so say which one to load.
    const kept = (this.d.retained?.() ?? []).filter((m) => m.tables.some((t) => outside.includes(t)));
    const rest = outside.filter((t) => !kept.some((m) => m.tables.includes(t)));
    const names = kept.map((m) => m.name);
    const who = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return { counts, refused: [
      ...(kept.length ? [`${who} ${kept.length === 1 ? 'is' : 'are'} not loaded and ${kept.length === 1 ? 'keeps' : 'keep'} records for this PC. Load ${kept.length === 1 ? 'it' : 'them'}, then remove the PC.`] : []),
      ...(rest.length ? [`It would also remove rows from ${rest.join(', ')}, which removing a PC never touches, so it was refused.`] : []),
    ].join(' ') };
  }

  /** Connected: a check-in, a bridge poll or a login through one of its app keys in the last 90 seconds. */
  private pcConnected(id: string, now: number): boolean {
    const r = this.db.prepare(`SELECT (SELECT last_check_in_at FROM connector_reports WHERE machine_id=?1) c, (SELECT bridge_last_seen_at FROM machines WHERE id=?1) b,
      (SELECT MAX(t.last_used_at) FROM session_tokens t JOIN credentials ap ON ap.id=t.app_credential_id WHERE ap.machine_id=?1 AND t.revoked_at IS NULL AND t.expires_at>?2) l`).get(id, now) as { c: number | null; b: number | null; l: number | null };
    return [r.c, r.b, r.l].some((t) => t !== null && now - t < ONLINE_MS);
  }

  private pcRefusals(id: string, name: string, status: PcPreview['pc']['status'], agents: string[], now: number, inRun: boolean): string[] {
    const out: string[] = [];
    const l = this.d.lockdown.list();
    if (l.writes_disabled || l.vaults.length || l.agents.length || l.pcs.length || l.teams.length) out.push('A lockdown is active. Lift it first.');
    if (this.busy && !inRun) out.push(`The database is busy with ${this.busy}. Try again when it has finished.`);
    if (status === 'active') out.push(`${name} is active. Suspend its access or disconnect it first.`);
    if (this.pcConnected(id, now)) out.push(`${name} is still connected: it called the hub in the last 90 seconds. Disconnect it, or suspend its access, and wait until it stops calling.`);
    const A = agents.length ? agents.map(lit).join(',') : 'NULL';
    const alerts = (this.db.prepare(`SELECT COUNT(*) n FROM security_alerts WHERE status='open' AND (subject=?1 OR subject IN (${A})
      OR subject IN (SELECT id FROM credentials WHERE machine_id=?1 OR bound_machine_id=?1 OR agent_id IN (${A})))`).get(id) as { n: number }).n;
    if (alerts) out.push(`${alerts === 1 ? 'An open security alert names' : `${alerts} open security alerts name`} ${name}, its keys or its agents. That is evidence: deal with ${alerts === 1 ? 'it' : 'them'} on the Alerts page first.`);
    const n = (sql: string, ...p: (string | number)[]) => (this.db.prepare(sql).get(...p) as { n: number }).n;
    const pending = [
      [n("SELECT COUNT(*) n FROM onboarding_requests WHERE machine_id=? AND state='approved' AND handover IS NOT NULL AND expires_at>?", id, now), 'key handover'],
      [n("SELECT COUNT(*) n FROM key_pickups WHERE machine_id=? AND status='open' AND expires_at>?", id, now), 'key pickup'],
      [n("SELECT COUNT(*) n FROM key_collections WHERE machine_id=? AND status='open'", id), 'key collection'],
      [n("SELECT COUNT(*) n FROM checkouts WHERE (source_machine_id=?1 OR target_machine_id=?1) AND status NOT IN ('restored','cancelled','expired')", id), 'checkout'],
    ].filter(([c]) => c) as [number, string][];
    if (pending.length) out.push(`${name} has ${pending.map(([c, w]) => `${c} pending ${w}${c === 1 ? '' : 's'}`).join(', ')}. Let ${pending.length === 1 && pending[0]![0] === 1 ? 'it' : 'them'} finish or cancel ${pending.length === 1 && pending[0]![0] === 1 ? 'it' : 'them'} first.`);
    for (const r of this.db.prepare(`SELECT a.label, t.name FROM team_members m JOIN teams t ON t.id=m.team_id JOIN agents a ON a.id=m.agent_id
      WHERE m.agent_id IN (${A}) AND m.role='coordinator' AND m.removed_at IS NULL AND a.status<>'archived' AND t.status NOT IN ('done','stopped')
      AND NOT EXISTS (SELECT 1 FROM team_members o JOIN agents oa ON oa.id=o.agent_id WHERE o.team_id=m.team_id AND o.role='coordinator' AND o.removed_at IS NULL AND oa.status<>'archived' AND o.agent_id NOT IN (${A}))`).all() as { label: string; name: string }[]) {
      out.push(`${r.label} is the only coordinator of ${r.name}, which is still running. Give the team another coordinator, or archive ${r.label}, first.`);
    }
    return out;
  }

  private pcInfo(id: string): PcPreview['pc'] {
    const pc = this.d.keys.machine(id);
    if (!pc) throw new HealthError('not_found', 'PC not found.');
    const dsc = this.db.prepare("SELECT created_at, created_by FROM pc_actions WHERE machine_id=? AND kind='disconnect' AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1").get(id) as { created_at: number; created_by: string | null } | undefined;
    const status = dsc ? 'disconnected' as const : pc.status as 'active' | 'suspended' | 'retired';
    const ev = status === 'active' ? undefined : this.db.prepare("SELECT actor_id, created_at FROM audit_events WHERE target_kind='pc' AND target_id=? AND action IN ('pc.suspend','pc.disconnect','pc.retire') ORDER BY id DESC LIMIT 1").get(id) as { actor_id: string | null; created_at: number } | undefined;
    const who = (u: string | null) => (u ? (this.db.prepare('SELECT COALESCE(display_name, username) n FROM admin_users WHERE id=?').get(u) as { n: string } | undefined)?.n ?? null : null);
    return { id, name: pc.name, status, since: dsc?.created_at ?? ev?.created_at ?? null, by: who(dsc?.created_by ?? ev?.actor_id ?? null) };
  }

  /** What Remove PC would do now, and why it is refused if it is. Nothing changes: the revokes and archives are tried and rolled back. */
  pcPreview(id: string, now = Date.now(), inRun = false): PcPreview {
    const pc = this.pcInfo(id), own = this.pcAgents(id), detached = this.pcDetached(id, own);
    const refusals = this.pcRefusals(id, pc.name, pc.status, own, now, inRun);
    const warnings = (this.d.pcStorage ?? []).flatMap((storage) => {
      const warning = storage.removalWarning?.(this.db, id);
      return warning ? [warning] : [];
    });
    const A = own.length ? own.map(lit).join(',') : 'NULL';
    const revoke = (this.db.prepare(`SELECT COUNT(*) n FROM credentials WHERE status<>'revoked' AND (machine_id=?1 OR bound_machine_id=?1 OR agent_id IN (${A}))`).get(id) as { n: number }).n;
    const blocks = new Set(refusals.flatMap((r) => own.filter((a) => r.startsWith(`${this.label(a)} is the only coordinator`))));
    this.db.exec('SAVEPOINT pc_preview');
    try {
      this.simulateRetire(id, own, now);
      const { counts, refused } = this.markPc(id, own, now);
      const gone = new Set((this.db.prepare('SELECT id FROM agents WHERE rowid IN (SELECT rid FROM "_rs_agents")').all() as { id: string }[]).map((r) => r.id));
      const agents = [...own.map((a) => this.pcAgent(a, gone.has(a) ? 'removed' : 'kept', blocks.has(a))), ...detached.map((a) => this.pcAgent(a, 'detached', false))];
      if (refused) refusals.push(refused);
      return { rule: 'remove_pc', days: 0, cutoff: now, ...this.summary(counts), keeps: this.pcDef(id, own).keeps, refused: refusals.length ? refusals.join(' ') : null, pc, agents, revoke, refusals, ...(warnings.length ? { warnings } : {}) };
    } finally { this.db.exec('ROLLBACK TO pc_preview'); this.db.exec('RELEASE pc_preview'); }
  }
  private label(id: string): string { return (this.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined)?.label ?? id; }
  private pcAgent(id: string, outcome: PcAgent['outcome'], blocks: boolean): PcAgent {
    const teams = this.db.prepare("SELECT t.id, t.name, m.role, t.status FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.agent_id=? AND m.removed_at IS NULL ORDER BY t.name").all(id) as PcAgent['teams'];
    return { id, label: this.label(id), outcome, wrote: outcome === 'kept', blocks, teams };
  }
  /** The preview's stand-in for the run's revokes, archives and retire (inside its savepoint). */
  /**
   * Repeated key rules (docs/operations.md, "Repeated key rules"): a key's own rules that repeat one of its team's rules, or an
   * earlier own rule, and copies of team rules left after the team (an older console saved the team's rules back as the key's own).
   * Read-only: what each key would keep.
   */
  ruleCopies(): { total: number; keys: { key_id: string; label: string; agent: string | null; before: number; after: number; removed: number; left_by_team: number }[] } {
    const out = [];
    for (const c of this.db.prepare("SELECT id, label, agent_id, policy_id FROM credentials WHERE policy_id IS NOT NULL AND status<>'revoked' ORDER BY id").all() as { id: string; label: string | null; agent_id: string | null; policy_id: string }[]) {
      const { own, kept } = this.copiesOf(c.policy_id);
      if (kept.length === own.length) continue;
      const deduped = withoutDuplicateRules(own, this.d.keys.rules(c.policy_id).filter((r) => r.team_id));
      out.push({ key_id: c.id, label: c.label ?? c.id, agent: c.agent_id ? (this.d.keys.agent(c.agent_id)?.label ?? null) : null,
        before: own.length, after: kept.length, removed: own.length - kept.length, left_by_team: deduped.length - kept.length });
    }
    return { total: out.reduce((n, k) => n + k.removed, 0), keys: out };
  }
  private copiesOf(policyId: string) {
    const own = this.d.keys.rules(policyId, false), team = this.d.keys.rules(policyId).filter((r) => r.team_id);
    return { own, kept: withoutDuplicateRules(own, team).filter((r) => !isTeamCopy(r)) };
  }
  /** Back up, then rewrite each affected key's rules without the repeats, as the operator's own policy update; recorded in the run history. */
  async removeRuleCopies(actor: Actor, opts: { previewTotal?: number | null; now?: number } = {}): Promise<{ total: number; keys: number; backup: string | null; preview_total: number; difference: number }> {
    this.refuseIfLocked();
    return this.exclusive('removing repeated key rules', async () => {
      const started = Date.now(), pre = this.ruleCopies();
      const backup = pre.total > 0 ? await this.backup('always', opts.now ?? started) : null;
      const total = tx(this.db, () => {
        let n = 0;
        for (const k of pre.keys) {
          const c = this.d.keys.credential(k.key_id); if (!c) continue;
          const { own, kept } = this.copiesOf(c.policy_id);
          if (kept.length === own.length) continue;
          this.d.keys.setRules(c.policy_id, kept.map(({ id: _i, ...r }) => r), 'repeated rules removed', actor, { source: 'db_health.rule_copies' });
          n += own.length - kept.length;
        }
        return n;
      });
      const base = opts.previewTotal ?? pre.total;
      this.d.audit.event(actor, 'retention.run', { kind: 'retention_rule', id: 'rule_copies' }, { rule: 'rule_copies', rows: total, keys: pre.keys.length, backup, ...(total !== base ? { difference: total - base } : {}) });
      this.record('rule', 'rule_copies', 'manual', true, total, backup, { keys: pre.keys.map((k) => ({ label: k.label, removed: k.removed })), difference: total - base }, actor.id, started);
      return { total, keys: pre.keys.length, backup, preview_total: base, difference: total - base };
    });
  }

  private simulateRetire(id: string, agents: string[], now: number): void {
    const A = agents.length ? agents.map(lit).join(',') : 'NULL';
    this.db.prepare(`UPDATE credentials SET status='revoked', revoked_at=?2 WHERE status<>'revoked' AND (machine_id=?1 OR bound_machine_id=?1 OR agent_id IN (${A}))`).run(id, now);
    this.db.prepare(`UPDATE agents SET status='archived', archived_at=COALESCE(archived_at, ?) WHERE id IN (${A})`).run(now);
    this.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=COALESCE(revoked_at, ?2) WHERE machine_id=?1").run(id, now);
    this.db.prepare("UPDATE machines SET status='retired' WHERE id=?").run(id);
  }

  /**
   * Remove a PC: refused for any reason the preview names; else back up, then in one transaction check the connection again,
   * revoke its keys and its agents' keys (each the operator's own revoke), archive its agents, retire it, mark, tombstone and
   * remove. A refusal inside the transaction undoes all of it and is recorded as a failed run. Audited as pc.remove.
   */
  async removePc(id: string, actor: Actor, opts: { previewTotal?: number | null; now?: number } = {}): Promise<PcPreview & { backup: string | null; preview_total: number; difference: number }> {
    const pc0 = this.pcInfo(id);
    this.refuseIfLocked();
    return this.exclusive(`removing ${pc0.name}`, async () => {
      const started = Date.now();
      const pre = this.pcPreview(id, opts.now ?? started, true);
      if (pre.refusals.length) {
        this.record('remove_pc', id, 'manual', false, 0, null, { pc: pc0.name, refused: pre.refusals }, actor.id, started);
        throw new HealthError('refused', pre.refused!);
      }
      const backup = await this.backup('always', opts.now ?? started);
      const own = this.pcAgents(id), detached = this.pcDetached(id, own), A = own.length ? own.map(lit).join(',') : 'NULL';
      const keys = (this.db.prepare(`SELECT id FROM credentials WHERE status<>'revoked' AND (machine_id=?1 OR bound_machine_id=?1 OR agent_id IN (${A})) ORDER BY kind, id`).all(id) as { id: string }[]).map((r) => r.id);
      const now = Date.now();
      let res;
      try {
        res = tx(this.db, () => {
        if (this.pcConnected(id, now)) throw new HealthError('refused', `${pc0.name} called the hub during the removal, so nothing was changed. Try again once it has stopped calling.`);
        for (const k of keys) this.d.keys.setStatus(k, 'revoked', 'PC removed', actor);
        for (const a of own) if (this.d.keys.agent(a)?.status !== 'archived') this.d.keys.archiveAgent(a, actor);
        if (this.d.keys.machine(id)?.status !== 'retired') this.d.keys.retireMachine(id, 'PC removed', actor);
        this.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=COALESCE(revoked_at, ?2) WHERE machine_id=?1").run(id, now);
        const { counts, refused } = this.markPc(id, own, now);
        if (refused) throw new HealthError('refused', refused);
        const s = this.summary(counts);
        const gone = new Set((this.db.prepare('SELECT id FROM agents WHERE rowid IN (SELECT rid FROM "_rs_agents")').all() as { id: string }[]).map((r) => r.id));
        if (counts.get('credentials')) {
          this.db.prepare(`INSERT OR REPLACE INTO key_tombstones(key_id,kind,verifier,credential_id,agent_id,machine_id,label,status_reason,revoked_at,removed_at)
            SELECT key_id, kind, verifier, id, agent_id, COALESCE(machine_id, bound_machine_id), label, status_reason, revoked_at, ? FROM credentials WHERE rowid IN (SELECT rid FROM "_rs_credentials")`).run(now);
        }
        if (counts.get('bridge_keys')) {
          this.db.prepare(`INSERT OR REPLACE INTO key_tombstones(key_id,kind,verifier,credential_id,agent_id,machine_id,label,status_reason,revoked_at,removed_at)
            SELECT key_id, 'bridge_key', verifier, id, NULL, machine_id, NULL, 'PC removed', revoked_at, ? FROM bridge_keys WHERE rowid IN (SELECT rid FROM "_rs_bridge_keys")`).run(now);
        }
        const agents = [...own.map((a) => this.pcAgent(a, gone.has(a) ? 'removed' : 'kept', false)), ...detached.map((a) => this.pcAgent(a, 'detached', false))];
        this.reset.deleteMarked(counts, 'removing the PC');
        return { s, agents };
        });
      } catch (e) {
        this.record('remove_pc', id, 'manual', false, 0, backup, { pc: pc0.name, refused: [e instanceof Error ? e.message : String(e)] }, actor.id, started);
        throw e;
      }
      const previewTotal = opts.previewTotal ?? pre.total, difference = res.s.total - previewTotal;
      const by = (o: PcAgent['outcome']) => res.agents.filter((a) => a.outcome === o).map((a) => a.id);
      this.d.audit.event(actor, 'pc.remove', { kind: 'pc', id }, {
        name: pc0.name, status: pc0.status, backup, rows: res.s.total, tables: res.s.tables, revoked: keys.length,
        agents_archived: by('kept'), agents_removed: by('removed'), agents_detached: by('detached'), preview_total: previewTotal, ...(difference ? { difference } : {}) });
      this.record('remove_pc', id, 'manual', true, res.s.total, backup, { pc: pc0.name, by_table: Object.fromEntries(res.s.tables.map((t) => [t.table, t.rows])), agents: res.agents.map((a) => ({ label: a.label, outcome: a.outcome })), revoked: keys.length, difference }, actor.id, started);
      return { ...pre, ...res.s, agents: res.agents, revoke: keys.length, refusals: [], refused: null, backup, preview_total: previewTotal, difference };
    });
  }

  // ───────────── The audit trail ─────────────

  /** Write to a temporary name, flush it to disk, rename it, then read it back and check its sha256. Throws on any failure, leaving no file. */
  protected writeDurable(path: string, bytes: Buffer, sha: string): void {
    const tmp = `${path}.tmp`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try { for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, path);
      try { const dfd = openSync(this.d.backupDir, 'r'); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* a folder cannot be flushed on every system */ }
      if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha) throw new Error('the archive read back does not match what was written');
    } catch (e) {
      for (const f of [tmp, path]) { try { unlinkSync(f); } catch { /* not there */ } }
      throw new HealthError('refused', `The audit archive could not be written safely, so nothing was removed: ${(e as Error).message}`);
    }
  }

  /** Archive (hash-chained, gzip), record audit.trimmed, move the horizon, then remove: in that order (docs/operations.md). */
  private async trimAudit(pre: Preview, cutoff: number, actor: Actor, backup: string | null): Promise<RunResult> {
    const horizon = (this.db.prepare('SELECT horizon FROM audit_horizon WHERE id=1').get() as { horizon: number }).horizon;
    if (cutoff <= horizon || pre.total === 0) return { ...pre, total: 0, tables: [], backup, preview_total: null, difference: null, archive: null };
    // The archive keeps a console user's role on each row as before unjp; the Users module now holds which rows were a member's.
    const role = `CASE WHEN r.actor_kind<>'admin' THEN NULL WHEN ${peopleOf(this.db).sql.memberEvent('r')} THEN 'member' ELSE 'admin' END`;
    const rows = this.db.prepare(`SELECT r.id, r.actor_kind, r.actor_id, r.action, r.target_kind, r.target_id, r.details, r.created_at, ${role} AS actor_role FROM audit_events r WHERE r.created_at<? AND r.action<>'audit.trimmed' ORDER BY r.id`).all(cutoff) as Record<string, unknown>[];
    const last = this.db.prepare("SELECT details FROM audit_events WHERE action='audit.trimmed' ORDER BY id DESC LIMIT 1").get() as { details: string } | undefined;
    let prev = (last ? (JSON.parse(last.details) as { chain_last?: string }).chain_last : null) ?? '0'.repeat(64);
    const first = prev;
    const lines = rows.map((row) => {
      const body = JSON.stringify(row);
      const hash = createHash('sha256').update(prev + body).digest('hex');
      const line = JSON.stringify({ prev, hash, row });
      prev = hash;
      return line;
    });
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);
    const from = rows[0]!.created_at as number, to = rows[rows.length - 1]!.created_at as number;
    const name = `audit-${day(from)}-${day(to)}-${rows[rows.length - 1]!.id}.jsonl.gz`;
    const bytes = gzipSync(Buffer.from(lines.join('\n') + '\n'));
    this.backupFolder();
    const sha = createHash('sha256').update(bytes).digest('hex');
    this.writeDurable(join(this.d.backupDir, name), bytes, sha); // on disk and checked before anything is removed
    return tx(this.db, () => {
      this.d.audit.event(actor, 'audit.trimmed', { kind: 'system', id: 'audit' },
        { from, to, count: rows.length, file: name, sha256: sha, chain_first: first, chain_last: prev, horizon: cutoff, backup });
      this.db.prepare('UPDATE audit_horizon SET horizon=?, updated_at=? WHERE id=1').run(cutoff, Date.now());
      const n = Number(this.db.prepare("DELETE FROM audit_events WHERE created_at<? AND action<>'audit.trimmed'").run(cutoff).changes);
      return { ...pre, total: n, tables: [{ table: 'audit_events', rows: n }], range: { from, to }, backup, preview_total: null, difference: null, archive: name };
    });
  }

  // ───────────── Backups ─────────────

  private backupFolder(): void {
    if (!existsSync(this.d.backupDir)) mkdirSync(this.d.backupDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.d.backupDir, 0o700); } catch { /* not every filesystem keeps modes */ }
  }

  /** SQLite's online backup to the backups folder. 'daily': reuse today's backup if there is one (scheduled runs). */
  async backup(mode: 'always' | 'daily', now = Date.now()): Promise<string> {
    this.backupFolder();
    const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    if (mode === 'daily') {
      const today = `health-${stamp.slice(0, 8)}-`;
      const have = this.ownBackups().find((b) => b.name.startsWith(today));
      if (have) return have.name;
    }
    let name = `health-${stamp}.db`;
    for (let i = 1; existsSync(join(this.d.backupDir, name)); i++) name = `health-${stamp}-${i}.db`;
    const path = join(this.d.backupDir, name);
    // Written and checked before the older one goes: a backup that fails leaves the previous one in place, and the run stops.
    let ok = false;
    try {
      await sqliteBackup(this.db, path);
      try { chmodSync(path, 0o600); } catch { /* as above */ }
      ok = this.checkBackup(path);
    } catch { ok = false; }
    if (!ok) {
      this.removeBackup(name);
      throw new HealthError('refused', 'The backup before the clean-up could not be written or failed its integrity check, so nothing was removed. The previous backup is kept.');
    }
    this.rotate();
    return name;
  }

  /** One of the hub's own backups, with any -wal or -shm beside it. */
  private removeBackup(name: string): void {
    for (const f of [name, `${name}-wal`, `${name}-shm`]) { try { unlinkSync(join(this.d.backupDir, f)); } catch { /* not there */ } }
  }

  /**
   * A written backup opens and passes SQLite's quick check. The copy is set to the plain rollback journal first, so it is
   * one self-contained file with no -wal or -shm beside it (the hub turns WAL back on when it opens a restored copy).
   */
  checkBackup(path: string): boolean {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(path);
      db.exec('PRAGMA journal_mode=DELETE');
      const rows = db.prepare('PRAGMA quick_check').all() as Record<string, unknown>[];
      return rows.length === 1 && String(Object.values(rows[0]!)[0]) === 'ok';
    } catch { return false; } finally { try { db?.close(); } catch { /* closed */ } }
  }

  private ownBackups(): { name: string; size: number; at: number }[] {
    if (!existsSync(this.d.backupDir)) return [];
    return readdirSync(this.d.backupDir).filter((n) => /^health-\d{8}-\d{6}(-\d+)?\.db$/.test(n))
      .map((name) => ({ name, size: statSync(join(this.d.backupDir, name)).size, at: Date.UTC(+name.slice(7, 11), +name.slice(11, 13) - 1, +name.slice(13, 15), +name.slice(16, 18), +name.slice(18, 20), +name.slice(20, 22)) }))
      .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  }

  /**
   * Keep only the newest of the hub's own backups (health-…): one backup, no daily or weekly copies (the operator's rule,
   * docs/operations.md). Called once a new backup is written and checked. Backups written by a deploy, Reset or by hand stay.
   */
  rotate(): string[] {
    const gone = this.ownBackups().slice(1).map((b) => b.name);
    for (const n of gone) this.removeBackup(n);
    return gone;
  }

  backups(): { count: number; bytes: number; own: number; newest: { name: string; at: number; size: number } | null; oldest_own: string | null } {
    if (!existsSync(this.d.backupDir)) return { count: 0, bytes: 0, own: 0, newest: null, oldest_own: null };
    const all = readdirSync(this.d.backupDir).filter((n) => n.endsWith('.db')).map((name) => { const s = statSync(join(this.d.backupDir, name)); return { name, at: s.mtimeMs, size: s.size }; })
      .sort((a, b) => b.at - a.at);
    const own = this.ownBackups();
    return { count: all.length, bytes: all.reduce((s, b) => s + b.size, 0), own: own.length, newest: all[0] ?? null, oldest_own: own[own.length - 1]?.name ?? null };
  }

  // ───────────── Checks and compaction ─────────────

  async check(full: boolean, actor: Actor, scheduled = false): Promise<{ ok: boolean; result: string[] }> {
    return this.exclusive(full ? 'a full integrity check' : 'a quick check', async () => {
      const started = Date.now();
      const rows = this.db.prepare(full ? 'PRAGMA integrity_check' : 'PRAGMA quick_check').all() as Record<string, string>[];
      const result = rows.map((r) => String(Object.values(r)[0])).slice(0, 20);
      const ok = result.length === 1 && result[0] === 'ok';
      this.record('check', full ? 'full' : 'quick', scheduled ? 'scheduled' : 'manual', ok, 0, null, { result }, actor.id, started);
      if (!ok) this.d.audit.alert('critical', 'database_check_failed', null, { full, result });
      return { ok, result };
    });
  }

  private fileBytes(): number {
    let n = 0;
    for (const f of [this.d.dbFile, `${this.d.dbFile}-wal`]) { try { n += statSync(f).size; } catch { /* in memory, or no log */ } }
    return n;
  }
  private freeBytes(): number | null {
    return diskReading(this.d.dbFile).reading.available_bytes;
  }
  /** Compact needs about the database's size free, plus 10% and 64 MB. Roughly 40 MB a second. */
  compactPlan(free = this.freeBytes()): { bytes: number; free: number | null; needed: number; ok: boolean; seconds: number } {
    const bytes = this.fileBytes(), needed = Math.ceil(bytes * 1.1) + 64 * 1024 * 1024;
    return { bytes, free, needed, ok: free === null ? false : free >= needed, seconds: Math.max(1, Math.ceil(bytes / (40 * 1024 * 1024))) };
  }
  async compact(actor: Actor, summarizeContext = false): Promise<{ before: number; after: number; saved: number; context_rows_removed: number }> {
    this.refuseIfLocked();
    const plan = this.compactPlan();
    if (!plan.ok) throw new HealthError('refused', plan.free === null ? 'Free disk space could not be read, so Compact was refused.' : `Compact needs ${Math.ceil(plan.needed / 1048576)} MB free and only ${Math.floor(plan.free! / 1048576)} MB are, so it was refused.`);
    return this.exclusive('Compact', async () => {
      const started = Date.now(), before = this.fileBytes();
      const context_rows_removed = summarizeContext ? summarizeContextHistory(this.db, started) : 0;
      try {
        if (context_rows_removed) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        this.db.exec('VACUUM');
      } catch (e) {
        this.record('compact', null, 'manual', false, context_rows_removed, null, { context_rows_removed }, actor.id, started);
        if (context_rows_removed) throw new HealthError('refused', 'Context readings were summarized, but the database could not return disk space. See the run history.');
        throw e;
      }
      // Revisions, access records and calls use rowids as the rollup cursor, which compaction can renumber.
      tx(this.db, () => {
        for (const table of ['audit_hourly','audit_hourly_totals','audit_hourly_leaders','audit_hourly_cursor']) {
          this.db.prepare("DELETE FROM " + table + " WHERE stream IN ('revisions','access','calls')").run();
        }
      });
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* not in WAL mode */ }
      const after = this.fileBytes(), saved = Math.max(0, before - after);
      const result = { before, after, saved, context_rows_removed };
      this.d.audit.event(actor, 'database.compact', { kind: 'system', id: 'database' }, result);
      this.record('compact', null, 'manual', true, context_rows_removed, null, result, actor.id, started);
      return result;
    });
  }

  // ───────────── Counts, health and history ─────────────

  private tables(): string[] {
    return (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_rs\\_%' ESCAPE '\\' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  }
  private counts(): Map<string, number> {
    const m = new Map<string, number>();
    for (const t of this.tables()) m.set(t, (this.db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get() as { n: number }).n);
    return m;
  }
  /** Today's rows per table, once a day; counts older than 400 days go. */
  snapshot(now = Date.now()): void {
    const day = new Date(now).toISOString().slice(0, 10);
    const counts = this.counts();
    tx(this.db, () => {
      const ins = this.db.prepare('INSERT OR REPLACE INTO db_health_counts(day,table_name,rows) VALUES (?,?,?)');
      for (const [t, n] of counts) ins.run(day, t, n);
      ins.run(day, ':file_bytes', this.fileBytes());
      this.db.prepare('DELETE FROM db_health_counts WHERE day<?').run(new Date(now - 400 * DAY).toISOString().slice(0, 10));
    });
  }

  private areaOf(table: string): string {
    if (table === 'audit_events' || table === 'audit_horizon') return 'audit';
    if (table === 'agent_context_history') return 'context';
    return RESET_PARTS.find((p) => p.seeds.some((s) => s.table === table))?.key ?? (table.startsWith('kg_') ? 'vault' : 'other');
  }

  health(now = Date.now()): Record<string, unknown> {
    const counts = this.counts();
    const total = [...counts.values()].reduce((s, n) => s + n, 0);
    const labels: Record<string, string> = { audit: 'Audit trail', context: 'Agent context history', other: 'Other records', ...Object.fromEntries(RESET_PARTS.map((p) => [p.key, p.label])) };
    const past = (days: number) => {
      const day = (this.db.prepare('SELECT MAX(day) d FROM db_health_counts WHERE day<=?').get(new Date(now - days * DAY).toISOString().slice(0, 10)) as { d: string | null }).d;
      if (!day) return null;
      return new Map((this.db.prepare('SELECT table_name t, rows n FROM db_health_counts WHERE day=?').all(day) as { t: string; n: number }[]).map((r) => [r.t, r.n]));
    };
    const w7 = past(7), w30 = past(30);
    const areas = new Map<string, { key: string; label: string; rows: number; d7: number | null; d30: number | null }>();
    for (const [t, n] of counts) {
      const k = this.areaOf(t);
      const a = areas.get(k) ?? { key: k, label: labels[k] ?? k, rows: 0, d7: w7 ? 0 : null, d30: w30 ? 0 : null };
      a.rows += n;
      if (w7) a.d7! += n - (w7.get(t) ?? 0);
      if (w30) a.d30! += n - (w30.get(t) ?? 0);
      areas.set(k, a);
    }
    const sum = (m: Map<string, number> | null) => (m ? [...m].filter(([t]) => !t.startsWith(':')).reduce((s, [, n]) => s + n, 0) : null);
    const t7 = sum(w7), t30 = sum(w30);
    const lastCheck = this.db.prepare("SELECT rule, ok, details, finished_at FROM db_health_runs WHERE kind='check' ORDER BY id DESC LIMIT 1").get() as { rule: string; ok: number; details: string; finished_at: number } | undefined;
    const growthPct = Number(this.setting<number>('db_health.growth_warn_pct')) || 25;
    const growth7 = t7 ? Math.round(((total - t7) / Math.max(1, t7)) * 100) : null;
    const resources = hubResources(this.d.dbFile, this.d.backupDir);
    const warnings: string[] = [];
    const addPressure = (label: string, status: string) => {
      if (status === 'low' || status === 'critical') warnings.push(label + ' headroom is ' + status + '.');
    };
    addPressure(resources.shared_disk ? 'Data and backup filesystem' : 'Data filesystem', resources.data.status);
    if (!resources.shared_disk) addPressure('Backup filesystem', resources.backup.status);
    addPressure('Hub memory', resources.memory.status);
    if (lastCheck && !lastCheck.ok) warnings.push('The last integrity check failed.');
    if (growth7 !== null && growth7 > growthPct) warnings.push(`Records grew ${growth7}% in 7 days, more than ${growthPct}%.`);
    const blobs = (this.db.prepare('SELECT COALESCE(SUM(size),0) b FROM blobs WHERE stored=1').get() as { b: number }).b;
    const horizon = (this.db.prepare('SELECT horizon FROM audit_horizon WHERE id=1').get() as { horizon: number }).horizon;
    return {
      status: warnings.length ? 'warning' : 'healthy', warnings,
      file_bytes: this.fileBytes(), blob_bytes: blobs, records: total,
      growth: { d7: t7 === null ? null : total - t7, d30: t30 === null ? null : total - t30, pct7: growth7 },
      areas: [...areas.values()].sort((a, b) => b.rows - a.rows),
      last_check: lastCheck ? { kind: lastCheck.rule, ok: !!lastCheck.ok, at: lastCheck.finished_at, result: (JSON.parse(lastCheck.details) as { result: string[] }).result } : null,
      resources, backups: this.backups(), compact: this.compactPlan(resources.data.available_bytes), audit_horizon: horizon || null, busy: this.busy,
    };
  }

  runs(limit = 50): Record<string, unknown>[] {
    return (this.db.prepare('SELECT * FROM db_health_runs ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[])
      .map((r) => ({ ...r, ok: !!r.ok, details: r.details ? JSON.parse(String(r.details)) : null }));
  }

  private record(kind: string, rule: string | null, trigger: 'manual' | 'scheduled', ok: boolean, rows: number, backup: string | null, details: unknown, actorId: string | null, started: number): void {
    this.db.prepare('INSERT INTO db_health_runs(kind,rule,trigger,ok,rows,backup,details,actor_id,started_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(kind, rule, trigger, ok ? 1 : 0, rows, backup, JSON.stringify(details ?? null), actorId, started, Date.now());
  }

  // ───────────── The nightly step ─────────────

  /** Once a day, from 03:00 UTC: today's counts, the quick check, then each rule that is on (backup first, one a day). */
  async nightly(now = Date.now()): Promise<void> {
    const day = new Date(now).toISOString().slice(0, 10);
    if (new Date(now).getUTCHours() < 3 || this.setting<string>('db_health.nightly_day') === day) return;
    this.put('db_health.nightly_day', day);
    this.snapshot(now);
    await this.check(false, SYSTEM, true);
    for (const r of this.rules().filter((x) => !x.builtin && !x.manual && x.enabled)) {
      try { await this.run(r.key, SYSTEM, { scheduled: true, now }); }
      catch (e) { if (!(e instanceof HealthError)) console.error('db-health rule failed', r.key, e); }
    }
  }
}
