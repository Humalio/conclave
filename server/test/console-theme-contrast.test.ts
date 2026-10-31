/**
 * Text colour tokens reach 4.5:1 (docs/design-guidelines.md, "Contrast") in both themes, on every surface and on their own soft fill
 * over every surface. A sheet is --panel-3, the darkest light surface, so a section heading, an avatar or a pill is hardest to read there.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
type Rgba = [number, number, number, number];

function tokens(opening: string): Record<string, string> {
  const from = css.indexOf(`\n${opening}`);
  expect(from, opening).toBeGreaterThan(-1);
  const block = css.slice(from, css.indexOf('\n}', from));
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
function colour(v: string | undefined): Rgba {
  if (!v) throw new Error('a colour token is missing');
  if (v.startsWith('#')) { const h = v.length === 4 ? [...v.slice(1)].map((c) => c + c).join('') : v.slice(1); return [...[0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)), 1] as Rgba; }
  return v.match(/[\d.]+/g)!.map(Number) as Rgba;
}
const over = (top: Rgba, under: Rgba): Rgba => [...[0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])), 1] as Rgba;
const luminance = (c: Rgba) => {
  const [r, g, b] = c.slice(0, 3).map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: Rgba, b: Rgba) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };

const SURFACES = ['bg', 'panel', 'panel-2', 'panel-3'];
const PLAIN = ['text', 'muted', 'faint', 'accent-t', 'ok-t', 'warn-t', 'bad-t', 'info-t'];
const FILLED: [string, string][] = [['accent-t', 'accent-soft'], ['ok-t', 'ok-soft'], ['warn-t', 'warn-soft'], ['bad-t', 'bad-soft'], ['info-t', 'info-soft']];

describe.each([['light', '[data-theme=light]{color-scheme:light;'], ['dark', ':root,[data-theme=dark]{color-scheme:dark;']])('the %s theme', (_name, opening) => {
  const t = tokens(opening);
  it('has text colours of at least 4.5:1 on every surface', () => {
    const low = PLAIN.flatMap((text) => SURFACES.map((s) => ({ pair: `${text} on ${s}`, ratio: ratio(colour(t[text]), colour(t[s])) }))).filter((p) => p.ratio < 4.5);
    expect(low).toEqual([]);
  });
  it('has pill and avatar text of at least 4.5:1 on its soft fill over every surface', () => {
    const low = FILLED.flatMap(([text, fill]) => SURFACES.map((s) => ({ pair: `${text} on ${fill} over ${s}`, ratio: ratio(colour(t[text]), over(colour(t[fill]), colour(t[s]))) }))).filter((p) => p.ratio < 4.5);
    expect(low).toEqual([]);
  });
});

describe('avatars, pills and section headings', () => {
  it('look as before in the dark theme, where the red and the blue text colours are the brand ones', () => {
    const dark = tokens(':root,[data-theme=dark]{color-scheme:dark;');
    expect([dark['accent-t'], dark['info-t']]).toEqual([dark.accent, dark.info]);
  });
  const rule = (sel: string) => css.split('\n').filter((l) => l.startsWith(`${sel}{`)).join('\n');
  it('take the text tokens', () => {
    expect(rule('.av')).toContain('background:var(--accent-soft);color:var(--accent-t)');
    expect(rule('.av.lg')).toContain('color:var(--accent-t)');
    expect(rule('.pill.info')).toContain('color:var(--info-t)');
    expect(rule('.overline')).toContain('color:var(--faint)');
    expect(css).toContain('.pill.ok,.p-live{background:var(--ok-soft);color:var(--ok-t)}');
    expect(css).toContain('.btn.ghost:where(:hover){color:var(--accent-t)}');
  });
  it('keep the initials of a standby member at 4.5:1 or more in the light theme: greyed, not faded', () => {
    expect(css).toContain('[data-theme=light] .lrow.mem-sb .av{opacity:1;background:var(--panel-3);color:var(--muted)}');
    // The avatar keeps filter:grayscale(1), which weighs the sRGB channels, so measure the colours as drawn.
    const t = tokens('[data-theme=light]{color-scheme:light;');
    const grey = (c: Rgba): Rgba => { const y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; return [y, y, y, 1]; };
    expect(ratio(grey(colour(t.muted)), grey(colour(t['panel-3'])))).toBeGreaterThanOrEqual(4.5);
  });
  // In the dark theme the faded standby avatar is a recorded exception (design guidelines, Exceptions): what carries the meaning is not.
  it('keep the name and the Standby pill of a standby member in the muted text colour, at 4.5:1 or more', () => {
    expect(css).toContain('.lrow.mem-sb :is(.mem-name,.lrow-meta){color:var(--muted)}');
    expect(rule('.pill.idle')).toContain('background:var(--panel-3);color:var(--muted)');
  });
});
