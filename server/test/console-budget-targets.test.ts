import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = readFileSync('public/app.js', 'utf8');
const start = source.indexOf('const budgetDayDistance = ');
const end = source.indexOf('function budgetStaffLoad(', start);
const calculate = new Function(source.slice(start, end) + '\nreturn budgetPersonTargets;') as () => (
  phases: Array<{ title: string; allocated: number; starts_on: string; ends_on: string; staffing: Array<{ name: string; assigned_hours: number; active_hours: number }> }>,
  months: Array<{ from: string; through: string }>, today: string, horizon: string,
) => Array<[string, { assigned: number; hours: number[]; assignments: Array<{ title: string; assigned: number; allocated: number }> }]>;

it('uses full-phase assigned hours even when active hours are zero, and excludes elapsed days from the target', () => {
  const targets = calculate()([
    { title: 'Mapping', allocated: 2500000, starts_on: '2026-12-01', ends_on: '2027-01-08', staffing: [{ name: 'Researcher A', assigned_hours: 18900, active_hours: 0 }] },
    { title: 'Review', allocated: 50000, starts_on: '2026-12-14', ends_on: '2026-12-18', staffing: [{ name: 'Researcher A', assigned_hours: 500, active_hours: 20 }] },
  ], [{ from: '2026-12-11', through: '2026-12-31' }, { from: '2027-01-01', through: '2027-01-31' }], '2026-12-11', '2027-01-08');
  expect(targets).toEqual([['Researcher A', {
    assigned: 194,
    hours: [189 * (15 / 29) + 5, 189 * (6 / 29)],
    assignments: [{ title: 'Mapping', assigned: 189, allocated: 2500000 }, { title: 'Review', assigned: 5, allocated: 50000 }],
  }]]);
});

it('estimates period effort from both approved and proposed staffing rates', () => {
  const load = new Function(source.slice(start, source.indexOf('const budgetDateField', end))
    + '\nreturn budgetStaffLoad;')() as (
    items: Array<{ category: string; date: string; period_start?: string; amount: number; staff_time?: { rate: number }; staffing?: { rate: number } }>,
    from: string, through: string, today: string, amountOf: (item: { amount: number }) => number,
  ) => { hours: number; unpriced: number; count: number };
  expect(load([
    { category: 'staff', date: '2027-01-02', period_start: '2026-12-30', amount: 40_000, staff_time: { rate: 10_000 } },
    { category: 'staff', date: '2027-01-02', period_start: '2027-01-01', amount: 30_000, staffing: { rate: 5_000 } },
    { category: 'staff', date: '2027-01-02', amount: 12_000 },
    { category: 'publication', date: '2027-01-02', amount: 10_000 },
    { category: 'staff', date: '2027-02-01', amount: 10_000, staffing: { rate: 5_000 } },
  ], '2027-01-01', '2027-01-31', '2026-12-30', item => item.amount)).toEqual({ hours: 8, unpriced: 12_000, count: 2 });
});
