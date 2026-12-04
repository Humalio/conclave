/**
 * Work on this machine (docs/connector.md, "Work on this machine"): what agents report doing on a registered machine, for
 * the PC page. An agent names the machine in task_progress (`machine`); the note says what the work is and `machine_until`
 * is its own estimate of when that work ends. Machine holds and GPU leases come from their modules through
 * `machineWork.rows`, so core never reads a module's tables; a module may also resolve names core does not know
 * (`machineWork.resolve`, such as an SSH alias).
 */
import type { Db } from '../db/db.js';
import { randomToken } from '../util/crypto.js';
import type { MachineWorkProvider, MachineWorkRow } from '../modules/registry.js';

/** An open row with no report for this long closes by itself, as no_report; the card shows its last report ("last heard"). */
export const STALE_MS = 24 * 60 * 60_000;
/** The card shows open work and work that ended this recently, at most ROWS rows. */
export const RECENT_MS = 24 * 60 * 60_000;
export const ROWS = 8;
/** An estimate is at most this far ahead, like a check-in time. */
export const MAX_AHEAD_MS = 14 * 24 * 60 * 60_000;
const WHAT_MAX = 120;

export type WorkState = 'running' | 'no_report' | 'ended';
export interface WorkView {
  source: 'report' | 'hold' | 'lease';
  agent: { id: string; label: string } | null;
  team: { id: string; name: string } | null;
  task: { id: string; title: string } | null;
  what: string;
  started_at: number;
  reported_at: number | null;
  /** about: the agent's estimate; fixed: a lease's end; check_in: no estimate, the task's check-in time; null: none known. */
  end: { at: number; kind: 'about' | 'fixed' | 'check_in' } | null;
  ended_at: number | null;
  /** no_report: the row's expected time passed with no new report. Ended rows from a stale close say last_heard. */
  state: WorkState;
  due_at: number | null;
  last_heard: boolean;
}
export interface WorkList { work: WorkView[]; open: number; ended: number }

/** One line of agent text: whitespace folded, cut to WHAT_MAX characters. It is shown as plain, escaped text only. */
export const oneLine = (s: string) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > WHAT_MAX ? `${t.slice(0, WHAT_MAX - 1)}…` : t; };

export interface MachineReport { machine?: string; machine_until?: number; machine_done?: boolean; note?: string }
interface TaskLike { id: string; status: string; assignee_agent_id: string | null; team_id: string | null }

export class MachineWork {
  /** The enabled modules' providers; set by the app once modules are loaded. */
  providers: () => readonly MachineWorkProvider[] = () => [];
  constructor(private db: Db) {}

  /** What is wrong with the machine fields, checked before task_progress records anything so a bad estimate never leaves half a report. */
  static problem(a: MachineReport, now: number): string | null {
    if (a.machine_until !== undefined && !a.machine) return 'machine_until needs machine: the estimate is for the work on that machine.';
    if (a.machine_until !== undefined && a.machine_until <= now) return `machine_until must be in the future, in epoch milliseconds (now is ${now}).`;
    if (a.machine_until !== undefined && a.machine_until > now + MAX_AHEAD_MS) return 'machine_until is at most 14 days ahead.';
    if (a.machine_done && a.machine_until !== undefined) return 'machine_done ends the work: leave machine_until out.';
    return null;
  }

  /** The machine a name means: a registered machine by its name (any letter case), else the first module that knows it. */
  resolve(name: string, teamId: string): { id: string; name: string } | null {
    const n = name.trim();
    if (!n) return null;
    const own = this.db.prepare("SELECT id, name FROM machines WHERE name=? COLLATE NOCASE AND status<>'retired'").get(n) as { id: string; name: string } | undefined;
    if (own) return own;
    for (const p of this.providers()) {
      const id = p.resolve?.(this.db, n, teamId);
      if (!id) continue;
      const m = this.db.prepare("SELECT id, name FROM machines WHERE id=? AND status<>'retired'").get(id) as { id: string; name: string } | undefined;
      if (m) return m;
    }
    return null;
  }

  /**
   * task_progress with machine or machine_done, after the progress itself was recorded. Returns the sentence for the reply,
   * or null when the report names no machine. Only the task's assignee, on a task in progress, puts work on a machine.
   */
  report(agentId: string, task: TaskLike, a: MachineReport, now = Date.now()): string | null {
    if (!a.machine && !a.machine_done) return null;
    const named = a.machine ? `"${oneLine(a.machine)}"` : 'its machines';
    if (task.assignee_agent_id !== agentId || task.status !== 'in_progress' || !task.team_id) {
      return `Nothing was shown on ${named}: only the assignee's report on a task in progress puts work on a machine.`;
    }
    if (!a.machine) {
      const n = Number(this.db.prepare("UPDATE machine_work SET ended_at=?, end_reason='done', reported_at=? WHERE task_id=? AND ended_at IS NULL").run(now, now, task.id).changes);
      return n ? `Work on ${n === 1 ? '1 machine' : `${n} machines`} marked ended.` : 'No open work on a machine for this task.';
    }
    const m = this.resolve(a.machine, task.team_id);
    if (!m) return `No machine named ${named} on this hub, so nothing is shown on a PC page. The note stays on the task.`;
    const what = a.note ? oneLine(a.note) : null;
    const open = this.db.prepare('SELECT id FROM machine_work WHERE task_id=? AND machine_id=? AND ended_at IS NULL').get(task.id, m.id) as { id: string } | undefined;
    if (a.machine_done) {
      if (!open) return `No open work on ${m.name} for this task.`;
      this.db.prepare("UPDATE machine_work SET ended_at=?, end_reason='done', reported_at=?, what=COALESCE(?, what), agent_id=? WHERE id=?").run(now, now, what, agentId, open.id);
      return `Work on ${m.name} marked ended.`;
    }
    if (open) {
      this.db.prepare('UPDATE machine_work SET reported_at=?, what=COALESCE(?, what), ends_at=COALESCE(?, ends_at), agent_id=? WHERE id=?').run(now, what, a.machine_until ?? null, agentId, open.id);
    } else {
      this.db.prepare('INSERT INTO machine_work(id,machine_id,task_id,agent_id,team_id,what,started_at,reported_at,ends_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(`mw_${randomToken(10)}`, m.id, task.id, agentId, task.team_id, what, now, now, a.machine_until ?? null);
    }
    return `Shown on ${m.name} under Work on this machine${a.machine_until ? '' : ' (with your check-in time; add machine_until for your own estimate)'}.`;
  }

  /** The task left in progress (submitted, withdrawn, done, cancelled, reassigned): its open rows end now. */
  taskLeft(taskId: string, now = Date.now()): void {
    this.db.prepare("UPDATE machine_work SET ended_at=?, end_reason='task' WHERE task_id=? AND ended_at IS NULL").run(now, taskId);
  }

  /** Open rows with no report for STALE_MS close now, as no_report: the card then says when it last heard, never an invented end. */
  sweep(now = Date.now()): number {
    return Number(this.db.prepare("UPDATE machine_work SET ended_at=?, end_reason='no_report' WHERE ended_at IS NULL AND reported_at<?").run(now, now - STALE_MS).changes);
  }

  /** The PC page's card: open work first (due soonest first), then work that ended in the last day (newest first). */
  list(machineId: string, now = Date.now()): WorkList {
    this.sweep(now);
    const since = now - RECENT_MS;
    const own = this.db.prepare(`SELECT w.*, a.label AS agent_label, t.name AS team_name, k.title AS task_title, k.progress_until, t.lease_minutes
      FROM machine_work w JOIN agents a ON a.id=w.agent_id JOIN teams t ON t.id=w.team_id JOIN tasks k ON k.id=w.task_id
      WHERE w.machine_id=? AND (w.ended_at IS NULL OR w.ended_at>=?)`).all(machineId, since) as {
      agent_id: string; team_id: string; task_id: string; what: string | null; started_at: number; reported_at: number; ends_at: number | null;
      ended_at: number | null; end_reason: string | null; agent_label: string; team_name: string; task_title: string; progress_until: number | null; lease_minutes: number }[];
    const views: WorkView[] = own.map((r) => {
      const checkIn = r.progress_until ?? r.reported_at + r.lease_minutes * 60_000;
      const end = r.ends_at !== null ? { at: r.ends_at, kind: 'about' as const } : { at: checkIn, kind: 'check_in' as const };
      return this.view({ source: 'report', agent: { id: r.agent_id, label: r.agent_label }, team: { id: r.team_id, name: r.team_name }, task: { id: r.task_id, title: r.task_title },
        what: r.what ?? '', started_at: r.started_at, reported_at: r.reported_at, end, ended_at: r.ended_at, last_heard: r.end_reason === 'no_report' }, now);
    });
    for (const p of this.providers()) for (const r of p.rows?.(this.db, machineId, since) ?? []) views.push(this.fromModule(r, now));
    const open = views.filter((v) => v.state !== 'ended').sort((x, y) => (x.due_at ?? Infinity) - (y.due_at ?? Infinity) || y.started_at - x.started_at);
    const ended = views.filter((v) => v.state === 'ended' && (v.ended_at ?? 0) >= since).sort((x, y) => (y.ended_at ?? 0) - (x.ended_at ?? 0));
    return { work: [...open, ...ended].slice(0, ROWS), open: open.length, ended: ended.length };
  }

  private view(v: Omit<WorkView, 'state' | 'due_at'>, now: number): WorkView {
    if (v.ended_at !== null) return { ...v, state: 'ended', due_at: null };
    // A lease ends by itself at its fixed time: it never waits on a report.
    const due = v.end && v.end.kind !== 'fixed' ? v.end.at : null;
    return { ...v, state: due !== null && due < now ? 'no_report' : 'running', due_at: v.end?.at ?? null };
  }

  private fromModule(r: MachineWorkRow, now: number): WorkView {
    const agent = r.agent_id ? this.db.prepare('SELECT id, label FROM agents WHERE id=?').get(r.agent_id) as { id: string; label: string } | undefined : undefined;
    const team = r.team_id ? this.db.prepare('SELECT id, name FROM teams WHERE id=?').get(r.team_id) as { id: string; name: string } | undefined : undefined;
    const task = r.task_id ? this.db.prepare('SELECT id, title FROM tasks WHERE id=?').get(r.task_id) as { id: string; title: string } | undefined : undefined;
    const end = r.ends_at !== null ? { at: r.ends_at, kind: r.ends === 'fixed' ? 'fixed' as const : 'about' as const } : null;
    return this.view({ source: r.source, agent: agent ?? null, team: team ?? null, task: task ?? null, what: oneLine(r.what), started_at: r.started_at,
      reported_at: r.reported_at, end, ended_at: r.ended_at, last_heard: false }, now);
  }
}
