import { z } from 'zod';
import { tx, type Db } from '../db/db.js';

const DAY = 86_400_000;
const tokens = z.number().int().nonnegative();
export const configSchema = z.object({
  daily_input: tokens.positive(),
  reserve_input: tokens.positive(),
  max_launches: z.number().int().min(1).max(10_000),
  max_turn_ms: z.number().int().min(1000).max(DAY),
}).strict().refine(c => c.reserve_input <= c.daily_input);
export const counterSchema = z.object({
  input: tokens, output: tokens, cache_read: tokens, cache_write: tokens, reasoning: tokens.nullable(),
}).strict();
export type BudgetConfig = z.infer<typeof configSchema>;
export type WakeCounters = z.infer<typeof counterSchema>;
type Wake = { id: string; machine: string; agent: string; team: string; task: string | null; request: string | null };
export type BudgetAdmission = { state: 'admitted'; input_cap: number | null; deadline: number | null } |
  { state: 'held'; reason: 'usage_disabled' | 'input_budget' | 'launch_budget'; resumes_at: number };
type HoldReason = Extract<BudgetAdmission, { state: 'held' }>['reason'];
const dayOf = (now: number) => now - now % DAY;

export class WakeBudget {
  constructor(private db: Db, private clock: () => number) {}

  config(team: string): BudgetConfig | null {
    return (this.db.prepare('SELECT daily_input,reserve_input,max_launches,max_turn_ms FROM team_wake_budgets WHERE team_id=?').get(team) as BudgetConfig | undefined) ?? null;
  }

  set(team: string, c: BudgetConfig | null): void {
    if (!c) { this.db.prepare('DELETE FROM team_wake_budgets WHERE team_id=?').run(team); return; }
    this.db.prepare(`INSERT INTO team_wake_budgets(team_id,daily_input,reserve_input,max_launches,max_turn_ms)
      VALUES(?,?,?,?,?) ON CONFLICT(team_id) DO UPDATE SET daily_input=excluded.daily_input,reserve_input=excluded.reserve_input,
        max_launches=excluded.max_launches,max_turn_ms=excluded.max_turn_ms,denied_at=NULL,denial=NULL`)
      .run(team, c.daily_input, c.reserve_input, c.max_launches, c.max_turn_ms);
  }

  private totals(team: string, day: number) {
    return this.db.prepare(`SELECT count(*) launches,
      COALESCE(SUM(json_extract(counters,'$.input')+json_extract(counters,'$.cache_read')+json_extract(counters,'$.cache_write')),0) input,
      COALESCE(SUM(CASE WHEN counters IS NULL THEN reserved_input ELSE 0 END),0) reserved,
      COALESCE(SUM(CASE WHEN counters IS NULL AND ended_at IS NOT NULL THEN 1 ELSE 0 END),0) unmetered
      FROM wake_token_runs WHERE team_id=? AND day=?`).get(team, day) as { launches: number; input: number; reserved: number; unmetered: number };
  }

  view(team: string, day = dayOf(this.clock())) {
    const runs = this.db.prepare(`SELECT id,agent_id,task_id,request_id,opened_at,ended_at,counters
      FROM wake_token_runs WHERE team_id=? AND day=? ORDER BY opened_at,id`).all(team, day) as { counters: string | null }[];
    return { day, config: this.config(team), ...this.totals(team, day),
      runs: runs.map(({ counters, ...run }) => ({ ...run, counters: counters ? JSON.parse(counters) as WakeCounters : null })) };
  }

  /** Reported counters from wakes attached directly to this task. Reasoning is already part of output. */
  recordedTaskTokens(team: string, task: string): number | null {
    const row = this.db.prepare(`SELECT SUM(json_extract(counters,'$.input') + json_extract(counters,'$.cache_read')
      + json_extract(counters,'$.cache_write') + json_extract(counters,'$.output')) AS tokens
      FROM wake_token_runs WHERE team_id=? AND task_id=? AND ended_at IS NOT NULL AND counters IS NOT NULL`)
      .get(team, task) as { tokens: number | null };
    return row.tokens;
  }

  /** A separately published walkthrough may come from an already-open chat with no metered task run. */
  walkthroughTokensMissing(team: string, task: string): boolean {
    return !!this.db.prepare(`WITH latest AS (SELECT actor_id,created_at FROM audit_events
      WHERE action='task.architecture_published' AND target_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1)
      SELECT 1 FROM latest a WHERE NOT EXISTS (SELECT 1 FROM wake_token_runs w WHERE w.team_id=? AND w.task_id=? AND w.agent_id=a.actor_id
        AND w.opened_at<=a.created_at AND w.ended_at>=a.created_at AND w.counters IS NOT NULL)`).get(task, team, task);
  }

  currentHold(team: string, optedIn: boolean): HoldReason | null {
    return this.hold(team, this.config(team), optedIn, dayOf(this.clock()));
  }

  private hold(team: string, config: BudgetConfig | null, optedIn: boolean, day: number): HoldReason | null {
    if (!config) return null;
    if (!optedIn) return 'usage_disabled';
    const t = this.totals(team, day);
    if (t.launches >= config.max_launches) return 'launch_budget';
    return t.input + t.reserved + config.reserve_input > config.daily_input ? 'input_budget' : null;
  }

  admit(run: Wake, optedIn: boolean): BudgetAdmission {
    const now = this.clock(), day = dayOf(now);
    return tx(this.db, () => {
      const config = this.config(run.team);
      const prior = this.db.prepare('SELECT machine_id,agent_id,team_id,reserved_input,opened_at,ended_at FROM wake_token_runs WHERE id=?')
        .get(run.id) as { machine_id: string; agent_id: string; team_id: string; reserved_input: number; opened_at: number; ended_at: number | null } | undefined;
      if (prior && prior.machine_id === run.machine && prior.agent_id === run.agent && prior.team_id === run.team && prior.ended_at === null)
        return { state: 'admitted', input_cap: config ? prior.reserved_input : null, deadline: config ? prior.opened_at + config.max_turn_ms : null };
      const reason = this.hold(run.team, config, optedIn, day);
      if (reason) {
        this.db.prepare('UPDATE team_wake_budgets SET denied_at=?,denial=? WHERE team_id=?').run(now, reason, run.team);
        return { state: 'held', reason, resumes_at: day + DAY };
      }
      if (optedIn) this.db.prepare(`INSERT INTO wake_token_runs(id,machine_id,agent_id,team_id,task_id,request_id,day,reserved_input,opened_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(run.id, run.machine, run.agent, run.team, run.task, run.request, day, config?.reserve_input ?? 0, now);
      this.db.prepare('UPDATE team_wake_budgets SET denied_at=NULL,denial=NULL WHERE team_id=?').run(run.team);
      return { state: 'admitted', input_cap: config?.reserve_input ?? null, deadline: config ? now + config.max_turn_ms : null };
    });
  }

  settle(machine: string, agent: string, id: string, counters: WakeCounters | null, cancelled: boolean, stopped: boolean) {
    if (cancelled) {
      this.db.prepare('DELETE FROM wake_token_runs WHERE id=? AND machine_id=? AND agent_id=? AND ended_at IS NULL').run(id, machine, agent);
    } else {
      tx(this.db, () => {
        const now = this.clock();
        const row = this.db.prepare(`UPDATE wake_token_runs SET ended_at=?,counters=? WHERE id=? AND machine_id=? AND agent_id=?
          AND ended_at IS NULL RETURNING team_id`).get(now, counters ? JSON.stringify(counters) : null, id, machine, agent) as { team_id: string } | undefined;
        if (stopped && row) this.db.prepare("UPDATE team_wake_budgets SET denied_at=?,denial='turn_limit' WHERE team_id=?").run(now, row.team_id);
      });
    }
  }
}
