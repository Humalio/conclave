/**
 * Pinned teams in the page app bar: the bar sits right after the page title, draws the Home pin list (S.pins) in pin order with the
 * waiting-on-you count (tmAttn) and a paused dot, marks the team on screen, folds what does not fit into a +N menu, is hidden on
 * phones where the More menu lists the pinned teams first, and redraws when a pin changes.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const body = (name: string) => { const i = js.indexOf(`function ${name}(`); return js.slice(i, js.indexOf('\n}\n', i)); };

describe('the pinned teams bar', () => {
  it('sits right after the page title in the page app bar', () => {
    expect(html).toMatch(/<h1 id="pageTitle">Work<\/h1>\s*<nav class="pinbar" id="pinBar" aria-label="Pinned projects and teams" hidden><\/nav>/);
  });
  it('draws the pins in pin order with the waiting count, a paused dot and the current team marked', () => {
    const b = body('renderPinBar');
    expect(body('pinTeams')).toContain('(S.pins || []).map');
    expect(b).toContain('tmAttn(t).asks');
    expect(b).toContain("t.status === 'paused'");
    expect(b).toContain('aria-current="page"');
    expect(b).toContain('data-team="${esc(t.id)}"'); // the shared [data-team] handler opens the team page
    expect(b).toContain('title="${esc(t.name)}'); // the full name on hover
    expect(b).toContain('hidden = !L.length && !P.length'); // no pins: no bar, no space
  });
  it('opens only teams in the selected project, by stable project ID', () => {
    const S = { projectPins: ['p1', 'unknown'], teams: [
      { id: 't1', project_id: 'p1', project_name: 'Shared name' },
      { id: 't2', project_id: 'p2', project_name: 'Shared name' },
    ] };
    const projects = new Function('S', `${body('pinProjects')}\n}\nreturn pinProjects();`)(S);
    expect(projects).toEqual([{ id: 'p1', name: 'Shared name', teams: [S.teams[0]] }]);
    expect(body('renderPinBar')).toContain('data-pin-project-open');
    expect(body('pinMoreMenu')).toContain('projectPinItem');
    expect(body('openMore')).toContain('Pinned projects');
  });
  it('folds what does not fit into a +N menu', () => {
    const f = body('fitPinBar');
    expect(f).toContain("'+' + hid");
    expect(f).toContain('nav.scrollWidth > nav.clientWidth');
    expect(body('pinMoreMenu')).toContain("openD('team', t.id)");
  });
  it('styles only the unpin action red and waits for confirmation', () => {
    const project = { id: 'p1', teams: [{ id: 't1', name: 'Team' }] };
    const anchor = {};
    let click!: (e: unknown) => void;
    const openSheet = vi.fn(() => ({ addEventListener: (_: string, handler: typeof click) => { click = handler; } }));
    const closeSheet = vi.fn();
    const toggleProjectPin = vi.fn();
    new Function('openSheet', 'closeSheet', 'esc', 'ic', 'openD', 'tmAttn', 'toggleProjectPin', 'project', 'anchor',
      `${body('openMenu')}\n}\n${body('pinProjectMenu')}\n}\npinProjectMenu(project, anchor);`,
    )(openSheet, closeSheet, String, () => '', () => {}, () => ({ asks: 0 }), toggleProjectPin, project, anchor);
    expect(openSheet).toHaveBeenCalledWith({ anchor, html: expect.stringMatching(/class="sheet-item bad" data-ovf="1"><span>Unpin project<\/span>/) });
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
  it('redraws when a pin changes and when the screen changes', () => {
    expect(body('tmRefreshPins')).toContain('renderPinBar()');
    expect(js).toContain("|| 'Work';\n  renderPinBar();");
    expect(js).toContain('renderPinBar();\n}'); // renderAll
  });
  it('is hidden on phones, and the More menu lists the pinned teams first', () => {
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.pinbar\{display:none\}\}/);
    expect(css).toMatch(/\.pinb-n\{[^}]*border-radius:var\(--r-chip\)/); // square chip corners
    const m = body('openMore');
    expect(m).toContain("'Pinned teams'");
    expect(m).toContain('data-pin-go');
    expect(m.indexOf('Pinned teams')).toBeLessThan(m.indexOf("item('lock'"));
  });
});
