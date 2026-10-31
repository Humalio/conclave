/**
 * A collaborator with exactly one project sees that project as their Home (
 * "Member console"): the project's screen with what belongs only to Home, no Projects entry and no project level above it;
 * with two or more projects Home stays the list. Static, like console-member-tabs.test.ts: the functions from
 * public/app.js run with the hub calls stubbed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const at = (s: string) => { const i = js.indexOf(`\n${s}`); if (i < 0) throw new Error(`app.js has no ${s}`); return i + 1; };
/* One top-level declaration: a function to its closing brace, a const to the end of its line. */
const fn = (head: string) => { const i = at(head); return js.slice(i, js.indexOf(head.startsWith('const ') ? '\n' : '\n}\n', i) + (head.startsWith('const ') ? 1 : 3)); };
/* A member page from MU_PAGES, as a function of its argument. */
const page = (start: string, end: string) => { const a = js.indexOf(start), b = js.indexOf(end, a); if (a < 0 || b < 0) throw new Error('no ' + start); return `(async function ${js.slice(a + 1, b).trim().replace(/,$/, '').slice('async '.length)})`; };
/* Runs source with the names given; any other free name is a function that returns ''. */
const scoped = (known: Record<string, unknown>, body: string) => {
  const scope = new Proxy({}, { has: (_t, k) => typeof k === 'string' && !(k in globalThis), get: (_t, k) => (k in known ? known[k as string] : () => '') });
  return new Function('SC', `with (SC) { ${body} }`)(scope) as unknown;
};
const kd = (t: string, x = '') => `<h3>${t}</h3>${x}`;
const row = (r: { title?: unknown }) => `<row>${String(r.title ?? '')}</row>`;
const muSole = (MU: unknown) => scoped({ MU }, `${fn('const muSole = ')}\nreturn muSole;`) as () => string | null;
const one = [{ id: 'prj_a', name: 'Alpha' }], two = [...one, { id: 'prj_b', name: 'Beta' }];

describe('which shape the console has', () => {
  it('is one project only when the member sees exactly one', () => {
    expect([muSole({ projects: [] })(), muSole({ projects: one })(), muSole({ projects: two })()]).toEqual([null, 'prj_a', null]);
  });
  it('shows the Projects entry only when it leads somewhere Home does not', () => {
    const hidden = (projects: unknown[], grants = 1, modHid?: string) => {
      const b = { hidden: false, dataset: { modHid } };
      (scoped({ MU: { projects, me: { grants: Array(grants).fill({}) } }, $$: () => [b] },
        `${fn('const muSole = ')}\n${fn('const muNavProjects = ')}\nreturn muNavProjects;`) as () => void)();
      return b.hidden;
    };
    expect([hidden(one), hidden(two), hidden(two, 1, '1'), hidden([], 0)]).toEqual([true, false, true, true]);
  });
  it('knows it before the first page is drawn, whatever its address, and again on every load', () => {
    const enter = fn('async function muEnter('), a = enter.indexOf('MU.projects = me.grants.length'), b = enter.indexOf('muNavProjects();'), c = enter.indexOf('await muRoute(true)');
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(fn('async function muLoadCommon(')).toContain('muNavProjects();');
  });
  it('lands a bare address on Home, and on Vault only with shared folders alone', async () => {
    const to = (me: object, lent: unknown[] = []) => (scoped({ MU: { me }, dlgMine: async () => lent, invMine: async () => [] },
      `${fn('async function muLanding(')}\nreturn muLanding;`) as () => Promise<string>)();
    expect(await to({ grants: [{}], folder_grants: [] })).toBe('');
    expect(await to({ grants: [], folder_grants: [{}] })).toBe('vault');
    expect(await to({ grants: [], folder_grants: [{}] }, [{}])).toBe('');
  });
});

describe('the addresses of one project', () => {
  /** moved: the member goes to another screen while the page loads (muRoute draws again: MU.req moves on). */
  const run = async (src: string, projects: typeof one, moved = false) => {
    const MU = { view: 'x', arg: 'x', req: 1, me: { grants: [] }, projects, teams: {} }, replaced: string[] = [];
    const out = await (scoped({
      MU, muSole: muSole(MU), muLoadCommon: async () => { if (moved) { MU.req++; MU.view = 'msgs'; MU.arg = ''; } }, history: { replaceState: (_s: unknown, _t: string, h: string) => replaced.push(h) },
      MU_PAGES: { home: async () => 'HOME', p: async (a: string) => `PROJECT ${a}` }, muPage: (title: string) => title, muSums: async () => [], muDraftTeams: async () => [],
    }, `return ${src};`) as () => Promise<string>)();
    return { out, MU, replaced };
  };
  it('Home is that project\'s screen', async () => {
    const r = await run(page('\n  async home() {', '\n  async projects() {'), one);
    expect(r.out).toBe('PROJECT prj_a');
    expect([r.MU.view, r.MU.arg]).toEqual(['p', 'prj_a']);
  });
  it('the Projects address becomes Home', async () => {
    const r = await run(page('\n  async projects() {', '\n  async t(id) {'), one);
    expect(r.out).toBe('HOME');
    expect(r.replaced).toEqual(['#m']);
  });
  it('a Home load that ends after the member moved on leaves their screen and its address as they are', async () => {
    const home = await run(page('\n  async home() {', '\n  async projects() {'), one, true);
    expect([home.MU.view, home.MU.arg]).toEqual(['msgs', '']);
    expect(home.out).not.toBe('PROJECT prj_a');
    const projects = await run(page('\n  async projects() {', '\n  async t(id) {'), one, true);
    expect([projects.MU.view, projects.MU.arg]).toEqual(['msgs', '']);
    expect(projects.replaced).toEqual([]);
    expect(projects.out).not.toBe('HOME');
  });
  it('a landing worked out after the member moved on does not take them back', async () => {
    const land = (moved: boolean) => {
      const location = { hash: '' }, replaced: string[] = [];
      const route = scoped({
        location, muLanding: async () => { if (moved) location.hash = '#m/msgs'; return 'vault'; },
        history: { replaceState: (_s: unknown, _t: string, h: string) => { replaced.push(h); throw new Error('stop'); } }, // the rest of the route is not under test
      }, `${fn('async function muRoute(')}\nreturn muRoute;`) as (landing: boolean) => Promise<void>;
      return { go: () => route(true), replaced };
    };
    const still = land(false);
    await expect(still.go()).rejects.toThrow('stop');
    expect(still.replaced).toEqual(['#m/vault']);
    const moved = land(true);
    await moved.go();
    expect(moved.replaced).toEqual([]);
  });
  it('with two projects Home and Projects stay themselves', async () => {
    expect((await run(page('\n  async home() {', '\n  async projects() {'), two)).out).toBe('Home');
    const r = await run(page('\n  async projects() {', '\n  async t(id) {'), two);
    expect(r.out).toBe('Projects');
    expect(r.replaced).toEqual([]);
  });
});

type Opt = { projects?: typeof one; arg?: string; waiting?: number; tasks?: boolean; feed?: boolean; card?: string; fail?: 'summary' | 'blueprint'; status?: number; code?: string; kind?: string };
const muLostCard = scoped({ none: (_i: string, t: string, _ok: boolean, act: string) => `<none>${t}</none>${act}` }, `${fn('const muLostCard = ')}\nreturn muLostCard;`) as (w: string) => string;
async function projectScreen(o: Opt = {}) {
  const projects = (o.projects ?? one).map((p) => ({ ...p, key: 'ALP', kind: o.kind ?? 'implementation', teams: [{ id: 'team_a' }], member_board: false }));
  const MU = { projects, teams: { team_a: { id: 'team_a', name: 'Team A', project_id: 'prj_a' } }, me: {}, ndErr: false };
  const asked: unknown[][] = [], calls: string[] = [];
  const has = (c: string) => (c === 'tasks' ? o.tasks ?? true : c === 'feed' ? o.feed ?? true : c === 'messages');
  const r = await (scoped({
    MU, muSole: muSole(MU), muPid: () => true, muLoadCommon: async () => {}, bpP: (p: string) => '/projects/' + p,
    muLostCard, api: async (u: string) => { calls.push(u); if (o.fail && u.endsWith('/' + o.fail)) throw Object.assign(new Error('The hub did not answer.'), { status: o.status ?? 503, code: o.code }); return u.endsWith('/summary') ? { project: {}, measures: { bars: {} } } : u.endsWith('/blueprint') ? { items: [{ kind: 'summary', key: 'S', title: 'The aim' }] } : u.startsWith('/teams/') ? { team: { board: [] } } : { events: [] }; },
    muHas: (_p: string, c: string) => has(c),
    muNeeds: (p: string) => { asked.push(['rows', p]); return Array(o.waiting ?? 0).fill('<row>'); },
    muNeedsCard: (...a: unknown[]) => { asked.push(['card', ...a]); return o.card ?? (o.waiting ? '<NEEDS>' : ''); },
    muOwnTeams: () => [], muPapersCard: () => '<PAPERS>', muTeamsCard: () => '<TEAMS>', muChannels: () => '<CHANNELS>', muFeed: () => '<FEED>',
    dlgMine: async () => [], dlgMemberHtml: () => '<LENT>', invMine: async () => [], invMemberHtml: () => '<INVITE>', muDraftTeams: async () => [],
    kd, row, esc: String, cap: String, plural: String, planDate: String, muPage: (title: string, body: string, _after: unknown, x: { back: unknown }) => ({ title, body, back: x.back }),
  }, `return ${page('\n  async p(arg) {', '\n  async dec(id) {')};`) as (a: string) => Promise<{ title: string; body: string; back: unknown }>)(o.arg ?? 'prj_a');
  return { ...r, asked, calls };
}

describe('the one project\'s screen', () => {
  it('carries the project\'s tabs with nothing above it', async () => {
    const r = await projectScreen();
    expect(r.title).toBe('Alpha');
    expect(r.back).toBe(false);
    expect(r.body).toContain('data-mu-tab="work"');
    expect(r.body).toContain('data-mu-tab="blueprint"');
  });
  it('starts with invites and everything that waits, then the project, then what belongs only to Home', async () => {
    const r = await projectScreen({ waiting: 2 });
    // Everything the member decides, not only this project's rows, and no second way to the same card.
    expect(r.asked).toEqual([['rows', ''], ['card', '', '', true]]);
    expect(r.body).not.toContain('Answer 2 items');
    const order = ['<LENT><INVITE>', '<NEEDS>', 'The aim', 'mu-nums', '<PAPERS>', '<TEAMS><CHANNELS>'].map((s) => r.body.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(r.body.match(/<NEEDS>/g)).toHaveLength(1);
    expect(r.body).toContain('<div class="mu-stack"><NEEDS></div>');
  });
  it('keeps a card that only informs beside the others, and shows Work in progress when there is no Work tab', async () => {
    const quiet = await projectScreen({ card: '<AWARE>' });
    expect(quiet.body).toContain('<div class="kd-col"><PAPERS><AWARE></div>');
    expect(quiet.body).not.toContain('<FEED>');
    expect(quiet.calls.some((u) => u.startsWith('/work/recent'))).toBe(false);
    const noBoard = await projectScreen({ tasks: false });
    expect(noBoard.body).toContain('<TEAMS><div class="card kd-card"><h3>Work in progress</h3><FEED></div><CHANNELS>');
    expect((await projectScreen({ tasks: false, feed: false })).body).not.toContain('<FEED>');
  });
  it('opens a tab from the project\'s address, still as Home', async () => {
    const r = await projectScreen({ arg: 'prj_a/blueprint' });
    expect(r.back).toBe(false);
    expect(r.body).toMatch(/class="on" aria-selected="true" data-mu-tab="blueprint"/);
    expect(r.body).not.toContain('<CHANNELS>');
  });
  it('with two projects stays a project page under Projects', async () => {
    const r = await projectScreen({ projects: two, waiting: 2 });
    expect(r.back).toEqual(['projects', 'Projects']);
    expect(r.asked).toEqual([['rows', 'prj_a'], ['card', 'prj_a']]);
    expect(r.body).toContain('Answer 2 items');
    for (const only of ['<LENT>', '<INVITE>', '<TEAMS>', '<CHANNELS>']) expect(r.body).not.toContain(only);
  });
});

describe('a part that cannot be read', () => {
  const homeParts = ['<LENT><INVITE>', '<NEEDS>', '<PAPERS>', '<TEAMS><CHANNELS>'];
  it('without the summary, Home still shows, and the summary says it could not be loaded, with Try again', async () => {
    const r = await projectScreen({ waiting: 2, fail: 'summary' });
    for (const s of homeParts) expect(r.body, s).toContain(s);
    expect(r.body).toContain('<none>The project summary could not be loaded.</none><button type="button" class="btn sm" data-mu-retry>Try again</button>');
    expect(r.body).toContain('The aim');                                         // the Blueprint was read
    expect(r.body).not.toContain('mu-nums');                                     // no numbers half read
    expect(r.body).not.toContain('<h3>Next</h3>');
    expect(r.body).not.toContain('<h3>Progress</h3>');
  });
  it('without the Blueprint, Home still shows, and the Blueprint says it could not be loaded, on its tab too', async () => {
    const r = await projectScreen({ waiting: 2, fail: 'blueprint' });
    for (const s of homeParts) expect(r.body, s).toContain(s);
    expect(r.body).toContain('<none>The Blueprint could not be loaded.</none>');
    expect(r.body).not.toContain('mu-nums');
    expect(r.body).toContain('<h3>Progress</h3>');                               // the summary was read
    const tab = await projectScreen({ arg: 'prj_a/blueprint', fail: 'blueprint' });
    expect(tab.body).toContain('The Blueprint could not be loaded.');
    expect(tab.body).not.toContain('The Blueprint is empty');
  });
  it('without the Blueprint, a research project\'s Research tab says it could not be loaded, not an empty grid', async () => {
    const r = await projectScreen({ kind: 'research', arg: 'prj_a/research', fail: 'blueprint' });
    expect(r.body).toMatch(/class="on" aria-selected="true" data-mu-tab="research"/);
    expect(r.body).toContain('<none>The Blueprint could not be loaded.</none><button type="button" class="btn sm" data-mu-retry>Try again</button>');
    expect(r.body).not.toContain('No research lines yet');
    expect(r.body).not.toContain('mu-grid');
  });
  it('without the Blueprint, a link to Research on another kind of project still opens that tab, with the card', async () => {
    const r = await projectScreen({ arg: 'prj_a/research', fail: 'blueprint' });
    expect(r.body).toMatch(/class="on" aria-selected="true" data-mu-tab="research"/);
    expect(r.body).toContain('<none>The Blueprint could not be loaded.</none>');
    expect((await projectScreen({ arg: 'prj_a/research' })).body).not.toContain('data-mu-tab="research"');
  });
  it('a lost login or a module turned off still leaves the page to muDraw, not to a card', async () => {
    await expect(projectScreen({ fail: 'summary', status: 401 })).rejects.toMatchObject({ status: 401 });
    await expect(projectScreen({ fail: 'blueprint', code: 'module_disabled' })).rejects.toMatchObject({ code: 'module_disabled' });
  });
  it('Try again draws the page again', () => {
    expect(js).toContain("document.addEventListener('click', (e) => { if (e.target.closest?.('[data-mu-retry]')) muDraw(false); });");
  });
});

describe('Needs you on the one project\'s screen', () => {
  const card = (aware: number, quiet: boolean) => (scoped({
    MU: { ndErr: false, me: {}, nd: { items: [], awareness: {} } }, muInP: () => () => true, muNeeds: () => [], muAware: () => Array(aware).fill('<aw>'),
    muNdCount: () => 0, kd, none: (_i: string, t: string) => `<none>${t}</none>`, esc: String, overline: String, muCapped: (L: string[]) => L.join(''), plural: String,
  }, `${fn('function muNeedsCard(')}\nreturn muNeedsCard;`) as (p: string, t: string, q: boolean) => string)('', '', quiet);
  it('is not drawn when nothing waits, and is titled for what it holds otherwise', () => {
    expect(card(0, true)).toBe('');
    expect(card(1, true)).toContain('<aw>');
    expect(card(1, true)).not.toContain('Needs you');
    // Home of a member with more projects keeps its title.
    expect(card(1, false)).toContain('Needs you');
  });
});

describe('the shell around it', () => {
  const draw = async (view: string, projects: typeof one, back: unknown) => {
    const els: Record<string, { hidden?: boolean; dataset: Record<string, string> }> = {};
    const navs = ['home', 'projects'].map((n) => ({ dataset: { muNav: n }, on: false, classList: { toggle(_c: string, v: boolean) { navs.find((x) => x.dataset.muNav === n)!.on = v; } }, setAttribute() {}, removeAttribute() {} }));
    const MU = { view, arg: '', req: 0, on: true, projects };
    await (scoped({
      MU, muSole: muSole(MU), MU_PAGES: { [view]: async () => ({ title: 'T', body: 'B', back }) }, window: { scrollTo() {} }, tipIcons() {},
      $: (s: string) => (els[s] ??= { dataset: {}, setAttribute() {} } as never), $$: () => navs,
    }, `${fn('async function muDraw(')}\nreturn muDraw;`) as (top: boolean) => Promise<void>)(false);
    return { back: !els['#muBack']!.hidden, nav: navs.filter((n) => n.on).map((n) => n.dataset.muNav) };
  };
  it('marks Home and shows no way back on the one project\'s screen', async () => {
    expect(await draw('p', one, false)).toEqual({ back: false, nav: ['home'] });
  });
  it('keeps Projects marked, with its way back, among several', async () => {
    expect(await draw('p', two, ['projects', 'Projects'])).toEqual({ back: true, nav: ['projects'] });
  });
});
