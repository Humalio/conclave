/**
 * Dialogs fit their box (docs/design-guidelines.md, Sheets). A browser test is not practical here, so this is a static check of
 * the CSS: a sheet never scrolls sideways, and a button row inside a form sheet cannot be wider than the sheet.
 * Cause of the Blueprint settings overflow: `.sheet-form .btn.lg` is 100 % wide, and `.ms-acts .btn` made it `flex: none`, so two
 * buttons of 100 % each sat side by side and pushed the sheet 330 px wider than its box.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const blocks = [...css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
const decl = (body: string, prop: string) => new RegExp(`(?:^|;)\s*${prop}\s*:\s*([^;]+)`).exec(body)?.[1].trim();

describe('dialogs fit their box', () => {
  it('the base .sheet never scrolls sideways', () => {
    const base = blocks.find((b) => /^\.sheet$/.test(b.sel));
    expect(base, 'a base .sheet rule').toBeTruthy();
    expect(decl(base!.body, 'overflow-x')).toBe('hidden');
  });

  it('a button row in a sheet that makes its buttons unshrinkable also frees them from the form width of 100 %', () => {
    const full = blocks.some((b) => /\.sheet-form \.btn\.lg\b/.test(b.sel) && decl(b.body, 'width') === '100%');
    if (!full) return; // nothing forces the width: no conflict possible
    const unshrinkable = blocks.filter((b) => /(sheet|ms)-acts\b[^,]*\.btn/.test(b.sel) && /^(none|0 0 auto)$/.test(decl(b.body, 'flex') ?? ''));
    expect(unshrinkable.length).toBeGreaterThan(0);
    for (const b of unshrinkable) {
      const sels = b.sel.split(',').map((s) => s.trim());
      // Some selector of the rule must out-rank `.sheet-form .btn.lg` (4 classes) and set width:auto.
      expect(decl(b.body, 'width'), `${b.sel} sets width`).toBe('auto');
      expect(sels.some((s) => /\.sheet-form\b/.test(s) && /\.btn\.lg\b/.test(s)), `${b.sel} out-ranks .sheet-form .btn.lg`).toBe(true);
    }
  });

  it('the Blueprint settings rows wrap inside the sheet: the text column shrinks and the switch keeps its size', () => {
    const txt = blocks.find((b) => /^\.ms-txt$/.test(b.sel))!;
    expect(decl(txt.body, 'min-width')).toBe('0');
    const sw = blocks.find((b) => /^\.ms-row \.switch$/.test(b.sel))!;
    expect(decl(sw.body, 'width')).toBe('40px');
  });
});

describe('a switch in a form sheet keeps its tap target inside the form', () => {
  it('the invisible 44 px tap target of a switch does not reach past the form edge (found by scripts/console-dialog-sweep.mjs)', () => {
    const b = blocks.filter((x) => /\.sheet-form \.switch::before/.test(x.sel));
    expect(b.length).toBeGreaterThan(0);
    expect(decl(b[0].body, 'right')).toBe('0');
  });
});
