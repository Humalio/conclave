/**
 * Pinned teams in the page app bar: the bar sits right after the page title, draws the Home pin list (S.pins) in pin order with the
 * waiting-on-you count and a Paused label, marks the team on screen, and keeps pins reachable when folded into either More menu.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const body = (name: string) => {
  const i = js.indexOf(`function ${name}(`);
  expect(i, name).toBeGreaterThan(-1);
  const firstLine = js.slice(i, js.indexOf('\n', i));
  return firstLine.endsWith('}') ? firstLine : js.slice(i, js.indexOf('\n}\n', i) + 2);
};
const line = (n: string) => js.split('\n').find((l) => l.startsWith(`const ${n} =`))!;

describe('the pinned teams bar', () => {
  it('sits right after the page title in the page app bar', () => {
    expect(html).toMatch(/<h1 id="pageTitle">Work<\/h1>\s*<nav class="pinbar" id="pinBar" aria-label="Pinned projects and teams" hidden><\/nav>/);
  });
  it('draws the pins in pin order with the waiting count, a Paused label and the current team marked', () => {
    const b = body('renderPinBar');
    expect(body('pinTeams')).toContain('(S.pins || []).map');
    expect(b).toContain('pinCount(t)');
    expect(b).toContain("t.status === 'paused'");
    expect(b).toContain('aria-current="page"');
    expect(b).toContain('data-team="${esc(t.id)}"'); // with or without a number, the button opens the team page
    expect(b).not.toContain('data-pin-needs');
    expect(b).toContain("${n ? `: ${n} waiting on you` : ''}"); // the tooltip says how many, without "open them"
    expect(b).not.toContain('open them');
    expect(b).toContain('class="pinb-n" aria-hidden="true">${n}'); // the number badge stays, read through the button's aria-label
    expect(b).toContain('title="${esc(t.name)}'); // the full name on hover
    expect(b).toContain('hidden = !L.length && !P.length'); // no pins: no bar, no space
  });
  it('opens only teams in the selected project, by stable project ID', () => {
    const S = { projectPins: ['p1', 'unknown'], teams: [
      { id: 't1', project_id: 'p1', project_name: 'Shared name' },
      { id: 't2', project_id: 'p2', project_name: 'Shared name' },
    ] };
    const projects = new Function('S', `${body('pinProjects')}\nreturn pinProjects();`)(S);
    expect(projects).toEqual([{ id: 'p1', name: 'Shared name', teams: [S.teams[0]] }]);
    expect(body('renderPinBar')).toContain('data-pin-project-open');
    expect(body('pinMoreMenu')).toContain('pinProjectItem');
    expect(body('pinMenuSections')).toContain('Pinned projects');
  });
  it('reserves room for +N, names it and moves focus there when a pin no longer fits', () => {
    let active: unknown;
    const button = (dataset: Record<string, string>, width = 60) => ({
      dataset, hidden: false, textContent: '', title: '', width,
      getClientRects() { return this.hidden ? [] : [{}]; },
      setAttribute: vi.fn(),
      focus() { active = this; },
    });
    const first = button({ team: 'one' }), second = button({ team: 'two' }), more = button({}, 40);
    const pins = [first, second];
    const nav = {
      clientWidth: 105,
      get scrollWidth() { return [...pins, more].reduce((n, d) => n + (d.hidden ? 0 : d.width), 0); },
      querySelectorAll: () => pins, querySelector: () => more,
      contains: (b: unknown) => [...pins, more].some((el) => el === b),
    };
    const doc = { get activeElement() { return active; } };
    const sheet = { opener: second };
    const fit = new Function('$', 'document', 'plural', 'SHEET', `${line('pinControlKey')}\n${body('fitPinBar')}\nreturn fitPinBar;`)(() => nav, doc, (n: number, label: string) => `${n} ${label}${n === 1 ? '' : 's'}`, sheet);
    active = second;
    fit();
    expect(first.hidden).toBe(false);
    expect(second.hidden).toBe(true);
    expect(more.textContent).toBe('+1');
    expect(more.dataset.rest).toBe('1');
    expect(more.setAttribute).toHaveBeenCalledWith('aria-label', 'Show 1 hidden pin');
    expect(active).toBe(more);
    expect(sheet.opener).toBe(more);
    nav.clientWidth = 140;
    fit();
    expect(second.hidden).toBe(false);
    expect(more.hidden).toBe(true);
    expect(active).toBe(first);
  });
  it('opens only the pins that folded into the +N menu', () => {
    const projects = [{ name: 'Project' }], teams = [{ name: 'Team A' }, { name: 'Team B' }];
    const open = vi.fn();
    const make = new Function('pinProjects', 'pinTeams', 'pinProjectItem', 'pinTeamItem', 'openMenu', `${body('pinMoreMenu')}\nreturn pinMoreMenu;`);
    const menu = make(() => projects, () => teams, (p: unknown) => p, (t: unknown) => t, open);
    const btn = { dataset: { rest: '2' } };
    menu(btn);
    expect(open).toHaveBeenCalledExactlyOnceWith(teams, btn);
    menu({ dataset: { rest: '0' } });
    expect(open).toHaveBeenCalledOnce();
  });
  it('aligns the menu at the start, opens a separate coordinator chat, and confirms unpin', () => {
    const project = { id: 'p1', teams: [{ id: 't1', name: 'Team', lead_id: 'a1', status: 'running' }] };
    const anchor = {};
    let click!: (e: unknown) => void;
    const openSheet = vi.fn(() => ({ addEventListener: (_: string, handler: typeof click) => { click = handler; } }));
    const closeSheet = vi.fn();
    const toggleProjectPin = vi.fn();
    const askTeamAbout = vi.fn(), pinTeamGo = vi.fn();
    new Function('openSheet', 'closeSheet', 'esc', 'ic', 'pinCount', 'pinTeamGo', 'toggleProjectPin', 'askTeamAbout', 'project', 'anchor',
      `${body('openMenu')}\n${line('pinTeamItem')}\n${body('pinProjectMenu')}\npinProjectMenu(project, anchor);`,
    )(openSheet, closeSheet, String, () => '', () => 0, pinTeamGo, toggleProjectPin, askTeamAbout, project, anchor);
    expect(openSheet).toHaveBeenCalledWith({ anchor, align: 'start', html: expect.stringMatching(/class="sheet-item bad" data-ovf="1"><span>Unpin project<\/span>/) });
    expect(openSheet).toHaveBeenCalledWith(expect.objectContaining({ html: expect.stringContaining('aria-label="Chat with the coordinator of Team"') }));
    click({ target: { closest: () => ({ dataset: { ovf: '0', menuSide: '1' } }) } });
    expect(askTeamAbout).toHaveBeenCalledExactlyOnceWith('t1', '');
    expect(pinTeamGo).not.toHaveBeenCalled();
    closeSheet.mockClear();
    const classes = new Set(['bad']), label = { textContent: 'Unpin project' };
    const button = { dataset: { ovf: '1' }, classList: { contains: (c: string) => classes.has(c), add: (c: string) => classes.add(c) }, querySelector: () => label };
    const event = { target: { closest: () => button } };
    click(event);
    expect(label.textContent).toBe('Confirm unpin');
    expect(closeSheet).not.toHaveBeenCalled();
    expect(toggleProjectPin).not.toHaveBeenCalled();
    click(event);
    expect(closeSheet).toHaveBeenCalledOnce();
    expect(toggleProjectPin).toHaveBeenCalledExactlyOnceWith('p1');
  });
  it('a number counts the rows of its Needs you list; with or without one, the pin opens the team page', () => {
    const mine = (id: string) => ({ scope: { team_id: id } });
    const S = { ny: { items: [mine('t1'), mine('t1'), { scope: { team_id: 't2' }, scopes: [{ team_id: 't3' }, { team_id: 't1' }] }, mine('t2')] } };
    const calls: unknown[][] = [];
    const run = new Function('S', 'openD', 'tmAttn', `${line('pinCount')}\n${line('pinTeamGo')}\nreturn { pinCount, pinTeamGo };`);
    const { pinCount, pinTeamGo } = run(S, (...a: unknown[]) => calls.push(a), () => ({ asks: 9 }));
    expect([pinCount({ id: 't1' }), pinCount({ id: 't2' }), pinCount({ id: 't3' }), pinCount({ id: 't4' })]).toEqual([3, 1, 1, 0]);
    pinTeamGo({ id: 't1' }); pinTeamGo({ id: 't4' });
    expect(calls).toEqual([['team', 't1'], ['team', 't4']]); // t1 has 3 waiting, t4 none: both open the team page
    expect(js).not.toContain('[data-pin-needs]');
    expect(js).toContain("const tmm = t.closest('[data-team]'); if (tmm) { openD('team', tmm.dataset.team); return; }");
  });
  it('a pinned project shows the sum of its teams\' numbers, and no badge at 0', () => {
    const mine = (id: string) => ({ scope: { team_id: id } });
    const S: Record<string, unknown> = {
      me: { role: 'admin' }, pins: [], projectPins: ['p1', 'p2'],
      teams: [
        { id: 'a', name: 'Alpha', project_id: 'p1', project_name: 'Apollo' }, { id: 'b', name: 'Beta', project_id: 'p1', project_name: 'Apollo' },
        { id: 'c', name: 'Gamma', project_id: 'p2', project_name: 'Quiet' },
      ],
      ny: { items: [...Array(5)].map(() => mine('a')).concat([mine('b'), mine('b')]) },
    };
    const nav = { hidden: true, innerHTML: '', contains: () => false };
    const run = new Function('S', '$', 'esc', 'ic', 'pinHere', 'fitPinBar', 'tmAttn', 'document', 'SHEET',
      `${line('pinCount')}\n${line('pinProjectCount')}\n${body('pinTeams')}\n${body('pinProjects')}\nlet pinSig = '';\n${body('renderPinBar')}\nreturn { renderPinBar, pinProjectCount, pinProjects };`);
    const esc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const r = run(S, () => nav, esc, () => '', () => false, () => {}, () => ({ asks: 0 }), { activeElement: null }, null);
    expect(r.pinProjects().map(r.pinProjectCount)).toEqual([7, 0]);
    r.renderPinBar();
    const [apollo, quiet] = nav.innerHTML.split('</button>');
    expect(apollo).toContain('<i class="pinb-n" aria-hidden="true">7</i>');
    expect(apollo).toContain('title="7 waiting on you in Apollo"');
    expect(apollo).toContain('aria-label="Choose a team in Apollo. 7 waiting on you in Apollo"');
    expect(quiet).not.toContain('pinb-n');
    expect(quiet).toContain('title="Quiet" aria-label="Choose a team in Quiet"');
    (S.ny as { items: unknown[] }).items.push(mine('c')); // a new count redraws the bar
    r.renderPinBar();
    expect(nav.innerHTML.split('</button>')[1]).toContain('<i class="pinb-n" aria-hidden="true">1</i>');
    expect(line('pinProjectItem')).toContain('pinProjectCount(p)'); // the +N menu shows the same number
  });
  it('redraws when a pin changes and when the screen changes', () => {
    expect(body('tmRefreshPins')).toContain('renderPinBar()');
    expect(js).toContain("|| 'Work';\n  renderPinBar();");
    expect(body('renderAll')).toContain('renderPinBar()');
  });
  it('opens pins from both phone headers with the same labels and counts', () => {
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.pinbar\{display:none\}\}/);
    expect(css).toMatch(/\.pinbar \.pinb-n\{[^}]*border-radius:var\(--r-full\)/); // a round neutral count badge
    const build = new Function('pinProjects', 'pinTeams', 'pinProjectCount', 'pinCount', 'pinTeamGo', 'pinProjectMenu',
      `${line('pinProjectItem')}\n${line('pinTeamItem')}\n${body('pinMenuSections')}\nreturn pinMenuSections;`);
    const project = { name: 'A project' }, team = { name: 'A team', status: 'paused' };
    const pinTeamGo = vi.fn(), pinProjectMenu = vi.fn(), btn = {};
    const sections = build(() => [project], () => [team], () => 3, () => 2, pinTeamGo, pinProjectMenu);
    const entries = sections(btn);
    expect(entries).toMatchObject([
      { heading: 'Pinned projects', keepHeading: true }, { label: 'A project', val: '3', wrap: true }, { divider: true },
      { heading: 'Pinned teams', keepHeading: true }, { label: 'A team (paused)', val: '2', wrap: true }, { divider: true },
    ]);
    entries[1].fn(); entries[4].fn();
    expect(pinProjectMenu).toHaveBeenCalledExactlyOnceWith(project, btn);
    expect(pinTeamGo).toHaveBeenCalledExactlyOnceWith(team);
    const openMenu = vi.fn();
    const detail = new Function('matchMedia', 'DBAR_MENU', 'hubMenu', 'openMenu', 'pinMenuSections',
      `${body('openOverflow')}\nreturn openOverflow;`)(() => ({ matches: true }), [{ label: 'Detail action' }], () => [{ label: 'Account' }], openMenu, sections);
    detail(btn);
    expect(openMenu.mock.calls[0][0].map((item: { label?: string; heading?: string }) => item.label ?? item.heading).filter(Boolean))
      .toEqual(['Detail action', 'Account']);
    expect(html).toContain('data-phone-pins');
    expect(body('setDetailBar')).toContain('data-phone-pins');
    expect(js).toContain('openMenu(pinMenuSections(pins)');
  });
});
