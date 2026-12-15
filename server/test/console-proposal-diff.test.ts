/**
 * The proposal review draws the hub's diff (task_cv534zmx4vixhio2): counts on top, Only changes / Everything and Inline / Side by
 * side as checkboxes, text as track changes (with words for screen readers), the Roadmap charts before and after, and every other
 * item field by field. The console only renders; the diff itself is worked out on the hub (proposalDiff.ts). The renderer is run
 * here on a real diff from proposalDiff, so the markup and the hub's output are tested together.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { proposalDiff, type RoadmapView } from '../src/blueprint/proposalDiff.js';
// @ts-expect-error: a plain ES module without types
import { mdDiff } from '../public/md.js';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const plural = (n: number, w: string, ws = w + 's') => `${n} ${n === 1 ? w : ws}`;
const ic = () => '';

/** The renderer from app.js, evaluated with the few console helpers it calls. */
const start = js.indexOf('const PD_ST'), end = js.indexOf('function bpProposal(pr, cur)');
const ui = new Function('esc', 'plural', 'ic', 'bpK', 'BP_KIND', 'agLabel', 'viaTxt', 'bpPropTeam', 'ago', 'bpSt', 'prose', 'mdDiff', 'mdCtx',
  js.slice(start, end) + '\nreturn { bpProposalDiff, bpProposalDiffSheet };')(
  esc, plural, ic, (k: string) => `<span class="id">${esc(k)}</span>`, { fr: 'Requirement' }, () => 'Agent', () => '', () => 'Team', () => '1 min', () => '', (s: string) => `<p>${esc(s)}</p>`, mdDiff, () => ({})) as {
  bpProposalDiff: (pr: { id: string; diff: unknown }) => string;
  bpProposalDiffSheet: (pr: Record<string, unknown>) => string;
};

const cur = (key: string, over: Record<string, unknown> = {}) => ({ kind: 'fr', key, title: 'Title', body: null, status: 'draft', team_id: null, parent_key: null, fields: {}, rev: 1, ...over });
const chart = (title: string, over: Record<string, unknown> = {}) => ({
  title, type: 'bar', unit: '%', labels: ['SAM 2.1', 'Edge cue'], series: [{ label: 'Share', values: [3.1, 20.1] }], sources: ['CAD-TEX'], ...over,
});
const view = (id: string, charts: unknown[], title = id) => ({ id, title, charts }) as RoadmapView;

/** A proposal whose only op is the summary's Roadmap copy: the charts are diffed through that op. */
const chartOnly = (today: RoadmapView[], proposed: RoadmapView[]) => proposalDiff({
  ops: [{ op: 'upsert', kind: 'summary', key: 'SUM', fields: { roadmap: { views: proposed } } }],
  item: () => undefined, links: [], roadmapToday: today, roadmapProposed: () => proposed,
});

function fixture(extra: { stale?: boolean } = {}) {
  const items = new Map([['FR-TEAM-01', cur('FR-TEAM-01', { title: 'Export', body: 'The reader checks every reference before the submission goes out.' })],
    ['RISK-1', cur('RISK-1', { kind: 'risk', title: 'Late data', body: 'Old risk text.' })]]);
  const today: RoadmapView[] = [view('results', [chart('Present parts called absent', { unit: '%' }), chart('Gone chart')], 'Results')];
  // 'Gone chart' is dropped; 'New chart' sits in a tab of its own, so it is new (not paired by position with the one dropped).
  const proposed: RoadmapView[] = [view('results', [chart('Present parts called absent', { unit: 'cases' })], 'Results'), view('extra', [chart('New chart')], 'Extra')];
  const diff = proposalDiff({
    ops: [
      { op: 'upsert', kind: 'summary', key: 'SUM', fields: { roadmap: { views: proposed } } },
      { op: 'upsert', kind: 'fr', key: 'FR-TEAM-01', body: 'The reader checks every citation before the submission goes out.', status: 'agreed' },
      { op: 'remove', key: 'RISK-1', reason: 'Covered elsewhere' },
      { op: 'upsert', kind: 'fr', key: 'FR-TEAM-02', title: 'Brand new' },
    ],
    item: (k) => { const i = items.get(k); return i as never; },
    links: [{ from: 'RISK-1', to: 'FR-TEAM-01', rel: 'mitigates' }],
    titleOf: (k) => (k === 'FR-TEAM-01' ? { title: 'Export', kind: 'fr' } : undefined),
    roadmapToday: today,
    roadmapProposed: () => proposed,
  });
  return { ...diff, against: 'current', stale: extra.stale ?? false, base_version: 3, current_version: extra.stale ? 7 : 3 };
}

describe('the review sheet', () => {
  it('keeps Reject and Apply while the proposal is open, and draws the diff beneath them', () => {
    const html = ui.bpProposalDiffSheet({ id: 'prop_abc1', status: 'open', ops: [{}], diff: fixture(), agent_id: 'a', created_at: 0, base_version: 3, reason: 'Why', note: null, team_id: 't' });
    expect(html).toContain('data-bp-rej="prop_abc1"');
    expect(html).toContain('data-bp-apply="prop_abc1"');
    expect(html).toContain('class="pd" id="pdpropabc1"');
  });

  it('a decided proposal has no Apply or Reject, and says it is read only', () => {
    const d = { ...fixture(), against: 'base' };
    const html = ui.bpProposalDiffSheet({ id: 'prop_x', status: 'applied', ops: [], diff: d, created_at: 0, base_version: 3, team_id: 't' });
    expect(html).not.toContain('data-bp-apply');
    expect(html).toContain('Read only: compares with the items as they were when this was proposed.');
  });
});

describe('the counts and the two switches', () => {
  it('shows the counts from the hub on one row', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('1 chart redrawn');
    expect(html).toContain('2 new items');
    expect(html).toContain('1 removed');
    expect(html).toMatch(/texts? reworded/);
    expect(html).toContain('class="pd-counts"');
    expect(html).not.toMatch(/\b0 (charts?|new|removed)\b/);
  });

  it('a proposal with no charts says nothing about charts, and the counts are plain text, not buttons', () => {
    const d = proposalDiff({ ops: [{ op: 'upsert', kind: 'fr', key: 'A', title: 'a' }], item: () => undefined, links: [] });
    const html = ui.bpProposalDiff({ id: 'p7', diff: { ...d, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html).not.toMatch(/chart/);
    expect(html.match(/<p class="pd-counts">[^<]*<\/p>/)?.[0]).toContain('1 new item');
    expect(html).not.toMatch(/class="chip[^"]*">\d+ (charts?|items?)/);
  });

  it('gives Only changes as the default, with Everything and Side by side as checkboxes that the stylesheet reads', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('class="pd-tgl pd-tgl-all"');
    expect(html).toContain('class="pd-tgl pd-tgl-side"');
    expect(css).toContain('.pd-tgl-all:checked ~ .pd-body .pd-unchanged{display:list-item}');
    expect(css).toContain('.pd-tgl-side:checked ~ .pd-body .pd-side{display:grid}');
    expect(css).toContain('.pd-unchanged{display:none}');
    expect(html).toContain('for="pdp1-all"');
  });

  it('renders both the inline and the side by side text, so a switch can show either', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('pd-text pd-inline');
    expect(html).toContain('pd-text pd-side');
    expect(html).toContain('<h6>Today</h6>');
    expect(html).toContain('<h6>Proposed</h6>');
  });
});

describe('text as track changes', () => {
  it('marks removed text struck through and added text underlined, with words for a screen reader', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    // A word keeps its trailing space, so the piece may end in a space inside the mark.
    expect(html).toMatch(/<del class="pd-del"><span class="pd-sr">Removed: <\/span>reference\s*<\/del>/);
    expect(html).toMatch(/<ins class="pd-ins"><span class="pd-sr">Added: <\/span>citation\s*<\/ins>/);
    expect(css).toContain('.pd-del{color:var(--bad-t);text-decoration:line-through');
    expect(css).toContain('.pd-ins{color:var(--ok-t);text-decoration:underline');
  });

  it('escapes text from the proposer, so it cannot inject markup', () => {
    const d = proposalDiff({
      ops: [{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-03', body: '<img src=x onerror=alert(1)> safe text here.' }],
      item: () => cur('FR-TEAM-03', { body: 'safe text here.' }) as never, links: [],
    });
    const html = ui.bpProposalDiff({ id: 'p2', diff: { ...d, charts: null, against: 'current', stale: false, base_version: 1, current_version: 1 } });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });
});

describe('charts before and after', () => {
  it('draws a changed chart with Today on the left and Proposed on the right, naming what differs', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('pd-chart pd-redrawn');
    expect(html).toContain('<h6>Today</h6>');
    expect(html).toContain('unit %');
  });

  it('a new chart has an empty box on the left, a removed one an empty box on the right', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('pd-chart pd-new');
    expect(html).toContain('Nothing today');
    expect(html).toContain('pd-chart pd-removed');
    expect(html).toContain('<div class="pd-empty">Removed</div>');
  });

  it('a chart that only changed its title is a compact old to new line', () => {
    const d = chartOnly([view('r', [chart('Old name')])], [view('r', [chart('New name')])]);
    const html = ui.bpProposalDiff({ id: 'p3', diff: { ...d, charts: d.charts, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html).toContain('class="pd-renames"');
    expect(html).not.toContain('pd-chart pd-renamed');
    expect(html).toContain('<span class="pd-del">Old name</span> → <span class="pd-ins">New name</span>');
  });

  it('several title-only changes share one list, and a move without a new title says so', () => {
    const d = chartOnly([view('r', [chart('A'), chart('B'), chart('C')])], [view('r', [chart('A2'), chart('C'), chart('B')])]);
    const html = ui.bpProposalDiff({ id: 'p9', diff: { ...d, charts: d.charts, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html.split('class="pd-renames"').length - 1).toBe(1);
    expect(html.split('<li><span class="pill warn">Renamed</span>').length - 1).toBeGreaterThanOrEqual(1);
    expect(html).toContain('Moved');
  });

  it('an unchanged chart is folded away under Only changes', () => {
    const d = chartOnly([view('r', [chart('Same')])], [view('r', [chart('Same')])]);
    const html = ui.bpProposalDiff({ id: 'p4', diff: { ...d, charts: d.charts, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html).toContain('pd-chart pd-unchanged');
  });

  it('the chart pair stacks on a phone, and the stylesheet has the phone rule', () => {
    expect(css).toContain('@media (max-width:767.98px)');
    expect(css).toMatch(/\.pd-chcols,\.pd-side\{grid-template-columns:minmax\(0,1fr\)\}/);
  });
});

describe('items field by field', () => {
  it('a changed item shows only its changed fields as from and to, and long text as track changes', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('<span class="pd-from">draft</span> → <span class="pd-to">agreed</span>');
    expect(html).toContain('Text');
  });

  it('a new item marks every field as added', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('pd-op pd-new');
    expect(html).toContain('<ins class="pd-ins">Brand new</ins>');
  });

  it('a removed item shows its content struck and what it takes with it as warning chips', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain('pd-op pd-removed');
    expect(html).toContain('<del class="pd-del">Late data</del>');
    expect(html).toContain('Links that break');
    expect(html).toContain('Why removed');
    expect(html).toContain('<span class="pill warn">Export · Requirement</span>');
    expect(html).toContain('Covered elsewhere');
  });

  it('a removed item with no links shows no takes-with line', () => {
    const d = proposalDiff({ ops: [{ op: 'remove', key: 'X-1' }], item: () => cur('X-1', { kind: 'risk', title: 'Lonely' }) as never, links: [] });
    const html = ui.bpProposalDiff({ id: 'p5', diff: { ...d, charts: null, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html).not.toContain('What it takes with it');
  });

  it('a moved date shows its difference in days', () => {
    const day = 86_400_000;
    const d = proposalDiff({ ops: [{ op: 'upsert', kind: 'milestone', key: 'M1', fields: { target_at: 1e12 + 14 * day } } as never],
      item: () => cur('M1', { kind: 'milestone', fields: { target_at: 1e12 } }) as never, links: [] });
    const html = ui.bpProposalDiff({ id: 'p6', diff: { ...d, charts: null, against: 'current', stale: false, base_version: 1, current_version: 1 } as never });
    expect(html).toContain('(+14 days)');
  });
});

describe('a stale proposal says so', () => {
  it('names the versions and says the diff is against the current items', () => {
    const html = ui.bpProposalDiffSheet({ id: 'prop_s', status: 'open', ops: [], diff: fixture({ stale: true }), created_at: 0, base_version: 3, team_id: 't' });
    expect(html).toContain('Based on version 3; the Blueprint is at version 7 now. This compares with the current items.');
  });
});

describe('themes, phone width and keyboard', () => {
  it('the change marks use tokens only, so both themes work', () => {
    const block = css.slice(css.indexOf('/* The proposal review diff'), css.indexOf('@media (max-width:767.98px){\n  .pd-chcols'));
    expect(block.length).toBeGreaterThan(500);
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    expect(block).not.toMatch(/rgba?\(/);
  });

  it('the switches can be reached and used from the keyboard, with a visible focus ring', () => {
    expect(css).toContain('.pd-tgl:focus-visible ~ .pd-top .pd-opts label{outline:2px solid var(--accent)');
    const html = ui.bpProposalDiff({ id: 'p7', diff: fixture() });
    expect(html).toContain('aria-label="Show everything"');
    expect(html).toContain('aria-label="Side by side"');
  });

  it('the screen-reader words are hidden from sight but read out', () => {
    expect(css).toContain('.pd-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)');
  });
});

describe('the console does not duplicate the diff', () => {
  it('app.js renders the hub diff and holds no sentence or word diffing of its own', () => {
    const block = js.slice(start, end);
    expect(block).not.toMatch(/LCS|longestCommon|diffWords|similarity\(/);
    expect(block).toContain('pr.diff');
  });
});

describe('re-plans are grouped by track', () => {
  it('a re-plan with two teams shows one heading and its items per team, a proposal with one team shows no headings', () => {
    const names: Record<string, string> = { t1: 'Signals Lab', t2: 'Tern-9 Keepers' };
    const d = proposalDiff({
      ops: [
        { op: 'upsert', kind: 'fr', key: 'A', title: 'a', team_id: 't2' },
        { op: 'upsert', kind: 'fr', key: 'B', title: 'b', team_id: 't1' },
        { op: 'upsert', kind: 'fr', key: 'C', title: 'c', team_id: 't2' },
      ],
      item: () => undefined, links: [], teamName: (id) => names[id],
    });
    const html = ui.bpProposalDiff({ id: 'rp1', type: 'replan', diff: { ...d, against: 'current', stale: false, base_version: 1, current_version: 1, charts: null } as never });
    expect(html.split('class="pd-track"').length - 1).toBe(2);
    expect(html.indexOf('Tern-9 Keepers')).toBeLessThan(html.indexOf('Signals Lab'));
    const flat = ui.bpProposalDiff({ id: 'rp2', type: 'ops', diff: { ...d, against: 'current', stale: false, base_version: 1, current_version: 1, charts: null } as never });
    expect(flat.includes('class="pd-track"')).toBe(false);
  });
});

describe('Markdown text renders as on the item page, with the changes marked inside', () => {
  // A paper's body before and after a proposal (invented text), through the hub's real diff and the console's renderer.
  const body = (before: string, after: string) => {
    const diff = proposalDiff({
      ops: [{ op: 'upsert', kind: 'fr', key: 'PAP-1', body: after }],
      item: () => cur('PAP-1', { title: 'Paper', body: before }) as never, links: [],
      roadmapToday: [], roadmapProposed: () => [],
    });
    const html = ui.bpProposalDiff({ id: 'p1', diff: { ...diff, against: 'current', stale: false, base_version: 1, current_version: 1 } });
    const part = (cls: string) => { const i = html.indexOf(`<div class="pd-text ${cls}">`); return html.slice(i, html.indexOf('<div class="pd-text', i + 10) > -1 ? html.indexOf('<div class="pd-text', i + 10) : undefined); };
    return { html, inline: part('pd-inline'), side: part('pd-side') };
  };
  const ADD = '<ins class="pd-ins"><span class="pd-sr">Added: </span>', DEL = '<del class="pd-del"><span class="pd-sr">Removed: </span>';

  it('keeps the bold when its closing ** moves: only the words differ', () => {
    const { inline, side } = body('**Published 2024** in the journal.\n\nSecond paragraph.', '**Published** 2024 in the new journal.\n\nSecond paragraph.');
    expect(inline).toContain('<div class="md prose pd-md">');
    expect(inline).toContain(`<p><strong>Published</strong> 2024 in the ${ADD}new</ins> journal.</p>`);
    expect(inline).toContain('<p>Second paragraph.</p>');
    expect(inline).not.toContain('**');
    // Side by side: Today in its own bold, Proposed in the new one.
    expect(side).toContain('<h6>Today</h6><div class="md prose pd-md"><p><strong>Published 2024</strong> in the journal.</p>');
    expect(side).toContain(`<h6>Proposed</h6><div class="md prose pd-md"><p><strong>Published</strong> 2024 in the ${ADD}new</ins> journal.</p>`);
  });

  it('marks an added list item whole, inside the same list', () => {
    const { inline } = body('Results:\n\n- **Isaac Sim** scenes\n- Real captures', 'Results:\n\n- **Isaac Sim** scenes\n- Real captures\n- Synthetic noise');
    expect(inline).toMatch(new RegExp(`<ul>\\n<li><strong>Isaac Sim</strong> scenes\\n</li>\\n<li>Real captures\\n</li>\\n<li>${ADD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}Synthetic noise</ins>\\n</li></ul>`));
    expect(inline.match(/<ul>/g)).toHaveLength(1);
  });

  it('marks a changed word inside a numbered item, keeping the number and the bold', () => {
    const { inline } = body('1. **Signal** strength is low\n2. Latency', '1. **Signal** strength is high\n2. Latency');
    expect(inline).toContain(`<ol>\n<li><strong>Signal</strong> strength is ${DEL}low</del> ${ADD}high</ins>\n</li>\n<li>Latency\n</li></ol>`);
  });

  it('shows a removed paragraph whole before the one that replaced it', () => {
    const { inline } = body('Intro.\n\nThe old plan covers trains.', 'Intro.\n\nA different idea entirely.');
    expect(inline.indexOf(`<p>${DEL}The old plan covers trains.</del></p>`)).toBeGreaterThan(-1);
    expect(inline.indexOf(`<p>${DEL}`)).toBeLessThan(inline.indexOf(`<p>${ADD}A different idea entirely.</ins></p>`));
  });

  it('escapes HTML written in a field, like the item page', () => {
    const { html } = body('Line one.\n\nSafe <b>text</b>.', 'Line one.\n\nSafe <img src=x onerror=alert(1)> text.');
    expect(html).not.toMatch(/<img|<b>text/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('keeps the change marks out of the text: private-use characters in a field are dropped, not turned into marks', () => {
    const { html } = body('One.\n\nTwo x.', 'One.\n\nTwo x more.');
    expect(html).not.toMatch(/[-]/);
    expect(html).toContain(`<p>Two x ${ADD}more</ins>.</p>`);
  });

  it('shows a changed code block whole, removed and then added, without marks inside the code', () => {
    const { inline } = body('Run:\n\n```\nmake a\n```', 'Run:\n\n```\nmake b\n```');
    expect(inline).toContain('<div class="pd-blk pd-del"><span class="pd-sr">Removed: </span><pre class="md-code"><code>make a</code></pre></div>');
    expect(inline).toContain('<div class="pd-blk pd-ins"><span class="pd-sr">Added: </span><pre class="md-code"><code>make b</code></pre></div>');
  });

  it('keeps the plain inline diff for a one-line field', () => {
    const html = ui.bpProposalDiff({ id: 'p1', diff: fixture() });
    expect(html).toContain(`${DEL}reference </del>`);
    expect(html).not.toContain('pd-md');
    expect(css).toContain('.pd-text .pd-md{white-space:normal}');
  });
});
