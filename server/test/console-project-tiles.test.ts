/**
 * Operator console, team page: the Delivery and Papers cards (docs/blueprint.md §9). Both are tiles of one style. The card
 * builders run from app.js with stubbed helpers; the link builders and the bar are the real ones.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const between = (a: string, b: string) => { const i = js.indexOf(a), j = js.indexOf(b, i); expect(i, a).toBeGreaterThan(-1); expect(j, b).toBeGreaterThan(i); return js.slice(i, j); };
const team = fn('VIEWS.team = async');

const DAY = 86_400_000;
type Built = {
  teamPapersCard: (s: unknown, team: string) => string; teamDeliveryCard: (s: unknown, team: string) => string;
  tmPaperName: (p: Record<string, unknown>) => { short: string; title: string };
  tmPaperState: (p: { supported: number; total: number }) => { text: string; tone: string };
  tmDaysLeft: (t: number, now?: number) => { days: number; tone: string; text: string };
};
const built = (() => {
  const src = [line('const BP_SECTION = '), line('const bpSecN = '), line('const bpArg = '), line('const bpItemArg = '), line('const bpFiltStr = '), line('const bpPct = '), line('const bpTrack = '),
    between("/* The team page's Delivery and Papers cards", '/* What waits on a Blueprint for this viewer.'),
    'return { teamPapersCard, teamDeliveryCard, tmPaperName, tmPaperState, tmDaysLeft };'].join('\n');
  const stubs: Record<string, unknown> = {
    esc: (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    safeHref: (h: string) => h, routeOf: (type: string, arg: string) => `#${type}/${encodeURIComponent(arg)}`,
    kd: (title: string, right = '') => `<h3>${title}</h3>${right}`, pill: (k: string, tone: string) => `<span class="pill ${tone}">${k}</span>`,
    plural: (n: number, w: string, ws = w + 's') => `${n} ${n === 1 ? w : ws}`, ic: (n: string) => `<i-${n}>`, bpOneLine: (s: string) => s,
    MON: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  };
  return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as Built;
})();
const tiles = (html: string) => html.split('<a class="tm-tile"').slice(1);
const width = (tile: string) => Number(/style="width:(\d+)%"/.exec(tile)?.[1]);

describe('a research team\'s card buttons', () => {
  const card = (over: Record<string, unknown>) => built.teamPapersCard({ project: { id: 'prj_1', kind: 'research' }, papers: [{ key: 'PAP-1', title: 'A (B)', supported: 1, total: 3 }], ...over }, 'tm_a');

  it('are the Delivery card\'s buttons: What we know with the open hypotheses, and Backlog with the open designs', () => {
    const h = card({ measures: { kind: 'research', bars: { hypotheses: { done: 3, total: 8 }, needs_evidence: { done: 6, total: 8 } } }, open_designs: 2 });
    expect(h).toContain('<a class="btn sm tm-go" href="#blueprint/prj_1%7Cres%7Ctm_a" aria-label="What we know, 6 hypotheses needing evidence" title="6 hypotheses needing evidence">What we know<span class="n" aria-hidden="true">6</span></a>');
    expect(h).toContain('<a class="btn sm tm-go" href="#blueprint/prj_1%7Cdes%7Ctm_a" aria-label="Backlog, 2 open designs">Backlog<span class="n" aria-hidden="true">2</span></a>');
    expect(card({ measures: { bars: { needs_evidence: { done: 1, total: 1 } } } })).toContain('aria-label="What we know, 1 hypothesis needing evidence"');
    expect(h).not.toContain('ghost');
    expect(h).not.toContain('→');
  });

  it('show no count at 0, and the Delivery card shares the same Backlog button', () => {
    const h = card({ measures: { bars: { hypotheses: { done: 4, total: 4 }, needs_evidence: { done: 0, total: 4 } } } });
    expect(h).toContain('aria-label="What we know">What we know</a>');
    expect(h).toContain('aria-label="Backlog">Backlog</a>');
    expect(fn('function teamDeliveryCard(')).toContain('+ tmBacklogBtn(summary, team);');
    expect(fn('function teamPapersCard(')).toContain('+ tmBacklogBtn(summary, team);');
  });
});

describe('the Requirements button\'s count', () => {
  const card = (by_kind?: Record<string, number>) => built.teamDeliveryCard({
    project: { id: 'prj_1', kind: 'implementation' }, needs_me: {}, measures: { bars: { frs: { done: 9, total: 12 }, acs: { done: 14, total: 20 } } }, next_milestone: null, by_kind,
  }, 'tm_a');

  it('shows the number the Project popup\'s Requirements row shows, as a square count, and says what it is', () => {
    const by = { module: 2, fr: 9, nfr: 3, ac: 20, question: 1, decision: 4, milestone: 2 };
    const h = card(by);
    expect(h).toContain('href="#blueprint/prj_1%7C2%7Ctm_a" aria-label="Requirements, 35 items" title="35 items in Requirements">Requirements<span class="n" aria-hidden="true">35</span></a>');
    // The same count the Project popup's Requirements row showed (sn(2), sn = (k) => bpSecN(s.by_kind, k)); with the card the popup has no such
    // row (it repeats nothing the card shows); without the card its Requirements row shows met of total.
    expect(fn('function prjPopH(')).toContain("sn = (k) => bpSecN(s.by_kind, k) || ''");
    expect(js).toContain("const nReq = bpSecN(summary.by_kind, 2)");
    expect(card({ fr: 1 })).toContain('aria-label="Requirements, 1 item"');
  });

  it('shows no count at 0, and is neutral like Backlog\'s', () => {
    for (const by of [undefined, {}, { decision: 3 }]) {
      const h = card(by);
      expect(h).toContain('aria-label="Requirements">Requirements</a>');
      expect(h).not.toContain('<span class="n"');
    }
    expect(card({ fr: 2 })).not.toContain('warn');
  });
});

describe('the Delivery card', () => {
  const summary = (over: Record<string, unknown> = {}) => ({
    project: { id: 'prj_1', kind: 'implementation' }, needs_me: { unclear: 2, failing_acs: 3 },
    measures: { bars: { frs: { done: 9, total: 12 }, acs: { done: 14, total: 20 } } },
    next_milestone: { key: 'M2', title: 'Public beta', target_at: Date.now() + 10 * DAY, delivered: { done: 3, total: 5 } }, ...over,
  });

  it('shows three tiles with the counts, and bars that match them', () => {
    const html = built.teamDeliveryCard(summary(), 'tm_a');
    expect(html).not.toContain('<h3>Delivery</h3>');
    expect(html).toContain('<section class="sec tm-project-card" aria-label="Delivery"><div class="kd-h tm-go-row"><a class="btn sm tm-go" href="#blueprint/prj_1%7C2%7Ctm_a" aria-label="Requirements">Requirements</a><a class="btn sm tm-go" href="#blueprint/prj_1%7Cdes%7Ctm_a" aria-label="Backlog">Backlog</a>');
    expect(html).not.toContain('ghost');
    const [req, ac, ms] = tiles(html);
    expect(tiles(html)).toHaveLength(3);
    expect(req).toContain('<b>9</b><span class="tm-tile-of">/ 12</span><span class="tm-tile-w">met</span>');
    expect(req).toContain('2 unclear');
    expect(req).toContain('bp-track ok');
    expect(width(req)).toBe(75);
    expect(ac).toContain('<b>14</b><span class="tm-tile-of">/ 20</span><span class="tm-tile-w">passing</span>');
    expect(ac).toContain('<span class="pill bad">3 failing</span>');
    expect(width(ac)).toBe(70);
    expect(ms).toContain('Public beta');
    expect(ms).toContain('<span class="pill warn">10 days left</span>');
    expect(ms).toContain('3 of 5 delivered');
    expect(ms).toContain('class="pb bp-track"');
    expect(width(ms)).toBe(60);
    expect(html).not.toMatch(/chev/);
  });

  it('opens each tile on its Blueprint view with the current links', () => {
    const [req, ac, ms] = tiles(built.teamDeliveryCard(summary(), 'tm_a'));
    expect(req).toContain('href="#blueprint/prj_1%7C2%7Ctm_a%7C%7Ckind%3Dfr%2Cnfr%26sel%3Dlive"');
    expect(ac).toContain('href="#blueprint/prj_1%7C2%7Ctm_a%7C%7Ckind%3Dac%26sel%3Dlive"');
    expect(ms).toContain('href="#bp/prj_1%7CM2"');
  });

  it('leaves out the failing tag when none fail, and says when none are unclear', () => {
    const html = built.teamDeliveryCard(summary({ needs_me: { unclear: 0, failing_acs: 0 } }), 'tm_a');
    expect(html).not.toContain('failing</span>');
    expect(html).toContain('None unclear');
  });

  it('is one row with one action, under the Requirements and Backlog buttons, when nothing is planned', () => {
    const html = built.teamDeliveryCard(summary({ measures: { bars: { frs: { done: 0, total: 0 }, acs: { done: 0, total: 0 } } }, next_milestone: null }), 'tm_a');
    expect(tiles(html)).toHaveLength(0);
    expect(html).toContain('aria-label="Requirements">Requirements</a><a class="btn sm tm-go" href="#blueprint/prj_1%7Cdes%7Ctm_a" aria-label="Backlog">Backlog</a>');
    expect(html).toContain('<b>Plan delivery</b>');
    expect(html).toContain('Add requirements, acceptance criteria and a milestone, and this card tracks them.');
    // Add requirement, plus the header's Requirements and Backlog.
    expect(html.match(/class="btn/g)).toHaveLength(3);
    expect(html).toContain('<a class="btn sm" href="#blueprint/prj_1%7C2%7Ctm_a%7C%7Ckind%3Dfr%2Cnfr%26sel%3Dlive"><i-plus>Add requirement</a>');
    expect(html).not.toContain('btn pri');
  });

  it('keeps the tiles when only part is planned, and shows only for an implementation project', () => {
    const html = built.teamDeliveryCard(summary({ next_milestone: null }), 'tm_a');
    expect(tiles(html)).toHaveLength(3);
    expect(html).toContain('No milestone planned');
    expect(built.teamDeliveryCard(summary({ project: { id: 'prj_1', kind: 'research' } }), 'tm_a')).toBe('');
    expect(built.teamDeliveryCard(null, 'tm_a')).toBe('');
  });
});

describe('the days-left tag', () => {
  const now = new Date(2027, 1, 10, 15).getTime();
  it('is amber within 14 days, red once overdue, neutral further out', () => {
    expect(built.tmDaysLeft(new Date(2027, 1, 24, 9).getTime(), now)).toEqual({ days: 14, tone: 'warn', text: '14 days left' });
    expect(built.tmDaysLeft(new Date(2027, 1, 11, 1).getTime(), now)).toEqual({ days: 1, tone: 'warn', text: '1 day left' });
    expect(built.tmDaysLeft(new Date(2027, 1, 10, 23).getTime(), now)).toEqual({ days: 0, tone: 'warn', text: 'Due today' });
    expect(built.tmDaysLeft(new Date(2027, 1, 7).getTime(), now)).toEqual({ days: -3, tone: 'bad', text: '3 days overdue' });
    expect(built.tmDaysLeft(new Date(2027, 1, 25).getTime(), now)).toEqual({ days: 15, tone: 'idle', text: '15 days left' });
  });
});

describe('the Papers card', () => {
  const papers = [
    { key: 'PAP-1', title: 'Flexible fixtures for computer-aided design (CAD Flex)', supported: 6, total: 6, ready: true, target_at: Date.now() + 60 * DAY },
    { key: 'PAP-2', title: 'Textile surfaces in modelling (CAD Tex)', supported: 8, total: 9, ready: false, target_at: Date.now() + 5 * DAY },
    { key: 'PAP-3', title: 'Motion capture for assembly (CAD Motion)', supported: 2, total: 11, ready: false, target_at: null },
  ];
  const summary = (list: unknown[]) => ({ project: { id: 'prj_1', kind: 'research' }, papers: list });

  it('names a paper by its short-name field, else the title\'s trailing parentheses, else its key', () => {
    expect(built.tmPaperName({ key: 'PAP-1', title: 'Long title (CAD Flex)', short: 'Flex' })).toEqual({ short: 'Flex', title: 'Long title' });
    expect(built.tmPaperName({ key: 'PAP-1', title: 'Long title (CAD Flex)' })).toEqual({ short: 'CAD Flex', title: 'Long title' });
    expect(built.tmPaperName({ key: 'PAP-1', title: 'A (mid) title' })).toEqual({ short: 'PAP-1', title: 'A (mid) title' });
    expect(built.tmPaperName({ key: 'PAP-1', title: 'No short name' })).toEqual({ short: 'PAP-1', title: 'No short name' });
  });

  it('gives each paper a state tag', () => {
    expect(built.tmPaperState({ supported: 6, total: 6 })).toEqual({ text: 'Ready', tone: 'ok' });
    expect(built.tmPaperState({ supported: 8, total: 9 })).toEqual({ text: '1 claim left', tone: 'warn' });
    expect(built.tmPaperState({ supported: 7, total: 9 })).toEqual({ text: '2 claims left', tone: 'warn' });
    expect(built.tmPaperState({ supported: 2, total: 11 })).toEqual({ text: 'Early', tone: 'idle' });
    expect(built.tmPaperState({ supported: 6, total: 11 })).toEqual({ text: 'In progress', tone: 'info' });
    expect(built.tmPaperState({ supported: 0, total: 0 })).toEqual({ text: 'No claims yet', tone: 'idle' });
  });

  it('reads CAD Flex, CAD Tex and CAD Motion for the three papers, each with its claims bar and deadline', () => {
    const html = built.teamPapersCard(summary(papers), 'tm_a');
    expect(html).toContain('<h3>Papers</h3><a class="btn sm tm-go" href="#blueprint/prj_1%7Cres%7Ctm_a" aria-label="What we know">What we know</a><a class="btn sm tm-go" href="#blueprint/prj_1%7Cdes%7Ctm_a" aria-label="Backlog">Backlog</a>');
    const [flex, tex, motion] = tiles(html);
    expect(flex).toContain('>CAD Flex</span><span class="pill ok">Ready</span>');
    expect(flex).toContain('Flexible fixtures for computer-aided design</span>');
    expect(flex).toContain('6 of 6 claims supported');
    expect(flex).toContain('bp-track ok');
    expect(width(flex)).toBe(100);
    expect(flex).toContain('href="#bp/prj_1%7CPAP-1"');
    expect(flex).toContain('<span class="pill idle">60 days left</span>');
    expect(tex).toContain('>CAD Tex</span><span class="pill warn">1 claim left</span>');
    expect(tex).toContain('8 of 9 claims supported');
    expect(tex).toContain('class="pb bp-track"');
    expect(tex).toContain('<span class="pill warn">5 days left</span>');
    expect(motion).toContain('>CAD Motion</span><span class="pill idle">Early</span>');
    expect(motion).toContain('2 of 11 claims supported');
    expect(width(motion)).toBe(18);
    expect(motion).toContain('No deadline set');
    expect(html).not.toMatch(/chev/);
  });

  it('writes the deadline as "Due 26 Feb 2027" and tiles every paper', () => {
    const html = built.teamPapersCard(summary([{ ...papers[0], target_at: new Date(2027, 1, 26, 12).getTime() }, ...papers.slice(1), { key: 'PAP-4', title: 'Fourth', supported: 0, total: 0 }]), 'tm_a');
    expect(html).toContain('Due 26 Feb 2027');
    expect(tiles(html)).toHaveLength(4);
    expect(tiles(html)[3]).toContain('>PAP-4</span>');
    expect(built.teamPapersCard(summary([]), 'tm_a')).toBe('');
    expect(built.teamPapersCard(null, 'tm_a')).toBe('');
  });
});

describe('the card style', () => {
  it('places both cards above the board', () => {
    expect(team).toContain('${teamPapersCard(bps, id)}${teamDeliveryCard(bps, id)}</div>');
    expect(team.indexOf('teamPapersCard(bps, id)')).toBeLessThan(team.indexOf('tm-board'));
  });

  it('puts three tiles to a row from 768 px and stacks them on phones', () => {
    expect(css).toContain('.tm-tiles{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s2)}');
    expect(css).toContain('@media (min-width:768px){.tm-tiles{grid-template-columns:repeat(3,minmax(0,1fr))}}');
    expect(css).not.toMatch(/\.tm-project-links|\.tm-delivery-/);
  });
});
