/**
 * Operator console, team page (docs/dashboard-ux.md, The team page's popups): Project ▾ and Teams ▾ open popovers
 * in place of the side column's cards, and ⋯ holds only what starts the project over. The popup builders run from app.js with stubbed
 * helpers; the rest reads the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const team = fn('VIEWS.team = async');

type Row = { title?: string; meta?: string; trail?: string; attrs?: Record<string, string> };
/* prjPopH and the Other teams menu with the real link builders; each row prints as "[title|attributes]", each section row as
   "{label|link|figure}". */
const built = (() => {
  const src = `${line('const bpArg = ')}\n${line('const bpFiltStr = ')}\n${line('const teamHasDelivery = ')}\n${fn('function prjPopH(')}\n${line('const prjHasOthers = ')}\n${fn('function prjOthersH(')}\nreturn { prjPopH, prjHasOthers, prjOthersH };`;
  const stubs: Record<string, unknown> = {
    row: (o: Row) => `[${o.title}${o.trail ? ' ' + o.trail : ''}|${Object.entries(o.attrs || {}).map(([k, v]) => `${k}=${v}`).join(' ')}]`,
    bpLine: (label: string, go: string, val: string) => `{${label}|${go}|${val}}`,
    bpOvRow: (c: { project: { id: string; name: string } }, go: (p: string) => Record<string, string>) => `[${c.project.name}|data-prj=${go(c.project.id)['data-prj']}]`,
    none: (_: string, label: string) => label, esc: (s: string) => s, ic: () => '', plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    planDate: () => '15 Jan', bpTimeLeft: () => 'about 7 weeks', bpSecN: () => 0, bpGapN: () => 0,
    bpItemArg: (p: string, k: string) => `${p}|${k}`, bpLabel: (s: string) => s, modFeatureOff: () => false, obSetupFolds: () => false, obSetupLine: () => '',
  };
  return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as {
    prjPopH: (t: unknown, id: string, s: unknown, o?: unknown) => string;
    prjHasOthers: (t: unknown, s: unknown) => boolean; prjOthersH: (id: string, whole: unknown) => string;
  };
})();
const popH = built.prjPopH;

const part = (id: string, status = 'running') => ({ team: { id, name: id.toUpperCase(), status }, health: null });
const summary = (over: Record<string, unknown> = {}) => ({ project: { id: 'prj_1', name: 'Orion', status: 'active' }, scope: 'part', contributing: 2, needs_me: {}, measures: { bars: {} }, ...over });
const whole = { next_milestone: { title: 'Public beta', target_at: 1 }, needs_me: { proposals: 2 }, parts: [part('tm_a'), part('tm_b'), part('tm_c', 'stopped')] };
const T = { project_id: 'prj_1' };

// The Delivery and Papers cards are tested in console-project-tiles.test.ts.

describe('the Project popup', () => {
  const html = popH(T, 'tm_a', summary({ risks: { open: 1 } }), { whole });

  it('starts with the next milestone, then every section in one list, the most used first, with no More sections fold', () => {
    expect(html.startsWith('<p class="meta">Next milestone · Public beta · 15 Jan · about 7 weeks</p>')).toBe(true);
    const order = ['{Requirements|', '{Acceptance|', '{Decisions|', '{Risks|', '{Coverage|', '{Proposals|', '{Milestones|', '{Foundation|', '{Designs|', '{Appendix|']
      .filter((x) => x !== '{Coverage|');
    const at = order.map((x) => html.indexOf(x));
    expect(at.every((n) => n > -1), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).not.toContain('More sections');
    expect(html).not.toContain('data-gtoggle');
    // Meeting notes moved to the Meetings button.
    expect(html).not.toContain('Meeting notes');
    expect(fn('function prjPopH(')).not.toContain("'mtg'");
  });

  it('names the team in every section link; Proposals counts and opens every team', () => {
    expect(html).toContain('{Requirements|prj_1|2|tm_a|');
    expect(html).toContain('{Decisions|prj_1|3|tm_a|');
    expect(html).toContain('{Proposals|prj_1|prop|tm_a|all|2 open}');
    const solo = popH(T, 'tm_a', summary({ contributing: 1, scope: 'project', needs_me: { proposals: 0 } }));
    expect(solo).toContain('{Requirements|prj_1|2|tm_a|');
    expect(solo).not.toContain('{Proposals|');
  });

  it('lists Papers and hypotheses after the main sections in a research project', () => {
    const research = popH(T, 'tm_a', summary({ measures: { kind: 'research', bars: {} } }), { whole });
    expect(research.indexOf('{Papers and hypotheses|prj_1|res|tm_a|')).toBeGreaterThan(research.indexOf('{Decisions|'));
    expect(research).not.toContain('More sections');
    expect(research.indexOf('{Papers and hypotheses|')).toBeLessThan(research.indexOf('{Foundation|'));
    expect(html).not.toContain('Papers and hypotheses');
  });

  it('keeps proposals navigation without duplicating the team Needs you queue', () => {
    const project = popH(T, 'tm_a', summary(), { whole });
    expect(project).toContain('{Proposals|prj_1|prop|tm_a|all|2 open}');
    expect(project).not.toContain('wait for you');
    expect(project).not.toContain('>Review</button>');
    expect(fn('VIEWS.blueprint = async')).toContain("'data-bpv': go('prop', undefined, one ? '' : 'all')");
  });

  it('links the blocker count straight to Blocking work, first in the list', () => {
    const project = popH(T, 'tm_a', summary({ questions: { blocking: 6, open: 8 } }));
    const link = '{Blocking work|prj_1|q|tm_a|open|blocking|6 items}';
    expect(project).toContain(link);
    expect(project.indexOf(link)).toBeLessThan(project.indexOf('{Decisions|'));
    expect(project.indexOf('{Questions|prj_1|q|tm_a|8 open}')).toBeLessThan(project.indexOf('{Foundation|'));
    expect(fn('async function bpQuestions(')).toContain("if (filt === 'blocking')");
  });

  it('holds no Other teams row, and Ecosystem only for a project with a parent or children', () => {
    expect(html).not.toContain('Other teams');
    expect(html).not.toContain('data-team=');
    expect(html).not.toContain('Ecosystem');
    const eco = popH(T, 'tm_a', summary({ project: { id: 'prj_1', name: 'Orion', parent: { id: 'prj_0', name: 'All' } } }), { whole, ov: { children: [{ project: { id: 'prj_2', name: 'Child' } }] } });
    expect(eco).toContain('[Ecosystem|data-gtoggle=1]');
    expect(eco).toContain('[All|data-prj=prj_0]');
    expect(eco).toContain('[Child|data-prj=prj_2]');
  });

  it('leaves out what the Delivery card shows, and keeps section 2 in the list after the main sections', () => {
    const impl = popH(T, 'tm_a', summary({ project: { id: 'prj_1', name: 'Orion', kind: 'implementation' }, measures: { bars: { frs: { done: 1, total: 2 } } } }), { whole });
    expect(impl).not.toMatch(/\{Requirements\||\{Acceptance\||Next milestone/);
    for (const r of ['{Decisions|', '{Proposals|', '{Milestones|']) expect(impl).toContain(r);
    // Design is the Delivery card's button there, so it leaves the popup; without the card it stays a row.
    expect(impl).not.toContain('{Designs|');
    expect(html).toContain('{Designs|prj_1|des|tm_a|');
    expect(impl).not.toContain('More sections');
    expect(impl.indexOf('{Product requirements|prj_1|2|tm_a|')).toBeGreaterThan(impl.indexOf('{Proposals|'));
    expect(impl.indexOf('{Product requirements|')).toBeLessThan(impl.indexOf('{Foundation|'));
    // No Delivery card (a project of another kind): the rows and the milestone stay, and no extra section row.
    expect(html).toContain('{Requirements|');
    expect(html).toContain('Next milestone · Public beta');
    expect(html).not.toContain('Product requirements');
    expect(fn('function teamDeliveryCard(')).toContain("if (!teamHasDelivery(summary)) return '';");
  });

  it('leaves the papers to the Papers card in a research project, and keeps Papers and hypotheses', () => {
    const papers = [{ key: 'PAP-1', target_at: 1, supported: 1, total: 3, ready: false }];
    const research = (o: Record<string, unknown>) => popH(T, 'tm_a', summary({ measures: { kind: 'research', bars: {} }, ...o }), { whole });
    const withPapers = research({ papers });
    expect(withPapers).not.toContain('PAP-1');
    expect(withPapers).toContain('{Papers and hypotheses|prj_1|res|tm_a|');
    expect(research({ papers: [] })).toContain('{Papers and hypotheses|prj_1|res|tm_a|');
    expect(withPapers).not.toContain('Product requirements');
  });

  it('says when nothing can be read', () => {
    expect(popH({ project_id: null }, 'tm_a', null)).toBe('This team has no project yet');
    expect(popH(T, 'tm_a', null)).toBe('The Blueprint could not be read');
  });

  it('hides empty milestone and risk rows', () => {
    const empty = popH(T, 'tm_a', summary({ risks: { open: 0 } }));
    expect(empty).not.toMatch(/milestone planned|Next milestone|\{Risks\|/);
    expect(html).toContain('{Risks|prj_1|5|tm_a||kind=risk&sel=open|1 open}');
  });
});

describe('the Other teams menu', () => {
  const { prjHasOthers, prjOthersH } = built;

  it('is there only while a team other than this one, not stopped, works on the project', () => {
    expect(prjHasOthers({ status: 'running' }, summary())).toBe(true);
    expect(prjHasOthers({ status: 'running' }, summary({ contributing: 1 }))).toBe(false);
    // A stopped team is not counted, so the one team counted is another.
    expect(prjHasOthers({ status: 'stopped' }, summary({ contributing: 1 }))).toBe(true);
    expect(prjHasOthers({ status: 'stopped' }, summary({ contributing: 0 }))).toBe(false);
    expect(prjHasOthers({ status: 'running' }, null)).toBe(false);
  });

  it('lists the other teams that are not stopped, each opening its page', () => {
    const html = prjOthersH('tm_a', { parts: [...whole.parts, { team: { id: 'tm_d', name: 'TM_D', status: 'paused' }, health: { health: 'on_track', at: 1 } }] });
    expect(html).toBe('[TM_B|data-team=tm_b][TM_D|data-team=tm_d]');
  });

  it('says when no team is left to list, or the teams cannot be read', () => {
    expect(prjOthersH('tm_a', { parts: [part('tm_a'), part('tm_c', 'stopped')] })).toBe('No other team works on this project now');
    expect(prjOthersH('tm_a', null)).toBe('The other teams could not be read');
  });
});

describe('project actions in the overflow', () => {
  const acts = (role: string, s: unknown, leads: Record<string, string> = {}, accounts = false, secondStatus = 'running') => {
    const S = { me: { role }, teams: ['tm_a', 'tm_b'].map((id) => ({ id, project_id: 'prj_1', status: id === 'tm_a' ? 'running' : secondStatus, lead_id: leads[id] })) };
    const [briefings, overflow] = new Function('S', 'projectPeople', 'openD', 'prjAskSheet', 'prjRefineSheet', 'prjExport', 'prjSettings', `${fn('function prjPopActs(')}\n${fn('function prjBriefingActs(')}\nreturn [prjBriefingActs, prjPopActs];`)(S, () => accounts ? {} : null);
    const labels = (items: ({ label: string } | null)[]) => items.flatMap((a) => a ? [a.label] : []);
    return { briefings: labels(briefings('tm_a', s, () => null)), overflow: labels(overflow(s)) };
  };

  it('is the administrator\'s: ask, refine, invite, export, settings, and no New team', () => {
    expect(acts('admin', summary(), { tm_a: 'ag_1', tm_b: 'ag_2' })).toEqual({ briefings: ['Ask all teams for reports', 'Refine requirements'], overflow: ['Export', 'Project settings'] });
    expect(acts('admin', summary(), { tm_b: 'ag_1' }, true).overflow).toContain('Invite someone');
    expect(acts('member', summary(), { tm_b: 'ag_1' })).toEqual({ briefings: [], overflow: [] });
  });

  it('shows all-team requests only for multiple running teams with coordinators', () => {
    const leads = { tm_a: 'ag_1', tm_b: 'ag_2' };
    expect(acts('admin', summary(), leads, false, 'paused').briefings).toEqual(['Refine requirements']);
    expect(acts('admin', summary({ project: { id: 'prj_1', status: 'paused' } }), leads).briefings).toEqual(['Refine requirements']);
    expect(acts('admin', summary({ contributing: 1 }), { tm_a: 'ag_1' }).briefings).toEqual(['Refine requirements']);
    expect(acts('admin', summary(), { tm_b: 'ag_2' }, false, 'stopped').briefings).toEqual([]);
    expect(acts('admin', summary()).briefings).toEqual([]);
  });
});

describe('a popup', () => {
  const open = (acts: unknown[], body = 'BODY', footer = '') => {
    const log: string[] = [];
    let click: (e: unknown) => void = () => {}, opts: Record<string, unknown> = {};
    const sh = { addEventListener: (_: string, f: (e: unknown) => void) => { click = f; } };
    const teamPop = new Function('openSheet', 'closeSheet', 'ic', 'esc', `${fn('function teamPop(')}\nreturn teamPop;`)(
      (o: Record<string, unknown>) => { opts = o; return sh; }, () => log.push('close'), () => '', (s: string) => s);
    teamPop('btn', 'Team', body, acts, () => log.push('row'), footer);
    return { log, opts, click };
  };
  const target = (hit: string, el: unknown) => ({ target: { closest: (q: string) => (q.startsWith(hit) ? el : null) } });

  it('hangs from its button, scrolls there, and lists its actions at the foot', () => {
    const { opts } = open([null, { label: 'Export', fn: () => {} }, { label: 'Stop team…', bad: true, fn: () => {} }]);
    expect(opts).toMatchObject({ title: 'Team', anchor: 'btn', cls: 'tm-pop', scroll: true });
    expect(opts.html).toContain('BODY');
    expect(opts.html).toContain('class="sheet-item bad" data-pa="1"');
    expect(fn('function openSheet(')).toContain("if (pop && scroll) sh.style.maxHeight = innerHeight - anchor.getBoundingClientRect().bottom - 16 + 'px';");
  });

  it('renders an actions-only menu without a content wrapper or separator', () => {
    const seen: string[] = [];
    const { opts, log, click } = open([{ label: 'Export', fn: (anchor: string) => seen.push(anchor) }], '');
    expect(opts.html).toContain('class="sheet-list"');
    expect(opts.html).not.toMatch(/tm-pop-b|tm-pop-acts/);
    click(target('[data-pa]', { dataset: { pa: '0' } }));
    expect(log).toEqual(['close']);
    expect(seen).toEqual(['btn']);
  });

  it('renders Stop team between Settings and usage when the menu has a footer', () => {
    const { opts } = open([{ label: 'Stop team…', bad: true, fn: () => {} }], 'Settings', 'Usage this week');
    expect(opts.html).toMatch(/Settings[\s\S]*class="sheet-item bad"[\s\S]*Stop team…[\s\S]*Usage this week/);
  });

  it('closes on a row, and an action with a confirm runs on the second tap', () => {
    const ran: string[] = [];
    const { log, click } = open([{ label: 'Stop team…', confirm: 'Tap again to stop the team', fn: () => ran.push('stop') }]);
    const span = { textContent: '' }, armed = new Set<string>();
    const btn = { dataset: { pa: '0' }, classList: { add: (c: string) => armed.add(c), contains: (c: string) => armed.has(c) }, querySelector: () => span };
    click(target('[data-pa]', btn));
    expect([span.textContent, ran, log]).toEqual(['Tap again to stop the team', [], []]);
    click(target('[data-pa]', btn));
    expect([ran, log]).toEqual([['stop'], ['close']]);
    click(target('.lrow', {}));
    expect(log).toEqual(['close', 'close', 'row']);
  });
});

describe('the team page', () => {
  it('has Project, Teams and Meetings in order in the header and in the phone overflow', () => {
    expect(team).toContain("popBtn('project', 'Project') + popBtn('team', 'Teams', 'team') + popBtn('briefings', 'Meetings', 'note')");
    expect(team).not.toContain("'Briefings'");
    expect(team).toContain("const switchTeam = prjHasOthers(t, bps) ? row(");
    expect(team).toContain("if (r.matches('[data-team-others]')) openOthers(anchor);");
    expect(team).toContain('const popOpen = { project: openProject, team: openTeam, briefings: openMeetings };');
    expect(team).toContain('popOpen[b.dataset.tmPop](b)');
    expect(team).toContain('aria-haspopup="dialog"');
    expect(team).toContain("{ label: 'Project', icon: 'graph', phone: true, fn: () => openProject($('#dbar [data-dbar-more]')) }");
    expect(team).toContain("{ label: 'Teams', icon: 'team', phone: true, fn: () => openTeam($('#dbar [data-dbar-more]')) }, { label: 'Meetings', icon: 'note', phone: true, fn: () => openMeetings($('#dbar [data-dbar-more]')) }, ...over");
  });

  it('keeps Project for navigation and project actions in the overflow; Way of working, Directives and Chats are on the Members screen', () => {
    expect(team).not.toMatch(/hasProjectSettings|openSettings/);
    expect(team).toContain("prjPopH(t, id, bps, { whole, ov }), [], popRow);");
    expect(team).toContain("const projectActions = prjPopActs(bps);");
    expect(team).toContain("over.unshift(...projectActions,");
    // The Teams menu keeps Members as the way into the team's own pages.
    for (const r of ["title: 'Way of working'", "title: 'Directives'", "title: 'Chats'", "'data-tdyn'", "'data-tdirs'", "'data-tchats'"]) expect(team).not.toContain(r);
    expect(team).toContain("title: 'Members'");
    const links = fn('function teamLinkRows(');
    for (const r of ["title: 'Way of working'", "'data-tdyn': id", "title: 'Directives'", "'data-tdirs': id", "title: 'Chats'", "'data-tchats': id"]) expect(links).toContain(r);
    const members = fn('VIEWS.members = async');
    expect(members).toContain("const links = teamLinkRows(t, teamId, tdir, cv ? teamChats(t, cv.conversations) : null);");
    expect(members).toContain('<section class="sec"><h4>Team</h4>${links}</section>');
    // Directives and Chats open through the page's own handlers, the same as from the menu.
    expect(js).toContain("const tds = t.closest('[data-tdirs]'); if (tds) { openD('tdirs', tds.dataset.tdirs); return; }");
    expect(js).toContain("const tch = t.closest('[data-tchats]'); if (tch) { openD('tchats', tch.dataset.tchats); return; }");
  });

  it('groups Meetings by intent, with Meeting notes unless that feature is off, and omits empty sections', () => {
    const meetings = team.slice(team.indexOf('const openMeetings = '), team.indexOf('const popOpen = '));
    const meeting = { label: 'Meeting brief', group: 'briefings' }, past = { label: 'Past meetings', group: 'briefings', section: 'read' };
    const open = (role: string, items: unknown[], { notesOff = false, pid = 'prj_1' } = {}) => {
      const run = new Function('projectMenu', 'S', 'hasCoord', 't', 'id', 'bps', 'pid', 'prjBriefingActs', 'teamPop', 'modFeatureOff', 'bpArg', 'openD',
        `${meetings}\nopenMeetings(null);`);
      let title = '', result: { heading?: string; label?: string; fn?: () => void }[] = [];
      const opened: string[] = [];
      run(items, { me: { role } }, true, { status: 'running' }, 'tm_a', {}, pid, () => [null],
        (_: unknown, t: string, _body: string, actions: typeof result) => { title = t; result = actions; },
        (m: string, f: string) => notesOff && m === 'blueprint' && f === 'meetingNotes', (...a: string[]) => a.join('|'), (...a: string[]) => opened.push(a.join(' ')));
      return { title, labels: result.map((a) => a.heading ?? a.label ?? ''), notes: result.find((a) => a.label === 'Meeting notes'), opened };
    };
    const labels = (role: string, items: unknown[], o = {}) => open(role, items, o).labels;
    expect(open('admin', []).title).toBe('Meetings');
    expect(labels('admin', [meeting, past, { label: 'Elsewhere' }])).toEqual(['Reports', 'Coordinator reports', 'Ask this team for a report', 'Meetings', 'Meeting brief', 'Past meetings', 'Meeting notes']);
    expect(labels('member', [past])).toEqual(['Reports', 'Coordinator reports', 'Meetings', 'Past meetings', 'Meeting notes']);
    expect(labels('member', [])).toEqual(['Reports', 'Coordinator reports', 'Meetings', 'Meeting notes']);
    // The row opens the same view as the Project popup's row did.
    const o = open('member', []); o.notes!.fn!();
    expect(o.opened).toEqual(['blueprint prj_1|mtg|tm_a']);
    // Feature off, or no project: no row, and no empty group.
    expect(labels('member', [], { notesOff: true })).toEqual(['Reports', 'Coordinator reports']);
    expect(labels('member', [past], { notesOff: true })).toEqual(['Reports', 'Coordinator reports', 'Meetings', 'Past meetings']);
    expect(labels('member', [], { pid: '' })).toEqual(['Reports', 'Coordinator reports']);
    expect(team).toContain("projectMenu.filter((item) => item.group !== 'briefings')");
  });

  it('keeps Needs you and the board, with no Project or Team card', () => {
    expect(team).not.toMatch(/sec\('Team'|tm-gp|tm-team|bpCard\(/);
    expect(team).toContain('class="sec tm-board only-d"');
    expect(css).not.toMatch(/\.tm-(gp|team)\b/);
    expect(css).not.toContain('.tm-grid{display:grid');
  });

  it('puts Stop team after Settings and above usage in the Teams popup', () => {
    const rows = team.slice(team.indexOf('const teamRows = '), team.indexOf('const again = async', team.indexOf('const teamRows = ')));
    for (const l of ['Members', 'Decisions', 'Run members', 'Settings']) expect(rows).toContain(`title: '${l}'`);
    expect(rows).not.toMatch(/title: '(Way of working|Directives|Chats)'/);
    expect(rows).toContain('admTeamHistRow(t, id)');
    expect(rows).not.toMatch(/title: '(Agents|Start on PCs|Coordinator reports)'/);
    expect(team).toContain("else if (r.matches('[data-team-runs]')) openRuns(anchor);");
    expect(js).toContain("tses: navUnder((a) => ['members', navArg0(a)], 'Sessions')");
    expect(team).toContain("teamPop(anchor, 'Teams', overline(t.name) + teamRows(), teamActs(),");
    expect(team).toContain('}, tmUseSec(WC?.teams[id], tUse) + switchTeam);');
    const acts = team.slice(team.indexOf('const teamActs = '), team.indexOf('const boardMenu = '));
    expect(acts).toContain("S.me?.role === 'admin'");
    const at = ["label: `Stop ${t.name}…`, detail: 'End the team and remove members’ team access', icon: 'stop', bad: true, confirm: ", "label: 'Change the pause'"].map((x) => acts.indexOf(x));
    expect(at.every((n) => n > -1), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('keeps ⋯ for starting the project over, in red and with a confirm', () => {
    const over = team.slice(team.indexOf('const over = '), team.indexOf('const recruits = '));
    expect(over).toContain("label: 'Start project over…', icon: 'rot', bad: true");
    expect(over).toContain('label: `Cancel replan${of_}`');
    expect(over).toContain('label: `Submit replan${of_}`');
    expect(over).toContain('prjStartOverSheet(');
  });

  it('opens the review of a start over on a Proposals list that holds it, with two teams', () => {
    const line = (head: string) => js.slice(js.indexOf(head), js.indexOf('\n', js.indexOf(head)));
    const { bpPropIn, rpList } = new Function(`${line('const bpPropIn = ')}\n${line('const rpList = ')}\nreturn { bpPropIn, rpList };`)() as {
      bpPropIn: (p: { team_id: string | null }, team: string) => boolean; rpList: (r: { team_id: string | null }, id: string, one: boolean) => string;
    };
    // The whole project's start over, this team's and another team's, reviewed from team a's page.
    const whole = { team_id: null }, mine = { team_id: 'a' }, theirs = { team_id: 'b' };
    expect([whole, mine, theirs].map((r) => rpList(r, 'a', false))).toEqual(['all', '', 'all']);
    // Each link names team a; its list holds the start over, or the link opens every team's.
    for (const r of [whole, mine, theirs]) expect(rpList(r, 'a', false) === 'all' || bpPropIn(r, 'a')).toBe(true);
    // One team: one list.
    expect(rpList(whole, 'a', true)).toBe('');
    expect(team).toContain("toProps = () => openD('blueprint', bpArg(pid, 'prop', id, rpList(r, id, (bps.contributing ?? 0) <= 1)));");
    // The Blueprint screen's own Review and File the review do the same from a team's view.
    expect(js).toContain("const rpGo = (r) => go('prop', undefined, bpPropIn(r, team) ? '' : 'all');");
    expect(js).toContain("openD('blueprint', rpGo(rps.open.find((r) => r.id === b.dataset.rpSubmit)), true)");
  });

  it('keeps a popup row to one line of meta', () => {
    expect(css).toContain('.tm-pop-b .lrow-meta{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}');
  });
});
