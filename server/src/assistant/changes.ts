/**
 * The Assistant's changes with Undo (docs/assistant.md, "The directive hold" and "Undo"): made under a request, held ten
 * minutes when they would reach agents, and undone only while nothing else changed what they changed.
 */
import type { Actor } from '../audit/audit.js';
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import { randomToken } from '../util/crypto.js';
import { Assistant, ASSISTANT_LIMITS, type RequestRow, type RoleRow } from './assistant.js';
import { changeThings } from './things.js';
import { auditTarget, UNDO_ROUTES, type Call, type UndoKit } from './undo.js';

export interface ChangeRow {
  id: string; request_id: string; role_id: string; agent_id: string; route: string; url: string; body: string | null; summary: string;
  target: string; before: string | null; after: string | null; undo: string | null; marker: string | null;
  status: 'held' | 'applied' | 'undone' | 'failed' | 'cancelled';
  created_at: number; release_at: number | null; applied_at: number | null; undone_at: number | null; undone_by: string | null; note: string | null;
}
/** The tagged route a call matched. */
export interface Matched { key: string; url: string; pathname: string }
/** The console session an operator's Undo or confirm runs with: its headers go with each injected call. */
export interface Operator { actor: Actor; adminId: string; headers: Record<string, string> }

export const patternOf = (key: string) => key.slice(key.indexOf(' ') + 1);
export const methodOf = (key: string) => key.slice(0, key.indexOf(' '));
/** The values of a pattern's parameters in an address that matched it. */
export function paramsOf(key: string, pathname: string): Record<string, string> {
  const parts = pathname.split('/');
  return Object.fromEntries(patternOf(key).split('/').flatMap((s, i) => (s.startsWith(':') ? [[s.slice(1), decodeURIComponent(parts[i]!)]] : [])));
}
const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const read = (s: string | null): unknown => (s === null ? null : JSON.parse(s));
const HOUR = 3_600_000;
const INTERRUPTED = 'The hub restarted while applying this; check whether it took effect.';

export class Changes {
  /** Changes being made right now, by agent, so calls in parallel count against the hour too. */
  private readonly making = new Map<string, number>();
  private readonly db: Db;
  constructor(private readonly a: Assistant, private readonly kit: UndoKit) {
    this.db = a.db;
    a.onEnd((r) => this.cancelHeld('The Assistant role ended.', r.id));
  }

  get(id: string): ChangeRow | null { return (this.db.prepare('SELECT * FROM assistant_changes WHERE id=?').get(id) as unknown as ChangeRow) ?? null; }
  forRequest(id: string): ChangeRow[] { return this.db.prepare('SELECT * FROM assistant_changes WHERE request_id=? ORDER BY created_at, rowid').all(id) as unknown as ChangeRow[]; }
  recent(roleId: string, limit = 20): ChangeRow[] { return this.db.prepare('SELECT * FROM assistant_changes WHERE role_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(roleId, limit) as unknown as ChangeRow[]; }
  held(): ChangeRow[] { return this.db.prepare("SELECT * FROM assistant_changes WHERE status='held' ORDER BY release_at, rowid").all() as unknown as ChangeRow[]; }

  /** A change as the panel shows it. */
  view(c: ChangeRow) {
    const until = c.status === 'applied' ? c.applied_at! + ASSISTANT_LIMITS.undoMs : null;
    return { id: c.id, request_id: c.request_id, agent_id: c.agent_id, route: c.route, summary: c.summary, target: c.target, status: c.status,
      before: read(c.before), after: read(c.after), things: changeThings(this.db, c.target, read(c.before), read(c.after), this.a.contributions.assistantThings), created_at: c.created_at, apply_at: c.status === 'held' ? c.release_at : null, applied_at: c.applied_at,
      undone_at: c.undone_at, note: c.note, undo_until: until, can_undo: c.status === 'held' || (until !== null && until > this.a.clock()) };
  }

  /** A made or held change counts against the hour; one over the limit is refused and raises an alert. */
  private rate(agentId: string): void {
    const n = (this.db.prepare('SELECT COUNT(*) n FROM assistant_changes WHERE agent_id=? AND created_at>?').get(agentId, this.a.clock() - HOUR) as { n: number }).n + (this.making.get(agentId) ?? 0);
    if (n < ASSISTANT_LIMITS.changesPerHour) return;
    this.a.audit.alert('warning', 'assistant_rate', agentId, { changes_in_an_hour: n, limit: ASSISTANT_LIMITS.changesPerHour });
    throw new KeyError('rate_limited', `You made ${ASSISTANT_LIMITS.changesPerHour} changes in the last hour, so more are refused for now. The operator has an alert.`);
  }

  /** Make a change of an undo route under a request, or hold it. Returns the record and the route's answer. */
  async make(r: RoleRow, q: RequestRow, to: Matched, body: Record<string, unknown>, summary: string): Promise<{ change: ChangeRow; answer: unknown }> {
    const u = UNDO_ROUTES[to.key];
    if (!u) throw new KeyError('denied', `${to.key} is not open to the Assistant.`);
    const c: Call = { params: paramsOf(to.key, to.pathname), body, holder: r.agent_id };
    this.rate(r.agent_id);
    const plan = u.plan(this.kit, c);
    const id = `chg_${randomToken(10)}`, now = this.a.clock();
    const insert = (x: Partial<ChangeRow> & Pick<ChangeRow, 'status' | 'target'>) => this.db.prepare(`INSERT INTO assistant_changes(id,request_id,role_id,agent_id,route,url,body,summary,target,before,after,undo,marker,status,created_at,release_at,applied_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, q.id, r.id, r.agent_id, to.key, to.url, json(body), summary, x.target, x.before ?? null, x.after ?? null, x.undo ?? null, x.marker ?? null, x.status, now, x.release_at ?? null, x.applied_at ?? null);
    if (u.hold) {
      const isNew = plan.target.endsWith(':new'), target = isNew ? `${plan.target}:${id}` : plan.target;
      const other = this.db.prepare("SELECT id FROM assistant_changes WHERE target=? AND status='held'").get(target) as { id: string } | undefined;
      if (other) throw new KeyError('conflict', `A change to this is already held (${other.id}). It applies by itself, or the operator applies or undoes it; ask again after that.`);
      this.a.spend(q);
      const releaseAt = now + ASSISTANT_LIMITS.holdMs;
      insert({ status: 'held', target, before: json(plan.before), after: json(plan.after), marker: isNew ? null : u.state(this.kit, plan.target), release_at: releaseAt });
      this.a.audit.event({ kind: 'agent', id: r.agent_id }, 'assistant.change_held', auditTarget(target), { change: id, route: to.key, summary, apply_at: new Date(releaseAt).toISOString(), ...this.a.details(q) });
      return { change: this.get(id)!, answer: null };
    }
    this.a.spend(q);
    this.making.set(r.agent_id, (this.making.get(r.agent_id) ?? 0) + 1);
    try {
      let res;
      try { res = await this.a.call(r, { method: methodOf(to.key), url: to.url, pattern: patternOf(to.key), body, details: this.a.details(q, { change: id }) }); } catch (e) { this.a.refund(q); throw e; }
      if (res.status >= 400) { this.a.refund(q); throw Assistant.refusal(res); }
      const d = u.done(this.kit, c, plan, res.json);
      insert({ status: 'applied', target: d.target, before: json(plan.before), after: json(d.after), undo: json(d.undo), marker: u.state(this.kit, d.target), applied_at: this.a.clock() });
      return { change: this.get(id)!, answer: res.json };
    } finally { this.making.set(r.agent_id, this.making.get(r.agent_id)! - 1); }
  }

  private settle(id: string, status: 'failed' | 'cancelled', note: string): void {
    this.db.prepare("UPDATE assistant_changes SET status=?, note=?, release_at=NULL WHERE id=? AND status='held'").run(status, note, id);
  }

  /** Apply a held change now: at its time, or when the operator says so. A change that can no longer be made is marked failed. */
  async release(id: string): Promise<ChangeRow> {
    const row = this.get(id);
    if (!row) throw new KeyError('not_found', 'No such change.');
    if (row.status !== 'held') throw new KeyError('invalid_state', `This change is not held: it is ${row.status}.`);
    const r = this.a.current();
    if (!r || r.id !== row.role_id) {
      this.settle(id, 'cancelled', 'The Assistant role ended.');
      throw new KeyError('invalid_state', 'The Assistant role it was made under ended, so it was cancelled.');
    }
    // The claim: whoever clears release_at applies it.
    if (!this.db.prepare("UPDATE assistant_changes SET release_at=NULL WHERE id=? AND status='held' AND release_at IS NOT NULL").run(id).changes) throw new KeyError('conflict', 'It is being applied.');
    const fail = (note: string) => { this.settle(id, 'failed', note); return this.get(id)!; };
    try {
      const u = UNDO_ROUTES[row.route]!, q = this.a.request(row.request_id)!;
      const body = (read(row.body) ?? {}) as Record<string, unknown>;
      const c: Call = { params: paramsOf(row.route, row.url.split('?', 1)[0]!), body, holder: row.agent_id };
      if (row.marker !== null && u.state(this.kit, row.target) !== row.marker) return fail('What it changes was changed while it was held, so it was not applied.');
      const plan = u.plan(this.kit, c);
      const res = await this.a.call(r, { method: methodOf(row.route), url: row.url, pattern: patternOf(row.route), body: row.body === null ? undefined : body, details: this.a.details(q, { change: id }) });
      if (res.status >= 400) return fail(Assistant.refusal(res).message);
      const d = u.done(this.kit, c, plan, res.json);
      this.db.prepare("UPDATE assistant_changes SET status='applied', target=?, before=?, after=?, undo=?, marker=?, applied_at=? WHERE id=?")
        .run(d.target, json(plan.before), row.after, json(d.undo), u.state(this.kit, d.target), this.a.clock(), id);
      return this.get(id)!;
    } catch (e) {
      if (e instanceof KeyError) return fail(e.message);
      console.error('applying a held change failed', e);
      return fail('The hub could not apply it.');
    }
  }

  /** The held changes whose time has come. One that waited far too long is cancelled instead. */
  async releaseDue(): Promise<void> {
    const now = this.a.clock();
    const due = this.db.prepare("SELECT id, release_at FROM assistant_changes WHERE status='held' AND release_at<=? ORDER BY release_at, rowid").all(now) as { id: string; release_at: number }[];
    for (const x of due) {
      if (now - x.release_at > ASSISTANT_LIMITS.staleHoldMs) { this.settle(x.id, 'cancelled', 'It waited too long (the hub or the Assistant was off), so it was not applied.'); continue; }
      try { await this.release(x.id); } catch (e) { if (!(e instanceof KeyError)) console.error('applying a held change failed', e); }
    }
  }
  /** At start: a change claimed but not finished was cut off by a restart. */
  failInterrupted(): void { this.db.prepare("UPDATE assistant_changes SET status='failed', note=? WHERE status='held' AND release_at IS NULL").run(INTERRUPTED); }
  /** Cancel the changes still held back (one being applied right now finishes): a role's, or every one. */
  cancelHeld(note: string, roleId: string | null = null): void {
    this.db.prepare("UPDATE assistant_changes SET status='cancelled', note=?, release_at=NULL WHERE (? IS NULL OR role_id=?) AND status='held' AND release_at IS NOT NULL").run(note, roleId, roleId);
  }

  /** Who last changed a target, for a refused Undo. */
  private lastBy(target: string): string {
    const t = auditTarget(target);
    const e = this.db.prepare('SELECT actor_kind, actor_id FROM audit_events WHERE target_kind=? AND target_id=? ORDER BY id DESC LIMIT 1').get(t.kind, t.id) as { actor_kind: string; actor_id: string | null } | undefined;
    if (!e) return 'the hub';
    if (e.actor_kind === 'agent') return this.a.keys.agent(e.actor_id ?? '')?.label ?? 'an agent';
    if (e.actor_kind === 'admin') {
      const u = this.db.prepare('SELECT COALESCE(display_name, username) n FROM admin_users WHERE id=?').get(e.actor_id) as { n: string } | undefined;
      return u?.n ?? 'the operator';
    }
    return 'the hub';
  }

  /** The operator's Undo: a held change never reaches agents; an applied one is put back while nothing else changed it. */
  async undo(id: string, op: Operator): Promise<ChangeRow> {
    const row = this.get(id);
    if (!row) throw new KeyError('not_found', 'No such change.');
    const now = this.a.clock(), target = auditTarget(row.target);
    const record = (extra: Record<string, unknown>) => this.a.audit.event(op.actor, 'assistant.undo', target, { change: id, request: row.request_id, agent: row.agent_id, summary: row.summary, ...extra });
    if (row.status === 'held') {
      if (!this.db.prepare("UPDATE assistant_changes SET status='cancelled', release_at=NULL, undone_at=?, undone_by=?, note='Undone before it was applied.' WHERE id=? AND status='held' AND release_at IS NOT NULL").run(now, op.adminId, id).changes) {
        throw new KeyError('conflict', 'It is being applied. Try again in a moment.');
      }
      record({ held: true });
      return this.get(id)!;
    }
    if (row.status !== 'applied') throw new KeyError('invalid_state', row.status === 'undone' ? 'This change was undone already.' : `There is nothing to undo: the change is ${row.status}.`);
    if (now > row.applied_at! + ASSISTANT_LIMITS.undoMs) throw new KeyError('invalid_state', 'Undo is offered for 7 days. Change it in the console.');
    const u = UNDO_ROUTES[row.route]!;
    u.blocked?.(this.kit, row.target);
    if (u.state(this.kit, row.target) !== row.marker) throw new KeyError('conflict', `It was changed since (last by ${this.lastBy(row.target)}), so Undo would overwrite that. Change it in the console.`);
    const steps = u.undo(this.kit, row.target, read(row.before), read(row.undo) as Record<string, unknown>);
    // Claimed before the first call, so a second Undo finds it taken; given back if the calls fail.
    if (!this.db.prepare("UPDATE assistant_changes SET status='undone', undone_at=?, undone_by=? WHERE id=? AND status='applied'").run(now, op.adminId, id).changes) throw new KeyError('conflict', 'It is being undone.');
    try {
      for (const s of steps) {
        if ('run' in s) { s.run(op.actor); continue; }
        const res = await this.a.send_(s.method, s.url, op.headers, s.body);
        if (res.status >= 400) throw Assistant.refusal(res);
      }
    } catch (e) {
      this.db.prepare("UPDATE assistant_changes SET status='applied', undone_at=NULL, undone_by=NULL WHERE id=?").run(id);
      throw e;
    }
    record({});
    return this.get(id)!;
  }
}
