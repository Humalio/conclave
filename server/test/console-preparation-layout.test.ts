import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { esc, mdPlain } from '../public/md.js';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const definition = (start: string) => {
  const at = source.indexOf(start);
  return source.slice(at, source.indexOf('\n}', at) + 2);
};
const declarations = source.split('\n').filter((line) => /^const (raw|txt|safeHref|cap|onSearch|keepSearch|PREPARATION_STAGES|PREP_TAB_KEY|OPENED_MORE|moreKey) =/.test(line));
const board = new Function('api', 'esc', 'mdText', 'ic', 'ago', 'overline', 'none', 'S', '$', '$$', 'run', 'post', 'toast', 'openD',
  `${declarations.join('\n')}\n${definition('function row(')}\n${definition('function prepRoute(')}\n${definition('async function preparationBoard(')}\nreturn preparationBoard;`);
const page = { total: 0, tasks: [], projects: [{ id: 'project-1', name: 'Project' }], postponed_total: 0 };
const card = (id: string, stage: string, title = 'Task ' + id) => ({ id, team_id: 'team-1', team_name: 'Team', title, version: 1, preparation: { stage, since: 0 } });
/* The board with the given cards per stage; every other stage is empty. Top-level data (relayed, migrated) comes from the last argument. */
const render = (stages: Record<string, ReturnType<typeof card>[]>, arg = '', top: object = page) => board(
  (url: string) => { const s = /stage=(\w+)/.exec(url)?.[1]; return s ? { tasks: stages[s] || [], total: (stages[s] || []).length } : top; },
  esc, (content: string) => esc(mdPlain(content)), (name: string) => `<svg:${name}>`, () => '1m', (t: string, n?: number, x = '') => `${t}${n === undefined || n === null ? '' : ' · ' + n}${x}`,
  (_i: string, label: string) => `<div class="empty">${label}</div>`,
  { teams: [{ id: 'team-1', project_name: 'Atlas' }, { id: 'team-2', project_name: '' }] },
)(arg);
const sectionIds = (b: string) => [...b.matchAll(/<section class="(?:card prep-sec|prep-sec prep-sec-out)" id="prep-(\w+)"/g)].map((m) => m[1]);

it('keeps the stage switch and search, puts the filters in one Filter menu, and makes the whole card title the task link', async () => {
  const title = 'Review the handoff for a long-running task with several dependencies';
  const { a: toolbar, b, tabRoot } = await render({ ready: [card('task-1', 'ready', title)] }, 'p=project-1');
  expect(tabRoot).toBe(true);
  expect(b).not.toContain('prep-toolbar');
  expect(toolbar).toContain('data-prep-view="preparation"');
  expect(toolbar).toContain('<input type="search" class="inp" aria-label="Search tasks"');
  // Search runs on Enter (the form's submit), so there is no Search button; Project, Tag and Parked are not on the toolbar.
  expect(toolbar).not.toMatch(/>Search<\/button>|<select|data-prep-parked|prep-scope/);
  expect(toolbar).toContain('data-prep-filter aria-haspopup="menu">Filter<span class="prep-n">1</span></button>');
  expect(toolbar).toContain('data-prep-clear>Clear filters</button>');
  expect(b).toContain(`<button type="button" class="prep-title" data-task="team-1|task-1">${title}</button>`);
  expect(b).toContain('<p class="prep-meta"><span>Atlas</span><span aria-hidden="true">·</span><span>1m ago</span></p>');
  expect(b).not.toContain('class="tag"');
  expect(b).not.toContain('>Open</button>');
});

it('shows Clear filters only while a filter is set, and keeps the team when clearing', async () => {
  const team = (await render({ ready: [card('task-1', 'ready')] }, 'team=team-1')).a;
  expect(team).not.toContain('data-prep-clear');
  expect(team).toContain('aria-haspopup="menu">Filter</button>');
  for (const arg of ['team=team-1&q=pump', 'team=team-1&t=ux', 'team=team-1&l=postponed']) expect((await render({}, arg)).a).toContain('data-prep-clear');
  expect(definition('async function preparationBoard(')).toContain("clear.onclick = () => navigate({p:null, t:null, q:null, l:null})");
});

it('lists the projects, the tags and Parked in the Filter menu, with a check on the current choice', async () => {
  const filter = { dataset: {}, onclick: (_e: unknown) => {} };
  let menu: { label?: string; heading?: string; icon?: string; val?: string; fn?: () => void }[] = [];
  (globalThis as { openMenu?: unknown }).openMenu = (items: typeof menu) => { menu = items; };
  const opened: string[] = [];
  const top = { ...page, projects: [{ id: 'project-1', name: 'Project' }, { id: 'project-2', name: 'Other' }], tags: [{ tag: 'ux', name: 'UX' }], postponed_total: 4 };
  const view = await board((url: string) => url.includes('stage=') ? { tasks: [], total: 0 } : top,
    esc, mdPlain, () => '', () => '1m', (t: string) => t, () => '', { teams: [] },
    (sel: string) => sel === '[data-prep-filter]' ? filter : sel === '[data-prep-query]' ? null : {}, () => [],
    (fn: () => unknown) => fn(), async () => ({}), () => {}, (_route: string, arg: string) => opened.push(arg),
  )('team=team-1&t=ux');
  view.after();
  filter.onclick({ currentTarget: filter });
  try {
    expect(menu.filter((m) => m.heading).map((m) => m.heading)).toEqual(['Project', 'Tag']);
    expect(menu.filter((m) => m.label).map((m) => [m.label, m.icon])).toEqual([
      ['All projects', 'check'], ['Project', 'proj'], ['Other', 'proj'], ['All tags', 'tag'], ['UX', 'check'], ['Parked', 'pause']]);
    expect(menu.find((m) => m.label === 'Parked')?.val).toBe('4');
    // One choice per drawn board: each choice opens the board again with the new filters.
    menu.find((m) => m.label === 'Parked')!.fn!();
    expect(opened.at(-1)).toBe('team=team-1&t=ux&l=postponed');
  } finally { delete (globalThis as { openMenu?: unknown }).openMenu; }
});

it('shows Markdown titles as readable text in task links and their accessible actions', async () => {
  const { b } = await render({ ready: [card('task-1', 'ready', '**Review** `draft` <safe> [notes](https://example.test)')] });
  expect(b).toContain('>Review draft &lt;safe&gt; notes</button>');
  expect(b).toContain('aria-label="Start implementation: Review draft &lt;safe&gt; notes"');
  expect(b).not.toContain('**Review**');
});

it('has no stage count tiles, and lists the sections in order, each head with only its dot, title and count', async () => {
  const { b } = await render({ request: [card('r1', 'request')], ready: [card('k1', 'ready')] });
  expect(b).not.toMatch(/prep-strip|prep-tile|data-prep-tile/);
  expect(source).not.toMatch(/prep-strip|prep-tile/);
  expect(sectionIds(b)).toEqual(['ready', 'waiting']);
  // Ready to start: its heading (dot and title, no count) sits above its card.
  expect(b).toContain('<section class="prep-sec prep-sec-out" id="prep-ready"><div class="prep-sec-head"><span class="prep-dot prep-dot-acc" aria-hidden="true"></span><h2 class="prep-sec-t">Ready to start</h2></div><div class="card prep-sec-card">');
  // Drafts and requests: its heading (dot and title, no total) sits above its card, which starts with the rows or project tabs.
  expect(b).toContain('<section class="prep-sec prep-sec-out" id="prep-waiting"><div class="prep-sec-head"><span class="prep-dot prep-dot-idle" aria-hidden="true"></span><h2 class="prep-sec-t">Drafts and requests</h2></div><div class="card prep-sec-card">');
  expect(b).not.toContain('prep-why');
  expect(source).not.toMatch(/Choose which tasks move|You asked for these|Nothing needed from you yet|Edit a draft or mark it ready/);
  // Start top tasks… only once two or more tasks are ready.
  expect(b).not.toContain('data-prep-batch');
  const two = (await render({ ready: [card('k1', 'ready'), card('k2', 'ready')] })).b;
  expect(two).toContain('<h2 class="prep-sec-t">Ready to start</h2><span class="prep-sec-x"><button type="button" class="btn sm" data-prep-batch="team-1">Start top tasks…</button></span></div><div class="card prep-sec-card">');
  expect(b).not.toContain('No tasks.');
});

it('gives a Ready card one visible button, with Order, Park and Discard in its ⋯ menu', async () => {
  const { b } = await render({ ready: [card('k1', 'ready')] });
  const one = b.slice(b.indexOf('data-prep-card="k1"'));
  const acts = one.slice(one.indexOf('class="prep-acts"'), one.indexOf('</div></div>'));
  expect([...acts.matchAll(/<button /g)]).toHaveLength(2);
  expect(acts).toContain('data-prep-go="k1"');
  expect(acts).toContain('class="btn sm pri" data-prep-go="k1"');
  expect(acts).toContain('class="btn sm ic ghost prep-more-btn" data-prep-more="k1" aria-label="More actions for Task k1"');
  expect(acts).not.toMatch(/data-bl=|data-prep-order/);
  const menu = definition('async function preparationBoard(').split('\n').filter((l) => /label:'(Order…|Park|Discard)'/.test(l)).join('\n');
  for (const label of ['Order…', 'Park', 'Discard']) expect(menu).toContain(`label:'${label}'`);
  expect(menu).toMatch(/label:'Discard'[^}]*bad:true[^}]*'discard\|'/);
});

it('lists a relayed request in its own section with a status chip, and holds Back to backlog in its ⋯ menu', async () => {
  const relayed = { ...card('q1', 'ready', 'Export the report'), operator_request: { by_label: 'Ana', source: 'Chat', at: 0 }, status: 'working' };
  const { b } = await render({ request: [card('r1', 'request')] }, '', { ...page, relayed: [relayed] });
  expect(sectionIds(b)).toEqual(['requests', 'waiting']);
  const row = b.slice(b.indexOf('data-prep-card="q1"'));
  const body = row.slice(0, row.indexOf('</section>'));
  expect(body).toContain('data-prep-relayed="1"');
  expect(body).toContain('<span class="prep-chip work">Working</span>');
  expect(body).toContain('Relayed by Ana from Chat');
  expect(body).not.toContain('data-prep-go="q1"');
  expect(body).toContain('data-prep-more="q1"');
  const menu = definition('async function preparationBoard(');
  expect(menu).toContain("label:'Back to backlog'");
  expect(menu).toContain("'demote|'+ref");
});

/* Drafts and requests with four projects (10, 8, 3 and 2 drafts), each project its own team. */
const fourProjects = { CONCLAVE: 10, BOREAL: 8, CEDAR: 3, DUNE: 2 };
const drafts = Object.entries(fourProjects).flatMap(([name, n]) =>
  Array.from({ length: n }, (_, i) => ({ ...card(name + i, 'request', name + ' draft ' + i), team_id: 'team-' + name })));
const renderProjects = (arg = '', top: object = page) => board(
  (url: string) => { const s = /stage=(\w+)/.exec(url)?.[1]; return s === 'request' ? { tasks: drafts, total: drafts.length } : s ? { tasks: [], total: 0 } : top; },
  esc, (content: string) => esc(mdPlain(content)), (name: string) => `<svg:${name}>`, () => '1m', (t: string) => t,
  (_i: string, label: string) => `<div class="empty">${label}</div>`,
  { teams: Object.keys(fourProjects).map((name) => ({ id: 'team-' + name, project_name: name })) },
)(arg);
const tabs = (b: string) => [...b.matchAll(/data-prep-tab="(\w+)">\w+<span class="prep-n">(\d+)<\/span>/g)].map((m) => m[1] + ' ' + m[2]);
const openTab = (b: string) => /aria-selected="true"[^>]*data-prep-tab="(\w+)"/.exec(b)?.[1];
const openPanel = (b: string) => /<div class="prep-tabpanel" id="prepPanel-\d+" role="tabpanel" aria-labelledby="prepTab-\d+">([\s\S]*?)<\/div><\/div>(?=<div class="prep-tabpanel"|<\/section>)/.exec(b)?.[1] ?? '';
const session = (value: string | null) => {
  const store = new Map<string, string>(value === null ? [] : [['prep-drafts-tab', value]]);
  (globalThis as { sessionStorage?: unknown }).sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
};

describe('Drafts and requests tabs', () => {
  afterEach(() => { delete (globalThis as { sessionStorage?: unknown }).sessionStorage; });

  it('gives each project a tab with its count, the busiest first and open, and lists five rows then Show N more', async () => {
    const { b } = await renderProjects();
    expect(tabs(b)).toEqual(['CONCLAVE 10', 'BOREAL 8', 'CEDAR 3', 'DUNE 2']);
    expect(openTab(b)).toBe('CONCLAVE');
    expect(b).toContain('<div class="tabs prep-tabs" role="tablist" aria-label="Projects">');
    expect(b.match(/role="tabpanel"/g)).toHaveLength(4);
    expect(b.match(/role="tabpanel"[^>]*hidden>/g)).toHaveLength(3);
    const panel = openPanel(b);
    expect(panel.match(/data-prep-card="CONCLAVE\d"/g)).toHaveLength(10);
    expect(panel).not.toContain('data-prep-card="BOREAL');
    expect(panel.match(/class="prep-more" hidden/g)).toHaveLength(5);
    expect(panel).toContain('data-prep-showmore="CONCLAVE">Show 5 more</button>');
    // Opened, the project's rows stay open across a refresh: the board draws them shown and without the button (OPENED_MORE).
    expect(source).toContain("const rows = (g) => { const all = OPENED_MORE.has(moreKey('prep|' + g.name));");
    expect(source).toContain("(g.L.length > 5 && !all ? '<button type=\"button\" class=\"prep-showmore\" data-prep-showmore=\"'+esc(g.name)+'\">Show '");
    expect(source).toContain("b.onclick=()=>{OPENED_MORE.add(moreKey('prep|' + b.dataset.prepShowmore));");
    expect(b).not.toContain('prep-grp');
  });

  it('opens the tab picked last in this browser session, and a project named in the address wins', async () => {
    session('BOREAL');
    expect(openTab((await renderProjects()).b)).toBe('BOREAL');
    const named = { ...page, projects: [{ id: 'project-t', name: 'CEDAR' }] };
    expect(openTab((await renderProjects('', named)).b)).toBe('BOREAL');
    const scoped = await board(
      (url: string) => { const s = /stage=(\w+)/.exec(url)?.[1]; return s === 'request' ? { tasks: drafts, total: drafts.length } : s ? { tasks: [], total: 0 } : named; },
      esc, (content: string) => esc(mdPlain(content)), (name: string) => `<svg:${name}>`, () => '1m', (t: string) => t,
      (_i: string, label: string) => `<div class="empty">${label}</div>`,
      { teams: Object.keys(fourProjects).map((name) => ({ id: 'team-' + name, project_name: name })) },
    )('p=project-t');
    expect(openTab(scoped.b)).toBe('CEDAR');
    session('A project that has no drafts now');
    expect(openTab((await renderProjects()).b)).toBe('CONCLAVE');
  });

  it('keeps the picked tab in sessionStorage and switches panels without reloading', () => {
    const after = definition('async function preparationBoard(');
    expect(after).toContain("try { sessionStorage.setItem(PREP_TAB_KEY, tab.dataset.prepTab); } catch {}");
    expect(after).toContain("const panel = document.getElementById(t.getAttribute('aria-controls')); if (panel) panel.hidden = !on;");
    expect(after).toContain('ArrowRight: 1, ArrowLeft: -1, Home: -at, End: tabs.length - 1 - at');
  });

  it('shows no tab bar when every draft is in one project', async () => {
    const { b } = await render({ request: [card('r1', 'request'), card('r2', 'request')] });
    expect(b).not.toContain('prep-tabs');
    expect(b).not.toContain('role="tab"');
    expect(b).toContain('data-prep-card="r1"');
    expect(b).toContain('data-prep-card="r2"');
  });

  it('styles the tabs with tokens only: the selected count in the accent, chips with the 3 px corners', () => {
    const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const rules = css.slice(css.indexOf('/* Drafts and requests: one tab per project'), css.indexOf('.prep-showmore{'));
    expect(rules).toContain('.prep-tabs button[aria-selected=true] .prep-n{background:var(--accent-soft);color:var(--accent-t)}');
    expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(css).toContain('.prep-n{min-width:1.5rem;padding:0 var(--s1);border-radius:var(--r-chip);');
  });
});

it('joins Ready and Parked rows without commas between them', async () => {
  const ready = (await render({ ready: [card('a1', 'ready'), card('a2', 'ready')] })).b;
  expect(ready).not.toMatch(/<\/div>,/);
  const parked = board(
    () => ({ tasks: [card('p1', 'ready'), card('p2', 'ready')], total: 2, projects: [], postponed_total: 2 }),
    esc, (content: string) => esc(mdPlain(content)), (name: string) => `<svg:${name}>`, () => '1m', (t: string) => t, (_i: string, label: string) => label,
    { teams: [] },
  )('l=postponed');
  const out = (await parked).b;
  expect(out).toContain('data-prep-card="p1"');
  expect(out).not.toContain('prep-head');
  expect(out).not.toMatch(/<\/div>,/);
});

it('lists delivery projects when an old URL carries the Parked filter', async () => {
  const task = { ...card('live-1', 'ready', '**Delivery-only**'), status: 'doing' };
  const requested: string[] = [];
  const { b } = await board((url: string) => {
    requested.push(url);
    return url.includes('list=delivery')
      ? { tasks: [task], total: 1, found_total: 0, projects: [{ id: 'delivery', name: 'Delivery project' }] }
      : page;
  }, esc, (content: string) => esc(mdPlain(content)), () => '', () => '1m', (t: string) => t, () => '', { teams: [] })('view=delivery&l=postponed');
  expect(requested.every((url) => !url.includes('list=postponed'))).toBe(true);
  expect(b).toContain('<section class="card">Tasks');
  expect(b).not.toContain('prep-head');
  expect(b).toContain('>Delivery-only</span>');
});

it('returns to the first Ready page after Go and drops Parked when switching modes', async () => {
  const ready = card('task-1', 'ready');
  const go = { dataset: { prepGo: ready.id }, onclick: () => {} };
  const delivery = { dataset: { prepView: 'delivery' }, onclick: () => {} };
  const opened: string[] = [];
  const stubBoard = board(
    (url: string) => url.includes('stage=ready') ? { tasks: [ready], total: 1 } : url.includes('stage=') ? { tasks: [], total: 0 } : page,
    esc, (content: string) => esc(mdPlain(content)), () => '', () => '1m', (t: string) => t, () => '',
    { teams: [] }, (sel: string) => sel === '[data-prep-query]' ? null : {}, (sel: string) => sel === '[data-prep-go]' ? [go] : sel === '[data-prep-view]' ? [delivery] : [],
    (fn: () => unknown) => fn(), async () => ({ cards: [{ note: null }] }), () => {}, (_route: string, arg: string) => opened.push(arg),
  );
  const active = await stubBoard('team=team-1&readyPage=old');
  active.after();
  await go.onclick();
  expect(opened.at(-1)).toBe('team=team-1');
  const parked = await stubBoard('team=team-1&l=postponed&parkedPage=old');
  parked.after();
  delivery.onclick();
  expect(opened.at(-1)).toBe('team=team-1&view=delivery');
});

it('gives Design and Review their own sections between Requests and Drafts and requests', async () => {
  const { b } = await render({ review: [card('v1', 'review')], design: [card('d1', 'design')], request: [card('r1', 'request')] });
  expect(sectionIds(b)).toEqual(['design', 'review', 'waiting']);
  expect(b).toContain('<h2 class="prep-sec-t">In design</h2>');
});

it('shows an empty state when no stage has tasks', async () => {
  const { b } = await render({});
  expect(sectionIds(b)).toEqual([]);
  expect(b).toContain('<div class="empty">No drafts or backlog tasks</div>');
});

it('offers Hide on the earlier-tasks note only while it has no found tasks to open', async () => {
  const plain = (await render({}, '', { ...page, migrated: { n: 12, found: 0 } })).b;
  expect(plain).toContain('12 earlier tasks are ready to start.');
  expect(plain).toContain('data-prep-migrated-hide>Hide</button>');
  const found = (await render({}, '', { ...page, migrated: { n: 12, found: 3 } })).b;
  expect(found).toContain('Open all 3 found tasks now');
  expect(found).not.toContain('data-prep-migrated-hide');
});

it('leaves out the earlier-tasks note when its count is not above what Ready to start lists', async () => {
  const ready = [card('k1', 'ready'), card('k2', 'ready')];
  expect((await render({ ready }, '', { ...page, migrated: { n: 2, found: 0 } })).b).not.toContain('earlier tasks');
  expect((await render({ ready }, '', { ...page, migrated: { n: 1, found: 1 } })).b).not.toContain('earlier tasks');
  expect((await render({ ready }, '', { ...page, migrated: { n: 3, found: 0 } })).b).toContain('3 earlier tasks are ready to start.');
});

it('opens only earlier Ready findings in the board scope and stops when the count changed', async () => {
  const task = card('found', 'ready');
  const tick = { checked: true, onchange: () => {} }, apply = { disabled: false, onclick: () => {} };
  const requests: string[] = [], posted: unknown[] = [], messages: string[] = [];
  let matches = [task];
  const view = await board((url: string) => {
    requests.push(url);
    if (url.includes('migrated=1')) return { tasks: matches };
    if (url.includes('stage=')) return { tasks: [], total: 0 };
    return { ...page, migrated: { n: 1, found: 1 } };
  }, esc, mdPlain, () => '', () => '1m', (t: string) => t, () => '', { teams: [] },
    (sel: string) => sel === '[data-prep-migrate]' ? tick : sel === '[data-prep-migrate-go]' ? apply : sel === '[data-prep-query]' ? null : {},
    () => [], (fn: () => unknown) => fn(), async (_url: string, body: unknown) => { posted.push(body); return { cards: [] }; },
    (m: string) => messages.push(m), () => {},
  )('team=team-1&p=project-1&q=earlier');
  view.after();
  await apply.onclick();
  const filter = new URLSearchParams(requests.at(-1)?.split('?')[1]);
  expect(Object.fromEntries(filter)).toEqual({ limit: '200', team: 'team-1', project: 'project-1', q: 'earlier', list: 'active', stage: 'ready', migrated: '1' });
  expect(posted).toEqual([{ cards: [{ id: 'found', version: 1 }] }]);
  matches = [];
  await apply.onclick();
  expect(posted).toHaveLength(1);
  expect(messages.at(-1)).toMatch(/list of Ready findings changed/);
});
