/**
 * The module settings sheet (docs/design-guidelines.md, "Module settings sheet"): a title and one line, a full-width switch row
 * for each setting with its name and hint, the agent-tool cost as a small square tag after the name, a live summary beside
 * Cancel and one Save, and the password only when something changed. Static, like ideas-console.test.ts: it reads public/app.js and style.css.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const start = js.indexOf("$$('[data-mod-settings]')");
const sheet = js.slice(start, js.indexOf("$$('[data-mod-flip]')", start));
const rule = (sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.split(',').map((x) => x.trim()).includes(sel)).map((m) => m[2]!).join(';');

describe('the module settings sheet', () => {
  it('is titled "<Module> settings", with one line under it', () => {
    expect(sheet).toContain('title: `${m.name} settings`');
    expect(sheet).toContain('Turn parts of the ${esc(m.name)} on or off');
    expect(sheet).not.toContain('· Settings');
  });
  it('has a switch row for each setting (name, hint, switch on the right), and no checkbox', () => {
    expect(sheet).toContain('class="ms-row"');
    expect(sheet).toContain('class="ms-name"');
    expect(sheet).toContain('class="ms-hint"');
    expect(sheet).toContain('switchBtn(s.label');
    expect(sheet).not.toContain('type="checkbox"');
    expect(sheet).not.toContain('us-comps');
    expect(rule('.ms-list')).toContain('flex-direction:column');
    expect(rule('.ms-row')).toContain('border-top:1px solid var(--line)');
    expect(rule('.ms-name')).toMatch(/font:500 15px/);
    expect(rule('.ms-hint')).toMatch(/font:400 13px/);
    expect(rule('.ms-hint')).toContain('color:var(--muted)');
  });
  it('the switch is 40 by 22, accent when on', () => {
    expect(rule('.ms-row .switch')).toContain('width:40px');
    expect(rule('.ms-row .switch')).toContain('height:22px');
    expect(rule('.switch[aria-checked=true]')).toContain('background:var(--accent)');
    // Off is a lighter track with a border, so it does not vanish on the sheet.
    expect(rule('.ms-row .switch[aria-checked=false]')).toContain('background:var(--line-2);border-color:var(--faint)');
  });
  it('the tool cost is a small square tag after the name, and is out of the hint', () => {
    expect(sheet).toContain("<span class=\"tag ms-cost\">+${plural(s.tools.length, 'agent tool')}</span>");
    expect(sheet).not.toContain('Adds ${plural');
    expect(rule('.ms-cost')).toContain('border-radius:var(--r-chip)');
    expect(css).toContain('--r-chip:3px');
  });
  it('the footer is a live summary on the left, Cancel and one primary Save (no "Preview changes")', () => {
    expect(sheet).toContain('id="msSum"');
    expect(sheet).toMatch(/plural\(n, 'change'\)\}: \$\{specs\.filter/);
    expect(sheet).toContain('data-sheet-close>Cancel</button><button type="button" class="btn pri lg" id="modSetGo" disabled>Save</button>');
    expect(sheet).not.toContain('Preview changes');
    expect(sheet).not.toContain('dbhSheet(');
    // The summary stays on one line (ellipsis when long) and the buttons keep their natural width.
    expect(rule('.ms-sum')).toMatch(/white-space:nowrap;overflow:hidden;text-overflow:ellipsis/);
    expect(rule('.ms-acts .btn')).toContain('flex:none');
    expect(sheet.indexOf('id="msSum"')).toBeLessThan(sheet.indexOf('data-sheet-close>Cancel'));
  });
  it('Save applies at once with the password; a line in the same sheet says what goes away only when agents used it', () => {
    expect(sheet).toContain("`/modules/${encodeURIComponent(m.id)}/settings`, 'PUT'");
    expect(sheet).toContain("/settings/preview`, 'POST'");
    expect(sheet).toContain('w.hidden = !p.agents.length');
    expect(sheet).toContain('id="msGo" hidden');
    expect(sheet).toContain('data-ms-row');
  });
  it('a phone shows the same rows with no sideways scroll, and the summary, Cancel and Save wrap above the keyboard and the safe area', () => {
    expect(rule('.ms-txt')).toContain('min-width:0');
    expect(rule('.ms-sum')).toContain('text-overflow:ellipsis');
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.ms-acts\{flex-wrap:wrap\}\.ms-sum\{flex:1 1 100%\}/);
    // The sheet holds the password field, so openSheet puts it at the top of the visual viewport on a phone (.sheet.kb);
    // its buttons stay pinned to the bottom edge of the sheet and clear the safe area.
    expect(js).toContain('const SHEET_TEXT =');
    expect(css).toMatch(/\.sheet-form>\.sheet-acts\{position:sticky;bottom:calc\(-1 \* \(var\(--s4\) \+ env\(safe-area-inset-bottom\)\)\)/);
  });
});
