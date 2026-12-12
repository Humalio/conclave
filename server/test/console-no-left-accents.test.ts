/**
 * Design guideline 8, No left accents (docs/design-guidelines.md): no row, card or tree node is marked by a coloured bar on its
 * left edge. A selected row in a tree or list (the Directives screen's Where rules apply, the tree picker) is marked by its
 * background and brighter text only. Neutral --line / --line-2 rails that show nesting are structure and stay allowed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
/* Every rule as "selector{body}", with nested @media blocks flattened. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1]!.trim(), body: m[2]! }));
/* Vertical time markers drawn on a chart (today, even spending pace) are data marks, not the edge of a row or card. */
const TIME_MARK = ['.bt-schedule-pace,.bt-pace-key', '.rm-now'];
const NEUTRAL = /var\(--line(-2)?\)|transparent|color-mix\(in srgb,var\(--accent-ink\)/;

describe('console: no coloured left edge on a row', () => {
  it('no rule draws an inset left bar (box-shadow) on a row', () => {
    const bars = rules.filter((r) => /box-shadow:[^;]*inset\s+[1-9]\d*px\s+0(\s+0)?\s+(?!0)/.test(r.body) || /box-shadow:[^;]*inset\s+[1-9]\d*px\s+0(\s+0)?\s+var\(/.test(r.body));
    expect(bars.map((r) => r.sel)).toEqual([]);
  });
  it('a left border is a thin neutral rail or none, never a colour', () => {
    const coloured = rules.filter((r) => !TIME_MARK.some((m) => r.sel.endsWith(m)) && [...r.body.matchAll(/border-(?:left|inline-start):([^;]+)/g)].some(([, v]) => !/^0|none/.test(v!.trim()) && !NEUTRAL.test(v!)));
    expect(coloured.map((r) => `${r.sel}{${r.body}}`)).toEqual([]);
  });
  it('the selected scope in Where rules apply and the tree picker\'s selected node keep their background', () => {
    expect(css).toContain('.dir-node.on{background:var(--panel-3);color:var(--text)}');
    expect(css).toContain('.tn.sel{background:var(--accent-soft)}');
  });
});
