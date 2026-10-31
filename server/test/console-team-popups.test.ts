/**
 * Operator console, team page (docs/dashboard-ux.md, The team page's popups): Project ▾, Other teams ▾ and Team ▾ open popovers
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
  const src = `${line('const bpArg = ')}\n${line('const bpFiltStr = ')}\n${fn('function prjPopH(')}\n${line('const prjHasOthers = ')}\n${fn('function prjOthersH(')}\nreturn { prjPopH, prjHasOthers, prjOthersH };`;
  const stubs: Record<string, unknown> = {
    row: (o: Row) => `[${o.title}${o.trail ? ' ' + o.trail : ''}|${Object.entries(o.attrs || {}).map(([k, v]) => `${k}=${v}`).join(' ')}]`,
    bpLine: (label: string, go: string, val: string) => `{${label}|${go}|${val}}`,
    bpOvRow: (c: { project: { id: string; name: string } }, go: (p: string) => Record<string, string>) => `[${c.project.name}|data-prj=${go(c.project.id)['data-prj']}]`,
    none: (_: string, label: string) => label, esc: (s: string) => s, ic: () => '', plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    planDate: () => '15 Jan', bpTimeLeft: () => 'about 7 weeks', bpWaitLine: () => null, bpWaits: () => null, bpSecN: () => 0, bpGapN: () => 0,
    bpItemArg: (p: string, k: string) => `${p}|${k}`, bpLabel: (s: string) => s, modFeatureOff: () => false, obSetupFolds: () => false, obSetupLine: () => '',
  };
  return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as {
    prjPopH: (t: unknown, id: string, s: unknown, ny?: unknown, o?: unknown) => string;
    prjHasOthers: (t: unknown, s: unknown) => boolean; prjOthersH: (id: string, whole: unknown) => string;
  };
})();
const popH = built.prjPopH;

const part = (id: string, status = 'running') => ({ team: { id, name: id.toUpperCase(), status }, health: null });
const summary = (over: Record<string, unknown> = {}) => ({ project: { id: 'prj_1', name: 'Orion' }, scope: 'part', contributing: 2, needs_me: {}, measures: { bars: {} }, ...over });
const whole = { next_milestone: { title: 'Public beta', target_at: 1 }, needs_me: { proposals: 2 }, parts: [part('tm_a'), part('tm_b'), part('tm_c', 'stopped')] };
const T = { project_id: 'prj_1' };

describe('the Project popup', () => {
  const html = popH(T, 'tm_a', summary(), null, { whole });

  it('starts with the next milestone, then one row per section, then the folded rest', () => {
    expect(html.startsWith('<p class="meta">Next milestone · Public beta · 15 Jan · about 7 weeks</p>')).toBe(true);
    const order = ['{Requirements|', '{Acceptance|', '{Decisions|', '{Risks|', '{Coverage|', '{Proposals|', '[More sections', '{Foundation|', '{Milestones|', '{Appendix|', '{Meetings|', '{Designs|']
      .filter((x) => x !== '{Coverage|');
    const at = order.map((x) => html.indexOf(x));
    expect(at.every((n) => n > -1), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('names the team in every section link; Proposals counts and opens every team', () => {
    expect(html).toContain('{Requirements|prj_1|2|tm_a|');
    expect(html).toContain('{Decisions|prj_1|3|tm_a|');
    expect(html).toContain('{Proposals|prj_1|prop|tm_a|all|2 open}');
    const solo = popH(T, 'tm_a', summary({ contributing: 1, scope: 'project', needs_me: { proposals: 0 } }), null, {});
    expect(solo).toContain('{Requirements|prj_1|2|tm_a|');
    expect(solo).toContain('{Proposals|prj_1|prop|tm_a|None open}');
  });

  it('leads More sections with Papers and hypotheses in a research project', () => {
    const research = popH(T, 'tm_a', summary({ measures: { kind: 'research', bars: {} } }), null, { whole });
    expect(research.indexOf('{Papers and hypotheses|prj_1|res|tm_a|')).toBeGreaterThan(research.indexOf('[More sections'));
    expect(research.indexOf('{Papers and hypotheses|')).toBeLessThan(research.indexOf('{Foundation|'));
    expect(html).not.toContain('Papers and hypotheses');
  });

  it('holds no Other teams row, and Ecosystem only for a project with a parent or children', () => {
    expect(html).not.toContain('Other teams');
    expect(html).not.toContain('data-team=');
    expect(html).not.toContain('Ecosystem');
    const eco = popH(T, 'tm_a', summary({ project: { id: 'prj_1', name: 'Orion', parent: { id: 'prj_0', name: 'All' } } }), null, { whole, ov: { children: [{ project: { id: 'prj_2', name: 'Child' } }] } });
    expect(eco).toContain('[Ecosystem|data-gtoggle=1]');
    expect(eco).toContain('[All|data-prj=prj_0]');
    expect(eco).toContain('[Child|data-prj=prj_2]');
  });

  it('says when nothing can be read', () => {
    expect(popH({ project_id: null }, 'tm_a', null)).toBe('This team has no project yet');
    expect(popH(T, 'tm_a', null)).toBe('The Blueprint could not be read');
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
    expect(team).toContain('const hasOthers = prjHasOthers(t, bps);');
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

describe('the Project popup\'s foot', () => {
  const acts = (role: string, s: unknown, w: unknown, leads: Record<string, string> = {}, accounts = false) => {
    const S = { me: { role }, teams: ['tm_a', 'tm_b'].map((id) => ({ id, lead_id: leads[id] })) };
    const f = new Function('S', 'projectPeople', 'openD', 'prjAskSheet', 'prjRefineSheet', 'prjExport', 'prjSettings', `${fn('function prjPopActs(')}\nreturn prjPopActs;`)(S, () => accounts ? {} : null);
    return (f('tm_a', s, w) as ({ label: string } | null)[]).filter(Boolean).map((a) => a!.label);
  };

  it('is the administrator\'s: ask, refine, invite, export, settings, and no New team', () => {
    expect(acts('admin', summary(), whole, { tm_b: 'ag_1' })).toEqual(['Ask every team for a report', 'Refine with coordinators', 'Export', 'Project settings']);
    expect(acts('admin', summary(), whole, { tm_b: 'ag_1' }, true)).toContain('Invite someone');
    expect(acts('member', summary(), whole, { tm_b: 'ag_1' })).toEqual([]);
  });

  it('drops Refine without a coordinator, and both team actions in a one-team project', () => {
    expect(acts('admin', summary(), whole)).toEqual(['Ask every team for a report', 'Export', 'Project settings']);
    expect(acts('admin', summary({ contributing: 1 }), null, { tm_a: 'ag_1' })).toEqual(['Export', 'Project settings']);
  });
});

describe('a popup', () => {
  const open = (acts: unknown[]) => {
    const log: string[] = [];
    let click: (e: unknown) => void = () => {}, opts: Record<string, unknown> = {};
    const sh = { addEventListener: (_: string, f: (e: unknown) => void) => { click = f; } };
    const teamPop = new Function('openSheet', 'closeSheet', 'ic', 'esc', `${fn('function teamPop(')}\nreturn teamPop;`)(
      (o: Record<string, unknown>) => { opts = o; return sh; }, () => log.push('close'), () => '', (s: string) => s);
    teamPop('btn', 'Team', 'BODY', acts, () => log.push('row'));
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
  it('has Project, Other teams when there are any, and Team in the header and, on a phone, in ⋯', () => {
    expect(team).toContain("a: prim(true) + popBtn('project', 'Project') + (hasOthers ? popBtn('others', 'Other teams', 'team') : '') + popBtn('team', 'Team') + (over.length ? moreBtn() : ''),");
    expect(team).toContain("hasOthers ? { label: 'Other teams', icon: 'team', phone: true, fn: () => openOthers($('#dbar [data-dbar-more]')) } : null");
    expect(team).toContain('const popOpen = { project: openProject, others: openOthers, team: openTeam };');
    expect(team).toContain('popOpen[b.dataset.tmPop](b)');
    expect(team).toContain('aria-haspopup="dialog"');
    expect(team).toContain("{ label: 'Project', icon: 'graph', phone: true, fn: () => openProject($('#dbar [data-dbar-more]')) }");
    expect(team).toContain("{ label: 'Team', icon: 'team', phone: true, fn: () => openTeam($('#dbar [data-dbar-more]')) }");
  });

  it('keeps Needs you and the board, with no Project or Team card', () => {
    expect(team).not.toMatch(/sec\('Team'|tm-gp|tm-team|bpCard\(/);
    expect(team).toContain('class="sec tm-board only-d"');
    expect(css).not.toMatch(/\.tm-(gp|team)\b/);
    expect(css).not.toContain('.tm-grid{display:grid');
  });

  it('puts the Team card\'s rows, the reports and the usage in the Team popup, with the team\'s actions at the foot', () => {
    const rows = team.slice(team.indexOf('const teamRows = '), team.indexOf('const again = async', team.indexOf('const teamRows = ')));
    for (const l of ['Members', 'Directives', 'Chats', 'Decisions', 'Agents', 'Start on PCs', 'Settings', 'Coordinator reports']) expect(rows).toContain(`title: '${l}'`);
    expect(rows).toContain('admTeamHistRow(t, id)');
    expect(team).toContain('teamRows() + `${tmUseSec(WC?.teams[id], tUse)}`');
    const acts = team.slice(team.indexOf('const teamActs = '), team.indexOf('const popRow = '));
    const at = ["label: 'Start on its PCs'", "label: 'Ask for a report'", 'coMenuItem(t)', "label: 'Stop team…', icon: 'stop', bad: true, confirm: "].map((x) => acts.indexOf(x));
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
