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
  teamPaperTiles: (s: unknown) => string; teamDeliveryCard: (s: unknown, team: string) => string;
  tmPaperName: (p: Record<string, unknown>) => { short: string; title: string };
  tmPaperState: (p: { supported: number; total: number }) => { text: string; tone: string };
  tmDaysLeft: (t: number, now?: number) => { days: number; tone: string; text: string };
};
const built = (() => {
  const src = [line('const BP_SECTION = '), line('const bpSecN = '), line('const bpArg = '), line('const bpItemArg = '), line('const bpFiltStr = '), line('const bpPct = '), line('const bpTrack = '),
    between('const BP_ST = {', 'const bpSt = '), line('const bpLabel = '), line('const BP_TONE_VAR = '), line('const bpStColor = '),
    between('/* A stacked bar of status counts', '/* The row selected on a list'),
    between("/* The team page's Delivery and Papers cards", '/* What waits on a Blueprint for this viewer.'),
    'return { teamPaperTiles, teamDeliveryCard, tmPaperName, tmPaperState, tmDaysLeft };'].join('\n');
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

describe('the Delivery card', () => {
  const summary = (over: Record<string, unknown> = {}) => ({
    project: { id: 'prj_1', kind: 'implementation' }, needs_me: { unclear: 2, failing_acs: 3 },
    measures: { bars: { frs: { done: 9, total: 12 }, acs: { done: 14, total: 20 } } },
    next_milestone: { key: 'M2', title: 'Public beta', target_at: Date.now() + 10 * DAY, delivered: { done: 3, total: 5 } }, ...over,
  });

  it('shows three tiles with the counts, and bars that match them', () => {
    const html = built.teamDeliveryCard(summary(), 'tm_a');
    expect(html).not.toContain('<h3>Delivery</h3>');
    expect(html).toContain('<section class="tm-delivery" aria-label="Delivery"><div class="tm-tiles"><a class="tm-tile"');
    expect(html).not.toContain('Backlog');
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

  it('links the three tiles to their team-scoped Blueprint views', () => {
    const [req, ac, ms] = tiles(built.teamDeliveryCard(summary(), 'tm_a'));
    expect(req).toContain('href="#blueprint/prj_1%7C2%7Ctm_a%7C%7Ckind%3Dfr%2Cnfr%26sel%3Dlive"');
    expect(ac).toContain('href="#blueprint/prj_1%7C2%7Ctm_a%7C%7Ckind%3Dac%26sel%3Dlive"');
    expect(ms).toContain('href="#bp/prj_1%7CM2"');
  });

  it('leaves out the failing tag when none fail, and the unclear count when none are unclear', () => {
    const html = built.teamDeliveryCard(summary({ needs_me: { unclear: 0, failing_acs: 0 } }), 'tm_a');
    expect(html).not.toContain('failing</span>');
    expect(html).not.toContain('unclear');
    expect(tiles(html)[0]).not.toContain('tm-tile-m');
  });

  it('shows requirements and criteria by status, as the Blueprint rail does, and the board bar as before', () => {
    const bars = {
      frs: { done: 4, total: 43, status: [{ value: 'draft', count: 20 }, { value: 'agreed', count: 12 }, { value: 'built', count: 7 }, { value: 'verified', count: 4 }, { value: 'dropped', count: 0 }] },
      acs: { done: 1, total: 162, status: [{ value: 'open', count: 150 }, { value: 'passing', count: 1 }, { value: 'failing', count: 3 }, { value: 'waived', count: 8 }] },
    };
    const [req, ac, ms] = tiles(built.teamDeliveryCard(summary({ measures: { bars } }), 'tm_a'));
    const segs = (tile: string) => [...tile.matchAll(/<i style="flex:(\d+) 1 0;background:var\((--[a-z]+)\)"><\/i>/g)].map((m) => `${m[1]} ${m[2]}`);
    const legend = (tile: string) => [...(/<span class="bp-rleg">(.*?)<\/span><\/span>/.exec(tile)?.[1] ?? '').matchAll(/<\/i>([^<]+)/g)].map((m) => m[1]);
    // Furthest along first, as the bar reads from the left; a status with nothing in it is left out of both.
    expect(req).toContain('<span class="tm-tile-bar"><span class="bp-rstack" aria-hidden="true">');
    expect(segs(req)).toEqual(['4 --ok', '7 --info', '12 --accent', '20 --idle']);
    expect(legend(req)).toEqual(['Verified 4', 'Built 7', 'Agreed 12', 'Draft 20']);
    expect(req).not.toContain('Dropped');
    expect(req).toContain('<b>4</b><span class="tm-tile-of">/ 43</span>');
    expect(req).not.toContain('bp-track');
    expect(segs(ac)).toEqual(['8 --idle', '3 --bad', '1 --ok', '150 --idle']);
    expect(legend(ac)).toEqual(['Waived 8', 'Failing 3', 'Passing 1', 'Open 150']);
    expect(ac).toContain('<span class="pill bad">3 failing</span>');
    expect(ms).toContain('class="pb bp-track"');
    expect(ms).not.toContain('bp-rstack');
    // The rail draws its card with the same builder, and the legend wraps on a phone.
    expect(js).toMatch(/function bpRail[\s\S]*?S = bpStanding\(ins\.status\)/);
    expect(js.match(/class="bp-rleg"/g)).toHaveLength(1);
    expect(css).toMatch(/\.bp-rleg\{display:flex;flex-wrap:wrap/);
  });

  it('points to Project Management when nothing is planned', () => {
    const html = built.teamDeliveryCard(summary({ measures: { bars: { frs: { done: 0, total: 0 }, acs: { done: 0, total: 0 } } }, next_milestone: null }), 'tm_a');
    expect(tiles(html)).toHaveLength(0);
    expect(html).toContain('<b>Plan delivery</b>');
    expect(html).toContain('Open Requirements in Project Management to start.');
    expect(html).not.toContain('href=');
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
    { key: 'PAP-1', title: 'First sample paper (Paper A)', supported: 6, total: 6, ready: true, target_at: Date.now() + 60 * DAY },
    { key: 'PAP-2', title: 'Second sample paper (Paper B)', supported: 8, total: 9, ready: false, target_at: Date.now() + 5 * DAY },
    { key: 'PAP-3', title: 'Third sample paper (Paper C)', supported: 2, total: 11, ready: false, target_at: null },
  ];
  const summary = (list: unknown[]) => ({ project: { id: 'prj_1', kind: 'research' }, papers: list });

  it('names a paper by its short-name field, else the title\'s trailing parentheses, else its key', () => {
    expect(built.tmPaperName({ key: 'PAP-1', title: 'Long title (Paper A)', short: 'A' })).toEqual({ short: 'A', title: 'Long title' });
    expect(built.tmPaperName({ key: 'PAP-1', title: 'Long title (Paper A)' })).toEqual({ short: 'Paper A', title: 'Long title' });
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

  it('reads Paper A, Paper B and Paper C for the three papers, each with its claims bar and deadline', () => {
    const html = built.teamPaperTiles(summary(papers));
    expect(html).toMatch(/^<section class="tm-tiles" aria-label="Papers"><a class="tm-tile"/);
    expect(html).not.toContain('What we know');
    const [flex, tex, motion] = tiles(html);
    expect(flex).toContain('>Paper A</span><span class="pill ok">Ready</span>');
    expect(flex).toContain('First sample paper</span>');
    expect(flex).toContain('6 of 6 claims supported');
    expect(flex).toContain('bp-track ok');
    expect(width(flex)).toBe(100);
    expect(flex).toContain('href="#bp/prj_1%7CPAP-1"');
    expect(flex).toContain('<span class="pill idle">60 days left</span>');
    expect(tex).toContain('>Paper B</span><span class="pill warn">1 claim left</span>');
    expect(tex).toContain('8 of 9 claims supported');
    expect(tex).toContain('class="pb bp-track"');
    expect(tex).toContain('<span class="pill warn">5 days left</span>');
    expect(motion).toContain('>Paper C</span><span class="pill idle">Early</span>');
    expect(motion).toContain('2 of 11 claims supported');
    expect(width(motion)).toBe(18);
    // No deadline: nothing is said about one.
    expect(motion).not.toContain('No deadline set');
    expect(motion).not.toContain('tm-tile-f');
    expect(html).not.toMatch(/chev/);
  });

  it('shows a paper\'s claims by support in the rail\'s stacked bar, and drops the supported bar', () => {
    const support = [{ value: 'unsupported', count: 6 }, { value: 'contradicted', count: 1 }, { value: 'weak', count: 2 }, { value: 'supported', count: 2 }];
    const [motion, none] = tiles(built.teamPaperTiles(summary([{ ...papers[2], support }, { key: 'PAP-9', title: 'Empty (Nine)', supported: 0, total: 0, support: [] }])));
    const segs = [...motion.matchAll(/<i style="flex:(\d+) 1 0;background:var\((--[a-z]+)\)"><\/i>/g)].map((m) => `${m[1]} ${m[2]}`);
    const legend = [...(/<span class="bp-rleg">(.*?)<\/span><\/span>/.exec(motion)?.[1] ?? '').matchAll(/<\/i>([^<]+)/g)].map((m) => m[1]);
    expect(motion).toContain('<span class="tm-tile-bar"><span class="bp-rstack" aria-hidden="true">');
    expect(segs).toEqual(['2 --ok', '2 --warn', '1 --bad', '6 --idle']);
    expect(legend).toEqual(['Supported 2', 'Not decided 2', 'Contradicted 1', 'No evidence yet 6']);
    expect(motion).not.toContain('bp-track');
    // The title, subtitle, stage chip and count stay.
    expect(motion).toContain('>Paper C</span><span class="pill idle">Early</span>');
    expect(motion).toContain('2 of 11 claims supported');
    // A paper with no claims keeps the empty supported bar.
    expect(none).toContain('bp-track');
    expect(none).not.toContain('bp-rstack');
  });

  it('writes the deadline as "Due 26 Feb 2027" and tiles every paper', () => {
    const html = built.teamPaperTiles(summary([{ ...papers[0], target_at: new Date(2027, 1, 26, 12).getTime() }, ...papers.slice(1), { key: 'PAP-4', title: 'Fourth', supported: 0, total: 0 }]));
    expect(html).toContain('Due 26 Feb 2027');
    expect(tiles(html)).toHaveLength(4);
    expect(tiles(html)[3]).toContain('>PAP-4</span>');
    expect(built.teamPaperTiles(summary([]))).toBe('');
    expect(built.teamPaperTiles(null)).toBe('');
  });

  it('shows open papers first, then accepted, then published with a green Published tag, its claims bar and no countdown', () => {
    const at = new Date(2026, 11, 3, 12).getTime();
    const html = built.teamPaperTiles(summary([
      ...papers.slice(1),
      { key: 'PAP-4', title: 'Accepted one (Acc)', status: 'accepted', supported: 3, total: 4, target_at: Date.now() - 3 * DAY },
      { key: 'PAP-5', title: 'Fifth sample paper (Paper E)', status: 'published', supported: 5, total: 5, target_at: Date.now() - 9 * DAY, published_at: at },
      { key: 'PAP-6', title: 'No date known (Older)', status: 'published', supported: 1, total: 2, target_at: null, published_at: null },
    ]));
    const t = tiles(html);
    expect(t.map((x) => /tm-tile-l strong">([^<]+)/.exec(x)?.[1])).toEqual(['Paper B', 'Paper C', 'Acc', 'Paper E', 'Older']);
    expect(html).toMatch(/^<section class="tm-tiles" aria-label="Papers">/);
    expect(t[2]).toContain('<span class="pill ok">Accepted</span>');
    expect(t[2]).toContain('Accepted, not published yet');
    expect(t[3]).toContain('>Paper E</span><span class="pill ok">Published</span>');
    expect(t[3]).toContain('5 of 5 claims supported');
    expect(t[3]).toContain('bp-track ok');
    expect(t[3]).toContain('<span class="tm-tile-none">Published 3 Dec 2026</span>');
    expect(t[3]).not.toMatch(/days? (left|overdue)|Due /);
    expect(t[4]).toContain('<span class="tm-tile-none">Published</span>');
    expect(t[4]).toContain('1 of 2 claims supported');
    expect(t[4]).not.toContain('No deadline set');
  });

  it('tiles a team whose papers are all published, with no fold', () => {
    const html = built.teamPaperTiles(summary([
      { key: 'PAP-7', title: 'First (One)', status: 'published', supported: 2, total: 2, published_at: Date.now() - DAY },
      { key: 'PAP-8', title: 'Second (Two)', status: 'published', supported: 3, total: 3, published_at: Date.now() - 5 * DAY },
    ]));
    expect(tiles(html)).toHaveLength(2);
    expect(html.match(/pill ok">Published</g)).toHaveLength(2);
    expect(html).not.toContain('tm-fin');
  });

  it('over six papers, shows the open ones and folds the finished ones behind "Show N finished"', () => {
    const open = Array.from({ length: 5 }, (_, i) => ({ key: `PAP-${i + 1}`, title: `Open ${i + 1}`, status: 'drafting', supported: 1, total: 3, target_at: null }));
    const done = [{ key: 'PAP-6', title: 'Acc', status: 'accepted', supported: 3, total: 3 },
      { key: 'PAP-7', title: 'Pub', status: 'published', supported: 2, total: 2, published_at: Date.now() - DAY }];
    const html = built.teamPaperTiles(summary([...open, ...done]));
    expect(html).toMatch(/^<section class="tm-papers" aria-label="Papers"><div class="tm-tiles">/);
    const [shown, folded] = html.split('<details class="tm-fin">');
    expect(tiles(shown)).toHaveLength(5);
    expect(tiles(folded)).toHaveLength(2);
    expect(folded).toContain('<span class="tm-fin-show">Show 2 finished</span><span class="tm-fin-hide">Show fewer</span>');
    expect(folded).toContain('pill ok">Published<');
    // Six papers or fewer: every tile shows, with no fold.
    expect(built.teamPaperTiles(summary([...open.slice(0, 4), ...done]))).not.toContain('tm-fin');
    // The fold needs no script: a details element whose summary swaps its label with CSS.
    expect(css).toContain('.tm-fin .tm-fin-hide,.tm-fin[open] .tm-fin-show{display:none}');
  });

  it('keeps published papers out of "Add as claim", which needs a paper still being written', () => {
    expect(js).toContain("const papers = (sum?.papers || []).filter((p) => p.status !== 'published');");
  });
});

describe('the card style', () => {
  it('places both cards above the board', () => {
    expect(team).toContain('${teamPaperTiles(bps)}${teamDeliveryCard(bps, id)}</div>');
    expect(team.indexOf('teamPaperTiles(bps)')).toBeLessThan(team.indexOf('tm-board'));
  });

  it('puts three tiles to a row from 768 px and stacks them on phones', () => {
    expect(css).toContain('.tm-tiles{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s2)}');
    expect(css).toContain('@media (min-width:768px){.tm-tiles{grid-template-columns:repeat(3,minmax(0,1fr))}}');
    expect(css).not.toMatch(/\.tm-project-links|\.tm-delivery-/);
  });
});
