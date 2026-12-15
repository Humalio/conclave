import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('function kgHealth(');
const end = source.indexOf('const kgAka', start);
type Graph = { b: string; after?: () => void };
const ctx: Record<string, unknown> = {
  vaultRoot: () => '/vault', esc: (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), fmt: String, kTok: String,
  none: (_icon: string, text: string) => text, overline: (text: string) => text, agAv: () => '',
  info: () => '', row: (r: { title: string; meta?: string }) => `${r.title} ${r.meta || ''}`,
  kv: (label: string, value: string) => `${label} ${value}`, agLabel: String, initials: String,
  raw: String, ic: () => '', kgPct: (n: number, d: number) => n / d * 100, kgMeter: String,
  pill: String, ago: () => '1 h', kd: (title: string) => title, vlHref: (path: string, anchor: string) => `${path}#${anchor}`,
  plural: (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`, kgShowFolder: String,
  run: (fn: () => Promise<unknown>) => fn(), URLSearchParams, Map, Set,
  api: async () => ({ entity: { id: 'entity-one', name: 'Motion' }, claims: [
    { subject_id: 'entity-one', object_id: 'entity-two', object_name: 'CAD', predicate: 'applies_to' },
  ] }),
};
const render = runInNewContext(`${source.slice(start, end)}\n({ overview: kgOverview, coverage: kgCoverage, kgxState })`, ctx) as {
  overview: (health: object, state?: object) => Promise<{ b: string; after?: () => void }>; coverage: (health: object) => { b: string };
  kgxState: (arg: string) => object;
};

describe('Knowledge overview', () => {
  it('uses one message when the vault has no knowledge activity, with no graph to load', async () => {
    const { b, after } = await render.overview({ notes: 0, claims: 0, curator_spend_today: { used_tokens: 0, cap_tokens: 200_000 } });
    expect(b).toContain('Add a note in Contents');
    expect(b).not.toContain('kgOvGraph');
    expect(after).toBeUndefined();
    for (const label of ['Notes indexed', 'Coverage by folder', 'Curator spend today', 'Queue and review']) {
      expect(b).not.toContain(label);
    }
  });

  it('shows the graph explorer under the tiles and above the curator details, and shows folder counts on Coverage', async () => {
    const health = { notes: 2, claims: 1, communities: 3, coverage_pct: 0, coverage_by_folder: { Reports: { notes: 2, current: 0 } },
      oldest_queued_age_ms: 0, curator_spend_today: { used_tokens: 0, over_budget_blocks: 1 }, throughput_24h: [{ agent_id: 'agent-a', jobs: 3 }] };
    const { b } = await render.overview(health);
    expect(b).toContain('Notes indexed');
    expect(b).not.toContain('Open the graph');
    expect(b).not.toContain('kg-graph-card');
    expect(b).not.toContain('0 of 2 notes indexed');
    expect(render.coverage(health).b).toContain('0 of 2 notes indexed');
    expect(b).toContain('Oldest queued job');
    expect(b).toContain('class="kg-metrics"');
    expect(b).toContain('data-kg-tab="jobs"');
    expect(b).toContain('data-kg-tab="graph"'); // the Communities tile still opens the Graph tab
    expect(b).toContain('Loading the graph…');
    // Tiles, then the explorer, then the curator details.
    expect(b.indexOf('Jobs blocked by a budget')).toBeLessThan(b.indexOf('id="kgOvGraph"'));
    expect(b.indexOf('id="kgOvGraph"')).toBeLessThan(b.indexOf('Curators · last 24 h'));
    expect(b).toContain('0%');
    expect(b).not.toContain('Curator spend today');
    expect(b).not.toContain('Current summaries');
  });

  it('shows the health figures as one strip of small items, number then label, buttons where they open a tab', async () => {
    ctx.ic = (name: string) => `<svg data-i="${name}"></svg>`;
    const { b } = await render.overview({ notes: 4, claims: 1200, communities: 0, coverage_pct: 50, source_changed_older_than_1d: 2, merge_proposals_pending: 0,
      queue: { queued: 1, leased: 0 }, curator_spend_today: { used_tokens: 0 } });
    ctx.ic = () => '';
    const strip = b.slice(b.indexOf('<div class="kg-metrics"'), b.indexOf('id="kgOvGraph"'));
    expect(strip).toContain('role="group" aria-label="Knowledge health"');
    // A button reads its number and its label, in that order, and opens its tab.
    expect(strip).toContain('<button class="kg-metric" type="button" data-kg-tab="entities"><span class="stat-v">1,200</span><span class="stat-l">Claims</span></button>');
    expect(strip).toContain('<button class="kg-metric" type="button" data-kg-tab="coverage"><span class="stat-v">50%</span><span class="stat-l">Notes indexed</span></button>');
    // A figure with nowhere to go is not a button; a warning keeps its amber number; the label is the short one.
    expect(strip).toContain('<div class="kg-metric"><span class="stat-v kg-attention">2</span><span class="stat-l">Sources changed over a day ago</span></div>');
    expect(strip).not.toContain('Claims with sources changed');
    // Zero figures stay hidden; no chevron per item.
    expect(strip).not.toContain('Communities');
    expect(strip).not.toContain('Merges to review');
    expect(strip).not.toContain('data-i="chev"');
  });

  it('styles the health figures as separate small cards 8 px apart, with no outer bar or separators, 16 px under the tabs', () => {
    const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
    const rule = (sel: string) => css.match(new RegExp('(^|\\n)' + sel.replace(/[.()]/g, (c) => '\\' + c) + '\\{([^}]*)\\}'))?.[2] || '';
    expect(rule('.kg-metrics')).toContain('gap:var(--s2)');
    expect(rule('.kg-metrics')).toContain('margin-block:calc(var(--s2) * -1) var(--s4)'); // the page body's 24 px gap less 8 px
    expect(rule('.kg-metrics')).not.toMatch(/background|border/);
    expect(rule('.kg-metric')).toContain('background:var(--panel-2)');
    expect(rule('.kg-metric')).toContain('border:1px solid var(--line)');
    expect(css).not.toContain('.kg-metric+.kg-metric::before');
    expect(css).toContain('.kg-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin-top:var(--s1)}'); // a phone: 12 px page gap + 4
  });

  it('fills the explorer in after the tiles show, from the Graph tab\'s own component, once, in Overview\'s address', async () => {
    const health = { notes: 2, claims: 4 };
    const calls: unknown[][] = [];
    let wired = 0, scrolled = 0;
    const box = { isConnected: true, innerHTML: '', scrollIntoView: () => { scrolled++; } };
    ctx.$ = (sel: string) => (sel === '#kgOvGraph' ? box : null);
    ctx.kgGraph = async (...args: unknown[]): Promise<Graph> => { calls.push(args); return { b: '<div class="kgx-grid">map</div>', after: () => { wired++; } }; };
    const state = render.kgxState('health?e=ent_me&h=2');
    const page = await render.overview(health, state);
    expect(calls).toHaveLength(0); // nothing waits on the graph before the page shows
    page.after?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(health);
    expect(calls[0][1]).toEqual(state);
    expect(calls[0][2]).toBe('health');
    expect(box.innerHTML).toBe('<div class="kgx-grid">map</div>');
    expect(wired).toBe(1);
    expect(scrolled).toBe(0); // only a click in the explorer brings it back into view
  });

  it('leaves the page alone when the operator moved on before the graph came back, and says when it could not load', async () => {
    const box = { isConnected: false, innerHTML: 'wait', scrollIntoView: () => {} };
    ctx.$ = () => box;
    let wired = 0;
    ctx.kgGraph = async (): Promise<Graph> => ({ b: 'map', after: () => { wired++; } });
    (await render.overview({ claims: 1 })).after?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(box.innerHTML).toBe('wait');
    expect(wired).toBe(0);
    box.isConnected = true;
    ctx.kgGraph = async () => { throw new Error('The graph could not be read for <b>x</b>'); };
    (await render.overview({ claims: 1 })).after?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(box.innerHTML).toContain('The graph could not be read for &lt;b&gt;x&lt;/b&gt;'); // escaped: none() puts its label in as is
  });

  it('lets an Overview address with the explorer state through the router, like the Graph tab\'s', () => {
    const line = source.split('\n').find((l) => /^\s*knowledge: \(a\) =>/.test(l)) || '';
    const ok = new Function('KG_TABS', 'return ' + line.replace(/^\s*knowledge: /, '').replace(/,\s*(\/\/.*)?$/, ''))(source.includes('const KG_TABS') ? [['health'], ['graph']] : []) as (a: string) => boolean;
    expect(ok('health?e=ent_me&h=2')).toBe(true);
    expect(ok('graph?e=ent_me')).toBe(true);
    expect(ok('health')).toBe(true);
    expect(ok('health?e=<b>')).toBe(false);
    expect(ok('entities?e=x')).toBe(false);
  });

  it('opens the explorer\'s clicks on Overview, not on the Graph tab', () => {
    const graph = source.slice(source.indexOf('async function kgGraph('), source.indexOf('/* "also …"'));
    expect(graph).toContain("openD('knowledge', kgxArg(next, tab), replace)");
    expect(graph).toContain("'#knowledge/' + kgxArg(s, tab)");
    expect(graph).not.toMatch(/kgxArg\((s|next)\)/);
  });
});
