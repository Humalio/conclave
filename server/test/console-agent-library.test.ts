/**
 * Work → Library and the agent page's Brief card (docs/agent-library.md §9): the kind filter over the Directives screen, the
 * Roles, Guides and Subagents lists filtered by where an item is given, Give to… and Add role… with the reach before saving, and
 * the Brief card's state, size by section and what was shortened. The operator's two changes to the approved mockup are checked too:
 * the card shows no version codes, and reach is a count of agents whose names open on a tap, never initials. The one place with
 * initials is a resource card's teams, from the resource cards mockup the operator approved on 14 Dec.
 * Static checks on the console source, evaluated with small stubs, like console-agent-cards.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css'), html = read('index.html');
// The shared agent avatar (agAv) and the app logo set it draws from, as app.js has them.
const avatar = (() => { const a = js.indexOf('const AP_APPS = '), f = js.indexOf('function agAv('); return js.slice(a, js.indexOf('\n', a) + 1) + js.slice(f, js.indexOf('\n}\n', f) + 3); })();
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
function load(S: Any, DIR_PROJ: Any[], skills = false) {
  const stubs = {
    S, DIR_PROJ, VIEWS: skills ? { skills: () => null } : {}, modOn: (id: string) => skills && id === 'skills', RID: /^[a-z]+[_-][A-Za-z0-9_-]+$/, AG: (id: string) => S.agents.find((a: Any) => a.id === id),
    esc: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ic: (n: string) => `<i data-ic="${n}"></i>`, pill: (k: string, t: string) => `<span class="pill ${t}">${k}</span>`,
    row: (o: Any) => `<div class="row">${o.title}${o.trail || ''}</div>`, overline: (t: string, n?: number) => `<div class="overline">${t}${n ?? ''}</div>`,
    switchBtn: (l: string, on: boolean, a: string) => `<button class="switch${on ? ' on' : ''}" ${a}></button>`, ago: () => '2h', cap: (s: string) => s[0].toUpperCase() + s.slice(1),
    dirFirstLine: (b: string) => String(b).split('\n')[0], DIR_V: { list: null }, dirLiveTeams: () => S.teams,
    mdPlain: (l: string) => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim(),
    initials: (n: string) => n.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase(), agLabel: (id: string) => id,
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(...Object.keys(stubs), `${helpers}\n${avatar}\n${lib}\nreturn { libArgs, libArgStr, libKindsHtml, libHere, libAt, libRow, libRetireText, LIB_LEGEND, libResourceCard, libNodes, libWho, libReachLine, libScopeName, libGuideFields, briefParts, briefState, briefCardBody, briefRoleRows, LIB_V };`)(...Object.values(stubs));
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
  it('orders the tabs Resources, Skills, Rules, Roles, Guides, Subagents, in the desktop tabs and the phone picker alike', () => {
    const order = (html: string, re: RegExp) => [...html.matchAll(re)].map((m) => m[1]);
    const withSkills = load(S, PROJ, true).libKindsHtml('resource', { resource: 3, skills: 2, directive: 5 });
    expect(order(withSkills, /data-lib-k="([a-z]+)"/g)).toEqual(['resource', 'skills', 'directive', 'role', 'guide', 'subagent']);
    expect(order(withSkills, /<option value="([a-z]+)"/g)).toEqual(['resource', 'skills', 'directive', 'role', 'guide', 'subagent']);
    // With the Skills module off, Skills is absent and Resources stays first.
    const without = L.libKindsHtml('resource', { resource: 3, directive: 5 });
    expect(order(without, /data-lib-k="([a-z]+)"/g)).toEqual(['resource', 'directive', 'role', 'guide', 'subagent']);
    expect(order(without, /<option value="([a-z]+)"/g)).toEqual(['resource', 'directive', 'role', 'guide', 'subagent']);
    // Labels and icons stay as they were.
    expect(withSkills).toContain('<i data-ic="link"></i>Resources<span class="tabn">3</span>');
    expect(withSkills).toContain('<i data-ic="book"></i>Skills<span class="tabn">2</span>');
  });
  it('opens on Resources unless this session showed another kind, or the address names one', () => {
    // The Library button (desktop and phone) opens the Library list, not the Rules screen.
    expect(html).toContain('<button data-go="library"><svg class="i"><use href="#i-book"/></svg>Library<i class="bdg" data-dir-badge hidden></i></button>');
    expect(html).toContain('<button type="button" role="tab" data-go="library">Library<i class="bdg" data-dir-badge hidden></i></button>');
    expect(html).not.toContain('data-go="directives">Library');
    // With no kind in the address it opens the list this session last showed, which starts as Resources.
    expect(js).toContain("  if (t === 'library' && !arg) arg = LIB_V.last;\n");
    expect(L.LIB_V.last).toBe('k=resource');
    expect(L.libArgs(L.LIB_V.last)).toEqual({ k: 'resource', sc: 'all', q: '', st: 'active' });
    // An address with a kind still opens that kind, and the tab stays lit on every Library screen.
    expect(L.libArgs('k=guide')).toMatchObject({ k: 'guide' });
    expect(js).toContain("directives: 'library', directive: 'library', library: 'library', litem: 'library',");
    expect(js).toContain("const agentTab = moduleScreens.get(t)?.tab === 'skills' ? 'library' :");
  });
  it('reads and writes the kind, the scope, the search and Retired, and refuses what it never writes', () => {
    expect(L.libArgs('')).toEqual({ k: 'resource', sc: 'all', q: '', st: 'active' });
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
    expect(js).toContain("library: 'library', litem: 'library',");
    expect(js).toContain("'directives', 'directive', 'library', 'litem', 'ob'");
    expect(js).toContain("b: (LK ? libToolbar('directive', LK, controls) : '') + (retired ? '' : dirInboxHtml())");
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
  describe('resource cards (the mockup approved on 14 Dec)', () => {
    const res = (resource: Any, o: Any = {}) => item('lib_r', [], { kind: 'resource', title: 'Agentic CAD', resource: { type: 'mcp', access: 'request', location: 'mcp.example.org/cad/mcp', ...resource }, ...o });
    it('heads the card with the type tile, the title and two square chips: the type, then the access', () => {
      const ask = L.libResourceCard(res({}));
      expect(ask).toContain('<span class="lib-rc-ico acc" aria-hidden="true"><i data-ic="plug"></i></span>');
      expect(ask).toMatch(/<h3>Agentic CAD<\/h3><div class="lib-rc-chips"><span class="pill lib-rc-type">MCP server<\/span><span class="pill warn" title="Request access first"><i data-ic="lock"><\/i>Ask for access<\/span><\/div>/);
      const open = L.libResourceCard(res({ type: 'git', access: 'public' }));
      expect(open).toContain('<span class="lib-rc-ico info" aria-hidden="true"><i data-ic="branch"></i></span>');
      expect(open).toContain('<span class="pill lib-rc-type">Git repository</span><span class="pill ok" title="No sign-in required">Open to all</span>');
      expect(open).not.toContain('data-ic="lock"');
      // The third access kind, not in the mockup, gets a plain info chip.
      expect(L.libResourceCard(res({ access: 'configured' }))).toContain('<span class="pill info" title="Use existing access">Uses existing access</span>');
      for (const [type, tile] of [['app', 'app'], ['prototype', 'bulb'], ['demo', 'play'], ['other', 'link']])
        expect(L.libResourceCard(res({ type }))).toContain(`<i data-ic="${tile}"></i></span>`);
    });
    it('cuts the description at two lines, from the first paragraph, and puts the address in its own row with Copy', () => {
      const c = L.libResourceCard(res({}, { body: '## Sketch on a part\nCircle a **feature** and apply it.\n\nA second paragraph for Details.' }));
      expect(c).toContain('<p class="lib-rc-desc">Sketch on a part Circle a feature and apply it.</p>');
      expect(c).not.toContain('second paragraph');
      expect(c).toContain('<div class="lib-rc-addr" data-v="mcp.example.org/cad/mcp"><i data-ic="link"></i><span class="id" title="mcp.example.org/cad/mcp">mcp.example.org/cad/mcp</span><button type="button" class="lib-rc-act" data-copy data-copy-flash aria-label="Copy the address of Agentic CAD">Copy</button></div>');
      expect(css).toContain('.lib-rc-desc{color:var(--muted);display:-webkit-box;-webkit-line-clamp:2;');
      expect(css).toContain('.lib-rc-addr .id{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
    });
    it('shows who uses it below a line: the teams, or Not used yet, then Details and the labelled switch', () => {
      const used = L.libResourceCard(res({}, { teams: [{ id: 't1', name: 'Case Command' }, { id: 't2', name: 'Signals Lab' }, { id: 't3', name: 'Tern Keepers' }, { id: 't4', name: 'Xeno' }] }));
      expect(used).toContain('<span class="av" title="Case Command">CC</span><span class="av" title="Signals Lab">SL</span><span class="av" title="Tern Keepers">TK</span></span>');
      expect(used).not.toContain('title="Xeno">');
      expect(used).toContain('<span class="meta" title="Case Command, Signals Lab, Tern Keepers, Xeno">4 teams</span>');
      expect(used).toContain('<span class="lib-rc-state">In force<button class="switch on" data-lsw="lib_r"></button></span>');
      const unused = L.libResourceCard(res({}, { teams: [], status: 'retired' }));
      expect(unused).toContain('<span class="lib-rc-users"><span class="meta">Not used yet</span></span>');
      expect(unused).not.toContain('class="av');
      expect(unused).toContain('<span class="lib-rc-state">Retired<button class="switch" data-lsw="lib_r"></button></span>');
      expect(L.libResourceCard(res({}))).toContain('Not used yet');
      // On a phone the footer keeps the count and drops the avatars; tokens only, and avatars never overlap.
      expect(css).toContain('@media (max-width:767px){.lib-rc-avs{display:none}}');
      const rules = block(css, '.lib-resource-card{', '@media (max-width:767px){.lib-rc-avs');
      expect(rules).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
      expect(rules).not.toMatch(/margin-inline-start:-/);
    });
    it('Copy copies the row\'s address and the button reads Copied for a moment', () => {
      expect(js).toContain("if (c.hasAttribute('data-copy-flash')) copiedFlash(c);");
      const flash = block(js, 'function copiedFlash(b) {', '\n}\n');
      expect(flash).toContain("b.textContent = 'Copied';");
      expect(flash).toContain("b._copied = setTimeout(() => { b.textContent = 'Copy'; }, 1600);");
      expect(html).toContain('<symbol id="i-plug" viewBox="0 0 24 24">');
      expect(html).toContain('<symbol id="i-branch" viewBox="0 0 24 24">');
    });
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
  it('a row has the badge of where it is given here, faces and the number of agents it reaches, and no reach for none', () => {
    const who = [{ id: 'ag_1', label: 'Quentin' }, { id: 'ag_2', label: 'Mira' }, { id: 'ag_3', label: 'Orla' }, { id: 'ag_4', label: 'Pia' }];
    const r = L.libRow({ ...A, reached: who }, 'project', 'prj_1');
    expect(r).toContain('<span class="dir-b role">Team role</span>');
    expect(r).toContain('<button type="button" class="lib-reachb" data-lwho="Code reviewer" aria-label="Reaches 3 agents: show who"><span class="lib-avs" aria-hidden="true">'
      + '<span class="av ag-logo ap-cl" aria-hidden="true" title="Quentin · Claude Code"><i data-ic="app-claude"></i></span><span class="av ag-logo ap-cl" aria-hidden="true" title="Mira · Claude Code"><i data-ic="app-claude"></i></span><span class="av ag-logo ap-cl" aria-hidden="true" title="Orla · Claude Code"><i data-ic="app-claude"></i></span></span><span class="dir-reach">3 agents</span></button>');
    expect(r).toContain('data-lsw="Code reviewer"');
    const c = L.libRow(C, 'hub', null);
    expect(c).not.toMatch(/dir-b |agent|lib-reachb|lib-avs/);
  });
  it('writes the state beside the switch: In force in green, Retired muted with the row greyed and no reach', () => {
    const on = L.libRow(A, 'project', 'prj_1');
    expect(on).toContain('<span class="lib-sw"><span class="lib-st on">In force</span><button class="switch on" data-lsw="Code reviewer"></button></span>');
    expect(on).toContain('<div class="dir-r lib-r" ');
    const off = L.libRow({ ...A, status: 'retired' }, 'project', 'prj_1');
    expect(off).toContain('<div class="dir-r lib-r ret" ');
    expect(off).toContain('<span class="lib-sw"><span class="lib-st">Retired</span><button class="switch" data-lsw="Code reviewer"></button></span>');
    expect(off).toContain('<span class="dir-b role">Team role</span>');
    expect(off).not.toMatch(/lib-reachb|agents/);
    expect(css).toContain('.dir-r.ret .dir-rt,.dir-r.ret .dir-rmeta{color:var(--faint)}');
    expect(css).toContain('.lib-st.on{color:var(--ok-t)}');
  });
  it('shows +N for more assignments here, and the one-line legend over the rows', () => {
    const two = { ...A, assignments: [...A.assignments, asg('team', 'tm_a', 'lia_t2')] };
    expect(L.libRow(two, 'project', 'prj_1')).toContain('<span class="lib-more">+1</span>');
    expect(L.LIB_LEGEND).toBe('<p class="lib-legend"><span><b class="on">In force</b>: in the brief of every agent it reaches</span><span><b>Retired</b>: off everywhere, kept with its history</span></p>');
    expect(js).toContain("+ (!resourceCards && rows.length ? LIB_LEGEND : '')");
    expect(js).toContain("return head + cats + (L.length && !M.agent ? LIB_LEGEND : '')");
  });
  it('asks before retiring, naming how many agents lose it; restoring stays instant', () => {
    expect(L.libRetireText(6)).toBe('It leaves the brief of these 6 agents. Running agents are told at their next call. You can turn it back on any time.');
    expect(L.libRetireText(1)).toBe('It leaves the brief of this agent. Running agents are told at their next call. You can turn it back on any time.');
    expect(L.libRetireText(0)).toBe('It reaches no agents now. You can turn it back on any time.');
    expect(js).toContain("label: 'Retire', tone: 'bad', fields: `<p>${esc(libRetireText(i.reach))}</p>`,");
    expect(js).toContain('fields: `<p>${esc(libRetireText(d.agents || 0))}</p>${fbArea(');
    expect(js).toContain("if (i.status !== 'active') return run(async () => { await post(`/library/${encodeURIComponent(i.id)}/restore`");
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
  it('no initials avatars in the library, the Brief card or the sheets, except a row\'s reach faces and its names (the mockup approved on 14 Dec) and the teams on a resource card', () => {
    const src = block(js, '/* ---------- Work → Library (docs/agent-library.md §9) ----------', '\n/* One settings row:');
    const card = block(src, 'function libResourceCard(i) {', '\n}\n');
    const faces = block(src, 'const libFaces = ', '\n'), names = block(src, 'function libWhoSheet(i, anchor) {', '\n}\n');
    expect(src.replace(card, '').replace(faces, '').replace(names, '')).not.toMatch(/initials\(|coAv\(|class="av/);
    // On the card, the initials are of teams (i.teams), never of the agents it reaches.
    expect(card.match(/initials\(([^)]*)\)/g)).toEqual(['initials(t.name)']);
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
