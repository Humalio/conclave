/**
 * The Roadmap page is three tabs (task_cfsasceftukhx3iv): Overview, Workstreams and Timeline & charts. The tab that opens is the
 * one the address names when it has content; a link to a workstream opens Workstreams; a tab with no content is left out, and
 * with one tab left no tab bar is drawn. The tabs keep the choice in the address, switch without a reload, and follow the
 * tab-list keyboard pattern. The console is a single file, so these tests read its source the way the other console tests do.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
// The Roadmap view is one function in app.js; the strings checked below are unique to it, so the whole file is searched.
const roadmapSrc = js;
const afterSrc = js;

/** The open-tab rule, evaluated from app.js itself. */
const helperLine = /^const roadmapOpenTab = .*$/m.exec(js)![0];
const openTab = new Function(`${helperLine}\nreturn roadmapOpenTab;`)() as (ids: string[], tab: string, linkedToLane: boolean) => string;

describe('Roadmap tabs: which tab opens', () => {
  const all = ['overview', 'workstreams', 'timeline'];

  it('opens the tab the address names when it has content', () => {
    expect(openTab(all, 'timeline', false)).toBe('timeline');
    expect(openTab(all, 'overview', false)).toBe('overview');
  });

  it('opens Workstreams for a link to one workstream, unless the address names a tab', () => {
    expect(openTab(all, '', true)).toBe('workstreams');
    expect(openTab(all, 'timeline', true)).toBe('timeline');
  });

  it('opens the first tab with content when the address names a tab that is missing', () => {
    expect(openTab(['workstreams', 'timeline'], 'overview', false)).toBe('workstreams');
    expect(openTab(['timeline'], 'overview', false)).toBe('timeline');
  });

  it('with no vision it opens on the first tab that has content', () => {
    expect(openTab(['workstreams', 'timeline'], '', false)).toBe('workstreams');
  });

  it('a workstream link without Workstreams content falls back to the first tab', () => {
    expect(openTab(['overview', 'timeline'], '', true)).toBe('overview');
  });
});

describe('Roadmap tabs: markup and behaviour', () => {
  it('builds the three tabs from the content that exists and leaves out empty ones', () => {
    expect(roadmapSrc).toContain("['overview', 'Overview', overview, '']");
    expect(roadmapSrc).toContain("['workstreams', 'Workstreams', workspace, sections.filter(lane => lane.key).length || '']");
    expect(roadmapSrc).toContain("['timeline', 'Timeline & charts', roadmapViews, viewTitles.length]");
    expect(roadmapSrc).toContain('].filter(([, , html]) => html);');
  });

  it('draws no tab bar when only one tab is left', () => {
    expect(roadmapSrc).toContain('const tabBar = panels.length > 1 ?');
  });

  it('marks the tab list and tabs with the proper roles and selection state', () => {
    expect(roadmapSrc).toContain('role="tablist" aria-label="Roadmap sections"');
    expect(roadmapSrc).toContain('role="tab" id="rmTab-${id}" aria-controls="rmPanel-${id}" aria-selected="${id === openTab}" tabindex="${id === openTab ? 0 : -1}"');
    expect(roadmapSrc).toContain('role="tabpanel" aria-labelledby="rmTab-${id}"');
  });

  it('shows the chosen tab only: the other panels are hidden, so the tabs switch without a reload', () => {
    expect(roadmapSrc).toContain("${id === openTab ? '' : ' hidden'}");
    expect(afterSrc).toContain("panel.hidden = panel.id !== 'rmPanel-' + id;");
  });

  it('keeps the chosen tab, the workstream and the team in the address, so a link or reload opens the same view', () => {
    expect(afterSrc).toContain("setRoute('roadmap', [pid, linkedTeam, $('#rmLaneSelect')?.value || '', current].join('|'), false);");
    expect(afterSrc).toContain('const current = tabBar ? $(\'[data-rm-tab][aria-selected="true"]\', tabBar)?.dataset.rmTab || openTab : openTab;');
    expect(afterSrc).toContain('const writeRoute = () => {');
  });

  it('reads the address as project|team|workstream|tab, and still reads the older team and workstream links', () => {
    // The parse lines are run as they are in app.js, on each address form.
    const parse = /  const parts = String\(arg \?\? ''\)[\s\S]*?const linkedTab = [^\n]*;\n/.exec(roadmapSrc)![0];
    const read = (arg: string) => new Function('arg', parse + 'return { linkedTeam, linkedLane, linkedTab };')(arg);
    expect(read('prj_1|team_abc|NC|timeline')).toEqual({ linkedTeam: 'team_abc', linkedLane: 'NC', linkedTab: 'timeline' });
    expect(read('prj_1|team_abc|')).toEqual({ linkedTeam: 'team_abc', linkedLane: '', linkedTab: '' });
    expect(read('prj_1|team_abc')).toEqual({ linkedTeam: 'team_abc', linkedLane: '', linkedTab: '' });
    expect(read('prj_1|NC')).toEqual({ linkedTeam: '', linkedLane: 'NC', linkedTab: '' });
    expect(read('prj_1|NC|overview')).toEqual({ linkedTeam: '', linkedLane: 'NC', linkedTab: 'overview' });
  });

  it('Ask for an update asks the team the address names, and a tab click keeps that team', () => {
    expect(roadmapSrc).toContain('const preferred = linkedTeam;');
    expect(roadmapSrc).not.toContain("String(arg).split('|')[1]");
    expect(afterSrc).toContain('writeRoute();\n      };');
  });

  it('the lane select and the lane buttons write the workstream into the address', () => {
    expect(afterSrc).toContain('select.onchange = () => { show(select.value); writeRoute(); };');
    expect(afterSrc).toContain("if (button && button.getAttribute('aria-pressed') !== 'true') { show(button.dataset.rmLane); writeRoute(); }");
  });

  it('a link to a workstream selects that workstream', () => {
    expect(roadmapSrc).toContain('const initial = sections.find(lane => lane.key && lane.key === linkedLane)');
  });

  it('supports the tab-list keyboard pattern: arrows, Home and End move and select the tab', () => {
    expect(afterSrc).toContain("const step = { ArrowRight: 1, ArrowLeft: -1, Home: -at, End: tabs.length - 1 - at }[event.key];");
    expect(afterSrc).toContain('showTab(tabs[(at + step + tabs.length) % tabs.length].dataset.rmTab, true);');
    expect(roadmapSrc).toContain('tabindex="${id === openTab ? 0 : -1}"');
  });

  it('keeps the Ask for an update button and the request status in the header, outside the tabs', () => {
    expect(roadmapSrc).toContain("a: (canAsk ? '<button type=\"button\" class=\"btn sm pri\" id=\"rmAskUpdate\">Ask for an update</button>' : '') + requestStatus,");
  });

  it('keeps the tab bar in one row on a phone, scrolling sideways when needed', () => {
    expect(css).toMatch(/\.tabs\{[^}]*overflow-x:auto/);
    expect(css).toContain('.rm-tabs{margin:0 0 var(--s4)}');
  });
});

describe('Roadmap story: stage markers and titles', () => {
  it('draws every stage marker as a solid accent dot with its icon in the accent ink, and the stage title in accent text', () => {
    expect(css).toContain('.rm-stage{--rm-stop:var(--accent);');
    expect(css).toContain('border:1px solid var(--rm-stop);border-radius:50%;background:var(--rm-stop);color:var(--accent-ink)}');
    expect(css).toContain('.rm-stage:not(.rm-stage-end) h4{color:var(--accent-t)}');
    // The old blue, green and amber stops are gone; the connector line stays the line colour.
    expect(css).not.toMatch(/\.rm-stage-(change|open)\{--rm-stop/);
    expect(css).toContain('width:2px;background:var(--line)}');
  });
  it('keeps the next stage dashed on the panel and the end stage muted', () => {
    expect(css).toContain('.rm-stage-next .rm-stage-icon{border-style:dashed;background:var(--panel-2);color:var(--accent-t)}');
    expect(css).toContain('.rm-stage-end{--rm-stop:var(--muted)}');
    expect(css).toContain('.rm-stage-end .rm-stage-icon{background:var(--panel-2);color:var(--muted)}');
    // The next stage's flag icon exists, so its marker is not blank.
    expect(js).toContain("icon: 'flag'");
    expect(readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8')).toContain('<symbol id="i-flag"');
  });
});
