/**
 * Console navigation (docs/proposals/console-systems.md §4, NAVAGENTS-1): one route tree (ROUTES) and one trail (navTrail) give
 * every screen its crumbs and its one Back target. Static, like console-fixes.test.ts: it reads public/app.js, runs the route
 * region (between "// ROUTES begin" and "// ROUTES end") with stubbed caches, and walks every chain.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const block = (name: string) => { const i = js.indexOf(`const ${name} = {\n`); expect(i, name).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n};\n', i)); };

it('waits for the restored module route and keeps its decoded argument', async () => {
  const start = js.indexOf('async function restoreRoute()');
  const render = new Function('location', 'VIEWS', 'BP_REDIRECT', 'ROUTE_OK', 'openD',
    js.slice(start, js.indexOf('\n}', start) + 2) + '\nreturn restoreRoute();');
  const type = 'workday-connections', arg = 'state=example&code=example';
  const opened: unknown[] = [];
  let release!: () => void;
  const pending = render({ hash: '#' + type + '/' + encodeURIComponent(arg) }, { [type]: true }, {}, { [type]: (a: string) => a === arg },
    (...args: unknown[]) => { opened.push(args); return new Promise<void>((resolve) => { release = resolve; }); });
  let ready = false;
  pending.then(() => { ready = true; });
  await Promise.resolve();
  expect(ready).toBe(false);
  release();
  expect(await pending).toBe(true);
  expect(opened).toEqual([[type, arg, false, true]]);
});

/* Every screen the console can open: the VIEWS, MU_VIEWS and ADM_VIEWS literals plus every VIEWS.x / MU_VIEWS.x assignment. */
const viewKeys = (() => {
  const keys = new Set<string>();
  for (const n of ['VIEWS', 'ADM_VIEWS']) for (const m of block(n).matchAll(/^ {2}(?:async )?([a-z]+)(?:\(|: )/gm)) keys.add(m[1]!);
  for (const m of js.matchAll(/^\s*(?:VIEWS|MU_VIEWS)\.([a-z]+) *=/gm)) keys.add(m[1]!);
  return [...keys];
})();
const routeOkKeys = (() => {
  const keys = new Set<string>();
  for (const n of ['ROUTE_OK', 'ADM_ROUTES']) for (const m of block(n).matchAll(/\b([a-z]+): (?:\(a\) =>|tmArgs\b)/g)) keys.add(m[1]!);
  for (const m of js.matchAll(/ROUTE_OK\.([a-z]+) = /g)) keys.add(m[1]!);
  for (const m of js.matchAll(/Object\.assign\(ROUTE_OK, \{([^}]*)\}\)/g)) for (const k of m[1]!.matchAll(/\b([a-z]+): \(a\)/g)) keys.add(k[1]!);
  return [...keys];
})();
const redirects = [...block('BP_REDIRECT').matchAll(/\b([a-z]+): (?:async )?\(/g)].map((m) => m[1]!);

/* The route region, run with stub caches: one team, one agent, one key, one PC; Home's list filters read "o=az". */
const bpArgSrc = /const bpArg = [^\n]+/.exec(js)![0];
const region = js.slice(js.indexOf('// ROUTES begin'), js.indexOf('// ROUTES end'));
/* openD and go are stubbed to their navigation bookkeeping (navEnter, navClear), so the harness can open screens and press Back:
   open() is a click from the open screen (or from Home with none), go() a fresh visit, reload() the browser's history or a link. */
const nav = (teams: Record<string, unknown>[] = [{ id: 'team_cd', name: 'Conclave Developers', project_id: 'prj_c', created_at: 1 }, { id: 'team_cr', name: 'Conclave Reviewers', project_id: 'prj_c', created_at: 2 }]) => {
  const DR = { type: null as string | null, arg: null as unknown, origin: null as [string, unknown] | null, came: null as [string, unknown] | null, cames: new Map<string, unknown>(), stack: [] as unknown[], walk: new Set<string>() };
  const S = { teams };
  const AG = (id: string) => (id === 'agt_leonor' ? { label: 'Leonor' } : undefined);
  const K = (id: string) => (id === 'key_1' ? { label: 'Laptop key' } : undefined);
  const PC = (id: string) => (id === 'pc_1' ? { name: 'studio' } : undefined);
  const keyName = (k: { label: string }) => k.label, cap = (s: string) => s[0]!.toUpperCase() + s.slice(1), homeListArg = () => 'o=az';
  let n: any;
  const openD = (t: string, a: unknown, replace = false, reset = false, origin?: unknown) => n.navEnter(t, a, replace, reset, origin);
  const go = (t: string, a?: unknown) => (t === 'home' ? n.navClear() : openD(t, a, false, true, DR.type ? [DR.type, DR.arg] : ['home']));
  const window = { scrollTo() {} };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const f = new Function('DR', 'S', 'AG', 'K', 'PC', 'keyName', 'cap', 'homeListArg', 'openD', 'go', 'window',
    `${bpArgSrc};\n${region};\nreturn { ROUTES, navTrail, navChain, navFrom, navEnter, navClear, navBack, navGo, back, navHere, navName, navKey, navSeen, bpTeam, prjTeamFor, bpFrom, navVia };`);
  n = { DR, S, ...f(DR, S, AG, K, PC, keyName, cap, homeListArg, openD, go, window) };
  n.open = (t: string, a: unknown) => openD(t, a);
  n.go = go;
  n.reload = (t: string, a: unknown) => openD(t, a, false, true);
  n.at = () => (DR.type ? `${DR.type}/${String(DR.arg ?? '')}` : 'home');
  n.backLabel = () => n.navTrail(DR.type, DR.arg).back?.label;
  /* Press Back until Home (at most max times): the screens it passed through, Home last. */
  n.walkBack = (max = 8) => { const seen: string[] = []; for (let i = 0; i < max && DR.type; i++) { n.navBack(); seen.push(n.at()); } return seen; };
  return n;
};
/* A well-formed argument per screen that takes one. */
const SAMPLE: Record<string, string> = {
  team: 'team_cd', tpage: 'team_cd|members', members: 'team_cd', tsettings: 'team_cd', tstatus: 'team_cd', tdirs: 'team_cd', tchats: 'team_cd', tses: 'team_cd', tco: 'team_cd',
  tasks: 'team_cd|open', task: 'team_cd|task_1', decisions: 'team_cd|open', dec: 'dec_1', tdir: 'team_cd|dir_1', thist: 'team_cd|pending',
  blueprint: 'prj_c|needs|team_cd', bp: 'prj_c|FR-1', replan: 'rp_1', ses: 'agt_leonor|overview', key: 'key_1|overview', pc: 'pc_1', ob: 'ob_1',
  room: 'conv_1', fbr: 'fb_1', idea: 'idea_1', directive: 'dir_1', share: 'shr_1', user: 'usr_1', app: 'pc_1', diff: 'file_1|absent', log: 'calls', home: 'o=az',
};

describe('route registry', () => {
  it('finds the screens and routes it checks', () => {
    expect(viewKeys.length).toBeGreaterThan(40);
    expect(viewKeys).toEqual(expect.arrayContaining(['team', 'members', 'blueprint', 'bp', 'ses', 'ob', 'topology', 'projects', 'replan', 'tco', 'shares']));
    expect(routeOkKeys).toEqual(expect.arrayContaining(['home', 'topology', 'teams', 'tco', 'projects']));
  });

  it('gives every view an entry whose chain ends at a root within 6 steps, without a cycle or the Teams tab', () => {
    const { ROUTES } = nav();
    for (const type of [...viewKeys, 'home']) {
      expect(ROUTES[type], `ROUTES.${type}`).toBeTruthy();
      const seen = new Set<string>();
      let cur: [string, unknown] | null = [type, SAMPLE[type] ?? ''], steps = 0;
      while (cur) {
        const [t, a] = cur, key = `${t}/${String(a ?? '')}`;
        expect(seen.has(key), `cycle at ${key} from ${type}`).toBe(false); seen.add(key);
        expect(ROUTES[t], `ROUTES.${t} (from ${type})`).toBeTruthy();
        expect(t).not.toBe('teams');
        const label = ROUTES[t].label(a);
        expect(typeof label).toBe('string'); expect(label).not.toMatch(/Work ›/);
        cur = ROUTES[t].parent(a); if (cur) steps++;
        expect(steps, `chain from ${type}`).toBeLessThanOrEqual(6);
      }
    }
  });

  it('has an entry for every ROUTE_OK pattern, except the old links BP_REDIRECT forwards', () => {
    const { ROUTES } = nav();
    expect(redirects).toEqual(expect.arrayContaining(['teams', 'goal', 'plan', 'objective', 'project']));
    for (const k of routeOkKeys) expect(ROUTES[k] || redirects.includes(k), `ROUTES.${k}`).toBeTruthy();
    expect(ROUTES.teams).toBeUndefined();
  });

  it('roots the tabs and hangs team screens under Home with the list filters', () => {
    const { ROUTES } = nav();
    for (const t of ['home', 'topology', 'sessions', 'chats', 'feedback', 'directives', 'pcs', 'vault', 'log']) expect(ROUTES[t].parent(SAMPLE[t] ?? '')).toBeNull();
    expect(ROUTES.team.parent('team_cd')).toEqual(['home', 'o=az']);
    expect(ROUTES.ob.parent('ob_1')).toEqual(['home', 'o=az']);
    expect(ROUTES.tbuild.parent('')).toEqual(['home', 'o=az']);
    expect(ROUTES.lock.parent('')).toEqual(['home', 'o=az']);
    // The Needs you screen hangs under Home, or roots at the team or project it was filtered to.
    expect(ROUTES.needs.parent('')).toEqual(['home', 'o=az']);
    expect(ROUTES.needs.parent('team=team_cd')).toEqual(['team', 'team_cd']);
    expect(ROUTES.needs.parent('project=prj_c&s=aw')).toEqual(['team', 'team_cd']);
    expect(ROUTES.members.parent('team_cd')).toEqual(['team', 'team_cd']);
    // The Team page (#tpage/<team>|<tab>) hangs under its team; a member's Sessions return to its Members tab.
    expect(ROUTES.tpage.parent('team_cd|dirs|hub')).toEqual(['team', 'team_cd']);
    expect(ROUTES.tpage.label('team_cd')).toBe('Team');
    expect(ROUTES.tses.parent('team_cd')).toEqual(['tpage', 'team_cd|members']);
    expect(ROUTES.task.parent('team_cd|task_1')).toEqual(['team', 'team_cd']);
    expect(ROUTES.tdir.parent('team_cd|dir_1')).toEqual(['tpage', 'team_cd|dirs']);
    // #tdirs/<team>|<tab> (DIRECTIVES-4): the tab stays under the team, and a directive opened from a tab returns to it.
    expect(ROUTES.tdirs.parent('team_cd|hub')).toEqual(['team', 'team_cd']);
    expect(ROUTES.tdirs.label('team_cd|members')).toBe('Directives');
    expect(ROUTES.tdir.parent('team_cd|dir_1|members')).toEqual(['tpage', 'team_cd|dirs|members']);
    expect(ROUTES.tdir.parent('team_cd|dir_1|team')).toEqual(['tpage', 'team_cd|dirs']);
    expect(ROUTES.ses.parent('agt_leonor|overview')).toEqual(['sessions']);
  });

  it('puts a question under its team decision log once the screen has said its team', () => {
    const n = nav();
    expect(n.ROUTES.dec.parent('dec_1')).toEqual(['home', 'o=az']);
    n.navHere('dec', 'dec_1', { label: 'Question', team: 'team_cd' });
    expect(n.ROUTES.dec.parent('dec_1')).toEqual(['tpage', 'team_cd|decs']);
  });
});

describe('navTrail', () => {
  it('reads Home › team above a Blueprint section, with no Blueprint · project step, and Back names the team (4.A1)', () => {
    const n = nav();
    n.navName('prj_c', 'Conclave'); n.navHere('blueprint', 'prj_c|needs|team_cd', { label: 'Needs you' });
    const tr = n.navTrail('blueprint', 'prj_c|needs|team_cd');
    expect(tr.crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Developers']);
    expect(tr.crumbs[0]).toMatchObject({ type: 'home', arg: 'o=az' });
    expect(tr.here.label).toBe('Needs you');
    expect(tr.back).toMatchObject({ type: 'team', arg: 'team_cd', label: 'Conclave Developers' });
  });

  it('hangs a Blueprint section with no team filter under the project\'s first team, or Home for a project with no team (4.A3)', () => {
    const n = nav();
    const tr = n.navTrail('blueprint', 'prj_c|prop');
    expect(tr.crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Developers']);
    expect(tr.back).toMatchObject({ type: 'team', arg: 'team_cd', label: 'Conclave Developers' });
    const lone = n.navTrail('blueprint', 'prj_x|prop');
    expect(lone.crumbs.map((c: any) => c.label)).toEqual(['Home']);
    expect(lone.back).toMatchObject({ type: 'home', arg: 'o=az', label: 'Home' });
  });

  it('names the team the operator came from when the project has several, and Back returns there', () => {
    const n = nav();
    n.go('team', 'team_cr'); n.open('blueprint', 'prj_c|prop');
    const tr = n.navTrail('blueprint', 'prj_c|prop');
    expect(tr.crumbs.map((c: any) => `${c.type}/${c.arg}`)).toEqual(['home/o=az', 'team/team_cr']);
    n.navBack();
    expect(n.at()).toBe('team/team_cr');
    // The team in the link wins over the team page it was opened from.
    n.go('team', 'team_cd'); n.open('blueprint', 'prj_c|prop|team_cr');
    expect(n.navTrail('blueprint', 'prj_c|prop|team_cr').crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Reviewers']);
  });

  it('names the agent a team was opened from, keeps the crumbs, and goes Home after a reload (4.A4)', () => {
    const n = nav();
    n.reload('team', 'team_cd');
    expect(n.navTrail('team', 'team_cd').back).toMatchObject({ type: 'home', arg: 'o=az', label: 'Home' });
    n.navClear(); n.open('team', 'team_cd');
    expect(n.navTrail('team', 'team_cd').back).toMatchObject({ type: 'home', arg: 'o=az' });
    n.navClear(); n.open('ses', 'agt_leonor|overview'); n.open('team', 'team_cd');
    const tr = n.navTrail('team', 'team_cd');
    expect(tr.back).toMatchObject({ type: 'ses', arg: 'agt_leonor|overview', label: 'Leonor', origin: true });
    expect(tr.crumbs.map((c: any) => c.label)).toEqual(['Home']);
    // Members opened from the team, then a crumb (or the browser's Back) up to the team: the team still names the agent.
    n.open('members', 'team_cd'); n.open('team', 'team_cd');
    expect(n.backLabel()).toBe('Leonor');
    n.open('members', 'team_cd'); n.reload('team', 'team_cd');
    expect(n.backLabel()).toBe('Leonor');
    // A link to the team from elsewhere records nothing.
    n.open('ses', 'agt_leonor|overview'); n.reload('team', 'team_cd');
    expect(n.backLabel()).toBe('Home');
  });

  it('sends Back from the agent page to the Members list it came from, else to Access and agents (4.A5)', () => {
    const n = nav();
    n.reload('ses', 'agt_leonor|overview');
    expect(n.navTrail('ses', 'agt_leonor|overview').back).toMatchObject({ type: 'sessions', label: 'Access and agents' });
    n.go('home'); n.go('members', 'team_cd'); n.open('ses', 'agt_leonor|overview');
    expect(n.navTrail('ses', 'agt_leonor|overview').back).toMatchObject({ type: 'members', arg: 'team_cd', label: 'Members' });
  });

  it('lets a screen that replaces the open one take its origin, never a link or the browser history', () => {
    const n = nav();
    n.go('members', 'team_cd'); n.open('ses', 'agt_leonor|teams');
    n.navEnter('ses', 'agt_leonor|overview', true); // a tab switch on the agent page
    expect(n.backLabel()).toBe('Members');
    n.reload('team', 'team_cd');
    expect(n.backLabel()).toBe('Home');
  });

  it('ends a Back walk at Home through agent → team → Members → agent, without looping', () => {
    const n = nav();
    n.open('ses', 'agt_leonor|overview'); n.open('team', 'team_cd'); n.open('members', 'team_cd'); n.open('ses', 'agt_leonor|overview');
    expect(n.backLabel()).toBe('Members');
    const walk = n.walkBack();
    expect(walk.at(-1)).toBe('home');
    expect(walk.length).toBeLessThanOrEqual(4);
    // The team does not go back to the agent Back already left.
    expect(walk).toEqual(['members/team_cd', 'team/team_cd', 'home']);
  });

  it('ends a Back walk between two Blueprint items opened from each other at their section', () => {
    const n = nav();
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2 }); n.navHere('bp', 'prj_c|FR-2', { label: 'FR-2', section: 2 });
    n.go('blueprint', 'prj_c|2'); n.open('bp', 'prj_c|FR-2'); n.open('bp', 'prj_c|FR-1'); n.open('bp', 'prj_c|FR-2');
    const walk = n.walkBack();
    // FR-1 does not go back to FR-2, which Back already left: it goes to the section, then Home, which the section was opened
    // from (its marked step).
    expect(walk).toEqual(['bp/prj_c|FR-1', 'blueprint/prj_c|2', 'home']);
  });

  it('forgets an origin from an earlier visit: a team reached from Home goes back Home (4.A4)', () => {
    const n = nav();
    n.open('ses', 'agt_leonor|overview'); n.open('team', 'team_cd');
    expect(n.backLabel()).toBe('Leonor');
    n.go('home'); n.go('task', 'team_cd|task_1');
    // Opened from Home, so Back goes Home (the marked step), not to Leonor from the earlier visit.
    expect(n.backLabel()).toBe('Home');
    n.navBack();
    expect(n.at()).toBe('home');
  });

  it('returns each screen on the stack to the origin it had, after Back pops it', () => {
    const n = nav();
    n.open('ses', 'agt_leonor|overview'); n.open('team', 'team_cd'); n.open('tsettings', 'team_cd');
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
    expect(n.backLabel()).toBe('Leonor');
  });

  it('a Blueprint section opened from the team page card has the same trail as a direct link, and an unnamed Back to the team page', () => {
    const n = nav();
    n.navName('prj_c', 'Conclave'); n.navHere('team', 'team_cd', { label: 'Conclave Developers' });
    const fromProject = n.navTrail('blueprint', 'prj_c|2').crumbs.map((c: any) => `${c.type}/${c.arg}`);
    n.go('home'); n.open('team', 'team_cd'); n.open('blueprint', 'prj_c|2');
    const tr = n.navTrail('blueprint', 'prj_c|2');
    // Same crumbs as a direct link: the team is the section's parent, so Back is that crumb and is not named (it leaves no trail).
    expect(tr.crumbs.map((c: any) => `${c.type}/${c.arg}`)).toEqual(fromProject);
    expect(tr.back).toMatchObject({ type: 'team', arg: 'team_cd' });
    expect(tr.back.origin).toBeUndefined();
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
  });

  it('hangs an item under the team its section\'s link named, and under the team of a task it was opened from', () => {
    const n = nav();
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2 });
    // From Needs you (Home): team Conclave Reviewers' proposals, then an item. The first team is Conclave Developers.
    n.go('blueprint', 'prj_c|prop|team_cr'); n.open('bp', 'prj_c|FR-1');
    expect(n.navTrail('blueprint', 'prj_c|prop|team_cr').crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Reviewers']);
    expect(n.navTrail('bp', 'prj_c|FR-1').crumbs.map((c: any) => `${c.type}/${c.arg}`)).toEqual(['home/o=az', 'team/team_cr', 'blueprint/prj_c|2']);
    // From a task of Conclave Developers to a requirement it names.
    n.go('task', 'team_cd|task_1'); n.open('bp', 'prj_c|FR-1');
    expect(n.navTrail('bp', 'prj_c|FR-1').crumbs.map((c: any) => c.arg)).toEqual(['o=az', 'team_cd', 'prj_c|2']);
  });

  it('sends Back from an onboarding request with no history to Home (4.A6)', () => {
    expect(nav().navTrail('ob', 'ob_1').back).toMatchObject({ type: 'home', arg: 'o=az' });
  });

  it('gives a root tab no Back and a Blueprint item its section', () => {
    const n = nav();
    expect(n.navTrail('sessions', undefined).back).toBeNull();
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2 });
    n.navHere('blueprint', 'prj_c|2', { label: 'Requirements' });
    expect(n.navTrail('bp', 'prj_c|FR-1').back).toMatchObject({ type: 'blueprint', arg: 'prj_c|2', label: 'Requirements' });
    // Opened from another item, Back names that item.
    n.go('bp', 'prj_c|FR-2'); n.open('bp', 'prj_c|FR-1');
    expect(n.navTrail('bp', 'prj_c|FR-1').back).toMatchObject({ type: 'bp', arg: 'prj_c|FR-2', label: 'FR-2' });
  });

  it('names the team on ‹ for an item opened from the team page, and Back returns there', () => {
    const n = nav();
    n.navName('prj_c', 'Conclave'); n.navHere('bp', 'prj_c|PAP-1', { label: 'PAP-1', section: 4 });
    n.go('team', 'team_cd'); n.open('bp', 'prj_c|PAP-1');
    const tr = n.navTrail('bp', 'prj_c|PAP-1');
    expect(tr.back).toMatchObject({ type: 'team', arg: 'team_cd', label: 'Conclave Developers', origin: true });
    // The crumbs: Home › the team › the paper's section.
    expect(tr.crumbs.map((c: any) => `${c.type}/${c.arg}`)).toEqual(['home/o=az', 'team/team_cd', 'blueprint/prj_c|4']);
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
  });

  it('shows no origin for an item opened from its Blueprint section: Back is the section', () => {
    const n = nav();
    n.navHere('bp', 'prj_c|PAP-1', { label: 'PAP-1', section: 4 }); n.navHere('blueprint', 'prj_c|4', { label: 'Papers & Planning' });
    n.go('blueprint', 'prj_c|4'); n.open('bp', 'prj_c|PAP-1');
    const back = n.navTrail('bp', 'prj_c|PAP-1').back;
    expect(back).toMatchObject({ type: 'blueprint', arg: 'prj_c|4', label: 'Papers & Planning' });
    expect(back.origin).toBeUndefined();
  });
});

describe('one Back rule in the source', () => {
  it('keeps no per-view up and none of the old Back mechanisms', () => {
    expect(js).not.toMatch(/^\s*up[:,]/m);
    expect(js).not.toMatch(/\bup: \{ label/);
    for (const gone of ['teamOrigin', 'TEAM_FROM', 'goUp', 'setUp(', 'let UP', 'NAV_REPLACE', "{ key: ['keys'], pc: ['pcs']", "dec: home, directive: ['directives']"]) expect(js).not.toContain(gone);
    expect(js).not.toMatch(/Work ›/);
  });

  it('routes every Back control through navTrail', () => {
    expect(js).toMatch(/function detailBack\(\) \{[\s\S]{0,400}navBack\(\);/);
    expect(js).toMatch(/function navBack\(\) \{\n {2}const b = DR\.type \? navTrail\(DR\.type, DR\.arg\)\.back : null;/);
    // Origins live on the open screen and its stack entries for one visit, never in a hub-lifetime map.
    expect(js).not.toContain('DR.from');
    expect(js).toMatch(/function closeD\(\) \{[\s\S]{0,400}navClear\(\);/);
    expect(js).toContain("if (t.closest('[data-ctx-back]')) { detailBack(); return; }");
    expect(js).toContain("$('#dBack').onclick = () => detailBack();");
    // Esc on an open screen is the same Back, after the topology focus steps.
    expect(js).toContain("if (topoOn() && !$('#workMapUp')?.hidden && $('#workMapUp')) { $('#workMapUp').click(); return; }");
    expect(js).toContain("\n    if (DR.type && !$('#workspaceView').hidden) { detailBack(); return; }\n    back(); return;\n");
    // openD builds one trail and hands it to the context bar, the phone app bar and the header.
    expect(js).toContain('const trail = navTrail(type, arg);');
    expect(js).toContain("$('#ctxBar').innerHTML = r.bar ? ctxTrailH(trail) + r.bar : '';");
    expect(js).toContain('setDetailBar(r.dbar, trail);\n');
    // The header drops its Back only on a tab's own root reached from Home, where the tab already leads there.
    expect(js).toContain("const backToHomeTab = r.tabRoot && trail.back?.type === 'home' && !trail.back.origin;\n  setBack(backToHomeTab ? { ...trail, back: null } : trail);");
    // Every Back control names its target the same way.
    expect(js).toContain("const backAria = (bk) => (bk ? 'Back to ' + bk.label : 'Back');");
    expect(js).toContain('data-dbar-back aria-label="${esc(backAria(trail && trail.back))}"');
  });
});

/* NAVAGENTS-2: the trail drawn. crumbsH and the trail helpers (between "let NAV_CUR" and "function setBack") run with the
   app's own esc and ic, against navTrail from the harness above. */
const fnSrc = (start: string) => { const i = js.indexOf(start); expect(i, start).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
const ui = (n?: any) => {
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const ic = (name: string, c = '') => `<svg class="i ${c}"><use href="#i-${name}"/></svg>`;
  const routeOf = fnSrc('function routeOf(');
  const helpers = js.slice(js.indexOf('let NAV_CUR = null;'), js.indexOf('function setBack('));
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const u = new Function('esc', 'ic', `const moduleScreens = new Map();${routeOf};\n${fnSrc('function crumbsH(')}\n${helpers}\nreturn { crumbsH, navMeta, ctxTrailH, trailCrumbs, backAria, backIn, backCls };`)(esc, ic);
  return { ...u, trail: n ? (t: string, a: unknown) => n.navTrail(t, a) : null };
};
/* The top-level keys of every object literal that follows `marker` in app.js (dbar: { … }, setDetailBar({ … })). */
const objectsAfter = (marker: string) => {
  const out: string[] = [];
  for (let i = js.indexOf(marker); i > -1; i = js.indexOf(marker, i + 1)) {
    let j = i + marker.length - 1, depth = 0, top = '';
    for (; j < js.length; j++) {
      const ch = js[j]!;
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) break; }
      else if (depth === 1) top += ch;
    }
    out.push(top);
  }
  return out;
};

describe('trail rendering', () => {
  it('draws every breadcrumb through crumbsH, the one template with class="crumbs"', () => {
    expect(js.split('class="crumbs').length - 1).toBe(1);
    expect(fnSrc('function crumbsH(')).toContain('<nav class="crumbs');
    expect(readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8')).not.toContain('class="crumbs');
    // The three trails that were written by hand: the member vault path, the topology focus trail, the vault phone path.
    expect(fnSrc('function muCrumbs(')).toContain('crumbsH(');
    expect(fnSrc('function egoChrome(')).toMatch(/crumbsH\(\[\.\.\.EGO\.trail\.map/);
    // The focused node is the trail's current step; with no focus there is no trail, and no pin is built.
    expect(fnSrc('function egoChrome(')).toContain('const pin = f && { label: trunc(lab(f), 22),');
    expect(js).toContain("{ label: 'Path', more: { 'data-vcrumbs': '' } }");
    for (const gone of ['mu-cr-mid', 'mu-cr-cur', 'class="tg-crumbs"', 'crumbBtn']) expect(js).not.toContain(gone);
  });

  it('keeps every topology focus step reachable on phones: the focus trail wraps and never folds to "…" (4.A13)', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.tg-crumbs{flex:0 1 auto;flex-wrap:wrap}');
    expect(css).toContain('.tg-crumbs .cr-mid{display:inline-flex}');
    expect(css).toContain('.tg-crumbs .cr-more{display:none}');
    // Each step keeps its width (labels are cut to 18 / 22 characters), so a long trail wraps instead of squeezing the focus.
    expect(css).toContain('.tg-crumbs>:first-child,.tg-crumbs>.cr{flex:0 0 auto;max-width:100%}');
    // Same specificity as the phone fold (.crumbs .cr-mid), so the opt-out must come after it.
    expect(css.indexOf('.tg-crumbs .cr-mid{display:inline-flex}')).toBeGreaterThan(css.indexOf('.crumbs .cr-mid{display:none}'));
  });

  it('collapses the middle on phones, marks the screen itself, links each step and escapes labels (4.A13)', () => {
    const { crumbsH } = ui();
    const h = crumbsH([{ label: 'Vault root', attrs: { 'data-vault-path': '/' } }, { label: 'a', attrs: { 'data-vault-path': '/a' } }, { label: '<b>', cur: true }], { label: 'Path', more: { 'data-vcrumbs': '' } });
    expect(h).toMatch(/^<nav class="crumbs" aria-label="Path">/);
    expect(h).toContain('<span class="cr cr-more">');
    expect(h).toContain('<button type="button" class="more" data-vcrumbs="" aria-label="Show the whole path">…</button>');
    expect(h).toContain('<span class="cr cr-mid">');
    expect(h).toContain('<span class="cr cr-cur"><svg class="i sep"><use href="#i-chev"/></svg><span aria-current="page"><span>&lt;b&gt;</span></span></span>');
    // Two steps: nothing to collapse. No "more" given: the "…" is a mark, not a button.
    expect(crumbsH([{ label: 'A', href: '#a' }, { label: 'B', cur: true }])).not.toContain('cr-more');
    const m = crumbsH([{ label: 'A', href: '#a' }, { label: 'B', href: '#b' }, { label: 'C', href: '#c' }], { cls: 'mu-crumbs', tail: true });
    expect(m).toContain('<span class="more" aria-hidden="true">…</span>');
    expect(m).toMatch(/^<nav class="crumbs mu-crumbs" aria-label="Breadcrumb">/);
    expect(m).toMatch(/<svg class="i sep"><use href="#i-chev"\/><\/svg><\/nav>$/);
    // The topology pin: the current step as a button.
    expect(crumbsH([{ label: 'x', cur: true, icon: 'pin', attrs: { 'data-tg-pin': '', 'aria-pressed': 'true' } }])).toContain('<button type="button" aria-current="page" data-tg-pin="" aria-pressed="true"><svg class="i "><use href="#i-pin"/></svg><span>x</span></button>');
  });

  it('puts ‹ and linked crumbs above a Blueprint section, ‹ named "Back to Conclave Developers" (4.A1)', () => {
    const n = nav(), u = ui(n);
    n.navName('prj_c', 'Conclave'); n.navHere('blueprint', 'prj_c|needs|team_cd', { label: 'Needs you' });
    const tr = u.trail!('blueprint', 'prj_c|needs|team_cd');
    const h = u.trailCrumbs(tr);
    expect([...h.matchAll(/<a href="([^"]+)" data-crumb="(\d)"><span>([^<]+)<\/span><\/a>/g)].map((m: RegExpMatchArray) => [m[1], m[2], m[3]])).toEqual([
      ['#home/o%3Daz', '0', 'Home'], ['#team/team_cd', '1', 'Conclave Developers'],
    ]);
    expect(h).not.toContain('Blueprint · Conclave');
    expect(u.backAria(tr.back)).toBe('Back to Conclave Developers');
    // Back inside the structure: an icon button, no name (the crumbs name the screens).
    expect(u.backIn(tr.back)).not.toContain('<span>');
    expect(u.backCls(tr.back)).toBe('btn sm dback-up ic');
  });

  it('names the origin on ‹ when Back leaves the structure, and the context bar reads "‹ Members  Agents ›" (4.A4, 4.A5)', () => {
    const n = nav(), u = ui(n);
    n.open('ses', 'agt_leonor|overview'); n.open('team', 'team_cd');
    const team = u.trail!('team', 'team_cd');
    expect(u.backIn(team.back)).toContain('<span>Leonor</span>');
    expect(u.backCls(team.back)).toBe('btn sm dback-up');
    expect(u.trailCrumbs(team)).toContain('<span>Home</span>');
    n.go('home'); n.go('members', 'team_cd'); n.open('ses', 'agt_leonor|overview');
    const bar = u.ctxTrailH(u.trail!('ses', 'agt_leonor|overview'));
    expect(bar).toMatch(/^<div class="trail ctx-trail"><button type="button" class="btn sm dback-up" data-ctx-back aria-label="Back to Members" title="Back to Members">/);
    expect(bar).toMatch(/<span>Members<\/span><\/button><nav class="crumbs" aria-label="Breadcrumb"><a href="#sessions" data-crumb="0"><span>Access and agents<\/span><\/a><svg class="i sep">/);
    // A root tab has no trail in the context bar.
    expect(u.ctxTrailH(u.trail!('sessions', undefined))).toBe('');
  });

  it('names the origin on the phone app bar ‹ too: the same button, no second Back', () => {
    const src = js.slice(js.indexOf('function setDetailBar('), js.indexOf('\n}\n', js.indexOf('function setDetailBar(')));
    expect(src).toContain("class=\"ibtn${trail && trail.back && trail.back.origin ? ' dbk-named' : ''}\" data-dbar-back");
    expect(src).toContain('${backIn(trail && trail.back)}</button>');
    expect(src.match(/data-dbar-back/g)).toHaveLength(1);
    const n = nav(), u = ui(n);
    n.go('team', 'team_cd'); n.open('bp', 'prj_c|PAP-1');
    expect(u.backIn(u.trail!('bp', 'prj_c|PAP-1').back)).toContain('<span>Conclave Developers</span>');
  });

  it('writes the phone app bar meta from the trail: collapsed parent trail, then here.meta (4.A2, 4.A14)', () => {
    const n = nav(), u = ui(n);
    n.navName('prj_c', 'Conclave'); n.navHere('blueprint', 'prj_c|needs|team_cd', { label: 'Needs you' });
    expect(u.navMeta(u.trail!('blueprint', 'prj_c|needs|team_cd'))).toBe('Home › Conclave Developers');
    n.navHere('members', 'team_cd', { label: 'Members', meta: '3 members' });
    expect(u.navMeta(u.trail!('members', 'team_cd'))).toBe('Home › Conclave Developers · 3 members');
    expect(u.navMeta(u.trail!('team', 'team_cd'))).toBe('Home');
    expect(u.navMeta(u.trail!('tdir', 'team_cd|dir_1'))).toBe('Home › … › Team');
    n.navHere('tpage', 'team_cd|dirs', { label: 'Team', meta: 'Running · 3 members' });
    expect(u.navMeta(u.trail!('tpage', 'team_cd|dirs'))).toBe('Home › Conclave Developers · Running · 3 members');
    // 6.A13: any #tdirs tab reads Home › <team> › Directives.
    const td = n.navTrail('tdirs', 'team_cd|hub');
    expect([...td.crumbs.map((c: any) => c.label), td.here.label]).toEqual(['Home', 'Conclave Developers', 'Directives']);
    expect(u.navMeta(null)).toBe('');
  });

  it('lets no view write its own app-bar meta: views say here.meta, the bar reads the trail (D-9)', () => {
    const dbars = objectsAfter('dbar: {'), calls = objectsAfter('setDetailBar({');
    expect(dbars.length).toBeGreaterThan(30);
    for (const top of [...dbars, ...calls]) expect(top).not.toMatch(/(^|[\s,])meta:/);
    expect(js).not.toContain('d.meta');
    expect(fnSrc('function setDetailBar(')).toContain('const meta = navMeta(trail);');
    // The counts that used to sit in the meta line now come from the screen's here.
    expect(js).toContain("here: { label: 'Members', meta: plural(t.members.length, 'member') },");
    // The agent page's meta is its status only: the role pill sits by the title, and the team or project is never in here.meta (§4.5 C).
    expect(js).toContain("here: { label: a.label, meta: [d.live ? 'live' : 'idle', ");
    expect(js).not.toContain('[a.project, a.role]');
  });

  it('holds the header trail row in #viewHeader: ‹ and the crumbs above the title', () => {
    const html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');
    expect(html).toMatch(/<div class="dh" id="viewHeader"><div class="trail" id="dTrail" hidden><button type="button" class="btn sm ic dback-up" id="dBack" aria-label="Back">[\s\S]*?<\/button><div class="dcrumbs" id="dCrumbs"><\/div><\/div><h2 id="dT"/);
    expect(fnSrc('function setBack(')).toMatch(/\$\('#dTrail'\)\.hidden = !bk;[\s\S]*\$\('#dCrumbs'\)\.innerHTML = showCrumbs \? trailCrumbs\(trail, \{ tail: true \}\) : '';/);
    expect(fnSrc('function setBack(')).toContain("const showCrumbs = bk && !(trail.here.type === 'user' && trail.crumbs.length === 1 && trail.crumbs[0].type === 'users');");
    // A crumb opens its route in place of the screen; a modified click is left to the browser.
    expect(js).toContain("const c = NAV_CUR && NAV_CUR.crumbs[+crb.dataset.crumb]; if (c) navGo(c.type, c.arg);");
    // No context-bar screen draws its own unlabelled Back any more.
    expect(js).not.toMatch(/data-ctx-back aria-label="Back(?: to PCs)?">/);
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.crumbs \.cr-more,\.crumbs \.more\{display:inline-flex\}\.crumbs \.cr-mid\{display:none\}\}/);
  });
});

describe('Machine tab links', () => {
  it('accepts a legacy PC link and the four PC tabs, with one canonical URL for This PC', () => {
    const route = js.match(/pc: \(a\) => \{ const \[id, tab = 'overview', \.\.\.extra\][^\n]+?\}, ses:/)?.[0].replace(/, ses:$/, '');
    expect(route).toBeDefined();
    const declarations = ['RID', 'PC_TAB_OK', 'pcRouteArg'].map(name => js.split('\n').find(row => row.startsWith(`const ${name} = `))).join('\n');
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const { pc, pcRouteArg } = new Function(`${declarations}
      return { ${route}, pcRouteArg };`)() as { pc: (arg: string) => boolean; pcRouteArg: (id: string, tab: string) => string };
    for (const arg of ['pc-demo', 'pc-demo|overview', 'pc-demo|compute', 'pc-demo|connector', 'pc-demo|access']) expect(pc(arg), arg).toBe(true);
    for (const arg of ['bad/id|compute', 'pc-demo|unknown', 'pc-demo|compute|access']) expect(pc(arg), arg).toBe(false);
    expect(pcRouteArg('pc-demo', 'overview')).toBe('pc-demo');
    expect(pcRouteArg('pc-demo', 'compute')).toBe('pc-demo|compute');
  });
});

describe('Map hints', () => {
  it('egoChrome shows a hint only before a node is focused: none for a focused or pinned node', () => {
    const src = fnSrc('function egoChrome(');
    expect(src).toContain("const hint = f ? '' :");
    expect(src).toContain("(hint ? `<span class=\"tg-hint\">${esc(hint)}</span>` : '')");
    expect(src).not.toMatch(/Pinned ·|go back/);
    expect(src).toContain('Rest on a node to focus it');
    expect(src).toContain('Scroll or click a project to zoom in');
  });
});

/* docs/blueprint.md §9, There is no project-level Blueprint page. */
describe('a Blueprint link that names no team', () => {
  const team = (id: string, status: string, created_at: number, project_id = 'prj_c') => ({ id, name: id, status, created_at, project_id });
  /* Made in this order: a stopped one, then two running (the newer listed first), a paused one, and another project's. */
  const TEAMS = [team('team_old', 'stopped', 1), team('team_b', 'running', 3), team('team_a', 'running', 2), team('team_p', 'paused', 4), team('team_x', 'running', 0, 'prj_x')];
  const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
  /* openD's resolution (bpToTeam, then bpNoOv), over the harness's teams; /teams answers fresh. */
  const resolver = (teams: Record<string, unknown>[], fresh = teams) => {
    const n = nav(teams), i = js.indexOf('const bpToTeam = ');
    expect(i).toBeGreaterThan(-1);
    const read: string[] = [];
    const src = [bpArgSrc, line('const bpPart = '), js.slice(i, js.indexOf('\n};', i) + 3), line('const BP_SCREENS = '), line('const bpNoOv = ')].join('\n');
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const f = new Function('S', 'api', 'prjTeamFor', `${src}\nreturn { bpToTeam, bpNoOv };`)(n.S, async (p: string) => { read.push(p); return { teams: fresh }; }, n.prjTeamFor) as {
      bpToTeam: (a: string, from: string) => Promise<string | null>; bpNoOv: (a: string) => [string, string];
    };
    return { ...f, read, open: async (a: string, from = '') => { const to = await f.bpToTeam(a, from); return to === null ? null : f.bpNoOv(to).join(' '); } };
  };

  it('opens on the first running team by creation date, its section kept', async () => {
    const r = resolver(TEAMS);
    expect(await r.open('prj_c|2')).toBe('blueprint prj_c|2|team_a');
    expect(await r.open('prj_c|mtg|project')).toBe('blueprint prj_c|mtg|team_a');
    // A saved view keeps its status and filters.
    expect(await r.open('prj_c|2|||f=area:AAA')).toBe('blueprint prj_c|2|team_a||f=area:AAA');
    expect(await r.open('prj_c|prop||all')).toBe('blueprint prj_c|prop|team_a|all');
    expect(r.read).toEqual([]);
  });

  it('opens the team page for a link with no section, the old Overview and a bare project link included', async () => {
    const r = resolver(TEAMS);
    expect(await r.open('prj_c')).toBe('team team_a');
    expect(await r.open('prj_c|ov')).toBe('team team_a');
    expect(await r.open('prj_c|ov|team_b')).toBe('team team_b');
  });

  it('keeps a team the link names, and prefers the one it was opened from when that works on the project', async () => {
    const r = resolver(TEAMS);
    expect(await r.open('prj_c|3|team_b', 'team_p')).toBe('blueprint prj_c|3|team_b');
    expect(await r.open('prj_c|3', 'team_p')).toBe('blueprint prj_c|3|team_p');
    // Another project's team, or something that is no team, does not count.
    expect(await r.open('prj_c|3', 'team_x')).toBe('blueprint prj_c|3|team_a');
    expect(await r.open('prj_c|3', 'ob_1')).toBe('blueprint prj_c|3|team_a');
  });

  it('opens on a team of the project when the link names one that is not', async () => {
    const r = resolver(TEAMS);
    expect(await r.open('prj_c|des|team_x|pending')).toBe('blueprint prj_c|des|team_a|pending');
    expect(await r.open('prj_c|des|team_gone')).toBe('blueprint prj_c|des|team_a');
    expect(await r.open('prj_c|des|team_x', 'team_p')).toBe('blueprint prj_c|des|team_p');
    expect(r.read).toEqual(['/teams', '/teams', '/teams']);
    // A team made since the last read keeps its link.
    expect(await resolver(TEAMS, [...TEAMS, team('team_n', 'draft', 9)]).open('prj_c|des|team_n')).toBe('blueprint prj_c|des|team_n');
    expect(await resolver([team('team_p', 'paused', 1)]).open('prj_c|des|team_x')).toBeNull();
  });

  it('prefers the team last worked in over the first running one', () => {
    const n = nav(TEAMS);
    n.go('team', 'team_b'); n.go('home');
    expect(n.prjTeamFor('prj_c').id).toBe('team_b');
    expect(n.prjTeamFor('prj_c', 'team_p').id).toBe('team_p');
    expect(n.prjTeamFor('prj_x').id).toBe('team_x');
  });

  it('opens a one-team project on its team', async () => {
    expect(await resolver([team('team_a', 'running', 1)]).open('prj_c')).toBe('team team_a');
  });

  it('reads the teams again, then finds none running', async () => {
    const quiet = [team('team_old', 'stopped', 1), team('team_p', 'paused', 2), team('team_d', 'draft', 3), team('team_e', 'done', 4)];
    const none = resolver(quiet);
    expect(await none.open('prj_c|2')).toBeNull();
    expect(none.read).toEqual(['/teams']);
    // A team started since the last read.
    expect(await resolver(quiet, [team('team_n', 'running', 5)]).open('prj_c|2')).toBe('blueprint prj_c|2|team_n');
  });

  it('takes the team from the open screen', () => {
    const { bpFrom, navHere } = nav(TEAMS);
    expect(bpFrom(null, null)).toBe('');
    expect(bpFrom('team', 'team_b')).toBe('team_b');
    expect(bpFrom('thist', 'team_b|pending')).toBe('team_b');
    expect(bpFrom('blueprint', 'prj_c|2|team_b')).toBe('team_b');
    expect(bpFrom('needs', 'team=team_b')).toBe('team_b');
    expect(bpFrom('needs', 'project=prj_c')).toBe('');
    navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2, team: 'team_b' });
    expect(bpFrom('bp', 'prj_c|FR-1')).toBe('team_b');
  });

  it('hangs an item and a start over under their team, and Needs you of a project under its first running one', () => {
    const n = nav(TEAMS);
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2, team: 'team_b' });
    expect(n.navTrail('bp', 'prj_c|FR-1').crumbs.map((c: any) => `${c.type}/${c.arg}`))
      .toEqual(['home/o=az', 'team/team_b', 'blueprint/prj_c|2|team_b']);
    // An item in another team's part: Back is the page it was opened from.
    n.go('team', 'team_a'); n.open('bp', 'prj_c|FR-1');
    expect(n.navTrail('bp', 'prj_c|FR-1').back).toMatchObject({ type: 'team', arg: 'team_a', origin: true });
    n.navHere('replan', 'rp_1', { label: 'Start over', project: 'prj_c', team: 'team_b' });
    expect(n.ROUTES.replan.parent('rp_1')).toEqual(['team', 'team_b']);
    // A project's Needs you hangs under the team last worked in, here team_a; a fresh visit takes the first running one.
    expect(n.ROUTES.needs.parent('project=prj_c')).toEqual(['team', 'team_a']);
    expect(nav(TEAMS).ROUTES.needs.parent('project=prj_c')).toEqual(['team', 'team_a']);
  });

  it('offers one action when a team owns nothing and preserves shared project entries', () => {
    const i = js.indexOf('// Shared project items should not make an empty team list look populated.');
    expect(i).toBeGreaterThan(-1);
    const src = js.slice(i, js.indexOf('bpFilters = ', i));
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const f = new Function('bpPart', 'none', 'emptyAct', 'team', 'tab', 'lst', 'tools', 'body', 'r', 'filtered', `let emptyTeamPlan = false;\n${src}\nreturn { body, emptyTeamPlan };`);
    const run = (team: string, tab: string, own: number | undefined, filtered = false, items = [{}]) => f((t: string) => !!t && t !== 'project',
      (_i: string, text: string, _ok: boolean, act: string) => text + act, (label: string, attr: string) => `<button ${attr}>${label}</button>`,
      team, tab, { counts: { all: 3, own } }, '<tools>', '<tools><rows>', { items }, filtered) as { body: string; emptyTeamPlan: boolean };
    expect(run('team_a', '2', 0)).toEqual({ emptyTeamPlan: true, body: '<div class="bp-c">This team has no items here yet<button data-bp-plan>Ask for a plan</button></div><details class="bp-c bp-shared-plan"><summary>Shared project items (3)</summary><rows></details>' });
    expect(run('team_a', '4', 0, false, []).body).not.toContain('Shared project items');
    expect(run('team_a', '2', 0, true)).toEqual({ emptyTeamPlan: false, body: '<tools><rows>' });
    for (const [t, tab, own] of [['team_a', '2', 2], ['team_a', '3', 0], ['', '2', 0], ['team_a', '2', undefined]] as const) expect(run(t, tab, own), `${t}|${tab}|${own}`).toEqual({ emptyTeamPlan: false, body: '<tools><rows>' });
  });

  /* VIEWS.bp's own crumb team, as an item page of prj_c opened from the harness's open screen would say it. */
  const itemTeam = (n: any, arg: string, own: string | null) => {
    const src = /here: \{ label: it\.key, [^\n]*team: ([^\n]+) \},\n/.exec(js)![1]!;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    return new Function('bpTeam', 'prjTeamFor', 'bpFrom', 'navSeen', 'DR', 'pid', 'arg', 'it', `return ${src};`)(
      n.bpTeam, n.prjTeamFor, n.bpFrom, n.navSeen, n.DR, 'prj_c', arg, { team_id: own }) as string;
  };

  it('lets Back leave an item of a project with no team: its section step is a crumb only', () => {
    const n = nav([team('team_x', 'running', 1, 'prj_x')]);
    expect(itemTeam(n, 'prj_c|FR-1', null)).toBe('');
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2, team: '' });
    n.reload('bp', 'prj_c|FR-1');
    const tr = n.navTrail('bp', 'prj_c|FR-1');
    expect(tr.crumbs.map((c: any) => [c.arg, c.crumb])).toEqual([['o=az', false], ['prj_c|2', true]]);
    expect(tr.back).toMatchObject({ type: 'home' });
    expect(n.walkBack()).toEqual(['home']);
  });

  it('lets Back leave an item of a project with no running team through a team that opens', () => {
    const n = nav([team('team_p', 'paused', 2), team('team_s', 'stopped', 3)]);
    const t = itemTeam(n, 'prj_c|FR-1', null);
    expect(t).toBe('team_p');
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2, team: t });
    n.reload('bp', 'prj_c|FR-1');
    expect(n.walkBack()).toEqual(['blueprint/prj_c|2|team_p', 'team/team_p', 'home']);
  });

  it('keeps the team an item page showed when Back returns to it', () => {
    const n = nav(TEAMS);
    n.go('team', 'team_b');
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2, team: itemTeam(n, 'prj_c|FR-1', null) });
    n.open('bp', 'prj_c|FR-1');
    // Another team is worked in, then an agent: neither takes the item's team from it.
    n.open('team', 'team_a'); n.open('ses', 'agt_leonor|overview');
    expect(itemTeam(n, 'prj_c|FR-1', null)).toBe('team_b');
  });

  it('is accepted from the address for every section', () => {
    const src = line('  blueprint: (a) => /^prj_');
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const ok = new Function(`return ({${src}}).blueprint;`)() as (a: string) => boolean;
    for (const a of ['prj_c', 'prj_c|ov', 'prj_c|res|team_a', 'prj_c|mtg|team_a', 'prj_c|des|team_a|pending', 'prj_c|prop|team_a|all']) expect(ok(a), a).toBe(true);
  });

  it('is resolved in openD, and an old address is rewritten in place', () => {
    const i = js.indexOf('async function openD('), open = js.slice(i, js.indexOf('\n}', i));
    expect(open).toContain('const to = await bpToTeam(arg, bpFrom(DR.type, DR.arg));');
    expect(open).toContain('bpNoTeam(navArg0(arg), asked)');
    expect(open).toContain('!replace && !hashHolds(asked));');
    expect(line('  if (hashHolds(asked)) ')).toContain("setRoute(DR.type || 'home'");
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const holds = (hash: string) => new Function('location', 'routeOf', `${line('const hashHolds = ')}\nreturn hashHolds;`)({ hash }, (t: string, a: string) => `#${t}/${encodeURIComponent(a)}`) as (r: [string, string]) => boolean;
    expect(holds('#blueprint/prj_c|2')(['blueprint', 'prj_c|2'])).toBe(true);
    expect(holds('#blueprint/prj_c%7C2')(['blueprint', 'prj_c|2'])).toBe(true);
    expect(holds('#team/team_a')(['blueprint', 'prj_c|2'])).toBe(false);
    expect(holds('#blueprint/%')(['blueprint', 'prj_c|2'])).toBe(false);
  });
});

/* The page the operator came from (docs/design-guidelines.md, Breadcrumb): navTrail().came is the index of that crumb, or -1. */
describe('the breadcrumb marks the page you came from', () => {
  const marked = (n: any) => { const tr = n.navTrail(n.DR.type, n.DR.arg); return tr.came >= 0 ? tr.crumbs[tr.came].label : null; };
  it('marks the team when a task is opened from the team page, and Back and Esc go there', () => {
    const n = nav();
    n.go('team', 'team_cd'); n.open('task', 'team_cd|task_1');
    expect(n.navTrail('task', 'team_cd|task_1').crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Developers']);
    expect(marked(n)).toBe('Conclave Developers');
    expect(n.backLabel()).toBe('Conclave Developers');
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
  });
  it('marks the team, not Blueprint, when a Blueprint item is opened from the team page', () => {
    const n = nav();
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2 });
    n.go('team', 'team_cd'); n.open('bp', 'prj_c|FR-1');
    const tr = n.navTrail('bp', 'prj_c|FR-1');
    expect(tr.crumbs.map((c: any) => c.type)).toContain('blueprint');
    expect(marked(n)).toBe('Conclave Developers');
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
  });
  it('marks Home when the page was opened from Home', () => {
    const n = nav();
    n.open('task', 'team_cd|task_1');
    expect(marked(n)).toBe('Home');
    n.go('home'); n.go('team', 'team_cd'); n.go('home'); n.go('task', 'team_cd|task_1');
    expect(marked(n)).toBe('Home');
  });
  it('marks nothing after a link, a typed address or the browser history, nor a page that is not a step', () => {
    const n = nav();
    n.reload('task', 'team_cd|task_1');
    expect(marked(n)).toBeNull();
    expect(n.backLabel()).toBe('Conclave Developers');
    // Opened from an agent: the agent is not a step, so no step is marked and none is added.
    n.go('ses', 'agt_leonor|overview'); n.open('task', 'team_cd|task_1');
    expect(marked(n)).toBeNull();
    expect(n.navTrail('task', 'team_cd|task_1').crumbs.map((c: any) => c.label)).toEqual(['Home', 'Conclave Developers']);
  });
  it('marks the page a console link was clicked on, though the browser opens it like an address, and nothing for a pin', () => {
    const n = nav();
    n.navHere('bp', 'prj_c|FR-1', { label: 'FR-1', section: 2 });
    n.go('team', 'team_cd'); n.navVia(['team', 'team_cd']); n.reload('bp', 'prj_c|FR-1');
    expect(marked(n)).toBe('Conclave Developers');
    n.navBack();
    expect(n.at()).toBe('team/team_cd');
    n.go('home'); n.navVia(null); n.open('team', 'team_cd'); n.open('task', 'team_cd|task_1');
    expect(marked(n)).toBe('Conclave Developers');
    n.go('home'); n.navVia(null); n.open('task', 'team_cd|task_1');
    expect(marked(n)).toBeNull();
  });
  it('keeps the mark over a redraw and a tab switch, returns it with Back, and forgets it in a new visit', () => {
    const n = nav();
    n.go('team', 'team_cd'); n.open('tpage', 'team_cd|members');
    expect(marked(n)).toBe('Conclave Developers');
    n.open('tses', 'team_cd');
    n.navBack();
    expect(n.at()).toBe('tpage/team_cd|members');
    expect(marked(n)).toBe('Conclave Developers');
    n.navEnter('tpage', 'team_cd|dirs', true); // a tab switch
    expect(marked(n)).toBe('Conclave Developers');
    n.go('home'); n.reload('tpage', 'team_cd|members');
    expect(marked(n)).toBeNull();
  });
});

describe('the breadcrumb renderer marks one step and keeps it on phones', () => {
  const src = js.slice(js.indexOf('function crumbsH('), js.indexOf('\n}\n', js.indexOf('function crumbsH(')) + 2);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const crumbsH = new Function('ic', 'esc', src + '\nreturn crumbsH;')((n: string, c = '') => '<svg class="i ' + c + '" data-i="' + n + '"></svg>', (v: unknown) => String(v));
  const html = crumbsH([{ label: 'Home', href: '#home' }, { label: 'LANTEK', href: '#team/t', from: true }, { label: 'Blueprint', href: '#blueprint/p' }, { label: 'CAP-07', cur: true }]);
  it('gives only the step you came from the accent class, a back arrow and "Back to"', () => {
    expect(html.match(/cr-from-link/g)).toHaveLength(1);
    expect(html).toContain('<span class="cr cr-mid cr-from">');
    expect(html).toContain('<a href="#team/t" class="cr-from-link" aria-label="Back to LANTEK"><svg class="i " data-i="ret"></svg><span>LANTEK</span></a>');
    expect(html).toContain('<span class="cr cr-mid"><svg class="i sep" data-i="chev"></svg><a href="#blueprint/p"><span>Blueprint</span></a></span>');
  });
  it('keeps the marked step when the middle steps collapse to "…", on phones and in a folded header, with tokens only', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
    expect(css).toContain('@media (max-width:767.98px){.crumbs .cr-mid.cr-from{display:inline-flex}}');
    expect(css).toContain('.dh.one.fold .crumbs .cr-mid.cr-from{display:inline-flex}');
    const rule = /\.crumbs \.cr-from-link,[^{]*\{([^}]*)\}/.exec(css)![1]!;
    expect(rule).toContain('color:var(--accent-t)');
    expect(rule).toContain('background:var(--accent-soft)');
    expect(rule).toContain('border-radius:var(--r-chip)');
    expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });
});
