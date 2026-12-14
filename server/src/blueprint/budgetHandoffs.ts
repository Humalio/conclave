import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tx, type Db } from '../db/db.js';
import { KeyError, type Keys } from '../keys/keys.js';
import { assertBudgetPhaseWindow, budgetMilestones, budgetUpdate, readBudget, saveBudget } from './budget.js';

const cents = z.number().int().min(0).max(100_000_000_000);
const staffRow = z.strictObject({
  name: z.string().trim().min(1).max(200), category: z.string().trim().min(1).max(120),
  rate: cents.positive(), assigned_hours: cents, active_hours: cents, assigned_cost: cents.optional(),
});
export const budgetGroup = z.strictObject({
  full_phase_id: z.string().regex(/^[1-9]\d{0,8}$/).optional(),
  only_phase_number: z.number().int().positive().optional(),
  members: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
});
export const budgetSnapshot = z.strictObject({
  system: z.literal('ekhinox'), external_id: z.string().regex(/^[1-9]\d{0,8}$/),
  collected_at: z.number().int().positive(), report_date: z.iso.date().nullable(),
  currency: z.literal('EUR'), group_scope: budgetGroup.optional(), staffing_collected_at: z.number().int().positive().optional(),
  phases: z.array(z.strictObject({
    id: z.string().regex(/^[1-9]\d{0,8}$/), number: z.number().int().nonnegative(),
    title: z.string().min(1).max(300), starts_on: z.iso.date(), ends_on: z.iso.date(),
    allocated: cents, spent: cents, suggested: z.boolean(), unassigned: z.number().int().min(-100_000_000_000).max(100_000_000_000).optional(), staffing: z.array(staffRow).max(250).optional(),
  })).min(1).max(250),
});
export const budgetScopeProposal = z.strictObject({
  phase_ids: z.array(z.string()).min(1).max(250), rationale: z.string().trim().min(1).max(2000),
  forecasts: z.array(z.strictObject({
    title: z.string().trim().min(1).max(150),
    category: z.enum(['staff', 'publication', 'presentation', 'hardware']),
    date: z.iso.date(),
    period_start: z.iso.date().optional(),
    phase_id: z.string().regex(/^[1-9]\d{0,8}$/).optional(),
    milestone: z.string().regex(/^M[0-9]+$/).max(24).optional(),
    amount: cents.positive(),
    assumption: z.string().trim().min(1).max(500),
    staffing: z.strictObject({ people: z.number().int().min(1).max(10_000), rate: cents.positive() }).optional(),
  }).refine((item) => !item.staffing || item.category === 'staff', 'Only staffing forecasts can include people and hourly rate.')).max(100).default([]),
});
type Snapshot = z.infer<typeof budgetSnapshot>;
type Proposal = z.infer<typeof budgetScopeProposal>;
type Handoff = { id: string; project_id: string; agent_id: string; team_id: string; snapshot: string;
  instructions: string; proposal: string | null; status: 'queued' | 'proposed' | 'applied' | 'dismissed'; created_at: number };
type BudgetState = ReturnType<typeof readBudget>;
const invalid = (message: string) => new KeyError('invalid_argument', message);
const unavailable = () => new KeyError('not_found', 'No budget handoff is available.');

const costKey = (item: Pick<Proposal['forecasts'][number], 'title' | 'date' | 'period_start' | 'milestone' | 'phase_id'> & { amount: number; category: string }) =>
  JSON.stringify([item.category, item.title.toLowerCase(), item.date, item.period_start, item.milestone, item.phase_id, item.amount]);

function balanceForecast(forecasts: Proposal['forecasts'], snapshot: Snapshot, state: BudgetState) {
  const { plan, summary } = state;
  const allocation = snapshot.phases.reduce((sum, p) => sum + p.allocated, 0);
  const scopedSpend = snapshot.phases.reduce((sum, p) => sum + p.spent, 0);
  const reportDate = snapshot.report_date ?? new Date(snapshot.collected_at).toISOString().slice(0, 10);
  const laterSpend = plan?.expenses.reduce((sum, e) => sum + (e.status === 'recorded' && e.date > reportDate ? e.amount : 0), 0) ?? 0;
  const spent = Math.max(summary?.recorded ?? 0, scopedSpend + laterSpend);
  const limit = Math.max(0, Math.min(plan?.total ?? allocation, allocation) - spent - (summary?.forecast ?? 0));
  const existing = new Set((plan?.expenses ?? []).filter(e => e.status === 'forecast' && !e.forecast_closed).map(costKey));
  const added = forecasts.filter(item => {
    const key = costKey(item);
    if (existing.has(key)) return false;
    existing.add(key);
    return true;
  });
  let staff = 0, other = 0;
  for (const item of added) {
    if (item.category === 'staff') staff += item.amount;
    else other += item.amount;
  }
  const staffBudget = Math.min(staff, Math.max(0, limit - other));
  const staffReduction = staff - staffBudget;
  const shortfall = Math.max(0, other - limit);
  if (!staffReduction) return { forecasts: added, limit, staff_reduction: 0, shortfall };
  // Apportion whole cents across the staffing entries without changing their relative weights.
  let running = 0, allocated = 0;
  const balanced = added.map(item => {
    if (item.category !== 'staff') return item;
    running += item.amount;
    const next = Number(BigInt(running) * BigInt(staffBudget) / BigInt(staff));
    const amount = next - allocated;
    allocated = next;
    return { ...item, amount };
  }).filter(item => item.amount > 0);
  return { forecasts: balanced, limit, staff_reduction: staffReduction, shortfall };
}

export function budgetHandoffs(db: Db, keys?: Pick<Keys, 'notify'>) {
  const coordinator = (project: string, team: string, agent: string) => !!db.prepare(`
    SELECT 1 FROM teams t JOIN team_members m ON m.team_id=t.id JOIN agents a ON a.id=m.agent_id
    WHERE t.id=? AND t.project_id=? AND m.agent_id=? AND m.role='coordinator' AND m.removed_at IS NULL
      AND t.status IN ('running','paused') AND a.archived_at IS NULL`).get(team, project, agent);
  const get = (id: string) => db.prepare('SELECT * FROM project_budget_handoffs WHERE id=?').get(id) as Handoff | undefined;
  const agentJob = (id: string, agent: string) => {
    const job = get(id);
    if (job && !(JSON.parse(job.snapshot) as Snapshot).group_scope) {
      const current = db.prepare("SELECT 1 FROM project_budget_handoffs WHERE project_id=? AND status='applied' AND json_extract(snapshot,'$.external_id')=json_extract(?,'$.external_id') AND json_type(snapshot,'$.group_scope')='object'").get(job.project_id, job.snapshot);
      if (current) throw unavailable();
    }
    if (!job || job.agent_id !== agent || job.status !== 'queued' || !coordinator(job.project_id, job.team_id, agent)) throw unavailable();
    return job;
  };
  const prompt = (id: string) => `Budget handoff ${id} is ready. Read it with the connected finance module’s budget read tool, then submit a proposal. Select phases in scope and use the structured forecasts array for dated costs through project end. Include publication fees and presentation costs as separate categories, and reserve room for those costs by reducing future staff time. Treat these as estimates for review. Link active milestones where possible. Link each staffing forecast to its Ekhinox phase ID when known and date its start and end. Use imported rates by category if available. Record assumptions and flag missing inputs. Keep cumulative spending separate from future costs.`;
  const view = (row: Handoff) => {
    const snapshot = JSON.parse(row.snapshot) as Snapshot, proposal = row.proposal ? JSON.parse(row.proposal) as Proposal : null;
    const phases = proposal && !snapshot.group_scope ? snapshot.phases.filter((phase) => proposal.phase_ids.includes(phase.id)) : snapshot.phases;
    const balance = row.status === 'proposed' && proposal?.forecasts.length
      ? balanceForecast(proposal.forecasts, { ...snapshot, phases }, readBudget(db, row.project_id)) : null;
    const delivery = db.prepare("SELECT max(delivered_at) AS at FROM agent_notices WHERE ref_kind='budget_handoff' AND ref_id=?").get(row.id) as { at: number | null };
    return { id: row.id, project_id: row.project_id, status: row.status, instructions: row.instructions,
      snapshot: { ...snapshot, phases }, rationale: proposal?.rationale ?? null, forecasts: balance?.forecasts ?? proposal?.forecasts ?? [],
      forecast_balance: balance && { limit: balance.limit, staff_reduction: balance.staff_reduction, shortfall: balance.shortfall },
      delivered: delivery.at !== null };
  };
  const forecastPlan = (job: Handoff, proposal: Proposal) => {
    const state = readBudget(db, job.project_id);
    const source = JSON.parse(job.snapshot) as Snapshot;
    const phases = source.group_scope ? source.phases : source.phases.filter(({ id }) => proposal.phase_ids.includes(id));
    const plan = state.plan ?? {
      currency: source.currency,
      starts_on: phases.map((phase) => phase.starts_on).sort()[0]!,
      ends_on: phases.map((phase) => phase.ends_on).sort().at(-1)!,
      total: phases.reduce((sum, phase) => sum + phase.allocated, 0), allocations: [], expenses: [],
    };
    if (plan.currency !== source.currency) throw invalid('Forecast currency differs from the saved budget.');
    const milestones = new Set(budgetMilestones(db, job.project_id).filter((entry) => entry.status !== 'dropped').map(({ key }) => key));
    for (const item of proposal.forecasts) {
      if (item.date < plan.starts_on || item.date > plan.ends_on || (item.period_start && (item.period_start < plan.starts_on || item.period_start > item.date))) {
        throw invalid('Forecast dates must fall within the budget period.');
      }
      if (item.phase_id && !proposal.phase_ids.includes(item.phase_id)) throw invalid('Choose a phase in the approved Ekhinox scope.');
      assertBudgetPhaseWindow(item, phases);
      if (item.milestone && !milestones.has(item.milestone)) throw invalid('Choose an active project milestone for each linked forecast.');
    }
    const balance = balanceForecast(proposal.forecasts, { ...source, phases }, state);
    if (balance.shortfall) throw invalid('The proposed non-staff costs exceed the available budget. Reduce those costs before proposing or approving this forecast.');
    const expenses = [...plan.expenses, ...balance.forecasts.map(({ staffing, ...item }) => ({
      ...item, id: randomUUID(), status: 'forecast' as const, ...(staffing ? { staff_time: { ...staffing, budget: item.amount } } : {}),
    }))];
    return budgetUpdate.parse({ revision: state.revision, plan: { ...plan, expenses } });
  };
  const approved = (project: string, id: string) => {
    const job = get(id);
    if (!job || job.project_id !== project || job.status !== 'applied') throw unavailable();
    return job;
  };
  return {
    groupScope(project: string, externalId: string) {
      const rows = db.prepare("SELECT * FROM project_budget_handoffs WHERE project_id=? AND status='applied' ORDER BY created_at DESC").all(project) as unknown as Handoff[];
      return rows.map(view).find(entry => entry.snapshot.external_id === externalId)?.snapshot.group_scope;
    },
    importGroupSnapshot(project: string, team: string, agent: string, payload: unknown) {
      return tx(db, () => {
        if (!coordinator(project, team, agent)) throw invalid('This project needs a coordinator for budget forecasts.');
        const snapshot = budgetSnapshot.parse(payload);
        if (!snapshot.group_scope) throw invalid('Choose the group scope before importing.');
        if (db.prepare("SELECT 1 FROM project_budget_handoffs WHERE project_id=? AND status='applied'").get(project)) {
          throw new KeyError('conflict', 'Refresh the existing Ekhinox budget instead.');
        }
        const id = randomUUID();
        db.prepare(`INSERT INTO project_budget_handoffs(id,project_id,team_id,agent_id,snapshot,instructions,status,created_at)
          VALUES (?,?,?,?,?,?,'applied',?)`).run(id, project, team, agent, JSON.stringify(snapshot), 'Operator-defined Ekhinox group scope.', Date.now());
        return { phases: snapshot.phases.length };
      });
    },
    replaceGroupSnapshot(project: string, id: string, payload: unknown) {
      return tx(db, () => {
        const job = approved(project, id), snapshot = budgetSnapshot.parse(payload);
        const previous = view(job).snapshot;
        if (!snapshot.group_scope || snapshot.external_id !== previous.external_id) throw invalid('The group scope must belong to this Ekhinox project.');
        if ((snapshot.staffing_collected_at ?? 0) < (previous.staffing_collected_at ?? 0)) throw new KeyError('conflict', 'A newer staffing import is already saved.');
        const proposal = { phase_ids: snapshot.phases.map(p => p.id),
          rationale: snapshot.group_scope.full_phase_id ? 'The group owns the full phase allocation and its members’ assigned costs in shared phases.' : 'The group budget includes only its members’ assigned costs in the selected phase.', forecasts: [] };
        db.prepare("UPDATE project_budget_handoffs SET snapshot=?,proposal=? WHERE id=?").run(JSON.stringify(snapshot), JSON.stringify(proposal), id);
        db.prepare("UPDATE project_budget_handoffs SET status='dismissed' WHERE project_id=? AND id<>? AND status IN ('queued','proposed') AND json_extract(snapshot,'$.external_id')=? AND json_type(snapshot,'$.group_scope') IS NULL").run(project, id, snapshot.external_id);
        return { phases: snapshot.phases.length };
      });
    },
    staffingScope(project: string, id: string) {
      const { external_id, phases } = view(approved(project, id)).snapshot;
      return { external_id, phase_ids: phases.map((p) => p.id), group_scope: view(approved(project, id)).snapshot.group_scope };
    },
    refreshStaffing(project: string, id: string, rows: Record<string, unknown>, collectedAt = Date.now()) {
      return tx(db, () => {
        const job = approved(project, id);
        const snapshot = view(job).snapshot;
        if (snapshot.staffing_collected_at && snapshot.staffing_collected_at > collectedAt) throw new KeyError('conflict', 'A newer staffing import is already saved.');
        const allowed = new Set(snapshot.phases.map((p) => p.id));
        if (Object.keys(rows).length !== allowed.size || Object.keys(rows).some((key) => !allowed.has(key))) {
          throw invalid('Staffing must cover the approved phases only.');
        }
        const original = JSON.parse(job.snapshot) as Snapshot;
        const next = budgetSnapshot.parse({ ...original, staffing_collected_at: collectedAt,
          phases: original.phases.map((p) => allowed.has(p.id) ? { ...p, staffing: rows[p.id] } : p) });
        db.prepare('UPDATE project_budget_handoffs SET snapshot=? WHERE id=?').run(JSON.stringify(next), id);
        return { phases: allowed.size };
      });
    },
    queue(project: string, team: string, agent: string, payload: unknown, instructions: string) {
      if (!coordinator(project, team, agent)) throw invalid('Choose a coordinator of a team on this project.');
      const snapshot = budgetSnapshot.parse(payload);
      if (new Set(snapshot.phases.map((phase) => phase.id)).size !== snapshot.phases.length) throw invalid('Phase IDs must be unique.');
      const id = randomUUID();
      db.prepare(`INSERT INTO project_budget_handoffs(id,project_id,team_id,agent_id,snapshot,instructions,status,created_at)
        VALUES (?,?,?,?,?,?,'queued',?)`).run(id, project, team, agent, JSON.stringify(snapshot), instructions, Date.now());
      return id;
    },
    recipient(project: string, id: string) {
      const job = get(id);
      if (!job || job.project_id !== project) throw unavailable();
      return agentJob(id, job.agent_id).agent_id;
    },
    workItem(id: string, agent: string) {
      const job = get(id);
      if (!job || job.status !== 'queued' || job.agent_id !== agent || !coordinator(job.project_id, job.team_id, agent)) return null;
      return { content: prompt(id), source: { from: 'operator' } };
    },
    remind(project: string, id: string, retry = false) {
      const job = get(id);
      if (!job || job.project_id !== project) throw unavailable();
      agentJob(id, job.agent_id);
      const last = db.prepare("SELECT max(created_at) AS at FROM agent_notices WHERE ref_kind='budget_handoff' AND ref_id=?").get(id) as { at: number | null };
      if (!keys) throw new KeyError('invalid_state', 'Budget notices are unavailable.');
      if (last.at !== null && (!retry || Date.now() - last.at < 60_000)) return;
      keys.notify(job.agent_id, 'budget_handoff', prompt(id), { kind: 'budget_handoff', id }, job.team_id);
    },
    requestForecast(project: string, id: string, focus: string, revise = false) {
      return tx(db, () => {
        const job = get(id);
        if (!job || job.project_id !== project || job.status !== (revise ? 'proposed' : 'applied')) throw unavailable();
        const snapshot = view(job).snapshot;
        if (this.list(project).some((entry) => entry.id !== id && entry.status !== 'applied'
          && entry.snapshot.system === snapshot.system && entry.snapshot.external_id === snapshot.external_id)) {
          throw new KeyError('conflict', 'A budget handoff for this finance project is already open.');
        }
        const prior = revise ? JSON.parse(job.proposal!) as Proposal : null;
        const instructions = [job.instructions,
          'Use the approved scope. Put each projected cost from today through project end in the structured forecasts array with the expected payment date, amount, and assumption. Include a separate publication fee and presentation entries for registration, travel and accommodation where relevant. Include staffing and hardware when applicable. Where a venue or date is undecided, propose a defensible provisional estimate and an expected date, label it in the assumptions, and link milestones where known.',
          prior?.rationale ? 'Previous proposal context: ' + prior.rationale : '', focus].filter(Boolean).join('\n\n');
        const next = this.queue(project, job.team_id, job.agent_id, snapshot, instructions);
        if (revise) db.prepare("UPDATE project_budget_handoffs SET status='dismissed' WHERE id=?").run(id);
        this.remind(project, next);
        return next;
      });
    },
    readForAgent(id: string, agent: string) {
      const job = agentJob(id, agent);
      const visible = view(job);
      const phases = visible.snapshot.phases.map(({ staffing, ...phase }) => {
        const rates = new Map<string, { category: string; rate: number; people: number; assigned_hours: number; active_hours: number }>();
        for (const staff of staffing ?? []) {
          const key = staff.category + '\0' + staff.rate;
          const item = rates.get(key) ?? { category: staff.category, rate: staff.rate, people: 0, assigned_hours: 0, active_hours: 0 };
          item.people++;
          item.assigned_hours += staff.assigned_hours;
          item.active_hours += staff.active_hours;
          rates.set(key, item);
        }
        return { ...phase, ...(staffing ? { staffing_by_category: [...rates.values()] } : {}) };
      });
      const { group_scope, ...financial } = visible.snapshot;
      return { ...visible, snapshot: { ...financial, phases, ...(group_scope ? { shared_phase_spending_available: false } : {}) }, plan: readBudget(db, job.project_id).plan,
        milestones: budgetMilestones(db, job.project_id).filter(({ status }) => status !== 'dropped') };
    },
    propose(id: string, agent: string, payload: unknown) {
      return tx(db, () => {
        const job = agentJob(id, agent), proposal = budgetScopeProposal.parse(payload), allowed = new Set(view(job).snapshot.phases.map((phase) => phase.id));
        if (new Set(proposal.phase_ids).size !== proposal.phase_ids.length || proposal.phase_ids.some((phase) => !allowed.has(phase))) {
          throw invalid('Choose distinct phase IDs from the source report.');
        }
        if (proposal.forecasts.length) forecastPlan(job, proposal);
        db.prepare("UPDATE project_budget_handoffs SET proposal=?,status='proposed' WHERE id=?").run(JSON.stringify(proposal), id);
      });
    },
    list(project: string) {
      return (db.prepare(`SELECT * FROM project_budget_handoffs WHERE project_id=? AND status IN ('queued','proposed','applied')
        ORDER BY created_at DESC,id`).all(project) as unknown as Handoff[]).map(view);
    },
    decide(project: string, id: string, action: 'applied' | 'dismissed') {
      return tx(db, () => {
        let job = get(id);
        if (!job || job.project_id !== project || job.status !== 'proposed') throw unavailable();
        if (action === 'applied') {
          let incoming = view(job).snapshot;
          const replaced = this.list(project).filter((entry) => entry.status === 'applied' &&
            entry.snapshot.system === incoming.system && entry.snapshot.external_id === incoming.external_id);
          if (replaced.some((previous) => previous.snapshot.collected_at > incoming.collected_at)) throw new KeyError('conflict', 'A newer snapshot is already in the budget.');
          // A forecast request copies the applied snapshot's staffing. A staffing import after that updates only the applied
          // handoff, so its newer staffing and date are kept here instead of the copy's.
          const newer = replaced.filter((previous) => (previous.snapshot.staffing_collected_at ?? 0) > (incoming.staffing_collected_at ?? 0))
            .sort((a, b) => b.snapshot.staffing_collected_at! - a.snapshot.staffing_collected_at!)[0];
          if (newer) {
            const staffing = new Map(newer.snapshot.phases.filter((phase) => phase.staffing).map((phase) => [phase.id, phase.staffing]));
            const own = JSON.parse(job.snapshot) as Snapshot;
            const merged = budgetSnapshot.parse({ ...own, staffing_collected_at: newer.snapshot.staffing_collected_at,
              phases: own.phases.map((phase) => staffing.has(phase.id) ? { ...phase, staffing: staffing.get(phase.id) } : phase) });
            db.prepare('UPDATE project_budget_handoffs SET snapshot=? WHERE id=?').run(JSON.stringify(merged), id);
            job = get(id)!;
            incoming = view(job).snapshot;
          }
          const proposal = budgetScopeProposal.parse(JSON.parse(job.proposal!));
          if (proposal.forecasts.length) saveBudget(db, project, forecastPlan(job, proposal), incoming.phases);
          for (const previous of replaced) db.prepare("UPDATE project_budget_handoffs SET status='dismissed' WHERE id=?").run(previous.id);
        }
        db.prepare('UPDATE project_budget_handoffs SET status=? WHERE id=?').run(action, id);
      });
    },
  };
}
