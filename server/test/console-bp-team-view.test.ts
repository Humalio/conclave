/**
 * Operator console, a team's view of the Blueprint (docs/blueprint.md §9): no team switch, project-level rows say Project, and a
 * project with no team shows its Blueprint read-only in Edit project. The helpers run from app.js; the rest reads the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const upTo = (head: string, end: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf(end, i) + end.length); };
const view = fn('VIEWS.blueprint = async');

const scope = new Function(`${line('const bpPart = ')}\n${line('const bpShared = ')}\n${line('const bpOwn = ')}\nreturn { bpPart, bpShared, bpOwn };`)() as {
  bpPart: (t: string) => boolean; bpShared: (t: string) => Record<string, string>; bpOwn: (it: unknown) => string;
};

describe('the scope a screen asks for', () => {
  it('adds the project-level items for a team, and nothing for the whole project or the project level', () => {
    expect(scope.bpShared('team_a')).toEqual({ shared: '1' });
    expect(scope.bpShared('')).toEqual({});
    expect(scope.bpShared('project')).toEqual({});
    // One contributing team: the view drops the team, so the whole project is read as one list.
    expect(view).toContain("const one = (sum.contributing ?? (sum.parts || []).length) <= 1, team = one ? '' : team0;");
    expect(view).toContain("api(P + '/summary' + teamQ + '&shared=1')");
    expect(view).toContain('const q = { section: tab, ...(team ? { team } : {}), ...bpShared(team) };');
    expect(view).toContain('bpBrowse(pid, { ...fq, ...bpShared(team),');
    expect(view).toContain("bpBrowse(pid, { section: '2', team, ...bpShared(team), sel, limit: 100 })");
    expect(view).toContain("bpBrowse(pid, { sel: 'dropped', team, ...bpShared(team), limit: 100, cursor })");
    expect(view).toContain('const mq = String(new URLSearchParams({ ...(team ? { team } : {}), ...bpShared(team) }));');
    expect(view).toContain('bpDesigns(pid, team, status, go)');
    expect(fn('async function bpResearch(')).toContain("if (bpPart(team)) q.set('shared', '1');");
    expect(fn('async function bpQuestions(')).toContain('new URLSearchParams({ status: st, ...(team ? { team } : {}), ...bpShared(team) })');
    expect(fn('async function bpDesigns(')).toContain('new URLSearchParams({ ...(team ? { team } : {}), ...bpShared(team) })');
  });

  it('has no team switch on any screen', () => {
    for (const gone of ['data-bp-team', 'teamSel', 'bp-hsel', 'BP_SHARED']) expect(js, gone).not.toContain(gone);
    // The header holds only Refine with coordinator (on Requirements) and ⋯.
    expect(view).toContain(`a: (!emptyTeamPlan && tab === '2' && (sum.parts || []).length ? '<button type="button" class="btn sm pri only-d" id="bpRefine" aria-haspopup="dialog">Refine with coordinator</button>' : '')
      + (chatTeam ? '<button type="button" class="btn sm pri only-d" id="bpChat" aria-haspopup="dialog">Chat with coordinator</button>' : '') + moreBtn(),`);
  });

  it('keeps the project-level rows out of what Refine sends', () => {
    expect(view).toContain("shownQ: () => bpFilters?.fq || { section: '2', team }");
    expect(line('    const fq = ')).not.toContain('shared');
    expect(view).toContain(`"The team's own among those shown"`);
  });

  it('shows project-level proposals in a team list and acts with the same filter', () => {
    expect(js).toContain("const bpPropIn = (p, team) => !team || p.team_id === null || (team !== 'project' && p.team_id === team);");
    expect(view).toContain('(props?.proposals ?? []).filter((p) => proposalId ? p.id === proposalId : every || bpPropIn(p, team))');
    expect(view).toContain('.map((p) => (bpPart(team) && p.team_id === null ? { ...p, project_level: true } : p));');
    expect(fn('function nyAct(')).toContain("for (const k of ['review', 'shared']) if (fl.get(k)) filter[k] = true;");
  });

  it('lists every team\'s proposals only behind |all, and titles that list so', () => {
    expect(view).toContain("const every = tab === 'prop' && status === 'all';");
    expect(view).toContain("(every && !one ? 'Proposals across teams' : 'Proposals')");
    // A filter's link leaves the team to go, so a one-team project's link keeps it.
    expect(view).toContain('const goF = (nf, st = stx) => go(tab, undefined, st, bpFiltStr(nf));');
    expect(fn('function bpSummary(')).toContain("go('2', undefined, '', bpFiltStr({ sel: s }))");
  });
});

describe('a project-level row says Project', () => {
  it('is one word, only on the rows the hub marked', () => {
    expect(scope.bpOwn({ project_level: true })).toBe('Project');
    expect(scope.bpOwn({ key: 'FR-1' })).toBe('');
  });

  it('leads the meta line after the key', () => {
    const stubs: Record<string, unknown> = {
      row: (o: { meta: string }) => o.meta, bpTM: (k: string, _t: string, meta: string) => ({ meta: `${k} · ${meta}` }), bpSt: () => '', bpItemArg: () => '',
      BP_KIND: { fr: 'Requirement' }, bpOwn: scope.bpOwn,
    };
    const browseRow = new Function(...Object.keys(stubs), `${upTo('const bpBrowseRow = ', "' : '' });")}\nreturn bpBrowseRow;`)(...Object.values(stubs)) as (p: string, it: unknown, show: boolean) => string;
    const it_ = { key: 'FR-1', title: 't', kind: 'fr', status: 'draft' };
    expect(browseRow('prj', { ...it_, project_level: true }, false)).toBe('FR-1 · Project · Requirement');
    expect(browseRow('prj', it_, false)).toBe('FR-1 · Requirement');
  });

  it('on every kind of row the screens draw', () => {
    expect(line('  const w = bpPlainMeta(it.plain), mt = ')).toContain('[bpOwn(it), txt(meta)]');
    expect(fn('function bpSummary(')).toContain("item?.project_level ? '<span class=\"meta\">Project</span>' : ''");
    expect(fn('function bpSection(')).toContain("[bpOwn(x), bpDecSource(x.fields || {})]");
    expect(line('const bpPropTeam = ')).toContain('bpOwn(pr)');
    expect(js).toContain("r.project_level ? ' · Project' : ''");
    expect(js).toContain("x.project_level ? ' · Project' : ''");
    expect(line('const nyMeta = ')).toContain("[r.project_level ? 'Project' : '',");
  });
});

describe('a project with no team, or none running', () => {
  const prjTakesTeam = new Function(`${line('const prjTakesTeam = ')}\nreturn prjTakesTeam;`)() as (p: unknown) => boolean;
  const block = new Function('ic', 'prjTakesTeam', 'esc', `${upTo('const admPrjBp = ', '</div></section>`;')}\nreturn admPrjBp;`)(() => '', prjTakesTeam, (s: string) => s) as (p: unknown) => string;

  it('says editing and import wait for a team, with Export and New team', () => {
    const html = block({ status: 'active', teams: [] });
    expect(html).toContain('Add a team to edit this Blueprint. Editing and import wait for a team.');
    expect(html).toContain('id="admBpX"');
    expect(html).toContain('id="admBpT"');
  });

  it('offers no New team where the project takes none, and says why', () => {
    const closed = block({ status: 'closed', teams: [] });
    expect(closed).toContain('This project is closed: its Blueprint is read only.');
    expect(closed).not.toContain('admBpT');
    const eco = block({ status: 'active', ecosystem: true, teams: [] });
    expect(eco).toContain('An ecosystem has no team of its own');
    expect(eco).not.toContain('admBpT');
    expect(eco).toContain('admBpX');
  });

  it('offers each team\'s page when none of them runs', () => {
    const html = block({ status: 'active', teams: [{ id: 'team_a', name: 'Alpha' }, { id: 'team_b', name: 'Beta' }] });
    expect(html).toContain('No team of this project is running. Its Blueprint is read here; open a team to edit it.');
    expect(html).toContain('data-team="team_a">Open Alpha</button>');
    expect(html).toContain('data-team="team_b">Open Beta</button>');
    expect(html).toContain('id="admBpX"');
    expect(block({ status: 'closed', teams: [{ id: 'team_a', name: 'Alpha' }] })).toContain('This project is closed: its Blueprint is read only.');
  });

  it('lists its items by section with the count, and no row opens', () => {
    const rows: Record<string, unknown>[] = [];
    const stubs: Record<string, unknown> = {
      esc: (s: string) => s, BP_SECTION: { module: 2, fr: 2, decision: 3 }, bpSent: (s: string) => s, bpTabName: (s: string) => `Section ${s}`, BP_KIND: {}, bpSt: () => '',
      bpTM: (k: string, _t: string, meta: string, attrs?: unknown) => ({ key: k, meta, attrs }), row: (o: Record<string, unknown>) => { rows.push(o); return `[${o.key}]`; },
      overline: (t: string, n: string) => `${t} · ${n}`, plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    };
    const list = new Function(...Object.keys(stubs), `${fn('const admPrjBpList = ')}\nreturn admPrjBpList;`)(...Object.values(stubs)) as (k: string, r: unknown) => string;
    const items = [{ key: 'M', kind: 'module' }, { key: 'FR-1', kind: 'fr' }, { key: 'ADR-001', kind: 'decision' }];
    const html = list('implementation', { items, total: 3 });
    expect(html.startsWith('Blueprint · 3 items')).toBe(true);
    expect(html).toContain('<summary>Section 2 · 2</summary>[M][FR-1]</details>');
    expect(html).toContain('<summary>Section 3 · 1</summary>[ADR-001]</details>');
    expect(rows.every((r) => !r.attrs && !r.chev)).toBe(true);
    expect(list('implementation', { items: [], total: 0 })).toContain('No items yet.');
  });

  it('takes the place of Open its Blueprint in Edit project', () => {
    const sheet = fn('function admPrjSheet(');
    expect(sheet).toContain('const alone = !prjFirstTeam(p.id);');
    // An ecosystem's projects sit under its items, and a row opens that project.
    expect(sheet).toContain("bpOvRow(c, (id) => ({ 'data-bpv': bpArg(id) }))");
    expect(block({ status: 'active', ecosystem: true, teams: [] })).toContain('<div id="admBpP"></div>');
    expect(sheet).toContain('(alone ? admPrjBp(p) :');
    expect(sheet).toContain("$('#admBpX', sh).onclick = () => prjExport(p.id);");
    expect(sheet).toContain("openD('tbuild', p.id)");
    expect(sheet).toContain("bpLoad(p.id, { detail: 'index' })");
  });
});
