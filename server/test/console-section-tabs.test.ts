/**
 * A screen's main tab menu sits on its own, under the top bar and above the view card, never inside it (docs/design-guidelines.md,
 * Workspace tab bar): the sections' bars share .section-bar, stay where the page puts them and take only the view's buttons; the
 * card keeps the title or breadcrumb and the view's filters.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const text = (...p: string[]) => readFileSync(join(process.cwd(), ...p), 'utf8').replace(/\r\n/g, '\n');
const js = text('public', 'app.js'), css = text('public', 'style.css'), html = text('public', 'index.html');
const doc = text('..', 'docs', 'design-guidelines.md');
const stmt = (start: string, end: string) => { const a = js.indexOf(start), b = js.indexOf(end, a); if (a < 0 || b < 0) throw new Error('missing ' + start); return js.slice(a, b); };
const BARS = ['agentsBar', 'securityBar', 'vaultBar', 'auditBar'];

const ctx: Record<string, any> = { $: (q: string) => ({ id: q }), ADM_NAV: [], moduleScreens: new Map(), settingsTabMoves: new Map() };
vm.createContext(ctx);
vm.runInContext(stmt('const SECTION_BARS', 'const AREA_TITLE') + '\nthis.sectionBar = sectionBar; this.SECTION_BARS = SECTION_BARS;', ctx);

describe('section tab bar placement', () => {
  it('names the bar for each area, and none inside a team', () => {
    expect(ctx.sectionBar('sessions')?.id).toBe('#securityBar');
    expect(ctx.sectionBar('key')?.id).toBe('#securityBar');
    expect(ctx.sectionBar('topology')?.id).toBe('#agentsBar');
    expect(ctx.sectionBar('knowledge')?.id).toBe('#vaultBar');
    expect(ctx.sectionBar('log')?.id).toBe('#auditBar');
    expect(ctx.sectionBar('team')).toBeNull();
    expect(ctx.sectionBar('task')).toBeNull();
  });
  it('every section bar is above the view card in the page, shares one class and is no card', () => {
    const card = html.indexOf('id="workspaceView"');
    for (const id of BARS) {
      expect(html).toContain(`<section class="workspace-bar section-bar" id="${id}"`);
      expect(html.indexOf(`id="${id}"`)).toBeLessThan(card);
    }
    expect(Object.values(ctx.SECTION_BARS).sort()).toEqual(BARS.map((id) => '#' + id).sort());
  });
  it('is never moved into the card', () => {
    expect(js).not.toContain('placeBars');
    expect(js).not.toMatch(/(\$\('#workspaceView'\)|\bworkspace|\bw)\.(prepend|append|insertBefore)\(/);
    expect(css).not.toMatch(/#workspaceView[^{},]*\.(workspace|section)-bar/);
  });
});

describe('the view under the bar', () => {
  it('keeps its filters in the card; only its buttons go to the bar', () => {
    const open = stmt('const sbar = r.bar', 'const workspace = ');
    expect(open).not.toContain('.vtools');
    expect(open).toContain('<div class="ws-act">${r.a}</div>');
    expect(js + css).not.toContain('ws-tools');
    expect(js).toContain("const clearBarActions = () => $$('.ws-act').forEach((x) => x.remove());");
  });
  it('gives the icon-only buttons on the bar their tooltips', () => {
    const open = stmt('const sbar = r.bar', 'window.scrollTo(0, 0);');
    expect(open).toContain('if (sbar) tipIcons(sbar);');
    // After the buttons are on the bar and the view has wired them.
    expect(open.indexOf('tipIcons(sbar)')).toBeGreaterThan(open.indexOf('<div class="ws-act">${r.a}</div>'));
    expect(open.indexOf('tipIcons(sbar)')).toBeGreaterThan(open.indexOf('r.after && r.after();'));
  });
  it('keeps the header for the title or breadcrumb under a section bar', () => {
    expect(js).toContain("$('#viewHeader').hidden = !!r.bar;");
  });
  it('shares one style: the gap, the phone spacing and full width, and no title line under the bar on phones', () => {
    expect(css).toContain('.section-bar{gap:var(--s2) var(--s3)}');
    const phone = /@media \(max-width:767\.98px\)\{\n  \.section-bar\{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(phone).toContain('.section-bar{margin-top:var(--s3)}');
    expect(phone).toContain('.section-bar .ws-act{display:none}');
    expect(phone).toContain('.section-bar .tabs{width:100%}');
    expect(phone).toContain('.section-bar:not([hidden])~#workspaceView:not([data-keep-header])>.dh{position:absolute;');
    // No bar keeps its own copy of those rules.
    expect(css).not.toMatch(/#(agents|security|ideas|vault|audit|hardware)Bar(\{margin-top| \.ws-act\{display| \.tabs\{width)/);
  });
  it('is described in the design guidelines', () => {
    expect(doc).toContain('**sits on its own, directly under the top bar and above the content, never inside a card**');
  });
});
