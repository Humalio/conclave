/**
 * Operator console, team page (docs/dashboard-ux.md, The team page's popups): Project ▾ and Teams ▾ open popovers
 * in place of the side column's cards, and ⋯ holds only what starts the project over. The popup builders run from app.js with stubbed
 * helpers; the rest reads the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const team = fn('VIEWS.team = async');

type Row = { title?: string; meta?: string; trail?: string; attrs?: Record<string, string> };
/* prjPopH and the Other teams menu with the real link builders; each row prints as "[title|attributes]", each section row as
   "{label|link|figure}". */
/* The viewer (an admin unless a test says otherwise) and the Project settings row's map, shared with prjPopH. */
const viewer = { me: { role: 'admin' } as { role: string } | null };
const prjSetOf = new Map<string, { pid: string; setup: unknown; project: string; team: unknown }>();
const built = (() => {
  const src = `${line('const bpArg = ')}\n${line('const bpFiltStr = ')}\n${line('const teamHasDelivery = ')}\n${line('const teamHasPapers = ')}\n${fn('function prjPopH(')}\nreturn { prjPopH };`;
  const stubs: Record<string, unknown> = {
    row: (o: Row) => `[${o.title}${o.trail ? ' ' + o.trail : ''}|${Object.entries(o.attrs || {}).map(([k, v]) => `${k}=${v}`).join(' ')}]`,
    bpLine: (label: string, go: string, val: string) => `{${label}|${go}|${val}}`,
    bpOvRow: (c: { project: { id: string; name: string } }, go: (p: string) => Record<string, string>) => `[${c.project.name}|data-prj=${go(c.project.id)['data-prj']}]`,
    none: (_: string, label: string) => label, esc: (s: string) => s, ic: () => '', plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    mdPlain, planDate: () => '15 Jan', bpTimeLeft: () => 'about 7 weeks', bpSecN: (byKind: Record<string, number> | undefined, n: string) => byKind?.[n] ?? 2, bpGapN: () => 0,
    bpItemArg: (p: string, k: string) => `${p}|${k}`, bpLabel: (s: string) => s, modFeatureOff: () => false, obSetupFolds: (setup: unknown) => !!setup, S: viewer, PRJ_SET_OF: prjSetOf,
  };
  return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as {
    prjPopH: (t: unknown, id: string, s: unknown, o?: unknown) => string;
  };
})();
const popH = built.prjPopH;

const part = (id: string, status = 'running') => ({ team: { id, name: id.toUpperCase(), status }, health: null });
const summary = (over: Record<string, unknown> = {}) => ({ project: { id: 'prj_1', name: 'Orion', status: 'active' }, scope: 'part', contributing: 2, needs_me: {}, measures: { bars: { milestones: { done: 3, total: 5 } } }, ...over });
const whole = { next_milestone: { title: '**Public beta**', target_at: 1 }, needs_me: { proposals: 2 }, parts: [part('tm_a'), part('tm_b'), part('tm_c', 'stopped')] };
const T = { project_id: 'prj_1' };

// The Delivery and Papers cards are tested in console-project-tiles.test.ts.

describe('the Project popup', () => {
  const html = popH(T, 'tm_a', summary({ risks: { open: 1 } }), { whole });

  it('starts with the next milestone, then every section in one list, the most used first, with no More sections fold', () => {
    expect(html.startsWith('<p class="meta">Next milestone · Public beta · 15 Jan · about 7 weeks</p>')).toBe(true);
    const order = ['{Requirements|', '{Acceptance|', '{Decisions|', '{Risks|', '{Coverage|', '{Proposals|', '{Milestones|', '{Foundation|', '{Backlog|', '{Appendix|']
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

  it('leaves out Decisions and Milestones when the team has none of them', () => {
    const empty = popH(T, 'tm_a', summary({ risks: { open: 1 }, by_kind: { '3': 0 }, measures: { bars: { milestones: { done: 0, total: 0 } } } }), { whole });
    expect(empty).not.toContain('{Decisions|');
    expect(empty).not.toContain('{Milestones|');
    expect(empty).toContain('{Risks|');
    expect(empty).toContain('{Foundation|');
    // Questions: no row, and no "None open", when none is open or blocking.
    const noQ = popH(T, 'tm_a', summary({ questions: { open: 0, blocking: 0 } }), { whole });
    expect(noQ).not.toContain('{Questions|');
    expect(noQ).not.toContain('None open');
    expect(popH(T, 'tm_a', summary({ questions: { open: 2, blocking: 0 } }))).toContain('{Questions|prj_1|q|tm_a|2 open}');
  });

  it('lists What we know after the main sections in a research project', () => {
    const research = popH(T, 'tm_a', summary({ measures: { kind: 'research', bars: {} } }), { whole });
    expect(research.indexOf('{What we know|prj_1|res|tm_a|')).toBeGreaterThan(research.indexOf('{Decisions|'));
    expect(research).not.toContain('More sections');
    expect(research.indexOf('{What we know|')).toBeLessThan(research.indexOf('{Foundation|'));
    expect(html).not.toContain('What we know');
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

  it('leaves out everything the Delivery card shows, and keeps those rows without the card', () => {
    const impl = popH(T, 'tm_a', summary({ project: { id: 'prj_1', name: 'Orion', kind: 'implementation' }, measures: { bars: { frs: { done: 1, total: 2 }, milestones: { done: 3, total: 5 } } } }), { whole });
    // Requirements (the card's button and tile), Acceptance and the next milestone and Milestones (its tiles) are not rows.
    expect(impl).not.toMatch(/\{Requirements\||\{Acceptance\||Next milestone|\{Milestones\|/);
    for (const r of ['{Decisions|', '{Proposals|']) expect(impl).toContain(r);
    // Blocking work stays first, then Decisions and the rest.
    const blk = popH(T, 'tm_a', summary({ project: { id: 'prj_1', name: 'Orion', kind: 'implementation' }, questions: { blocking: 2 }, by_kind: { fr: 5 } }), { whole });
    expect(blk.indexOf('{Blocking work|')).toBeGreaterThan(-1);
    expect(blk.indexOf('{Blocking work|')).toBeLessThan(blk.indexOf('{Decisions|'));
    expect(blk).not.toContain('{Requirements|');
    // The card keeps the count the row had: the Requirements button reads the same bpSecN(by_kind, 2).
    expect(js).toContain('const nReq = bpSecN(summary.by_kind, 2)');
    // Design is the Delivery card's button there, so it leaves the popup; without the card it stays a row.
    expect(impl).not.toContain('{Backlog|');
    expect(html).toContain('{Backlog|prj_1|des|tm_a|');
    expect(impl).not.toContain('More sections');
    // No Delivery card (a project of another kind): the rows and the milestone stay.
    expect(html).toContain('{Requirements|');
    expect(html).toContain('{Acceptance|');
    expect(popH(T, 'tm_a', summary({ measures: { bars: { milestones: { done: 3, total: 5 } } } }), { whole })).toContain('{Milestones|');
    expect(html).toContain('Next milestone · Public beta');
    expect(html).not.toContain('Product requirements');
    // The section's own name, in its page header, breadcrumbs and tabs, is Requirements too (BP_TABS).
    expect(js).toContain("['2', 'Requirements']");
    expect(js).not.toMatch(/Product [Rr]equirements/);
    expect(fn('function teamDeliveryCard(')).toContain("if (!teamHasDelivery(summary)) return '';");
  });

  it('leaves the papers to the Papers card in a research project, and its buttons replace the What we know and Backlog rows', () => {
    const papers = [{ key: 'PAP-1', target_at: 1, supported: 1, total: 3, ready: false }];
    const research = (o: Record<string, unknown>) => popH(T, 'tm_a', summary({ measures: { kind: 'research', bars: {} }, ...o }), { whole });
    const withPapers = research({ papers });
    expect(withPapers).not.toContain('PAP-1');
    // The Papers card's What we know button opens the workspace, so with papers the popup has no row for it; without the card it keeps one.
    expect(withPapers).not.toContain('{What we know|');
    expect(research({ papers: [] })).toContain('{What we know|prj_1|res|tm_a|');
    // The Papers card's Backlog button opens the designs, so with papers the popup has no Backlog row; with no card it keeps one.
    expect(withPapers).not.toContain('{Backlog|');
    expect(research({ papers: [], published_papers: 1 })).not.toContain('{Backlog|');
    expect(research({ papers: [] })).toContain('{Backlog|prj_1|des|tm_a|');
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

describe('the Teams popup, a team switcher', () => {
  /* The switcher's builder, run with plain stubs: a row prints its title, meta, trail and attributes. */
  const sw = (() => {
    const src = ['const TM_SW_ORDER = ', 'const tmSwN = ', 'const tmSwMeta = ', 'const TM_SW_TONE = ', 'const tmSwChip = '].map((h) => { const i = js.indexOf(h); return js.slice(i, js.indexOf(';\n', i) + 1); }).join('\n')
      + `\n${fn('function tmSwitchH(')}\n${(() => { const i = js.indexOf('const tmSwUse = '); return js.slice(i, js.indexOf('};\n', i) + 2); })()}\nreturn { tmSwitchH, tmSwUse, tmSwMeta };`;
    const stubs: Record<string, unknown> = {
      row: (o: { title: string; meta: string; trail: string; attrs: Record<string, string> }) => `[${o.title}|${o.meta}|${o.trail}|${Object.entries(o.attrs || {}).map(([k, v]) => `${k}=${v}`).join(' ')}]`,
      overline: (t: string, n: unknown = '') => `<o>${t}${n !== '' ? ' ' + n : ''}</o>`, pill: (l: string, tone: string) => `(${l}:${tone})`, cap: (s: string) => s[0]!.toUpperCase() + s.slice(1), esc: (s: string) => s, initials: (s: string) => s.slice(0, 2).toUpperCase(), plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
      planDate: (t: number) => (t === 1 ? '28 Nov' : '7 Dec'), raw: (s: string) => s, ic: (n: string) => `<${n}>`, dynKindL: (k: string) => k[0]!.toUpperCase() + k.slice(1), wcHtml: (c?: { line: string }) => c?.line ?? '', info: () => '', wcInfo: () => '',
    };
    return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as {
      tmSwitchH: (t: unknown, o?: unknown) => string; tmSwUse: (c?: unknown, u?: unknown) => string; tmSwMeta: (x: unknown, kind?: string | null) => string;
    };
  })();
  const me = { id: 'tm_a', name: 'Acme', status: 'running', project_id: 'prj_1', dynamic: { kind: 'research' }, counts: { in_progress: 3, in_review: 0 },
    members: ['Coordinator', 'Researcher 1', 'Researcher 2', 'Writer', 'Reviewer'].map((l, i) => ({ agent_id: 'a' + i, label: l })) };
  const others = [{ id: 'tm_x', name: 'Experiments', status: 'stopped', members: 2, updated_at: 1 }, { id: 'tm_d', name: 'Data analysis', status: 'paused', members: 3, paused_until: 2 },
    { id: 'tm_p', name: 'Paper writing', status: 'running', members: 4, counts: { in_progress: 2, in_review: 1 } }];

  it('shows the team you are in as a card: initials, name, status, kind, members, work in progress, avatars and Open team page', () => {
    const h = sw.tmSwitchH(me, { others: [], project: 'Northwind' });
    expect(h.startsWith('<o>You are in</o><div class="tsw-cur">')).toBe(true);
    expect(h).toContain('<span class="tsw-ic" aria-hidden="true">AC</span>');
    expect(h).toContain('<b class="ellip">Acme</b>(Running:ok)');
    expect(h).toContain('<p class="meta">Research · 5 members · 3 doing, 0 in review</p>');
    expect(h).toContain('<span class="av">CO</span><span class="av">RE</span><span class="av">RE</span><span class="av">WR</span><span class="av more">+1</span>');
    expect(h).toContain('<button type="button" class="btn sm pri" data-tm-row data-tpage="tm_a">Open team page<chev></button>');
  });

  it('lists the project\'s other teams, running first and stopped last, each switching to that team', () => {
    const h = sw.tmSwitchH(me, { others, kinds: { tm_p: 'writing', tm_d: null }, project: 'Northwind' });
    expect(h).toContain('<o>Other teams in Northwind 3</o><div class="pcard tsw-list">');
    const rows = [...h.matchAll(/\[([^|\]]*)\|([^|\]]*)\|([^|\]]*)\|([^\]]*)\]/g)].map((m) => [m[1], m[2], m[4]]);
    expect(rows).toEqual([
      ['<span class="ellip">Paper writing</span>(Running:ok)', 'Writing · 4 members · 2 doing, 1 in review', 'data-team=tm_p title=Switch to Paper writing'],
      ['<span class="ellip">Data analysis</span>(Paused:warn)', '3 members · paused until 7 Dec', 'data-team=tm_d title=Switch to Data analysis'],
      ['<span class="ellip">Experiments</span>(Stopped:idle)', '2 members', 'data-team=tm_x title=Switch to Experiments'],
    ]);
    // Switch shows on hover or keyboard focus.
    expect(h).toContain('<span class="tsw-sw">Switch</span>');
    expect(css).toContain('.tsw-row:hover .tsw-sw,.tsw-row:focus-visible .tsw-sw{opacity:1}');
    // The grey Stopped chip has a fill that shows in dark as in light.
    expect(css).toContain('.tsw-cur .pill.idle,.tsw-list .pill.idle{background:color-mix(in srgb,var(--text) 12%,transparent);color:var(--muted)}');
  });

  it('says when no other team is in the project, or the teams could not be read, and has no list outside a project', () => {
    expect(sw.tmSwitchH(me, { others: [], project: 'Northwind' })).toContain('<o>Other teams in Northwind</o><p class="meta">No other team in this project</p>');
    expect(sw.tmSwitchH(me, { others: null })).toContain('<p class="meta">The other teams could not be read</p>');
    expect(sw.tmSwitchH({ ...me, project_id: null }, { others: [] })).not.toContain('Other teams');
  });

  it('ends with this week\'s tokens and Details, and New team for the operator', () => {
    const use = sw.tmSwUse({ line: '12.6 M tokens this week' }, { reported: true });
    expect(use).toBe('<button type="button" class="tsw-use" data-tm-row data-tmuse="open">12.6 M tokens this week · Details<chev></button>');
    const h = sw.tmSwitchH(me, { others: [], use, canNew: true });
    expect(h).toContain(`<div class="tsw-foot">${use}<span class="sp"></span><button type="button" class="btn sm ghost" data-tm-row data-tm-new><plus>New team</button></div>`);
    expect(sw.tmSwitchH(me, { others: [] })).not.toContain('tsw-foot');
    // With the 30 days unread the week line is plain text; with nothing to show there is none.
    expect(sw.tmSwUse({ line: '5 tokens this week' }, null)).toBe('<span class="tsw-use">5 tokens this week</span>');
    expect(sw.tmSwUse({ line: '' }, { reported: true })).toContain('No tokens this week · Details');
    expect(sw.tmSwUse(undefined, { reported: true })).toContain('Last 30 days · Details');
    expect(sw.tmSwUse({ line: '' }, { reported: false })).toBe('');
  });

  it('is opened by the team page with the project\'s other teams and their kinds, and routes its buttons', () => {
    expect(team).toContain("const others = t.project_id ? S.teams.filter((x) => x.project_id === t.project_id && x.id !== id) : [];");
    // It opens at once, with the kinds read last time; each kind is read after and written into its row.
    expect(team).toContain('const openTeam = (anchor) => {');
    expect(team).not.toContain('await Promise.all(others.map');
    expect(team).toContain("const kinds = Object.fromEntries(others.map((x) => [x.id, TM_SW_KIND.get(x.id) || null]));");
    expect(team).toContain("for (const x of others) api('/teams/' + encodeURIComponent(x.id) + '/dynamic').then((r) => {");
    expect(team).toContain('if (m) m.textContent = tmSwMeta(x, r.dynamic?.kind || null);');
    expect(team).toContain("teamPop(anchor, 'Teams', tmSwitchH(t, { others, kinds, project: bps?.project.name || t.project_name || '', use: tmSwUse(WC?.teams[id], tUse), canNew: adm }), [], (r) => {");
    expect(team).toContain("if (r.matches('[data-tpage]')) openD('tpage', id);");
    expect(team).toContain("else if (r.matches('[data-tm-new]')) go('tbuild', bps && prjTakesTeam(bps.project) ? bps.project.id : undefined);");
    // A row of another team switches through the page's own [data-team] handler, which opens that team's page (its board, Ask and header).
    expect(js).toContain("const tmm = t.closest('[data-team]'); if (tmm) { openD('team', tmm.dataset.team); return; }");
    expect(fn('function teamPop(')).toContain("const r = e.target.closest('.lrow:not([data-gtoggle]),[data-bpv],[data-tm-row]');");
  });

  it('holds no team management: Members, Run members, Settings, Stop team and the Switch team row are gone', () => {
    for (const x of ["title: 'Members'", "title: 'Run members'", "title: 'Settings'", "title: 'Switch team'", 'data-team-others', 'openOthers', 'teamRows', 'tmUseSec']) expect(team, x).not.toContain(x);
    expect(team).not.toMatch(/teamActs|stopTeam|Stop \$\{t\.name\}|Change the pause/);
    expect(js).not.toMatch(/function prjOthersH|const prjHasOthers|function tmUseSec/);
    expect(js.split('label: `Stop ${t.name}…`').length - 1).toBe(1);
    expect(fn('VIEWS.tpage = async')).toContain('label: `Stop ${t.name}…`');
  });

  it('opens as a bottom sheet on a phone with the button full width, and keeps chips square', () => {
    expect(css).toContain('@media (max-width:767.98px){.tsw-cur{flex-wrap:wrap}.tsw-cur>.btn{width:100%;justify-content:center}.tm-pop .tsw-cur .t-avs{display:flex}}');
    expect(fn('function teamPop(')).toContain("openSheet({ title, anchor, cls: 'tm-pop', scroll: true,");
    expect(css).toContain('--r-chip:3px');
  });
});

describe('Project settings, the popup\'s last row', () => {
  it('ends an admin\'s popup, below Dropped, and carries the team\'s setup', () => {
    const setup = { request_id: 'obr_1', state: 'done' };
    const h = popH({ project_id: 'prj_1', setup }, 'tm_a', summary({ dropped: 2 }), { whole });
    expect(h.endsWith('{Project settings|tm_a|}') || /\{Project settings\|tm_a\|\}(<\/[a-z]+>)*$/.test(h), h.slice(-200)).toBe(true);
    expect(h.indexOf('{Dropped|')).toBeGreaterThan(-1);
    expect(h.indexOf('{Dropped|')).toBeLessThan(h.indexOf('{Project settings|'));
    expect(h).not.toContain('{Setup|');
    expect(prjSetOf.get('tm_a')).toMatchObject({ pid: 'prj_1', setup, project: 'prj_1', team: { project_id: 'prj_1' } });
  });

  it('carries no setup when the team has none, and is not there for anyone but an admin', () => {
    popH(T, 'tm_b', summary(), { whole });
    expect(prjSetOf.get('tm_b')).toMatchObject({ pid: 'prj_1', setup: null, project: 'prj_1', team: { project_id: 'prj_1' } });
    viewer.me = { role: 'member' };
    try { expect(popH(T, 'tm_c', summary(), { whole })).not.toContain('Project settings'); } finally { viewer.me = { role: 'admin' }; }
  });

  it('is wired: the row opens Project settings with the setup, which shows it as a section', () => {
    expect(js).toContain("bpLine('Project settings', id, '', null, 'data-prj-set', { title: 'Open Project settings' })");
    expect(js).toContain("const pst = t.closest('[data-prj-set]'); if (pst) { prjSetOpen(pst); return; }");
    expect(js).toContain('prjSettings(o.pid, { setup: o.setup, setupProject: o.project, setupTeam: o.team })');
    expect(js).toContain('function admPrjSheet(p, L = [], { setup = null, setupProject = null, setupTeam = null } = {}) {');
    expect(js).not.toContain("label: 'Project settings'");
    // The setup's values wrap in Project settings, as in the setup sheet: the source shows in full.
    expect(css).toContain('.prj-setup) .kv-v{white-space:normal;overflow-wrap:anywhere}');
  });
});

describe('the Project button\'s blocking count', () => {
  // The button as the team page draws it, from the summary the popup reads (bps); plural as in app.js.
  const button = (bps: unknown) => new Function('bps', 'ic', 'plural', `${line('  const blkN = ')}\n${line('  const popBtn = ')}\nreturn popBtn('project', 'Project', '', blkN);`)(
    bps, () => '', (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`) as string;

  it('shows the popup\'s Blocking work count as a square amber count, and says what it is', () => {
    const s = summary({ questions: { blocking: 3 } });
    expect(popH(T, 'tm_a', s, { whole })).toContain('{Blocking work|');
    const h = button(s);
    expect(h).toContain('Project<span class="n warn-n" aria-hidden="true">3</span>');
    expect(h).toContain('aria-label="Project, 3 items blocking work"');
    expect(h).toContain('title="3 items blocking work"');
    expect(button(summary({ questions: { blocking: 1 } }))).toContain('aria-label="Project, 1 item blocking work"');
  });

  it('shows no count at 0 or with no project', () => {
    for (const bps of [summary({ questions: { blocking: 0 } }), summary(), null]) {
      const h = button(bps);
      expect(h).not.toContain('warn-n');
      expect(h).not.toContain('aria-label');
    }
  });

  it('uses the popup\'s own source, and the phone menu\'s Project item carries it too', () => {
    expect(fn('function prjPopH(')).toContain('const qn = s.questions;');
    expect(team).toContain('prjPopH(t, id, bps, { whole, ov })');
    expect(team).toContain("const blkN = bps?.questions?.blocking || 0");
    expect(team).toContain("popBtn('project', 'Project', '', blkN)");
    expect(team).toContain("{ label: 'Project', icon: 'graph', phone: true, n: blkN, nLabel: blkL, fn:");
    expect(js).toContain('${m.n ? `<span class="n warn-n" aria-hidden="true">${m.n}</span>` : \'\'}');
  });

  it('is styled like the Backlog count, in amber', () => {
    expect(css).toContain('.n.warn-n,.dh .n.warn-n{font:var(--t-cap);font-variant-numeric:tabular-nums;color:var(--warn-t);background:var(--warn-soft);border:1px solid var(--warn);padding:0 var(--s2);border-radius:var(--r-chip)}');
    expect(css).toMatch(/\.tm-go \.n\{[^}]*border-radius:var\(--r-chip\)/);
  });
});

describe('project actions in the overflow', () => {
  const acts = (role: string, s: unknown, leads: Record<string, string> = {}, accounts = false, secondStatus = 'running') => {
    const S = { me: { role }, teams: ['tm_a', 'tm_b'].map((id) => ({ id, project_id: 'prj_1', status: id === 'tm_a' ? 'running' : secondStatus, lead_id: leads[id] })) };
    const overflow = new Function('S', 'projectPeople', 'prjExport', `${fn('function prjPopActs(')}\nreturn prjPopActs;`)(S, () => accounts ? {} : null);
    const labels = (items: ({ label: string } | null)[]) => items.flatMap((a) => a ? [a.label] : []);
    return { overflow: labels(overflow(s)) };
  };

  it('is the administrator\'s: invite and export, and no New team', () => {
    expect(acts('admin', summary(), { tm_a: 'ag_1', tm_b: 'ag_2' })).toEqual({ overflow: ['Export'] });
    expect(acts('admin', summary(), { tm_b: 'ag_1' }, true).overflow).toContain('Invite someone');
    expect(acts('member', summary(), { tm_b: 'ag_1' })).toEqual({ overflow: [] });
  });

  it('has no Refine requirements row; the Requirements section keeps its own Refine with coordinator', () => {
    expect(js).not.toContain("label: 'Refine requirements'");
    expect(js).not.toContain('prjBriefingActs');
    expect(js).toContain('refineFn = (anchor) => prjRefineSheet({ pid, parts: sum.parts || [], team,');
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

  it('opens from its button (a centred dialog with its body, a menu under the button without one) and lists its actions at the foot', () => {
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
    expect(team).toContain("popBtn('project', 'Project', '', blkN) + popBtn('team', 'Teams', 'team') + popBtn('briefings', 'Meetings', 'note')");
    expect(team).not.toContain("'Briefings'");
    expect(team).toContain('const popOpen = { project: openProject, team: openTeam, briefings: openMeetings };');
    expect(team).toContain('popOpen[b.dataset.tmPop](b)');
    expect(team).toContain('aria-haspopup="dialog"');
    expect(team).toContain("{ label: 'Project', icon: 'graph', phone: true, n: blkN, nLabel: blkL, fn: () => openProject($('#dbar [data-dbar-more]')) }");
    expect(team).toContain("{ label: 'Teams', icon: 'team', phone: true, fn: () => openTeam($('#dbar [data-dbar-more]')) }, { label: 'Meetings', icon: 'note', phone: true, fn: () => openMeetings($('#dbar [data-dbar-more]')) }, ...over");
  });

  it('keeps Project for navigation and project actions in the overflow; the team screens are on the Team page', () => {
    expect(team).not.toMatch(/hasProjectSettings|openSettings/);
    expect(team).toContain("prjPopH(t, id, bps, { whole, ov }), [], popRow);");
    expect(team).toContain("const projectActions = prjPopActs(bps);");
    expect(team).toContain("over.unshift(...projectActions,");
    // The Teams popup's Open team page is the way into everything about the team.
    for (const r of ["title: 'Way of working'", "title: 'Directives'", "title: 'Chats'", "title: 'Members'", "title: 'Settings'", "'data-tdyn'", "'data-tdirs'", "'data-tchats'", "'data-members'", "'data-tsettings'"]) expect(team).not.toContain(r);
    expect(team).toContain("tmSwitchH(t, {");
    expect(js).not.toContain('function teamLinkRows(');
    // Way of working leads How it works; Directives and Chats still open through the page's own handlers (their tabs).
    expect(fn('VIEWS.tsettings = async')).toContain('<h4 class="overline">Way of working</h4><div class="pcard">${teamWayRow(t, teamId)}</div>');
    expect(js).toContain("const tds = t.closest('[data-tdirs]'); if (tds) { openD('tdirs', tds.dataset.tdirs); return; }");
    expect(js).toContain("const tch = t.closest('[data-tchats]'); if (tch) { openD('tchats', tch.dataset.tchats); return; }");
  });

  it('groups Meetings by intent, with Meeting notes unless that feature is off, and omits empty sections', () => {
    const meetings = team.slice(team.indexOf('const openMeetings = '), team.indexOf('const popOpen = '));
    const meeting = { label: 'Meeting brief', group: 'briefings' }, past = { label: 'Past meetings', group: 'briefings', section: 'read' };
    const open = (role: string, items: unknown[], { notesOff = false, pid = 'prj_1' } = {}) => {
      const run = new Function('projectMenu', 'S', 'hasCoord', 't', 'id', 'bps', 'pid', 'teamPop', 'modFeatureOff', 'bpArg', 'openD',
        `${meetings}\nopenMeetings(null);`);
      let title = '', result: { heading?: string; label?: string; fn?: () => void }[] = [];
      const opened: string[] = [];
      run(items, { me: { role } }, true, { status: 'running' }, 'tm_a', {}, pid,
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
