/**
 * Work → Library and the agent page's Brief card (docs/agent-library.md §9): the kind filter over the Directives screen, the
 * Roles, Guides and Subagents lists filtered by where an item is given, Give to… and Add role… with the reach before saving, and
 * the Brief card's state, size by section and what was shortened. The operator's two changes to the approved mockup are checked too:
 * the card shows no version codes, and reach is a count of agents whose names open on a tap, never initials.
 * Static checks on the console source, evaluated with small stubs, like console-agent-cards.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css'), html = read('index.html');
const block = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = src.indexOf(end, i + start.length);
  expect(j, end).toBeGreaterThan(i);
  return src.slice(i, j);
};
const lib = block(js, '/* ---------- Work → Library (docs/agent-library.md §9) ----------', 'async function briefAddRole(');
const helpers = [block(js, 'function dirInside(d, kind, id) {', '\n}\n') + '\n}', block(js, 'const dirRoleTeam = ', '\n'), block(js, 'const dirTeamProject = ', '\n'),
  block(js, 'const dirProj = ', '\n'), block(js, 'const plural = ', '\n'), block(js, 'const dirScParts = ', '\n')].join('\n');

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
/** The library block with stubs for the console helpers it calls. */
function load(S: Any, DIR_PROJ: Any[]) {
  const stubs = {
    S, DIR_PROJ, VIEWS: {}, modOn: () => false, RID: /^[a-z]+[_-][A-Za-z0-9_-]+$/, AG: (id: string) => S.agents.find((a: Any) => a.id === id),
    esc: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ic: (n: string) => `<i data-ic="${n}"></i>`, pill: (k: string, t: string) => `<span class="pill ${t}">${k}</span>`,
    row: (o: Any) => `<div class="row">${o.title}${o.trail || ''}</div>`, overline: (t: string, n?: number) => `<div class="overline">${t}${n ?? ''}</div>`,
    switchBtn: (l: string, on: boolean, a: string) => `<button class="switch${on ? ' on' : ''}" ${a}></button>`, ago: () => '2h', cap: (s: string) => s[0].toUpperCase() + s.slice(1),
    dirFirstLine: (b: string) => String(b).split('\n')[0], DIR_V: { list: null }, dirLiveTeams: () => S.teams,
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(...Object.keys(stubs), `${helpers}\n${lib}\nreturn { libArgs, libArgStr, libKindsHtml, libHere, libAt, libRow, libResourceCard, libNodes, libWho, libReachLine, libScopeName, libGuideFields, briefParts, briefState, briefCardBody, briefRoleRows };`)(...Object.values(stubs));
}
const S = { teams: [{ id: 'tm_a', name: 'Case Command', project_id: 'prj_1', agent_ids: ['ag_1', 'ag_2'] }, { id: 'tm_b', name: 'Signals Lab', project_id: 'prj_2', agent_ids: ['ag_3'] }],
  agents: [{ id: 'ag_1', label: 'Quentin' }, { id: 'ag_2', label: 'Mira' }, { id: 'ag_3', label: 'Orla' }] };
const PROJ = [{ id: 'prj_1', name: 'Echo Case', agent_ids: ['ag_1', 'ag_2'] }, { id: 'prj_2', name: 'Drive', agent_ids: ['ag_3'] }];
const L = load(S, PROJ);
const item = (id: string, assignments: Any[], extra: Any = {}) => ({ id, kind: 'role', title: id, body: 'You are ' + id, version: 1, status: 'active', reach: 0, assignments, ...extra });
const asg = (scope_kind: string, scope_ref: string | null, id = 'lia_' + scope_kind) => ({ id, scope_kind, scope_ref, label: scope_kind });

describe('Library route', () => {
  it('uses the same kinds and selected resource count in desktop tabs and the phone picker', () => {
    const toolbar = L.libKindsHtml('resource', { directive: 5, resource: 3 });
    expect(toolbar).toContain('lib-kinds only-d');
    expect(toolbar).toContain('lib-kind-pick only-m');
    expect(toolbar).toContain('<option value="resource" selected>Resources · 3</option>');
    expect(toolbar).toContain('<option value="directive">Rules · 5</option>');
  });
  it('reads and writes the kind, the scope, the search and Retired, and refuses what it never writes', () => {
    expect(L.libArgs('')).toEqual({ k: 'role', sc: 'hub', q: '', st: 'active' });
    const f = L.libArgs('k=guide&sc=team:tm_a&q=commit&s=retired');
    expect(f).toEqual({ k: 'guide', sc: 'team:tm_a', q: 'commit', st: 'retired' });
    expect(L.libArgs(L.libArgStr(f))).toEqual(f);
    expect(L.libArgs('k=resource&q=mcp')).toEqual({ k: 'resource', sc: 'all', q: 'mcp', st: 'active' });
    const wholeHub = { k: 'resource', sc: 'hub', q: '', st: 'active' };
    expect(L.libArgs(L.libArgStr(wholeHub))).toEqual(wholeHub);
    for (const bad of ['k=directive', 'x=1', 'sc=agent:ag_1', 'k=role&s=gone', 'sc=team:']) expect(L.libArgs(bad), bad).toBeNull();
  });
  it('is registered under Work, highlights the Library tab, and renders controls in the Rules toolbar', () => {
    expect(js).toContain('library: (a) => !!libArgs(a), litem: (a) => RID.test(a),');
    expect(js).toContain("library: 'directives', litem: 'directives',");
    expect(js).toContain("'directives', 'directive', 'library', 'litem', 'ob'");
    expect(js).toContain("b: (LK ? libToolbar('directive', LK, controls) : '') + (retired ? '' : dirInboxHtml())");
    expect(html).toContain('<button data-go="directives"><svg class="i"><use href="#i-book"/></svg>Library<i class="bdg" data-dir-badge hidden></i></button>');
    expect(html).toContain('<button type="button" role="tab" data-go="directives">Library<i class="bdg" data-dir-badge hidden></i></button>');
    expect(js).toContain("const lkind = t.closest('[data-lib-k]'); if (lkind) { e.preventDefault(); libGo(lkind.dataset.libK); return; }");
  });
});

describe('Library editing', () => {
  it('lets a role or subagent select required guides and keeps a retired selection visible', () => {
    const fields = L.libGuideFields([{id:'lib_1',title:'Evidence and Claims',status:'active'}, {id:'lib_2',title:'Old guide',status:'retired'}, {id:'lib_3',title:'Unused retired guide',status:'retired'}], ['lib_2'], 'subagent');
    expect(fields).toContain('Required guides');
    expect(fields).toContain('value="lib_1"');
    expect(fields).toContain('value="lib_2" checked');
    expect(fields).not.toContain('lib_3');
  });
});

describe('Library list', () => {
  it('opens active hosted demos directly from their cards', () => {
    const r = item('lib_demo', [asg('team', 'tm_a')], { kind: 'resource', title: 'Preview', resource: {
      type: 'demo', access: 'public', location: 'https://demo.example.org/preview',
    } });
    expect(L.libNodes({ k: 'resource' }, [r])[0]).toMatchObject({ label: 'All resources', n: 1 });
    expect(L.libResourceCard(r)).toContain('href="https://demo.example.org/preview" target="_blank" rel="noopener noreferrer"');
    expect(L.libResourceCard({ ...r, status: 'retired' })).not.toContain('target="_blank"');
    expect(L.libResourceCard({ ...r, resource: { ...r.resource, location: 'javascript:alert(1)' } })).not.toContain('href=');
  });
  it('shows the resource type, access route and location in the list', () => {
    const r = item('lib_r', [], { kind: 'resource', resource: { type: 'mcp', access: 'request', location: 'https://tools.example.org/mcp' } });
    expect(L.libRow(r, 'hub', null)).toContain('MCP server · Request access first · https://tools.example.org/mcp');
  });
  const A = item('Code reviewer', [asg('team_role', 'tm_a|worker')], { reach: 3 }), B = item('Commit style', [asg('hub', null)], { kind: 'guide' });
  const C = item('Researcher', []), D = item('Spec writer', [asg('agent', 'ag_3')]);
  it('the tree filters on where an item is given; an item given to nobody shows under the whole hub', () => {
    expect(L.libHere(A, 'project', 'prj_1')).toBe(true);
    expect(L.libHere(A, 'team', 'tm_a')).toBe(true);
    expect(L.libHere(A, 'hub', null)).toBe(false);
    expect(L.libHere(B, 'hub', null)).toBe(true);
    expect(L.libHere(C, 'hub', null)).toBe(true);
    expect(L.libHere(C, 'project', 'prj_1')).toBe(false);
    expect(L.libHere(D, 'team', 'tm_b')).toBe(true);
    expect(L.libHere(D, 'team', 'tm_a')).toBe(false);
    const N = L.libNodes({ sc: 'hub' }, [A, B, C, D]);
    expect(N.map((x: Any) => [x.label, x.n])).toEqual([['Whole hub', 2], ['Echo Case', 1], ['Case Command', 1], ['Drive', 1], ['Signals Lab', 1]]);
  });
  it('a row has the badge of where it is given here, the number of agents it reaches, and nothing for none', () => {
    const r = L.libRow(A, 'project', 'prj_1');
    expect(r).toContain('<span class="dir-b role">Team role</span>');
    expect(r).toContain('<span class="dir-reach">3 agents</span>');
    expect(r).toContain('data-lsw="Code reviewer"');
    const c = L.libRow(C, 'hub', null);
    expect(c).not.toMatch(/dir-b |agent/);
    expect(c).toContain('<span class="dir-reach"></span>');
  });
  it('names a scope short: the team and its role, a project or an agent by name', () => {
    expect(L.libScopeName(asg('team_role', 'tm_a|worker'))).toBe('Case Command · worker');
    expect(L.libScopeName(asg('project', 'prj_2'))).toBe('Drive');
    expect(L.libScopeName(asg('agent', 'ag_2'))).toBe('Mira');
    expect(L.libScopeName(asg('hub', null))).toBe('All agents');
  });
});

describe('Reach: a count, names on a tap, never initials', () => {
  it('shows "2 agents" with the names inside a disclosure', () => {
    const w = L.libWho(['ag_1', 'ag_2']);
    expect(w).toContain('<details class="lib-who"><summary>2 agents</summary>');
    expect(w).toContain('<a href="#" data-ses="ag_1">Quentin</a>, <a href="#" data-ses="ag_2">Mira</a>');
    expect(L.libWho([])).toBe('');
  });
  it('the Reaches line of Give to… and Add role… counts the new agents and hides the size until something is chosen', () => {
    const r = L.libReachLine(['ag_1', 'ag_2', 'ag_3'], new Set(['ag_1']), 'x'.repeat(2048));
    expect(r).toContain('3 agents');
    expect(r).toContain('<span class="pill ok">+2</span>');
    expect(r).toContain('Brief +2.0 KiB');
    expect(L.libReachLine(['ag_1'], new Set(), '')).not.toContain('Brief +');
  });
  it('the item page heads its assignments with the agents reached, not a bare number read as rows', () => {
    expect(js).toContain("sec(`Reaches${reach.size ? ' ' + plural(reach.size, 'agent') : ''}`, asg + inherited + kept)");
    expect(js).not.toContain("`Reaches${reach.size ? ' · ' + reach.size : ''}`");
  });
  it('no initials avatars anywhere in the library, the Brief card or the sheets', () => {
    const src = block(js, '/* ---------- Work → Library (docs/agent-library.md §9) ----------', '\n/* One settings row:');
    expect(src).not.toMatch(/initials\(|coAv\(|class="av/);
  });
});

describe('Brief card', () => {
  const text = ['<!-- conclave:brief v1 abcdef123456 -->', '# Quentin', '', '## Who you are', '', 'You are Quentin.', '', '## Team role', '', 'x'.repeat(1000), '', '## Your roles', '', 'y'.repeat(500), '', '## Rules', '', 'z'.repeat(2000), '', '## Working with Conclave', '', 'w'].join('\n');
  const b = (o: Any = {}) => ({ version: 'abcdef123456', text, size: new TextEncoder().encode(text).length, budget: 24576, items: [], shortened: [], delivered_version: 'abcdef123456', delivered_at: 1, ...o });
  it('splits the size by section: Role, Added roles, Directives, Guides (only those with text)', () => {
    const p = L.briefParts(text).parts;
    expect(p.map((x: Any) => x.l)).toEqual(['Role', 'Added roles', 'Directives']);
    expect(p[0].n).toBeGreaterThan(1000);
    expect(p[2].n).toBeGreaterThan(2000);
  });
  it('says Current, PC behind or Not on the PC yet, with when it was written, and shows no version code', () => {
    expect(L.briefState(b())).toBe('current');
    expect(L.briefState(b({ delivered_version: '000000000000' }))).toBe('behind');
    expect(L.briefState(b({ delivered_version: null }))).toBe('none');
    const cur = L.briefCardBody(b());
    expect(cur).toContain('<span class="pill ok">Current</span>');
    expect(cur).toContain('reported by PC 2h ago');
    expect(cur).toContain('Awaiting acknowledgement');
    expect(L.briefCardBody(b({ seen_version: b().version, explicit_full_read: true }))).toContain('Agent acknowledged this version');
    expect(L.briefCardBody(b({ delivered_version: '000000000000' }))).toContain('<span class="pill warn">PC behind</span>');
    const none = L.briefCardBody(b({ delivered_version: null, delivered_at: null }));
    expect(none).toContain('Not on the PC yet');
    expect(none).not.toContain('written');
    // The operator: no version codes on the card; the preview skips the header line that carries one.
    for (const h of [cur, none]) { expect(h).not.toContain('abcdef123456'); expect(h).not.toContain('000000000000'); }
  });
  it('shows the playbook choice only for agents with multiple eligible teams', () => {
    const teams = [{ id: 'a', name: 'Research' }, { id: 'b', name: 'Implementation' }];
    expect(L.briefCardBody(b({ playbook_teams: teams.slice(0, 1) }))).not.toContain('data-brf-team');
    const card = L.briefCardBody(b({ playbook_teams: teams, preferred_team: 'b', playbook_team: 'b' }));
    expect(card).toContain('value="b" selected>Implementation');
    expect(card).toContain('value="">Automatic</option>');
  });
  it('lists what was shortened only when something was, with a count on the size line', () => {
    expect(L.briefCardBody(b())).not.toContain('Shortened');
    const s = L.briefCardBody(b({ shortened: [{ id: 'lib_1', kind: 'guide', title: 'Release checklist', version: 1 }] }));
    expect(s).toContain('<span class="pill warn">1 shortened</span>');
    expect(s).toContain('Release checklist');
  });
  it('the versions are in the full text only; the card sits on the Work tab with Roles and Subagents beside Directives', () => {
    expect(block(js, 'function briefFull(b, anchor) {', '\n}\n')).toContain('Hub <span class="id">${esc(b.version)}</span>');
    expect(js).toContain("...(brf ? [{ key: 'brief', col: 1, narrow: 1.5, html: card('file', 'Brief', briefCardBody(brf)) }] : []),");
    expect(js).toContain("api('/agents/' + u + '/brief').then((x) => x.brief).catch(() => null)");
  });
  it('the Roles card badges each role by the most specific assignment that gives it to the agent; only an agent one can be taken back', () => {
    const roles = [item('Curator', [asg('hub', null), asg('team_role', 'tm_a|worker')]), item('Release manager', [asg('agent', 'ag_1', 'lia_x')])];
    const h = L.briefRoleRows(roles, 'ag_1', [{ team_id: 'tm_a', role: 'worker' }], [S.teams[0]]);
    expect(h).toContain('<span class="dir-b role">Team role</span><a class="lib-al" href="#litem/Curator">Curator</a>');
    expect(h).toContain('data-brf-rm="Release manager|lia_x"');
    expect(h.match(/data-brf-rm/g)?.length).toBe(1);
  });
});

describe('Styles', () => {
  it('chips stay square, and the item page is one column on a phone', () => {
    expect(css).toContain('.lib-chip{display:inline-flex;align-items:center;gap:var(--s1);height:32px;padding:0 0 0 var(--s2);border:1px solid var(--line-2);border-radius:var(--r-chip);');
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\n {2}\.lib-dt\{grid-template-columns:minmax\(0,1fr\)\}/);
  });
});
