/**
 * Telemetry (Auditing → Telemetry): what using the hub costs, built only from what the hub already records.
 * Agents make no extra calls for it. Tokens inside an agent's own context are not visible to the hub; the hub's
 * share is estimated from the size of its answers (about 4 bytes per token). A baseline measured without the hub
 * can be stored once by the operator for a before/after comparison.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Connector } from '../connector/connector.js';

export interface TelemetryDeps { db: Db; audit: Audit; connector?: Connector }

const DAY = 86_400_000;
/** Coordination overhead: team, task, work-queue, notice, messaging and session tools. Everything else is the work itself. */
const BOOKKEEPING = /^(team_|task_|work_|session_|message_|room_|agent_list|access_)/;
const tokens = (bytes: number) => Math.round(bytes / 4);

/** The Insights rules: every threshold lives here, and the console shows them behind its info icon. */
export const INSIGHT_RULES = {
  compactions_per_day: 5,
  cache_read_min_pct: 50, cache_read_min_tokens: 100_000,
  per_task_times_team: 2, per_task_min_agents: 3,
} as const;

type Inv = { agent_id: string | null; tool: string; result: string; result_bytes: number | null; created_at: number };
type CallTotals = { calls: number; bookkeeping_calls: number; measured_calls: number; bytes: number };
type CallPrefix = Omit<CallTotals, 'calls'> & { at: number };

/** Index calls in time order, so overlapping task windows do not repeatedly walk the whole history. */
export function taskCallTotals(invocations: readonly Inv[]) {
  const index = new Map<string, CallPrefix[]>();
  for (const call of invocations) {
    if (call.agent_id === null) continue;
    const calls = index.get(call.agent_id) ?? [];
    if (!calls.length) index.set(call.agent_id, calls);
    const prev = calls.at(-1);
    calls.push({ at: call.created_at, bookkeeping_calls: (prev?.bookkeeping_calls ?? 0) + Number(BOOKKEEPING.test(call.tool)),
      measured_calls: (prev?.measured_calls ?? 0) + Number(call.result_bytes !== null), bytes: (prev?.bytes ?? 0) + (call.result_bytes ?? 0) });
  }
  function boundary(calls: CallPrefix[], at: number, afterEqual: boolean) {
    let low = 0, high = calls.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2), time = calls[mid]!.at;
      if (time < at || (afterEqual && time === at)) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return (people: ReadonlySet<string>, start: number, end: number): CallTotals => {
    const totals = { calls: 0, bookkeeping_calls: 0, measured_calls: 0, bytes: 0 };
    if (end < start) return totals;
    for (const id of people) {
      const calls = index.get(id);
      if (!calls) continue;
      const from = boundary(calls, start, false), to = boundary(calls, end, true);
      if (from === to) continue;
      const before = calls[from - 1], through = calls[to - 1]!;
      totals.calls += to - from;
      totals.bookkeeping_calls += through.bookkeeping_calls - (before?.bookkeeping_calls ?? 0);
      totals.measured_calls += through.measured_calls - (before?.measured_calls ?? 0);
      totals.bytes += through.bytes - (before?.bytes ?? 0);
    }
    return totals;
  };
}

export function registerTelemetryApi(api: FastifyInstance, d: TelemetryDeps, actor: (req: FastifyRequest) => Actor): void {
  const { db } = d;

  api.get('/api/telemetry', async (req) => {
    const q = z.object({ team: z.string().max(100).optional(), days: z.coerce.number().int().min(1).max(90).optional() }).parse(req.query ?? {});
    const days = q.days ?? 7, now = Date.now();
    const through = new Date(now).toISOString().slice(0, 10);
    const since = Date.parse(through) - (days - 1) * DAY;
    const teamIds = q.team ? [q.team] : (db.prepare('SELECT id FROM teams').all() as { id: string }[]).map((t) => t.id);
    const memberIds = new Set((db.prepare(`SELECT DISTINCT agent_id FROM team_members WHERE team_id IN (${teamIds.map(() => '?').join(',') || "''"})`).all(...teamIds) as { agent_id: string }[]).map((r) => r.agent_id));
    const inv = (db.prepare('SELECT agent_id, tool, result, result_bytes, created_at FROM tool_invocations WHERE created_at>=? AND agent_id IS NOT NULL ORDER BY created_at').all(since) as unknown as Inv[])
      .filter((i) => !q.team || memberIds.has(i.agent_id!));
    const labels = new Map((db.prepare('SELECT id, label FROM agents').all() as { id: string; label: string }[]).map((a) => [a.id, a.label]));
    const label = (id: string | null) => (id ? labels.get(id) ?? id : '—');

    // One row per finished task: everything its people did between assignment and close (an upper bound when they
    // also worked on other tasks at the same time).
    const tasks = db.prepare(`SELECT k.id, k.team_id, k.title, k.status, k.assignee_agent_id, k.reviewer_agent_id, k.review_rounds, k.created_by_agent
      FROM tasks k WHERE k.status IN ('done','cancelled') AND k.updated_at>=? AND k.team_id IN (${teamIds.map(() => '?').join(',') || "''"})`).all(since, ...teamIds) as {
        id: string; team_id: string; title: string; status: string; assignee_agent_id: string | null; reviewer_agent_id: string | null; review_rounds: number; created_by_agent: string | null }[];
    const inWindow = taskCallTotals(inv);
    const taskEvents = db.prepare('SELECT to_status, actor_id, created_at FROM task_events WHERE task_id=? ORDER BY id');
    const overdueAlerts = db.prepare("SELECT COUNT(*) n FROM security_alerts WHERE type='task_overdue' AND subject=?");
    const cycles = tasks.map((k) => {
      const ev = taskEvents.all(k.id) as { to_status: string; actor_id: string | null; created_at: number }[];
      const start = ev.find((e) => e.to_status === 'assigned')?.created_at ?? ev[0]?.created_at ?? 0;
      const end = [...ev].reverse().find((e) => e.to_status === 'done' || e.to_status === 'cancelled')?.created_at ?? Date.now();
      const submitted = ev.find((e) => e.to_status === 'in_review')?.created_at ?? null;
      const people = new Set([k.assignee_agent_id, k.reviewer_agent_id, k.created_by_agent, ...ev.map((e) => e.actor_id)].filter(Boolean) as string[]);
      const { calls, bookkeeping_calls, measured_calls, bytes } = inWindow(people, start, end);
      const overdue = (overdueAlerts.get(k.id) as { n: number }).n;
      return {
        task_id: k.id, team_id: k.team_id, title: k.title, status: k.status, assignee: label(k.assignee_agent_id), closed_at: end,
        elapsed_ms: end - start, review_wait_ms: submitted ? end - submitted : null, review_rounds: k.review_rounds, overdue,
        calls, bookkeeping_calls, measured_calls, est_tokens: measured_calls ? tokens(bytes) : null,
        people: people.size,
      };
    }).sort((a, b) => b.closed_at - a.closed_at);

    // Per agent: volume, how much was coordination, and the context the hub's answers added.
    const byAgent = new Map<string, { calls: number; book: number; bytes: number; denied: number; errors: number; perDay: number[] }>();
    for (const i of inv) {
      const a = byAgent.get(i.agent_id!) ?? { calls: 0, book: 0, bytes: 0, denied: 0, errors: 0, perDay: Array(days).fill(0) };
      a.calls++; if (BOOKKEEPING.test(i.tool)) a.book++; a.bytes += i.result_bytes ?? 0;
      if (i.result === 'denied') a.denied++; else if (i.result !== 'ok') a.errors++;
      const di = Math.min(days - 1, Math.floor((i.created_at - since) / DAY)); a.perDay[di] = (a.perDay[di] ?? 0) + 1;
      byAgent.set(i.agent_id!, a);
    }
    const agents = [...byAgent].map(([id, a]) => ({ agent_id: id, label: label(id), calls: a.calls, bookkeeping_calls: a.book, est_tokens: tokens(a.bytes), denied: a.denied, errors: a.errors, per_day: a.perDay }))
      .sort((x, y) => y.calls - x.calls);

    // The operator's side: what replaced asking agents for progress.
    const inTeams = (sql: string, ...more: string[]) => (db.prepare(sql.replace('$T', teamIds.map(() => '?').join(',') || "''")).get(since, ...teamIds, ...more) as { n: number }).n;
    const operator = {
      // The signed-in person's own asks, from either screen. One ask is one time and project, however many teams it went to.
      status_requests: inTeams("SELECT COUNT(*) n FROM (SELECT DISTINCT requested_at, project_id FROM bp_report_requests WHERE kind='status' AND requested_at>=? AND team_id IN ($T) AND requested_by_id=?)", actor(req).id!),
      status_reports: inTeams('SELECT COUNT(*) n FROM team_status_reports WHERE created_at>=? AND team_id IN ($T)'),
      directives: (db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind IN ('directive','message') AND created_at>=?").get(since) as { n: number }).n,
      approvals_waiting: (db.prepare(`SELECT COUNT(*) n FROM tasks WHERE approval_requested=1 AND status='approved' AND team_id IN (${teamIds.map(() => '?').join(',') || "''"})`).get(...teamIds) as { n: number }).n,
    };
    // When a team changed how it works, so cycles can be compared before and after.
    const switches = (db.prepare("SELECT target_id, details, created_at FROM audit_events WHERE action='team.update' AND details LIKE '%delivery_mode%' AND created_at>=? ORDER BY created_at").all(since) as { target_id: string; details: string; created_at: number }[])
      .filter((s) => !q.team || s.target_id === q.team)
      .map((s) => { let mode = null; try { mode = (JSON.parse(s.details) as { delivery_mode?: string }).delivery_mode ?? null; } catch { /* keep null */ } return { team_id: s.target_id, mode, at: s.created_at }; });
    // Real spend and context from the connector's own numbers. An agent whose PC shares no usage says so and adds nothing to a total.
    const done7 = new Map<string, number>();
    // A task the reviewer approved is finished work for its assignee even before it is closed as done, so both count.
    const finished = db.prepare(`SELECT assignee_agent_id a FROM tasks WHERE status IN ('done','approved') AND assignee_agent_id IS NOT NULL AND updated_at>=? AND team_id IN (${teamIds.map(() => '?').join(',') || "''"})`).all(since, ...teamIds) as { a: string }[];
    for (const k of finished) done7.set(k.a, (done7.get(k.a) ?? 0) + 1);
    const ins = d.connector?.insightsOf([...memberIds], days) ?? {};
    const usage = [...memberIds].map((id) => {
      const i = ins[id] ?? { shared: false as const, why: 'no_pc' as const }, tasksDone = done7.get(id) ?? 0;
      return i.shared ? { agent_id: id, label: label(id), ...i, tasks_done: tasksDone, est_tokens_per_task: !q.team && i.reported && tasksDone ? Math.round(i.total_tokens / tasksDone) : null }
        : { agent_id: id, label: label(id), shared: false as const, why: i.why, tasks_done: tasksDone };
    }).sort((x, y) => x.label.localeCompare(y.label));
    const on = usage.filter((u): u is Extract<typeof u, { shared: true }> => u.shared);
    const sum = (f: (u: (typeof on)[number]) => number) => on.reduce((n, u) => n + f(u), 0);
    const inputAll = sum((u) => u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), fills = on.filter((u) => u.fill_pct !== null);
    const spend = { agents_shared: on.length, agents_reported: on.filter((u) => u.reported).length, agents_not_shared: usage.length - on.length, input_tokens: sum((u) => u.input_tokens), output_tokens: sum((u) => u.output_tokens),
      cache_read_tokens: sum((u) => u.cache_read_tokens), cache_write_tokens: sum((u) => u.cache_write_tokens), total_tokens: sum((u) => u.total_tokens),
      cache_read_pct: inputAll ? Math.round((sum((u) => u.cache_read_tokens) / inputAll) * 100) : null };
    const context = { fill_pct: fills.length ? Math.round(fills.reduce((n, u) => n + (u.fill_pct ?? 0), 0) / fills.length) : null, compacts: sum((u) => u.compacts ?? 0), resets: sum((u) => u.resets) };
    // Insights: a few plain rules over the numbers above, one line per agent and rule, each naming the agent.
    const R = INSIGHT_RULES, insights: { rule: string; agent_id: string; label: string; text: string }[] = [];
    const perTask = on.filter((u) => u.est_tokens_per_task !== null).map((u) => u.est_tokens_per_task as number).sort((x, y) => x - y);
    const median = perTask.length >= R.per_task_min_agents ? perTask[Math.floor(perTask.length / 2)]! : null;
    for (const u of on) {
      if ((u.compacts_24h ?? 0) >= R.compactions_per_day) insights.push({ rule: 'compactions', agent_id: u.agent_id, label: u.label, text: `${u.label} compacted ${u.compacts_24h} times in a day. Reset it between tasks.` });
      if (u.cache_read_pct !== null && u.cache_read_pct < R.cache_read_min_pct && u.total_tokens >= R.cache_read_min_tokens) insights.push({ rule: 'cache', agent_id: u.agent_id, label: u.label, text: `${u.label} reads only ${u.cache_read_pct}% of its input from cache.` });
      if (median !== null && u.est_tokens_per_task !== null && u.est_tokens_per_task > median * R.per_task_times_team) insights.push({ rule: 'per_task', agent_id: u.agent_id, label: u.label, text: `${u.label} uses about ${Math.round(u.est_tokens_per_task / median)} times the team's middle spend per task (an estimate).` });
    }
    const baseline = (db.prepare("SELECT value FROM system_settings WHERE key='telemetry.baseline'").get() as { value: string } | undefined)?.value;
    return {
      since, days, through, cycles, agents, operator, switches, spend, context, usage, insights, insight_rules: R,
      totals: { calls: inv.length, bookkeeping_calls: inv.filter((i) => BOOKKEEPING.test(i.tool)).length, est_tokens: tokens(inv.reduce((n, i) => n + (i.result_bytes ?? 0), 0)), measured_calls: inv.filter((i) => i.result_bytes !== null).length },
      baseline: baseline ? JSON.parse(baseline) : null,
    };
  });

  /** A baseline measured without the hub, entered once by the operator (for example from the ECHO evaluation). */
  api.put('/api/telemetry/baseline', async (req) => {
    const b = z.object({
      label: z.string().trim().min(1).max(120), calls_per_cycle: z.number().min(0).max(1000), tokens_per_cycle: z.number().min(0).max(1e9),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body ?? {});
    db.prepare("INSERT INTO system_settings(key,value,updated_at) VALUES ('telemetry.baseline',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(JSON.stringify(b), Date.now());
    d.audit.event(actor(req), 'telemetry.baseline', { kind: 'system', id: 'telemetry' }, b);
    return { baseline: b };
  });
}
