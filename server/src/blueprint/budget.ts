import { z } from 'zod';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { KeyError } from '../keys/keys.js';

const money = z.number().int().min(0).max(100_000_000_000);
const yearOf = (date: string) => Number(date.slice(0, 4));
const staffAssumptions = z.strictObject({
  people: z.number().int().min(1).max(10_000),
  rate: money.positive(),
});
const staffRate = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(100),
  rate: money.positive(),
});
const staffTime = z.union([
  staffAssumptions.extend({
    budget: money.positive(),
    staff_rate_id: z.uuid(),
    staff_rate_name: staffRate.shape.name.optional(),
    rate: money.positive().optional(),
  }),
  staffAssumptions.extend({ budget: money.positive() }),
  staffAssumptions.extend({ hours_per_person_hundredths: z.number().int().min(1).max(10_000_000) }),
]);
const expenseInput = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(150),
  assumption: z.string().trim().min(1).max(500).optional(),
  category: z.enum(['staff', 'publication', 'presentation', 'hardware', 'other']),
  milestone: z.string().regex(/^M\d+$/).max(24).optional(),
  date: z.iso.date(),
  period_start: z.iso.date().optional(),
  phase_id: z.string().regex(/^[1-9]\d{0,8}$/).optional(),
  amount: money.positive().optional(),
  status: z.enum(['forecast', 'recorded']),
  forecast_id: z.uuid().optional(),
  forecast_closed: z.boolean().optional(),
  staff_time: staffTime.optional(),
}).superRefine((expense, ctx) => {
  if (expense.staff_time && expense.category !== 'staff') {
    ctx.addIssue({ code: 'custom', path: ['staff_time'], message: 'Person-hours are only available for staff time.' });
  }
  if ((!expense.staff_time || expense.status === 'recorded') && expense.amount === undefined) {
    ctx.addIssue({ code: 'custom', path: ['amount'], message: expense.status === 'recorded'
      ? 'Enter the amount spent from the financial system.' : 'Enter the expense amount.' });
  }
});
const budgetPlan = z.strictObject({
  currency: z.enum(['EUR', 'GBP', 'USD']),
  starts_on: z.iso.date(),
  ends_on: z.iso.date(),
  total: money,
  staff_rates: z.array(staffRate).max(100).optional(),
  allocations: z.array(z.strictObject({ year: z.number().int(), amount: money })).max(100),
  expenses: z.array(expenseInput).max(1000),
});

export const budgetUpdate = z.strictObject({ revision: z.number().int().nonnegative(), plan: budgetPlan });
type PlanInput = z.infer<typeof budgetPlan>;
type Expense = Omit<PlanInput['expenses'][number], 'staff_time'> & { amount: number; staff_time?: z.infer<typeof staffTime> & { rate: number } };
type Plan = Omit<PlanInput, 'expenses'> & { expenses: Expense[] };

export function budgetManager(db: Db, project: string) {
  const row = db.prepare('SELECT user_id FROM project_budget_managers WHERE project_id=?').get(project) as
    { user_id: string } | undefined;
  return row?.user_id ?? null;
}

export function assignBudgetManager(db: Db, project: string, user: string | null) {
  if (user === null) db.prepare('DELETE FROM project_budget_managers WHERE project_id=?').run(project);
  else db.prepare(`INSERT INTO project_budget_managers (project_id,user_id) VALUES (?,?)
    ON CONFLICT(project_id) DO UPDATE SET user_id=excluded.user_id`).run(project, user);
}

function summarize(plan: Plan) {
  const first = yearOf(plan.starts_on), last = yearOf(plan.ends_on);
  const years = Array.from({ length: last - first + 1 }, (_, index) => {
    const year = first + index;
    return { year, planned: plan.allocations.find((a) => a.year === year)?.amount ?? null, recorded: 0, forecast: 0,
      forecast_person_hours: null as number | null };
  });
  const charged = new Map<string, number>();
  for (const expense of plan.expenses) {
    if (expense.status === 'recorded' && expense.forecast_id) {
      charged.set(expense.forecast_id, (charged.get(expense.forecast_id) ?? 0) + expense.amount);
    }
  }
  const remaining_by_forecast: Record<string, number> = {};
  let recorded = 0, forecast = 0;
  for (const expense of plan.expenses) {
    const year = years[yearOf(expense.date) - first]!;
    const remaining = expense.status === 'forecast'
      ? remaining_by_forecast[expense.id] = expense.forecast_closed ? 0 : Math.max(0, expense.amount - (charged.get(expense.id) ?? 0))
      : expense.amount;
    year[expense.status] += remaining;
    if (expense.status === 'recorded') recorded += expense.amount;
    else forecast += remaining;
    if (expense.status === 'forecast' && expense.staff_time) {
      const time = expense.staff_time;
      const hours = 'budget' in time ? time.budget / time.rate : time.people * time.hours_per_person_hundredths / 100;
      year.forecast_person_hours = (year.forecast_person_hours ?? 0) + hours * (remaining / expense.amount);
    }
  }
  const hoursByYear = years.flatMap((year) => year.forecast_person_hours === null ? [] : [year.forecast_person_hours]);
  const unallocated = plan.total - plan.allocations.reduce((sum, a) => sum + a.amount, 0);
  return { years, recorded, forecast, unallocated, remaining_by_forecast,
    forecast_person_hours: hoursByYear.length ? hoursByYear.reduce((sum, hours) => sum + hours, 0) : null };
}

export function readBudget(db: Db, project: string) {
  const row = db.prepare('SELECT revision,plan FROM project_budgets WHERE project_id=?').get(project) as
    { revision: number; plan: string } | undefined;
  if (!row) return { revision: 0, plan: null, summary: null };
  const plan = JSON.parse(row.plan) as Plan;
  return { revision: row.revision, plan, summary: summarize(plan) };
}

export function budgetMilestones(db: Db, project: string) {
  return db.prepare(`SELECT key,title,status,json_extract(fields,'$.target_at') AS target_at
    FROM bp_items WHERE project_id=? AND kind='milestone' AND deleted_at IS NULL AND archived=0
    ORDER BY target_at IS NULL,target_at,key`).all(project) as
    { key: string; title: string; status: string | null; target_at: number | null }[];
}

type PhaseWindow = { id: string; title: string; starts_on: string; ends_on: string };
export function assertBudgetPhaseWindow(expense: { date: string; period_start?: string; phase_id?: string }, phases: readonly PhaseWindow[]) {
  if (!expense.phase_id) return;
  const phase = phases.find(p => p.id === expense.phase_id);
  if (!phase) throw new KeyError('invalid_argument', 'Choose an Ekhinox phase in the approved budget scope.');
  if ((expense.period_start ?? expense.date) < phase.starts_on || expense.date > phase.ends_on) {
    throw new KeyError('invalid_argument', 'Forecast dates must fall within ' + phase.title + ' (' + phase.starts_on + ' to ' + phase.ends_on + ').');
  }
}

export function saveBudget(db: Db, project: string, { revision, plan: input }: z.infer<typeof budgetUpdate>, phases: readonly PhaseWindow[] = []) {
  const first = yearOf(input.starts_on), last = yearOf(input.ends_on);
  const invalid = (message: string): never => { throw new KeyError('invalid_argument', message); };
  if (input.starts_on > input.ends_on || last - first >= 100) invalid('Choose a project period shorter than 100 reporting years.');
  if (input.allocations.some((a) => a.year < first || a.year > last)
      || new Set(input.allocations.map((a) => a.year)).size !== input.allocations.length) {
    invalid('Allocate each reporting year within the project once.');
  }
  if (input.expenses.some((e) => e.date < input.starts_on || e.date > input.ends_on)) invalid('Expense dates must fall within the project period.');
  if (new Set(input.expenses.map((e) => e.id)).size !== input.expenses.length) invalid('Each expense must have a unique ID.');
  const forecasts = new Map(input.expenses.filter((e) => e.status === 'forecast').map((e) => [e.id, e]));
  for (const expense of input.expenses) {
    if (expense.period_start && (expense.period_start < input.starts_on || expense.period_start > expense.date)) {
      invalid('Choose an activity start within the project and on or before its expense date.');
    }
    if (expense.forecast_id && (expense.status !== 'recorded' || forecasts.get(expense.forecast_id)?.category !== expense.category)) {
      invalid('Link each recorded cost to a forecast in the same category, or clear the forecast link.');
    }
    if (expense.forecast_closed !== undefined && expense.status !== 'forecast') invalid('Only forecasts can be closed.');
  }
  const rates = input.staff_rates ?? [];
  const byRate = new Map(rates.map((rate) => [rate.id, rate]));
  if (byRate.size !== rates.length || new Set(rates.map((rate) => rate.name.toLowerCase())).size !== rates.length) {
    invalid('Each staff category needs a unique name and ID.');
  }
  return tx(db, () => {
    const before = readBudget(db, project);
    if (before.revision !== revision) throw new KeyError('conflict', 'The budget changed. Reload the page before saving.');
    if (before.plan && (before.plan.expenses.length || before.plan.staff_rates?.length) && before.plan.currency !== input.currency) {
      invalid('The currency cannot change while the budget has expenses or staff rates.');
    }
    const previousExpenses = new Map(before.plan?.expenses.map((expense) => [expense.id, expense]));
    const milestones = new Set(budgetMilestones(db, project).filter((entry) => entry.status !== 'dropped').map((entry) => entry.key));
    const plan: Plan = { ...input, expenses: input.expenses.map((expense): Expense => {
      if (expense.milestone && !milestones.has(expense.milestone) && previousExpenses.get(expense.id)?.milestone !== expense.milestone) {
        return invalid('Choose an active Blueprint milestone in this project.');
      }
      const previous = previousExpenses.get(expense.id);
      if (expense.status === 'forecast' && (previous?.status !== expense.status || previous.phase_id !== expense.phase_id
        || previous.date !== expense.date || previous.period_start !== expense.period_start)) {
        assertBudgetPhaseWindow(expense, phases);
      }
      const { staff_time: time, ...data } = expense;
      let staff_time: Expense['staff_time'];
      if (time && 'staff_rate_id' in time) {
        const previous = previousExpenses.get(expense.id)?.staff_time;
        if (expense.status === 'recorded' && previous && 'staff_rate_id' in previous && previous.staff_rate_id === time.staff_rate_id) {
          staff_time = previous;
        } else {
          const current = byRate.get(time.staff_rate_id) ?? invalid('Choose a staff category that exists. Reassign its forecasts before removing a category.');
          staff_time = { ...time, rate: current.rate, staff_rate_name: current.name };
        }
      } else staff_time = time;
      let amount = expense.amount;
      if (staff_time && expense.status === 'forecast') {
        // Older hour-driven forecasts round each expense to the nearest cent, half up.
        amount = 'budget' in staff_time ? staff_time.budget
          : Number((BigInt(staff_time.people) * BigInt(staff_time.hours_per_person_hundredths) * BigInt(staff_time.rate) + 50n) / 100n);
      }
      if (amount === undefined || !money.positive().safeParse(amount).success) {
        return invalid('Each expense must have a cost between one cent and the entry limit.');
      }
      return { ...data, amount, ...(staff_time ? { staff_time } : {}) };
    }) };
    const summary = summarize(plan);
    if (summary.unallocated < 0) invalid('The planned amounts by year exceed the project budget.');
    db.prepare(`INSERT INTO project_budgets (project_id,revision,plan) VALUES (?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision,plan=excluded.plan`).run(project, revision + 1, JSON.stringify(plan));
    return { revision: revision + 1, plan, summary };
  });
}
