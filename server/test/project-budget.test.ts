import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';

it('keeps project budgets isolated and reports forecast and recorded expenses by calendar year', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-budget-'));
  const config = testConfig(dir);
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  try {
    const base = await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    const { cookie, csrf } = await adminLogin(base);
    const actor = { kind: 'operator' as const, id: null };
    const p = app.blueprint.createProject({ key: 'BUD', name: 'Budget test' }, actor);
    const other = app.blueprint.createProject({ key: 'OTHER', name: 'Other project' }, actor);
    const target = Date.UTC(2027, 0, 20, 12);
    app.blueprint.write(p.id, { version: p.version, ops: [{ op: 'upsert', kind: 'milestone', key: 'M1',
      title: 'Prototype', fields: { target_at: target }, status: 'planned' }] }, actor);
    app.blueprint.write(other.id, { version: other.version, ops: [{ op: 'upsert', kind: 'milestone', key: 'M2',
      title: 'Another project’s milestone', fields: { target_at: target }, status: 'planned' }] }, actor);
    const url = `/api/projects/${p.id}/budget`;
    const call = (method: 'GET' | 'PUT', payload?: unknown, path = url) => app.fastify.inject({
      method, url: path, headers: { cookie, 'x-csrf-token': csrf }, payload: payload as object | undefined,
    });
    expect((await app.fastify.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await call('GET')).json()).toMatchObject({ revision: 0, plan: null });
    const publication = { id: randomUUID(), title: 'Paper fees', date: '2027-01-05', category: 'publication', amount: 25_000, status: 'forecast', milestone: 'M1' };
    const plan = {
      currency: 'EUR', starts_on: '2026-03-01', ends_on: '2027-05-01', total: 500_000,
      allocations: [{ year: 2026, amount: 200_000 }, { year: 2027, amount: 285_000 }],
      expenses: [publication, { id: randomUUID(), title: 'Workstation', date: '2026-12-31', category: 'hardware', amount: 150_000, status: 'recorded' }],
    };
    const created = await call('PUT', { revision: 0, plan });
    expect(created.statusCode, created.body).toBe(200);
    expect((await call('GET')).json()).toMatchObject({ milestones: [{ key: 'M1', title: 'Prototype', target_at: target }],
      plan: { expenses: [{ milestone: 'M1' }, {}] } });
    const wrongMilestone = await call('PUT', { revision: 1, plan: { ...plan, expenses: [{ ...publication, milestone: 'M2' }] } });
    expect(wrongMilestone.statusCode, wrongMilestone.body).toBe(400);
    expect(created.json()).toMatchObject({ revision: 1, summary: { unallocated: 15_000, recorded: 150_000, forecast: 25_000,
      years: [{ year: 2026, planned: 200_000, recorded: 150_000, forecast: 0 }, { year: 2027, planned: 285_000, recorded: 0, forecast: 25_000 }] } });
    expect((await call('GET', undefined, `/api/projects/${other.id}/budget`)).json()).toMatchObject({ revision: 0, plan: null });
    expect((await call('PUT', { revision: 0, plan })).statusCode).toBe(409);
    const invalid = await call('PUT', { revision: 1, plan: { ...plan, total: 300_000 } });
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect((await call('PUT', { revision: 1, plan: { ...plan, ends_on: '2026-12-31' } })).statusCode).toBe(400);
    const recorded = await call('PUT', { revision: 1, plan: { ...plan, expenses: [{ ...publication, amount: 24_500, status: 'recorded' }, plan.expenses[1]] } });
    expect(recorded.statusCode, recorded.body).toBe(200);
    expect((await call('GET')).json()).toMatchObject({ revision: 2, summary: { recorded: 174_500, forecast: 0 } });

    const time = { people: 3, hours_per_person_hundredths: 1025, rate: 4250 };
    const staff = { id: randomUUID(), title: 'Research team', date: '2027-01-20', category: 'staff', status: 'forecast', staff_time: time };
    const legacy = { id: randomUUID(), title: 'Legacy fixed staff cost', date: '2027-01-20', category: 'staff', status: 'forecast', amount: 1000 };
    const withStaff = { ...plan, expenses: [...recorded.json().plan.expenses, legacy, { ...staff, amount: 1 }] };
    const labour = await call('PUT', { revision: 2, plan: withStaff });
    expect(labour.statusCode, labour.body).toBe(200);
    expect(labour.json().summary).toMatchObject({ recorded: 174_500, forecast: 131_688, forecast_person_hours: 30.75 });
    expect(labour.json().summary.years[1]).toMatchObject({ forecast: 131_688, forecast_person_hours: 30.75 });
    expect(labour.json().plan.expenses).toContainEqual({ ...staff, amount: 130_688 });
    expect(await call('PUT', { revision: 3, plan: { ...withStaff, expenses: [{ ...staff, category: 'hardware' }] } })).toMatchObject({ statusCode: 400 });
    const actual = { ...staff, status: 'recorded', amount: 125_000 };
    const unplanned = { id: randomUUID(), title: 'Staff charge from finance', date: '2027-03-31', category: 'staff', status: 'recorded', amount: 4200 };
    expect(await call('PUT', { revision: 3, plan: { ...withStaff, expenses: [{ ...staff, status: 'recorded' }] } })).toMatchObject({ statusCode: 400 });
    const final = await call('PUT', { revision: 3, plan: { ...withStaff, expenses: [...recorded.json().plan.expenses, legacy, actual, unplanned] } });
    expect(final.statusCode, final.body).toBe(200);
    const state = (await call('GET')).json();
    expect(state).toMatchObject({ revision: 4, summary: { recorded: 303_700, forecast: 1000, forecast_person_hours: null } });
    expect(state.summary).not.toHaveProperty('recorded_person_hours');
    expect(state.plan.expenses).toContainEqual(actual);
    expect(state.plan.expenses).toContainEqual(unplanned);

    const indicator = { id: randomUUID(), title: 'Testing provision', date: '2027-04-15', category: 'staff', status: 'forecast',
      staff_time: { people: 2, budget: 120_000, rate: 6000 } };
    const expenseList = [...state.plan.expenses, indicator];
    const budgetFirst = await call('PUT', { revision: 4, plan: { ...state.plan, expenses: expenseList } });
    expect(budgetFirst.statusCode, budgetFirst.body).toBe(200);
    expect(budgetFirst.json().summary).toMatchObject({ forecast: 121_000, forecast_person_hours: 20 });
    const revisedRate = { ...indicator, staff_time: { ...indicator.staff_time, rate: 7500 } };
    const revised = await call('PUT', { revision: 5, plan: { ...state.plan, expenses: [...state.plan.expenses, revisedRate] } });
    expect(revised.statusCode, revised.body).toBe(200);
    expect(revised.json().summary).toMatchObject({ forecast: 121_000, forecast_person_hours: 16 });
    expect(revised.json().summary.years[1]).toMatchObject({ forecast_person_hours: 16 });

    const engineer = { id: randomUUID(), name: 'Engineer', rate: 6000 };
    const technician = { id: randomUUID(), name: 'Technician', rate: 3000 };
    const categoryForecast = (staffRate: typeof engineer) => ({
      ...indicator, id: randomUUID(), title: `Testing — ${staffRate.name}`,
      staff_time: { people: 1, budget: 120_000, staff_rate_id: staffRate.id, rate: 1 },
    });
    const engineering = categoryForecast(engineer), technical = categoryForecast(technician);
    const categorized = { ...state.plan, staff_rates: [engineer, technician], expenses: [...state.plan.expenses, engineering, technical] };
    const byCategory = await call('PUT', { revision: 6, plan: categorized });
    expect(byCategory.statusCode, byCategory.body).toBe(200);
    expect(byCategory.json().summary).toMatchObject({ forecast: 241_000, forecast_person_hours: 60 });
    expect(byCategory.json().plan.expenses.find((expense: { id: string }) => expense.id === engineering.id).staff_time)
      .toMatchObject({ staff_rate_name: 'Engineer', rate: 6000 });
    expect(await call('PUT', { revision: 7, plan: { ...categorized, staff_rates: [technician] } })).toMatchObject({ statusCode: 400 });
    const changed = await call('PUT', { revision: 7, plan: { ...categorized, staff_rates: [{ ...engineer, rate: 7500 }, technician] } });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().summary).toMatchObject({ forecast: 241_000, forecast_person_hours: 56 });
    const closed = await call('PUT', { revision: 8, plan: { ...categorized, staff_rates: [technician],
      expenses: [...state.plan.expenses, { ...engineering, status: 'recorded', amount: 110_000 }, technical] } });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().summary).toMatchObject({ recorded: 413_700, forecast: 121_000, forecast_person_hours: 40 });
    expect(closed.json().plan.expenses.find((expense: { id: string }) => expense.id === engineering.id).staff_time)
      .toMatchObject({ staff_rate_name: 'Engineer', rate: 7500 });

    const fee = { ...publication, amount: 100_000, period_start: '2026-11-01' };
    const deposit = { ...publication, id: randomUUID(), date: '2026-12-24', status: 'recorded', amount: 40_000, forecast_id: fee.id };
    const second = { ...deposit, id: randomUUID(), date: '2027-01-03', amount: 15_000 };
    const independent = { ...second, id: randomUUID(), forecast_id: undefined, amount: 7_000 };
    const settlement = { ...plan, expenses: [fee, deposit, second, independent] };
    const partial = await call('PUT', { revision: 9, plan: settlement });
    expect(partial.statusCode, partial.body).toBe(200);
    expect(partial.json()).toMatchObject({ plan: { expenses: [{ amount: 100_000 }, {}, {}, {}] },
      summary: { recorded: 62_000, forecast: 45_000, remaining_by_forecast: { [fee.id]: 45_000 },
        years: [{ recorded: 40_000, forecast: 0 }, { recorded: 22_000, forecast: 45_000 }] } });
    expect((await call('PUT', { revision: 10, plan: { ...settlement, expenses: [deposit] } })).statusCode).toBe(400);
    expect((await call('PUT', { revision: 10, plan: { ...settlement, expenses: [{ ...fee, period_start: '2027-02-01' }] } })).statusCode).toBe(400);
    const settled = await call('PUT', { revision: 10, plan: { ...settlement, expenses: [{ ...fee, forecast_closed: true }, deposit, second, independent] } });
    expect(settled.statusCode, settled.body).toBe(200);
    expect((await call('GET')).json().summary).toMatchObject({ recorded: 62_000, forecast: 0, remaining_by_forecast: { [fee.id]: 0 } });
  } finally { await app.close(); }
});
