/**
 * Operator console, Work → Directives (docs/directives.md#the-directives-screen): the suggestions inbox reviewed one by one,
 * the scope tree (Where rules apply: the whole hub, each project and its teams; a picker on a phone) and, for the chosen
 * scope, the rules in effect there grouped by category in the order agents apply them, each with its scope badge, reach and
 * switch. Static, like console-directive-detail.test.ts: it reads public/app.js and runs the screen's pieces with stubs; the
 * layout check draws them with style.css in a headless browser when one is installed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER, drawn } from './headless-browser.js';
import { mdPlain } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
/* One top-level declaration of app.js, up to the next one. */
const decl = (head: string) => {
  const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1);
  const rest = js.slice(i + head.length), m = /\n(?=const |function |async function |let |\/\*|\/\/|VIEWS\.)/.exec(rest);
  return js.slice(i, i + head.length + (m ? m.index : rest.length));
};
const fnSrc = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
const view = (() => { const i = js.indexOf('VIEWS.directives = async'); expect(i).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n};\n', i)); })();

const PIECES = ['const esc = ', 'const ic = ', 'const plural = ', 'const cap = ', 'const pill = ', 'const none = ', 'const emptyAct = ', 'const subTabs = ', 'const RID = ', 'const fbArea = ', 'const dirProj = ',
  'const DIR_CATS = ', 'const DIR_CAT_LABEL = ', 'const dirCatOpts = ', 'const dirCatField = ', 'const dirFirstLine = ', 'const dirTarget = ', 'const DIR_OLD_KEYS = ', 'function dirArgs(', 'function dirArgStr(',
  'const dirScParts = ', 'const DIR_V = ', 'const dirLiveTeams = ', 'const dirRoleTeam = ', 'const dirTeamProject = ', 'function dirInside(', 'function dirWaiting(', 'function dirNodes(', 'const dirNodeName = ', 'const dirOpen = ',
  'function dirTreeHtml(', 'function dirAgentBox(', 'const dirPickHtml = ', 'const DIR_RANK = ', 'const DIR_BADGE = ', 'function dirShape(', 'const dirByPrecedence = ', 'const dirAgentsLine = ', 'async function dirScope(',
  'const libState = ', 'const LIB_LEGEND = ', 'const libRetireText = ', 'function dirRuleRow(', 'const dirShown = ', 'function dirMainHtml(', 'function dirSuggestions(', 'function dirInboxHtml(', 'function dirDiff(', 'function dirSgHtml('].map(decl).join('\n');

type Row = Record<string, unknown>;
const TEAMS = [
  { id: 'team_a', name: 'Developers', project_id: 'prj_g', agent_ids: ['agent_1', 'agent_2'], status: 'active' },
  { id: 'team_b', name: 'Platform', project_id: 'prj_g', agent_ids: ['agent_3'], status: 'active' },
  { id: 'team_c', name: 'Old team', project_id: 'prj_g', agent_ids: [], status: 'done' },
  { id: 'team_d', name: 'Twins', project_id: 'prj_t', agent_ids: ['agent_4'], status: 'active' },
];
const PROJ = [{ id: 'prj_g', key: 'ORC', name: 'ORCHARD', status: 'active', agent_ids: ['agent_1', 'agent_2', 'agent_3'] },
  { id: 'prj_t', key: 'LAN', name: 'LANTERN', status: 'active', agent_ids: ['agent_4'] }, { id: 'prj_x', key: 'OLD', name: 'Closed one', status: 'closed', agent_ids: [] }];
const dir = (id: string, title: string, scope_kind: string, scope_ref: string | null, x: Row = {}): Row => ({ id, title, body: `${title}.`, scope_kind, scope_ref, scope_label: `${scope_kind} ${scope_ref ?? ''}`.trim(),
  reach_label: '', category: null, tags: [], agents: 2, current: 2, outdated: 0, reviewed_at: 1, reported_by: null, version: 1, created_at: 1, updated_at: 1, ...x });
const REG = dir('dir_reg', 'Commit rules', 'agent', 'agent_3', { reported_by: 'agent_3', reported_by_label: 'Platform dev', reviewed_at: null, key: 'commit rules', created_at: 5 });
const LIST = {
  directives: [dir('dir_hub', 'Writing for the operator', 'hub', null, { category: 'communication' }), dir('dir_pg', 'Check the whole story', 'project', 'prj_g', { category: 'process' }),
    dir('dir_ta', 'Writing for Ada', 'team', 'team_a', { category: 'communication' }), dir('dir_role', 'What the reviewer checks', 'role', 'team_a|reviewer', { category: 'process' }),
    dir('dir_a1', 'Only agent one', 'agent', 'agent_1'), dir('dir_tb', 'Platform rule', 'team', 'team_b'), dir('dir_pt', 'Twin rule', 'project', 'prj_t'), REG],
  reports: [{ id: 'drp_1', revision_id: 'dir_ta', agent_id: 'agent_1', agent_label: 'Dev one', team_id: 'team_a', team_label: 'Developers', title: 'Writing for  Ada!', summary: 'Shorter is kinder', text: 'Writing for Ada.\nOutcome first.', source: 'mcp', created_at: 3, status: 'open' },
    { id: 'drp_2', agent_id: 'agent_9', agent_label: 'Solo', team_id: null, team_label: null, title: 'Name files plainly', summary: '', text: '', source: 'mcp', created_at: 2, status: 'open' }],
  unreviewed: [REG],
};
/* The screen's pieces with a hub of two projects (ORCHARD with two live teams and a done one, LANTERN) and a closed one. */
const load = (apiResult: Row = {}) => {
  const calls: string[] = [];
  const stubs = { mdPlain, S: { teams: TEAMS }, ago: (t: number) => `t${t}`, AG: (id: string) => ({ label: `label of ${id}` }), api: async (p: string) => { calls.push(p); return apiResult; } };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const H = new Function(...Object.keys(stubs), `let DIR_PROJ = ${JSON.stringify(PROJ)};\n${PIECES}\nDIR_V.list = ${JSON.stringify(LIST)};
    return { dirArgs, dirArgStr, dirNodes, dirTreeHtml, dirPickHtml, dirScope, dirRuleRow, dirMainHtml, dirSuggestions, dirInboxHtml, dirDiff, dirSgHtml, dirShape, DIR_V };`)(...Object.values(stubs));
  return { H, calls };
};
const F = (x: Row = {}) => ({ st: 'active', sc: 'hub', v: '', c: '', q: '', ...x });

describe('Directives screen: the route', () => {
  const { H } = load();
  it('reads the scope, In effect here / Only this …, the category, the search and Retired', () => {
    expect(H.dirArgs('')).toEqual(F());
    expect(H.dirArgs('retired')).toEqual(F({ st: 'retired' }));
    expect(H.dirArgs('sc=team:team_a&v=own&c=process&q=git')).toEqual(F({ sc: 'team:team_a', v: 'own', c: 'process', q: 'git' }));
    expect(H.dirArgs('sc=project:prj_g&c=none')).toEqual(F({ sc: 'project:prj_g', c: 'none' }));
    // "See as one agent" routes to an agent scope.
    expect(H.dirArgs('sc=agent:agent_1')).toMatchObject({ sc: 'agent:agent_1' });
    for (const bad of ['zz=1', 'sc=team:bad!', 'sc=planet', 'v=all', 'c=nope', 'nonsense']) expect(H.dirArgs(bad), bad).toBeNull();
    expect(H.dirArgStr(F({ sc: 'team:team_a', v: 'own', q: 'git' }))).toBe('sc=team%3Ateam_a&v=own&q=git');
    expect(H.dirArgStr(F())).toBe('');
    expect(H.dirArgStr(F({ st: 'retired' }))).toBe('retired');
    expect(js).toContain('directives: (a) => !!dirArgs(a)');
  });
  it('accepts the keys the old list wrote, so old links still open the screen; a rule page\'s tag link becomes the search', () => {
    expect(H.dirArgs('rd=behind&g=cat&d=dir_x&aq=ops&at=team_a&as=unread')).toEqual(F());
    expect(H.dirArgs('sc=team')).toEqual(F());
    expect(H.dirArgs('t=git')).toEqual(F({ q: 'git' }));
  });
});

describe('Directives screen: the scope tree', () => {
  it('lists the whole hub, then each open project and its live teams, with rules in force and waiting suggestions', () => {
    const { H } = load();
    const N = H.dirNodes(F()).map((x: Row) => [x.label, x.lvl, x.n, x.w]);
    expect(N).toEqual([
      ['Whole hub', 0, 1, 1], // the hub-wide rule; the report from an agent in no team
      ['ORCHARD', 1, 6, 2], // its own, its teams', roles' and agents' rules; Developers' report and Platform's registered rule
      ['Developers', 2, 3, 1],
      ['Platform', 2, 2, 1],
      ['LANTERN', 1, 1, 0],
      ['Twins', 2, 0, 0],
    ]);
  });
  it('marks the chosen node, names the counts for screen readers and ends with the "See as one agent" box', () => {
    const { H } = load();
    const h = H.dirTreeHtml(F({ sc: 'team:team_a' }));
    expect(h).toContain('<nav class="card dir-tree" id="dlTree" aria-label="Where rules apply"><div class="dir-tl">Where rules apply</div>');
    expect(h).toContain('class="dir-node l2 on" data-dsc="team:team_a" data-dup="project:prj_g" aria-label="Developers: 3 rules in force, 1 suggestion waiting" aria-current="true"');
    expect(h).toContain('<span class="dir-node-w" aria-hidden="true">2</span><span class="dir-node-c" aria-hidden="true">6</span>');
    expect(h).toContain('<div class="dir-agent" id="dlAgent"><button type="button" class="lnk" data-dagent aria-haspopup="dialog"><svg class="i "><use href="#i-user"/></svg>See as one agent</button></div></nav>');
    // While an agent is chosen, the box names it, with Change.
    expect(H.dirTreeHtml(F({ sc: 'agent:agent_1' }))).toContain('<div class="dir-agent on" id="dlAgent"><span>Seeing as <b>label of agent_1</b></span><button type="button" class="lnk" data-dagent aria-haspopup="dialog">Change</button></div></nav>');
    expect(h).not.toContain('Old team');
    expect(h).not.toContain('Closed one');
  });
  it('a fresh visit shows the whole hub open with its projects folded; a caret opens one; the name still selects', () => {
    const { H } = load();
    const fresh = H.dirTreeHtml(F());
    // Whole hub has no caret and is always open: every open project shows, no team does.
    expect(fresh).toContain('<button type="button" class="dir-node l0 on" data-dsc="hub"');
    expect(fresh).not.toContain('data-dtw="hub"');
    for (const p of ['prj_g', 'prj_t']) expect(fresh).toContain(`data-dsc="project:${p}"`);
    expect(fresh).not.toMatch(/data-dsc="team:/);
    // Each project with teams carries a caret, folded, named for what it does, before its name.
    expect(fresh).toContain('<div class="dir-nrow"><button type="button" class="dir-tw" data-dtw="project:prj_g" aria-expanded="false" aria-label="Open ORCHARD"><svg class="i "><use href="#i-chev"/></svg></button><button type="button" class="dir-node l1" data-dsc="project:prj_g"');
    // Opened (the caret's click, kept for this visit): its live teams show, and the caret says it folds.
    H.DIR_V.open.set('project:prj_g', true);
    const opened = H.dirTreeHtml(F());
    expect(opened).toContain('data-dtw="project:prj_g" aria-expanded="true" aria-label="Fold ORCHARD"><svg class="i open">');
    expect(opened).toContain('data-dsc="team:team_a" data-dup="project:prj_g"');
    expect(opened).toContain('data-dsc="team:team_b" data-dup="project:prj_g"');
    expect(opened).not.toContain('data-dsc="team:team_d"'); // LANTERN stays folded
    H.DIR_V.open.set('project:prj_g', false);
    expect(H.dirTreeHtml(F())).not.toMatch(/data-dsc="team:/);
  });
  it('the selected scope\'s path stays open (a team from a link or a reload), unless its caret folded it on this visit', () => {
    const { H } = load();
    const h = H.dirTreeHtml(F({ sc: 'team:team_d' }));
    expect(h).toContain('data-dtw="project:prj_t" aria-expanded="true"');
    expect(h).toContain('class="dir-node l2 on" data-dsc="team:team_d"');
    expect(h).toContain('data-dtw="project:prj_g" aria-expanded="false"'); // another project stays folded
    H.DIR_V.open.set('project:prj_t', false);
    expect(H.dirTreeHtml(F({ sc: 'team:team_d' }))).toContain('data-dtw="project:prj_t" aria-expanded="false"');
  });
  it('the screen folds and opens in place by the caret or Right and Left, and forgets it on a new visit', () => {
    expect(view).toContain("DIR_V.open.clear(); }");
    expect(view).toContain("const t = e.target.closest('[data-dtw]'); if (t) { dirFold(t.dataset.dtw, t.getAttribute('aria-expanded') !== 'true', '[data-dtw]'); return; }");
    expect(view).toContain("if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;");
    expect(view).toContain("else if (up && e.key === 'ArrowLeft') { e.preventDefault(); dirFold(up, false, '[data-dsc]'); }");
    expect(view).toContain("$('#dlTree').outerHTML = dirTreeHtml(cur);");
    expect(css).toContain('.dir-tw .i.open{transform:rotate(90deg)}');
  });
  it('is one picker on a phone, an agent chosen elsewhere included', () => {
    const { H } = load();
    const h = H.dirPickHtml(F({ sc: 'agent:agent_1' }));
    expect(h).toContain('<select class="sel fill" id="dlPick">');
    expect(h).toContain('<option value="project:prj_g">   ORCHARD · 6 · 2 waiting</option>');
    expect(h).toContain('<option value="agent:agent_1" selected>label of agent_1 · 1</option>');
  });
});

/* GET /api/teams/team_a/directives: the team's own, its role's, the project's and the hub's, and a hub rule kept off it. */
const TEAM_VIEW = { directives: [
  dir('dir_hub', 'Writing for the operator', 'hub', null, { group: 'hub', exempt_here: null, category: 'communication', created_at: 1 }),
  dir('dir_off', 'Log every call', 'hub', null, { group: 'hub', exempt_here: { id: 'dex_1', kind: 'team', label: 'team Developers', own: true }, agents: 0, current: 0, created_at: 2 }),
  dir('dir_pg', 'Check the whole story', 'project', 'prj_g', { group: 'project', scope_label: 'project ORCHARD', exempt_here: null, category: 'process', created_at: 1 }),
  dir('dir_ta', 'Writing for Ada', 'team', 'team_a', { group: 'team', exempt_here: null, category: 'communication', current: 1, outdated: 1, created_at: 3 }),
  dir('dir_role', 'What the reviewer checks', 'role', 'team_a|reviewer', { group: 'role', exempt_here: null, category: 'process', agents: 1, current: 1, created_at: 4 }),
] };

describe('Directives screen: what is in effect at a scope', () => {
  it('a team: what its agents follow, its own first, then the project\'s and the hub\'s, a kept-off rule last', async () => {
    const { H, calls } = load(TEAM_VIEW), f = F({ sc: 'team:team_a' });
    const M = await H.dirScope(f);
    expect(calls).toEqual(['/teams/team_a/directives']);
    expect(M.head).toBe('ORCHARD · Developers');
    expect(M.sub).toBe("What the team's 2 agents follow: 2 of its own, 2 inherited from the project and the hub; 1 kept off here.");
    expect(M.seg).toBe('Only this team');
    expect(M.scope).toEqual({ kind: 'team', ref: 'team_a' });
    expect(M.rows.map((d: Row) => [d.id, d.inherited, d.on])).toEqual([['dir_role', '', true], ['dir_ta', '', true], ['dir_pg', 'ORCHARD', true], ['dir_hub', 'the whole hub', true], ['dir_off', '', false]]);
    expect(M.rows.find((d: Row) => d.id === 'dir_role').meta).toBe('Reviewers only · What the reviewer checks.');
    expect(M.rows.find((d: Row) => d.id === 'dir_off').meta).toBe('Kept off here');
  });
  it('a project asks the project view; an unknown scope falls back to the whole hub', async () => {
    const pv = { project: { id: 'prj_g', key: 'ORC', name: 'ORCHARD' }, agents: 3, directives: [dir('dir_hub', 'Hub', 'hub', null, { group: 'hub', exempt_here: null }), dir('dir_pg', 'Mine', 'project', 'prj_g', { group: 'project', exempt_here: null })] };
    const { H, calls } = load(pv);
    const M = await H.dirScope(F({ sc: 'project:prj_g' }));
    expect(calls).toEqual(['/projects/prj_g/directives']);
    expect([M.head, M.sub, M.seg]).toEqual(['ORCHARD', "What the project's 3 agents follow: 1 of its own and its teams', 1 inherited from the hub.", 'Only this project']);
    const f = F({ sc: 'team:team_gone' }), H2 = load().H, hub = await H2.dirScope(f);
    expect(f.sc).toBe('hub');
    expect(hub.head).toBe('Whole hub');
    expect(hub.rows.map((d: Row) => d.id)).toEqual(['dir_hub']);
  });
  it('Retired lists the retired rules set at the scope or inside it', async () => {
    const { H } = load();
    H.DIR_V.retired = { directives: [dir('dir_r1', 'Old rule', 'team', 'team_a', { status: 'retired' }), dir('dir_r2', 'Other', 'team', 'team_d', { status: 'retired' })] };
    const M = await H.dirScope(F({ st: 'retired', sc: 'project:prj_g' }));
    expect([M.head, M.retired, M.rows.map((d: Row) => d.id)]).toEqual(['Retired · ORCHARD', true, ['dir_r1']]);
    expect(M.rows[0].meta).toBe('Retired t1 ago · Team team_a');
  });
});

describe('Directives screen: the rules list', () => {
  const main = async (f: Row) => { const { H } = load(TEAM_VIEW); const M = await H.dirScope(f); return { h: H.dirMainHtml(f, M) as string, H, M }; };
  it('groups by category, No category last, numbers the rules in force in the order agents apply them', async () => {
    const { h } = await main(F({ sc: 'team:team_a' }));
    const groups = [...h.matchAll(/<div class="dir-grp" role="heading" aria-level="3">([^<]+)<span>([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
    expect(groups).toEqual([['Communication', '2 rules'], ['Process &amp; workflow', '2 rules'], ['No category', '1 rule']]);
    const rows = [...h.matchAll(/<div class="dir-r([^"]*)" data-dopen="([^"]+)"><span class="dir-n">([^<]*)<\/span>/g)].map((m) => [m[2], m[3], m[1].trim()]);
    expect(rows).toEqual([['dir_ta', '1', ''], ['dir_hub', '2', 'inh'], ['dir_role', '3', ''], ['dir_pg', '4', 'inh'], ['dir_off', '', 'off']]);
  });
  it('draws the heading, In effect here / Only this team and the category chips with their counts', async () => {
    const { h } = await main(F({ sc: 'team:team_a' }));
    expect(h).toContain('<h2>ORCHARD · Developers</h2>');
    expect(h).toContain('<button data-dv="" class="on">In effect here</button><button data-dv="own" class="">Only this team</button>');
    expect([...h.matchAll(/data-dc="(\w*)" aria-pressed="(\w+)">([^<]+)<i>(\d+)<\/i>/g)].map((m) => [m[1], m[3], m[4]]))
      .toEqual([['', 'All', '5'], ['communication', 'Communication', '2'], ['process', 'Process &amp; workflow', '2'], ['none', 'No category', '1']]);
  });
  it('Only this team leaves out the inherited and kept-off rules; a category and the search narrow the list', async () => {
    expect([...(await main(F({ sc: 'team:team_a', v: 'own' }))).h.matchAll(/data-dopen="([^"]+)"><span/g)].map((m) => m[1])).toEqual(['dir_ta', 'dir_role']);
    expect([...(await main(F({ sc: 'team:team_a', c: 'process' }))).h.matchAll(/data-dopen="([^"]+)"><span/g)].map((m) => m[1])).toEqual(['dir_role', 'dir_pg']);
    expect([...(await main(F({ sc: 'team:team_a', q: 'writing' }))).h.matchAll(/data-dopen="([^"]+)"><span/g)].map((m) => m[1])).toEqual(['dir_ta', 'dir_hub']);
    expect((await main(F({ sc: 'team:team_a', q: 'zzz' }))).h).toContain('No rule matches');
  });
  it('each row: title, meta, scope badge, reach with its bar and the switch, named for what it does', async () => {
    const { h } = await main(F({ sc: 'team:team_a' }));
    expect(h).toContain('<button type="button" class="dir-rt" data-dopen="dir_ta">Writing for Ada</button>');
    expect(h).toContain('<span class="dir-b team" title="Team team_a">Team</span><span class="dir-reach">1 of 2 read · 1 out of date<span class="dir-bar" aria-hidden="true"><i class="w" style="width:50%"></i></span></span>');
    expect(h).toContain('<span class="dir-b hub" title="Hub">Hub</span><span class="dir-reach">2 of 2 read<span class="dir-bar" aria-hidden="true"><i class="" style="width:100%"></i></span></span>');
    expect(h).toContain('<span class="dir-b prj"');
    expect(h).toContain('<span class="dir-b role"');
    expect(h).toContain('<p class="dir-rmeta">Inherited from ORCHARD</p>');
    expect(h).toContain('aria-checked="true" data-dsw="dir_ta" aria-label="In force: retire Writing for Ada"');
    expect(h).toContain('aria-checked="true" data-dsw="dir_hub" aria-label="In force this team: keep Writing for the operator off this team"');
    expect(h).toContain('aria-checked="false" data-dsw="dir_off" aria-label="Kept off this team: apply Log every call again"');
  });
  it('the row builder takes the clash hints of "See as one agent" under the meta', () => {
    const { H } = load();
    const h = H.dirRuleRow({ id: 'dir_x', title: 'Only purposeful questions', meta: 'Ada', scope_kind: 'project', scope_label: 'project ORCHARD', agents: 0, current: 0, inherited: '', on: true, own: true,
      overrides: [{ id: 'dir_y', title: 'Ask the customer early', scope_label: 'all agents' }], overridden_by: [{ id: 'dir_z', title: 'Only purposeful questions', scope_label: 'agent scribe' }] }, { n: 2 });
    expect(h).toContain('<span class="dir-n">2</span>');
    expect(h).toContain('<p class="dir-clash win"><svg class="i "><use href="#i-warn"/></svg><span>Overrides <button type="button" class="lnk" data-dsel="dir_y">\"Ask the customer early\"</button> from the hub</span></p>');
    expect(h).toContain('<p class="dir-clash"><svg class="i "><use href="#i-warn"/></svg><span>Overridden here by <button type="button" class="lnk" data-dsel="dir_z">\"Only purposeful questions\"</button></span></p>');
    expect(h).toContain('No agents here');
  });
  it('the whole hub has no keep-off: an inherited row there gets a disabled switch, and select mode ticks only the scope\'s own rules', () => {
    const { H } = load();
    expect(H.dirRuleRow({ id: 'a', title: 'T', scope_kind: 'hub', agents: 1, current: 1, inherited: 'the whole hub', on: true, own: false }, { n: 1 })).toMatch(/data-dsw="a"[^>]* disabled><\/button>/);
    const sel = (own: boolean) => H.dirRuleRow({ id: 'b', title: 'T', scope_kind: 'team', agents: 1, current: 1, inherited: own ? '' : 'x', on: true, own }, { n: 1, select: true });
    expect(sel(true)).toContain('<input type="checkbox" class="dl-chk" data-dchk="b" aria-label="Select T">');
    expect(sel(false)).not.toContain('data-dchk');
  });
});

describe('Directives screen: the suggestions inbox', () => {
  it('counts revisions and new ones and names who sent them; a revision matches a rule in force by its title', () => {
    const { H } = load();
    const L = H.dirSuggestions();
    expect(L.map((s: Row) => [s.kind, s.id, (s.rev as Row | null)?.id ?? null])).toEqual([['report', 'drp_1', 'dir_ta'], ['report', 'drp_2', null], ['rule', 'dir_reg', null]]);
    expect(H.dirInboxHtml()).toContain('<span class="dir-inbox-n">3</span><div class="dir-inbox-t"><b>Suggestions from agents</b><span class="meta">1 revises a rule you already have · 2 are new · from Dev one, Solo, Platform dev</span></div><button type="button" class="btn pri" id="dirRev">Review one by one</button>');
    H.DIR_V.list = { directives: [], reports: [], unreviewed: [] };
    expect(H.dirInboxHtml()).toBe('');
  });
  it('shows a revision as a diff against the rule in force, with Adopt the change, Already a rule, Edit and adopt and Decline', () => {
    const { H } = load(), [s] = H.dirSuggestions(), h = H.dirSgHtml(s, 0, 3, '');
    expect(h).toContain('<span class="meta">1 of 3</span><span class="pill warn">Revises a rule</span>');
    expect(h).toContain('<p class="meta">From Dev one · Developers · mcp · t3 ago</p><p class="dir-sg-why"><b>Why:</b> Shorter is kinder</p>');
    expect(h).toContain('<div class=""><span class="dir-vh"></span>Writing for Ada.</div>');
    expect(h).toContain('<div class="add"><span class="dir-vh">Added: </span>Outcome first.</div>');
    expect([...h.matchAll(/data-rv="(\w+)"/g)].map((m) => m[1])).toEqual(['prev', 'next', 'decline', 'known', 'edit', 'adopt']);
    expect(h).toContain('>Adopt the change</button>');
  });
  it('a suggestion with no text can only be adopted after editing; a registered rule offers Merge when others registered the same', () => {
    const { H } = load(), L = H.dirSuggestions();
    expect(H.dirSgHtml(L[1], 1, 3, '')).toMatch(/data-rv="adopt" disabled>Adopt</);
    H.DIR_V.list.unreviewed.push({ ...REG, id: 'dir_reg2' });
    expect(H.dirSgHtml(L[2], 2, 3, '')).toContain('data-rv="merge">Merge 2</button>');
    const edit = H.dirSgHtml(L[1], 1, 3, 'edit');
    expect(edit).toContain('id="dsT"');
    expect(edit).toContain('<div id="dirSgScope"></div>');
    expect(H.dirSgHtml(L[1], 1, 3, 'decline')).toContain('Why (optional, Solo sees it)');
  });
  it('line diff: kept, removed and added lines in order', () => {
    const { H } = load();
    const h = H.dirDiff('a\nb\nc', 'a\nB\nc');
    expect([...h.matchAll(/<div class="(\w*)"><span class="dir-vh">[^<]*<\/span>([^<]*)<\/div>/g)].map((m) => [m[1], m[2]])).toEqual([['', 'a'], ['add', 'B'], ['del', 'b'], ['', 'c']]);
  });
  it('every decision keeps its old route: adopt, adopt as already a rule, decline, keep a registered rule, merge, mark all reviewed', () => {
    const rv = fnSrc('function dirReview(anchor) {');
    expect(rv).toContain("post(rp + '/adopt', { directive_id: d.id })");
    expect(rv).toContain("post(rp + '/retire', { note })");
    expect(rv).toContain("post('/directives/' + enc(s.u.id) + '/review', edit ? { category: edit.category } : {})");
    expect(rv).toContain("await api('/directives/' + enc(d.id), 'PATCH', { title, body, note: `Suggested by ${s.from}`");
    expect(rv).toContain('dirMergeSheet(group, b, () => reopen())');
    expect(rv).toContain('admRevAll(b)');
    expect(rv).toContain("api('/directive-reports?status=all')");
  });
});

describe('Directives screen: the switch and the page', () => {
  it('keeps an inherited rule off this scope after the hub\'s preview, applies a kept-off one again, and retires the scope\'s own after a confirm', () => {
    const sw = fnSrc('function dirSwitch(btn, d, f) {');
    expect(sw).toContain("post('/directives/preview', { id: d.id, exempt })");
    expect(sw).toContain('post(`/directives/${encodeURIComponent(d.id)}/exemptions`, { ...exempt, note: fbVal(s, \'dkN\') || null })');
    expect(sw).toContain("api(`/directives/${encodeURIComponent(d.id)}/exemptions/${encodeURIComponent(ex.id)}`, 'DELETE')");
    expect(sw).toContain('post(`/directives/${encodeURIComponent(d.id)}/retire`');
    expect(sw).toContain("fbSheet({ title: `Retire \"${d.title}\"?`");
  });
  it('a row opens the rule\'s page; the header has search, Retired and New directive, which takes the chosen scope', () => {
    expect(fnSrc('function dirBindMain(f) {')).toContain("openD('directive', r.dataset.dopen)");
    expect(view).toContain('id="dlQ" placeholder="Search rules"');
    expect(view).toContain('id="dlRetired"');
    expect(view).toContain('id="dirNew"');
    expect(view).not.toContain('dir-lede');
    expect(js).toContain("const dirNew = (anchor) => dirSheet({ anchor, scope: DIR_V.main?.scope || null,");
    expect(js).toContain('async function dirSheet({ title = \'New directive\', d = null, anchor, onDone, scope = null }) {');
  });
  it('the old list is gone: no side pane, no j / k stepping, no suggestion rows', () => {
    for (const old of ['dirWide', 'dirStep', 'dirShowPane', 'admRepHtml', 'admRepBind', 'DIR_UI', 'dirToolbar', 'admRevAllBtn']) expect(js, old).not.toContain(old);
    for (const old of ['.dl-row', '.dl-det', '#admRep', '.dl-gh']) expect(css, old).not.toContain(old);
  });
  it('a phone gets the picker instead of the tree, and rows put the badge and reach under the title', () => {
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\n {2}\/\* the tree becomes a picker[^\n]*\n {2}\.dir-grid\{grid-template-columns:minmax\(0,1fr\)\}\n {2}\.dir-tree\{display:none\}\n {2}\.dir-pick\{display:flex;/);
    expect(css).toContain('.dir-grid{display:grid;grid-template-columns:250px minmax(0,1fr)');
    expect(css).toContain('.dir-r{display:grid;grid-template-columns:22px minmax(0,1fr) 110px 150px max-content;');
  });

  it.skipIf(!BROWSER)('lays out the tree beside the rules on a desktop and the picker over them on a phone, with no sideways scroll', async () => {
    const { H } = load(TEAM_VIEW), f = F({ sc: 'team:team_a' }), M = await H.dirScope(f);
    const markup = `${H.dirInboxHtml()}<div class="dir-grid">${H.dirTreeHtml(f)}<div class="dir-mainw">${H.dirPickHtml(f)}<section class="card dir-main" id="dlMain">${H.dirMainHtml(f, M)}</section></div></div>`;
    const L = await drawn<{ tree: number; pick: boolean; scroll: number; row: number }>(markup, [390, 1440], `(d) => ({
      tree: d.querySelector('.dir-tree').getBoundingClientRect().width,
      pick: getComputedStyle(d.querySelector('.dir-pick')).display !== 'none',
      scroll: d.documentElement.scrollWidth - d.documentElement.clientWidth,
      row: d.querySelector('.dir-r').getBoundingClientRect().height })`);
    for (const x of L) {
      expect(x.scroll, `${x.theme} ${x.width}`).toBeLessThanOrEqual(0);
      if (x.width >= 768) expect([x.tree, x.pick]).toEqual([250, false]);
      else expect([x.tree, x.pick]).toEqual([0, true]);
      expect(x.row).toBeGreaterThan(30);
    }
  });
});
