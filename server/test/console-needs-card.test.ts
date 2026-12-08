/**
 * Home's Needs you card (docs/dashboard-ux.md, Home): one card with the tabs Act, Decide, Alerts and Later, rows in the Needs you
 * page's order with their one-line why and one main action, about eight rows and then a row that opens the page. Static, like
 * console-home-needs.test.ts: the card's functions from public/app.js run in a function sandbox with small stubs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const a = js.indexOf('const NYC_N = 8'), b = js.indexOf("document.addEventListener('click', (e) => { const b = e.target.closest?.('#nycSeg");
const QA = js.indexOf('const NYQ = {}'), QB = js.indexOf('const nyqRedraw'), GA = js.indexOf('/* Rows that share a kind and its one-click action'), GB = js.indexOf('function nyBtns(');
// the quick-action helpers the rows use (public/app.js: nyqAct, nyqBtn, nyqLive, nyFold), without their click and polling code
const CARD = js.slice(QA, QB) + js.slice(GA, GB) + js.slice(a, b);
const none = js.slice(js.indexOf('const none = '), js.indexOf('\n', js.indexOf('const none = ')));
const esc = (x: unknown) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

type Row = Record<string, any>;
const ny = (id: string, kind: string, tier: number, title: string, actions: Row[] = [{ id: 'approve', label: 'Approve', tone: 'ok' }]): Row =>
  ({ id, kind, tier, why: `why ${id}`, title, actions, quick: actions.find((a) => !a.input)?.id ?? null, open: { kind: 'x', id }, source: { version: '1' }, at: 0 });
const bl = (n: number) => ny(`backlog:t${n}`, 'backlog', 3, `Task ${n}`, [{ id: 'accept', label: 'Accept', tone: 'ok' }, { id: 'discard', label: 'Discard' }]);

function card(S: Row, opts: { tab?: string; tag?: string } = {}) {
  const el = () => ({ textContent: '', innerHTML: '', hidden: false, dataset: {} as Record<string, string> });
  const D: Record<string, ReturnType<typeof el>> = { '#blCard': el(), '#blH': el(), '#blN': el(), '#blL': el(), '#nycSeg': el(), '#blTag': el() };
  const fn = new Function('S', '$', 'ic', 'esc', 'row', 'none', 'htmlIf', 'BL_UI', 'urgent', 'nyBtns', 'awBtns', 'laterRow', 'nyKind', 'nyUntil', 'ago', 'nyLead', 'mdPlain', 'nyOpenAttr', 'nyActAttrs', 'plural', 'nySum',
    `const NYC_UI = { tab: ${JSON.stringify(opts.tab || '')} };\n${CARD.replace('const NYC_N = 8, NYC_UI = { tab: \'\' };', 'const NYC_N = 8;')}\nreturn renderNeedsCard;`)(
    S, (q: string) => D[q] ?? null, () => '', esc, (r: Row) => `<div class="r" ${r.extra || ''} ${Object.entries(r.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(' ')}>${r.title}|${r.meta}|${r.trail || ''}</div>`,
    (_i: string, l: string) => `<p class="none">${l}</p>`, (e: { innerHTML: string }, h: string) => { e.innerHTML = h; }, { tag: opts.tag || '' }, () => [],
    () => '<b>btns</b>', () => '<b>aw</b>', (r: Row) => `<div class="later">${r.id}</div>`, () => ['Kind', 'x'], () => '', () => '1m', () => '', (x: string) => x, () => 'data-open', () => '', (n: number, w: string) => n + ' ' + w + (n === 1 ? '' : 's'), (r: Row) => r.summary || '') as () => void;
  fn();
  return D;
}
const S0 = (items: Row[], extra: Row = {}) => ({ me: { role: 'admin' }, ny: { items, total: items.length, awareness: { total: 0, items: [] }, later: { total: 0, items: [] }, ...extra }, bl: { tasks: [], tags: [] }, teams: [] });
const tabs = (D: Record<string, { innerHTML: string }>) => [...D['#nycSeg']!.innerHTML.matchAll(/data-v="(\w+)" class="(on)?[^"]*"[^>]*>\w+ <span class="tabn">(\d+)/g)].map((m) => [m[1], Number(m[3]), !!m[2]]);

describe('Home: the Needs you card', () => {
  it('replaces the Backlog card in the same place: title and count, the four tabs, and the tag filter on the right of one header row', () => {
    // Hidden until the list is read, so an empty card never flashes.
    expect(html).toMatch(/<article class="card bl-card w-bl" id="blCard" aria-labelledby="blH" hidden>\r?\n\s*<div class="hd"><h2 id="blH">Needs you<\/h2><span class="meta" id="blN"><\/span><div class="seg ny-seg" id="nycSeg"[^>]*><\/div><div class="grow"><\/div><span id="blTag"><\/span><\/div>/);
    expect(html).not.toContain('All backlog');
    expect(js).toContain("{ id: 'blCard', render: renderNeedsCard }");
    expect(js).not.toContain('renderBacklog');
  });

  it('Act holds tiers 1 and 2, Decide tier 3 and the backlog; each tab counts its rows, and Act is the default when it has rows', () => {
    const D = card(S0([ny('a', 'access_request', 1, 'Safety'), ny('b', 'unblock', 2, 'Stopped'), ny('c', 'question', 3, 'Decide this'), bl(1), bl(2)]));
    expect(tabs(D)).toEqual([['act', 2, true], ['decide', 3, false], ['alerts', 0, false], ['later', 0, false]]);
    expect(D['#blN']!.textContent).toBe('5');
    const L = D['#blL']!.innerHTML;
    expect(L).toContain('Safety|why a');
    expect(L).toContain('Stopped');
    expect(L).not.toContain('Decide this');
    expect(L).not.toContain('Task 1');
  });

  it('Decide is the default with nothing in Act; its rows keep the page order and a backlog task has Accept inline', () => {
    const D = card(S0([ny('c', 'question', 3, 'Decide this', [{ id: 'answer', label: 'Answer', input: true }]), bl(1)]));
    expect(tabs(D).map((t) => t[2])).toEqual([false, true, false, false]);
    const L = D['#blL']!.innerHTML;
    expect(L.indexOf('Decide this')).toBeLessThan(L.indexOf('Task 1'));
    expect(L).toContain('>Answer</button>');
    expect(L).toContain('data-ny="backlog:t1|1|accept"');
    expect(L).toContain('>Accept</button>');
    expect(L).not.toContain('Discard');
  });

  it('shows about eight rows, then "All N on Needs you" that opens the page', () => {
    const D = card(S0([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(bl)), { tab: 'decide' });
    const L = D['#blL']!.innerHTML;
    expect(L.match(/class="r"/g)).toHaveLength(9); // eight rows and the page row
    expect(L).toContain('All 10 on Needs you');
    expect(L).toContain('data-go="needs"');
    expect(L).not.toContain('Task 9');
  });

  it('Alerts counts For awareness plus the other open alerts, and opens the page at For awareness; Later opens it at Later', () => {
    const S = S0([bl(1)], { awareness: { total: 1, items: [{ id: 'aw1', kind: 'stalled', title: 'Quiet', open: null, actions: [], source: {}, at: 0 }] }, later: { total: 3, items: [{ id: 'l1' }, { id: 'l2' }, { id: 'l3' }] } });
    const D = card(S, { tab: 'alerts' });
    expect(tabs(D)).toEqual([['act', 0, false], ['decide', 1, false], ['alerts', 1, true], ['later', 3, false]]);
    const D2 = card(S, { tab: 'later' });
    expect(D2['#blL']!.innerHTML).toContain('<div class="later">l1</div>');
  });

  it('draws no card when nothing waits, nor before the list is read', () => {
    expect(card(S0([]))['#blCard']!.hidden).toBe(true);
    expect(card({ ...S0([]), ny: null })['#blCard']!.hidden).toBe(true);
    expect(card({ ...S0([]), ny: null, nyErr: true })['#blCard']!.hidden).toBe(true);
  });

  it('shows the card, titled Needs you, at the draw that brings an item', () => {
    const D = card(S0([bl(1)]));
    expect(D['#blCard']!.hidden).toBe(false);
    expect(D['#blH']!.textContent).toBe('Needs you');
    expect(D['#nycSeg']!.hidden).toBe(false);
    expect(tabs(D)).toHaveLength(4);
  });

  const quiet = { id: 'aw1', kind: 'stalled', title: 'Quiet', open: null, actions: [], source: {}, at: 0 };
  it('with only alerts the card is For awareness, with no tab strip and no empty line', () => {
    const D = card(S0([], { awareness: { total: 1, items: [quiet] } }), { tab: 'act' });
    expect(D['#blCard']!.hidden).toBe(false);
    expect([D['#blH']!.textContent, D['#blN']!.textContent, D['#nycSeg']!.hidden]).toEqual(['For awareness', '1', true]);
    expect(D['#blL']!.innerHTML).toContain('Quiet');
    expect(D['#blL']!.innerHTML).not.toContain('Nothing needs you');
  });

  it('with only set-aside rows the card is Later; with alerts too it keeps those two tabs', () => {
    const later = { total: 2, items: [{ id: 'l1' }, { id: 'l2' }] };
    const D = card(S0([], { later }));
    expect([D['#blH']!.textContent, D['#blN']!.textContent, D['#nycSeg']!.hidden]).toEqual(['Later', '2', true]);
    expect(D['#blL']!.innerHTML).toContain('<div class="later">l1</div>');
    const both = card(S0([], { later, awareness: { total: 1, items: [quiet] } }));
    expect(both['#blH']!.textContent).toBe('For awareness');
    expect(tabs(both)).toEqual([['alerts', 1, true], ['later', 2, false]]);
  });

  it('an empty tab of a card with work still says so, with the Later count', () => {
    const D = card(S0([bl(1)], { later: { total: 2, items: [] } }), { tab: 'act' });
    expect(D['#blL']!.innerHTML).toContain('Nothing needs you');
    expect(js).toContain('${D.later} later</button>');
  });

  it('draws again after an action and on every refresh, and the tag filter is a select that narrows Decide', () => {
    expect(js).toContain('renderAlerts(); renderNeedsCard();');
    expect(js).toContain("if (e.target.id === 'nyTag') tagPick('home|' + e.target.value);");
    const ready = (n: number) => ny('backlog:team' + n, 'backlog', 3, 'Team ' + n + ' ready', []);
    const D = card({ ...S0([ready(1), ready(2)]), bl: { tasks: [{ id: 't2', team_id: 'team2' }], tags: [{ tag: 'thermal', n: 1 }] } }, { tab: 'decide', tag: 'thermal' });
    expect(D['#blL']!.innerHTML).toContain('Team 2 ready');
    expect(D['#blL']!.innerHTML).not.toContain('Team 1 ready');
    expect(D['#blTag']!.innerHTML).toContain('<select class="sel" id="nyTag"');
  });

  it('on a phone the header wraps, the tabs take their own row and scroll inside it, nothing scrolls sideways', () => {
    expect(css).toMatch(/\.bl-card>\.hd\{flex-wrap:wrap\}/);
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.ny-seg\{order:5;flex:1 1 100%;width:100%\}/);
    expect(css).toContain('.seg{display:flex;height:36px;padding:2px;background:var(--panel-2);border-radius:var(--r-md);max-width:100%;overflow-x:auto');
  });

  it('the banner keeps the single top item and has no "N more" row', () => {
    const r = js.slice(js.indexOf('function renderAlerts('), js.indexOf('\n}\n', js.indexOf('function renderAlerts(')));
    expect(r).not.toContain(' more`');
    expect(r).toContain('aria-label="Most urgent"');
    expect(none).toBeTruthy();
  });

  it('Drafts & Backlog keeps its own Parked filter, separate from Needs you', () => {
    expect(js).toContain("label:'Parked', icon:parked ? 'check' : 'pause', val:String(parked ? data.total : data.postponed_total), fn:() => navigate({l:parked ? null : 'postponed'})");
    expect(js).not.toContain("$$('#nycSeg button')");
  });
});

describe('Home: quick actions in the rows', () => {
  const old = (n: number): Row => ({ ...ny(`connector_old:pc${n}`, 'connector_old', 1, `PC ${n} runs an old connector`, [{ id: 'update', label: 'Update now', confirm: `Update PC ${n} to 1.0.1?`, body: { kind: 'update', version: '1.0.1' } }]), quick: 'update', reach: 10 * n, source: { version: '0.9' } });
  it('an old connector row has Update now armed with the version, and Open as the small icon beside it', () => {
    const h = card(S0([old(1)]))['#blL']!.innerHTML;
    expect(h).toContain('connector_old:pc1|0.9|update');
    expect(h).toContain('Yes, update to 1.0.1');
    expect(h).toContain('Update now');
    expect(h).not.toContain('data-nyq-all');
  });
  it('three old connector rows fold into one group row with Update all, a disclosure and the rows inside', () => {
    const h = card(S0([old(1), old(2), old(3)]))['#blL']!.innerHTML;
    expect(h).toContain('3 PCs run an old connector');
    expect(h).toContain('Update to 1.0.1 · 60 agents back on a supported version');
    expect(h).toContain('data-nyq-all="connector_old:pc1|0.9|update,connector_old:pc2|0.9|update,connector_old:pc3|0.9|update"');
    expect(h).toContain('Yes, update 3 PCs to 1.0.1');
    expect(h).toContain('data-nyq-disc');
    expect(h).toMatch(/class="ny-grp-kids" hidden/);
    expect(h.match(/data-nyq="connector_old:pc/g)).toHaveLength(3);
  });
  it('the update is followed in the row: sent, updating, done, or the reason it failed with a way to try again; no modal', () => {
    for (const t of ['Update sent', 'const message = cnUpdateText(a);', 'a.state === q.state && message === q.text', 'data-nyq-retry', "await post('/needs-you/act', { id, version, action });"]) expect(js, t).toContain(t);
    expect(js).toContain('if (NYQ[r.id]) return nyqLive(r);');
  });
});
