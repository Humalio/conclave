/** Operator console: searching is not editing, so a screen keeps refreshing after the operator types a search and leaves
 *  the box, with the filter kept; Escape empties the box and the list is whole again. Each screen's own wiring (its
 *  after()), the search box's keys, the refresh guard and the refresh condition are run from app.js against a small page
 *  where events bubble from the box to #dB, as in the browser. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

/** From `start` to the end of the next `end` after it. */
function cut(start: string, end: string, from = 0): string {
  const a = js.indexOf(start, from), b = js.indexOf(end, a + start.length);
  expect(a, start).toBeGreaterThan(-1);
  expect(b, `${start} … ${end}`).toBeGreaterThan(-1);
  return js.slice(a, b + end.length);
}
const line = (start: string) => cut(`\n${start}`, '\n').trim();
/** The body of a view's after(), which wires the screen once it is drawn. */
function after(view: string): string {
  const open = /\n( *)after\(\) \{\n/g;
  open.lastIndex = js.indexOf(`\nVIEWS.${view} = `);
  const m = open.exec(js)!;
  return js.slice(m.index + m[0].length, js.indexOf(`\n${m[1]}},`, m.index + m[0].length));
}

type Handler = (e: unknown) => void;
class El {
  value = ''; innerHTML = ''; isConnected = true; dataset: Record<string, string> = {};
  oninput?: Handler; onchange?: Handler; onsubmit?: Handler; hidden = false; selectionStart = 0; selectionEnd = 0;
  private heard: Record<string, Handler[]> = {};
  constructor(private parent?: El) {}
  addEventListener(type: string, f: Handler) { (this.heard[type] ||= []).push(f); }
  matches(sel: string) { return sel === '[data-search]' ? 'search' in this.dataset : sel === 'input,textarea,select'; }
  contains(el: El): boolean { return el === this || (!!el.parent && this.contains(el.parent)); }
  focus() {}
  closest(sel: string) { return sel === '.csrch' ? this.parent : null; }
  requestSubmit() { this.onsubmit?.({ preventDefault: () => {} }); }
  /** An event on this element, bubbling to its parents until one stops it. */
  fire(type: 'input' | 'change') {
    let stopped = false;
    const e = { target: this, stopPropagation: () => { stopped = true; }, preventDefault: () => {} };
    for (let n: El | undefined = this; n && !stopped; n = n.parent) {
      (type === 'input' ? n.oninput : n.onchange)?.(e);
      n.heard[type]?.forEach((f) => f(e));
    }
  }
}
/** Stands in for whatever else a screen's wiring touches. */
const any: any = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : any), apply: () => any });

/** The console's guard, search helpers, search box keys and refresh condition, with one screen wired on a page: by its own
 *  after(), or by `wire` where something else wires its box. */
function screen(type: string, boxAt: [string, string?], state: Record<string, unknown>, helpers = '', wire?: string) {
  const dB = new El(), found = new Map<string, El>([['#dB', dB]]);
  const $ = (sel: string, root?: El) => { const key = root ? `${sel} in ${[...found].find(([, v]) => v === root)?.[0]}` : sel; if (!found.has(key)) found.set(key, new El(root ?? dB)); return found.get(key)!; };
  const timers: (() => void)[] = [], opened: unknown[][] = [], routes: unknown[][] = [];
  const real: Record<string | symbol, unknown> = {
    $, $$: () => [], document: { activeElement: null as El | null }, DR: { type, arg: '' }, SHEET: null, RQ_POP: null, viewLoading: false, MEM_DRAW: null,
    openD: async (...a: unknown[]) => { opened.push(a); }, focusSel: () => null, setRoute: (...a: unknown[]) => { routes.push(a); }, encodeURIComponent,
    setTimeout: (f: () => void) => timers.push(f), clearTimeout: () => {}, Set, Map, URLSearchParams, String, Object, Boolean, ...state,
  };
  const scope = new Proxy(real, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : any) });
  const guard = cut('\nlet viewEdited = false;', cut('\nconst viewInUse = ', '\n'));
  const refresh = cut('\n    if (!viewLoading && !SHEET && !RQ_POP && REFRESH_VIEWS.has(DR.type)', '\n    }');
  const wired = new Function('scope', `with (scope) {
    ${line('const onSearch = ')}
    ${line('const keepSearch = ')}
    ${line('const csrchMark = ')}
    ${cut('\nfunction csrchKey(', '\n}')}
    ${line('const REFRESH_VIEWS = ')}
    ${guard}
    ${helpers}
    ${wire ?? after(type)}
    return { tick: async () => { ${refresh} }, key: csrchKey };
  }`)(scope) as { tick: () => Promise<void>; key: (e: unknown) => void };
  const box = $(boxAt[0], boxAt[1] ? $(boxAt[1]) : undefined);
  const doc = real.document as { activeElement: El | null };
  return {
    box, opened, routes, found, DR: real.DR as { arg: string }, tick: wired.tick, other: new El(dB),
    /** Type in the box, wait out the pause and press Escape there. */
    typeThenEscape(text: string, between: () => void) {
      doc.activeElement = box; box.value = text; box.fire('input');
      timers.splice(0).forEach((f) => f());
      between();
      wired.key({ target: box, key: 'Escape', preventDefault: () => {}, stopImmediatePropagation: () => {} });
    },
    /** Type in the box, wait out the pause, then leave it: the browser then fires change. */
    async search(text: string) {
      doc.activeElement = box; box.value = text; box.fire('input');
      timers.splice(0).forEach((f) => f());
      await wired.tick();
      expect(opened, 'no redraw under the operator while the box has focus').toEqual([]);
      doc.activeElement = null; box.fire('change');
    },
  };
}

describe('console: a search does not stop the background refresh', () => {
  it('Feedback refreshes after a search, with the search kept', async () => {
    const FB_F = { q: '' };
    const s = screen('feedback', ['.csrch-in', '#fbQ'], { FB_F });
    await s.search(' Tern ');
    await s.tick();
    expect(s.opened).toEqual([['feedback', '', true]]);
    expect(FB_F.q).toBe('tern');
    // The redrawn screen fills the box and narrows its list from the same state.
    expect(js).toContain("chipSearch({ attrs: 'id=\"fbQ\"', label: 'Search reports', value: FB_F.q,");
  });

  it('Directives refreshes after a search, with the search kept in its route', async () => {
    const helpers = [cut('\nconst DIR_OLD_KEYS = ', '\n'), cut('\nfunction dirArgs(', '\n}'), cut('\nfunction dirArgStr(', '\n}'), cut('\nfunction dirSet(', '\n}')].join('\n');
    const s = screen('directives', ['#dlQ'], { arg: '', fa: '', f: { sc: 'hub' } }, helpers);
    await s.search('Tern');
    await s.tick();
    expect(s.DR.arg).toBe('q=tern');
    expect(s.opened).toEqual([['directives', 'q=tern', true]]);
  });


  it('PCs refreshes after a search, with the search kept', async () => {
    const PCF = { q: '' };
    const s = screen('pcs', ['#pcQ'], { PCF });
    await s.search('Tern');
    await s.tick();
    expect(s.opened).toEqual([['pcs', '', true]]);
    expect(PCF.q).toBe('tern');
  });

  /* These search on Enter; what was typed is kept in the route, so the next refresh draws the screen searched. */
  const BP = { f: { q: '', at: 'p2' }, goF: (f: { q: string; at: string }) => `prj|2|q=${f.q}|at=${f.at}`, la: null };
  const onEnter: [string, string, [string, string], Record<string, unknown>, string, string][] = [
    ['Tasks', 'tasks', ['.csrch-in', '#tkQ'], { teamId: 't1', fl: 'review', tg: '' }, 'const tkArg = ', 't1|review||Tern%20Bay'],
    ['Blueprint', 'blueprint', ['.csrch-in', '[data-bp-q] in #dB'], { bpFilters: BP }, '', 'prj|2|q=Tern Bay|at='],
  ];
  for (const [name, type, boxAt, state, helper, route] of onEnter) {
    it(`${name} refreshes after a search typed without Enter, with the search kept in its route`, async () => {
      const s = screen(type, boxAt, state, helper && line(helper));
      await s.search(' Tern Bay ');
      expect(s.routes, 'the address holds the search, in place of the entry it had').toEqual([[type, route, false]]);
      await s.tick();
      expect(s.opened).toEqual([[type, route, true]]);
    });
  }

  it('Access and agents narrows as you type, then refreshes with the search kept in its route', async () => {
    const f: { q?: string } = {}, asked: string[] = [];
    const s = screen('sessions', ['.csrch-in', '#sQ'], { f, all: [], facets: [], body: (q: string) => { asked.push(q); return 'rows'; } }, line('const lsArg = '));
    await s.search('Tern');
    expect([asked, s.found.get('#sB')!.innerHTML, f.q]).toEqual([['Tern'], 'rows', 'Tern']);
    await s.tick();
    expect(s.opened).toEqual([['sessions', 'q=Tern', true]]);
  });

  const prepSearch = (viewLoading = false) => screen('prep', ['[data-prep-query]'], {
    filters: new URLSearchParams('l=postponed&team=team_1&parkedPage=old'), viewLoading,
  }, cut('\nfunction prepRoute(', '\n}'),
  cut("    const query = $('[data-prep-query]');", "\n    $('[data-prep-search]').onsubmit=").split('\n    $(\'[data-prep-search]\')')[0]);
  it('preserves the planning search and scope between refreshes', async () => {
    const s = prepSearch();
    await s.search(' Tern Bay ');
    expect(s.routes).toEqual([['prep', 'l=postponed&team=team_1&q=Tern+Bay', false]]);
    await s.tick();
    expect(s.opened).toEqual([['prep', 'l=postponed&team=team_1&q=Tern+Bay', true]]);
  });
  it('writes no route while another screen is on its way', async () => {
    const s = prepSearch(true);
    await s.search('tern');
    expect([s.routes, s.DR.arg]).toEqual([[], '']);
  });


  it("a directive's agent search: Escape empties the box and shows every agent again", () => {
    const s = screen('directives', ['.csrch-in', '#dagQ in #dirAg'], { dirAgBody: (_c: unknown, f: { q: string }) => `agents for "${f.q}"`, dirAgChips: () => [] },
      cut('\nfunction dirAgBind(', '\n}'), "dirAgBind([], { q: '', at: [], as: '' });");
    const list = () => s.found.get('#dagBody in #dirAg')!.innerHTML;
    s.typeThenEscape('Tern', () => expect(list()).toBe('agents for "tern"'));
    expect([s.box.value, list()]).toEqual(['', 'agents for ""']);
  });

  it('still holds the refresh after a change in a field that is not a search', async () => {
    const s = screen('pcs', ['#pcQ'], { PCF: { q: '' } });
    await s.search('tern');
    s.other.fire('change');
    await s.tick();
    expect(s.opened).toEqual([]);
  });

  it('is one rule for every search box, not a copy on each screen', () => {
    expect(line('const onSearch = ')).toContain("el.dataset.search = '';");
    expect(js).not.toMatch(/q\.addEventListener\('(input|change)'/);
    expect(js).not.toContain("$('#pcQ').addEventListener");
  });
});

/** The Sessions screen drawn from its route, over one session of a project and a team. */
async function sessionsView(arg: string) {
  const session = { agent: { label: 'Field worker', project: 'Tern Bay', role: 'worker' }, live: false, teams: [{ id: 't1', name: 'Tern crew' }], logins: [] };
  const real: Record<string | symbol, unknown> = {
    api: async (path: string) => (path === '/templates' ? { templates: [] } : { sessions: [session] }), esc: (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;'), VIEWS: {},
    S: { keys: [] }, Set, Boolean, Object, String, Promise, encodeURIComponent, decodeURIComponent,
  };
  const scope = new Proxy(real, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : any) });
  const view = new Function('scope', `with (scope) {
    ${['const blDec = ', 'const lsArgOf = ', 'const lsArg = ', 'const lsHas = ', 'const sesFacts = ', 'const sesHay = ', 'const sesMatch = ', 'const keyHay = ', 'const keyGone = ', 'const ACC_TYPE = ', 'const ACC_STATUS = '].map(line).join('\n')}
    ${cut('\nconst lsSugH = ', '\n};')}
    ${cut('\nconst accParts = ', '\n};')}
    ${cut('\nVIEWS.sessions = ', '\n};')}
    return VIEWS.sessions;
  }`)(scope) as (arg: string) => Promise<{ b: string }>;
  return (await view(arg)).b;
}

/** The console's refresh and openD on a Sessions screen with buttons in it: where the focus goes when the screen is
 *  replaced, given where it was when the refresh began and where the operator moved it while the screen was read. */
async function refreshWithFocus(before: string | null, during: string | null) {
  const nowhere = { matches: () => false }, focused: string[] = [];
  const doc = { activeElement: nowhere as unknown };
  const button = (nav: string) => ({ id: '', localName: 'button', attributes: [{ name: 'type', value: 'button' }, { name: 'data-cs-nav', value: nav }], matches: () => false });
  const dB = { id: 'dB', addEventListener: () => {}, contains: (e: unknown) => e !== nowhere, set innerHTML(_html: string) { doc.activeElement = nowhere; } };
  const move = (nav: string | null) => { if (nav) doc.activeElement = button(nav); };
  const real: Record<string | symbol, unknown> = {
    $: (sel: string) => (sel === '#dB' ? dB : sel.startsWith('#dB ') ? { focus: () => focused.push(sel) } : any), $$: () => [],
    document: doc, CSS: { escape: (s: string) => s }, DR: { type: 'sessions', arg: 'q=tern' }, SHEET: null, RQ_POP: null, viewLoading: false, viewRequest: 0, BP_REDIRECT: {},
    VIEWS: { sessions: async () => { move(during); return { t: '', b: '' }; } }, Set, Boolean, String,
  };
  const scope = new Proxy(real, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : any) });
  const refresh = new Function('scope', `with (scope) {
    ${line('const REFRESH_VIEWS = ')}
    ${cut('\nlet viewEdited = false;', cut('\nconst viewInUse = ', '\n'))}
    ${cut('\nconst focusSelIn = ', '\n};')}
    ${line('const focusSel = ')}
    ${cut('\nasync function openD(', '\n}\n')}
    return async () => { ${cut('\n    if (!viewLoading && !SHEET && !RQ_POP && REFRESH_VIEWS.has(DR.type)', '\n    }')} };
  }`)(scope) as () => Promise<void>;
  move(before);
  await refresh();
  return focused;
}

describe('console: Sessions keeps its search suggestions across a refresh', () => {
  const project = 'sessions|p=Tern%20Bay', team = 'sessions|t=Tern%20crew';
  const at = (nav: string) => `#dB button[data-cs-nav="${nav}"]`;

  it('draws them from the search in its route', async () => {
    const drawn = await sessionsView('q=tern');
    expect(drawn).toContain('<div id="sSugBox"><div class="cs-sug" role="listbox"');
    expect(drawn).toContain(`data-cs-nav="${project}"`);
    expect(drawn).toContain(`data-cs-nav="${team}"`);
    expect(await sessionsView('')).toContain('<div id="sSugBox"></div>');
  });

  it('keeps the focus on a suggestion', async () => {
    expect(await refreshWithFocus(project, null)).toEqual([at(project)]);
  });

  it('keeps the focus on the suggestion the operator moved to while the screen was read', async () => {
    expect(await refreshWithFocus(project, team), 'from one suggestion to the next').toEqual([at(team)]);
    expect(await refreshWithFocus(null, project), 'onto the first one').toEqual([at(project)]);
  });
});
