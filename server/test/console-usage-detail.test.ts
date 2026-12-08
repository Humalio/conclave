/**
 * The Usage page is an overview with at most 5 rows per list and "All N …" links; Agents and Tasks have their own screens
 * (public/app.js, docs/dashboard-ux.md "Usage: an overview and two detail screens").
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

describe('Usage overview and detail screens', () => {
  it('keeps the overview to the Spend list and one row of buttons to the Tasks and Agents screens', () => {
    expect(js).toContain('const USAGE_TOP = 5;');
    expect(js).toContain('.slice(0, USAGE_TOP)');
    expect(js).toContain("usageAll('agents', nAgents, 'agent')");
    expect(js).toContain('data-usage="tasks">Tasks measured · ${C.length} →'); expect(js).toContain('data-usage="agents">Agents · ${nAgents} →');
    expect(js).not.toContain("overline('Tasks measured'"); expect(js).toContain('const usageWindow =');
    expect(js).toContain("Show all ${n} ${noun}");
    expect(js).not.toContain("ut-all"); expect(css).not.toContain("ut-all");
  });
  it('says how many coordinator reports there were, and only mentions asking when you asked', () => {
    expect(js).toContain("stat(d.operator.status_reports, 'Coordinator reports', d.operator.status_requests ? `${d.operator.status_requests} asked by you` : '')");
    expect(js).not.toContain('Reports / asked');
    const line = js.split('\n').find((l) => l.startsWith('  const stat = (v, l, sub) => '))!;
    const stat = new Function(`${line}return stat;`)() as (v: number, l: string, sub?: string) => string;
    expect(stat(8, 'Coordinator reports', '')).toBe('<div class="stat"><span class="stat-v">8</span><span class="stat-l">Coordinator reports</span></div>');
    expect(stat(8, 'Coordinator reports', '2 asked by you')).toContain('<span class="stat-l">Coordinator reports</span><span class="stat-l">2 asked by you</span>');
  });
  it('routes #usage/agents and #usage/tasks, with Usage as their parent', () => {
    expect(js).toContain("usage: (a) => ['', 'agents', 'tasks'].includes(a),");
    expect(js).toContain("parent: (a) => (a ? ['usage', ''] : null)");
    expect(js).toContain("arg === 'agents' ? usageAgents() : arg === 'tasks' ? usageTasks() : auditTelemetry()");
  });
  it('joins the agent figures, hides inactive agents by default and sorts by any figure column', () => {
    for (const k of ['Tokens', '≈ €', 'Cache read', 'Context fill', 'Context cuts', 'Tasks done', 'Hub calls', 'Coordination']) expect(js).toContain(`'${k}'`);
    expect(js).toContain('(F.all || r.active)');
    expect(js).toContain('Hide agents with no activity');
    expect(js).toContain("const UA_F = { q: '', team: '', share: '', all: '', sort: 'tokens', dir: -1 };");
  });
  it('shows tasks 50 at a time with Show more and the three sorts', () => {
    expect(js).toContain("const UT_SORT = [['elapsed_ms', 'Time'], ['calls', 'Calls'], ['est_tokens', 'Est. hub tokens']];");
    expect(js).toContain('F.shown += 50');
    expect(js).toContain('Show more');
    expect(js).toContain('Overdue only');
  });
  it('lays the tables out as a name and one line on a phone', () => {
    const phone = css.slice(css.lastIndexOf('/* Usage detail screens'));
    expect(phone).toContain('.ut-row,.ut-agents .ut-row,.ut-tasks .ut-row{grid-template-columns:minmax(0,1fr)}');
    expect(phone).toContain('.ut-more .btn{width:100%;min-height:var(--h-touch)}');
  });
});
