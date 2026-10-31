/** Operator console, Map: the toolbar on a phone (docs/design-guidelines.md, Heights and Tap targets). On a 390 px screen
 *  the time window showed only "5m" and part of "1h". The toolbar's own markup under style.css, drawn by a headless Chrome
 *  or Edge where one is installed, shows every choice whole and every control touch sized, in light and dark. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER, drawn } from './headless-browser.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const line = (start: string) => { const i = js.indexOf(`\n${start}`); expect(i, start).toBeGreaterThan(-1); return js.slice(i + 1, js.indexOf('\n', i + 1)); };
const esc = (v: unknown) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** The Map's toolbar as the view builds it, with the window choices the console offers. */
function toolbar(): string {
  const at = js.indexOf('\nconst topoTools = () =>');
  expect(at).toBeGreaterThan(-1);
  const source = [line('const TGW = '), line('const tzBar = '), js.slice(at, js.indexOf('`;\n', at) + 2)].join('\n');
  const build = new Function('esc', 'ic', 'topoJumpList', 'topoLayers', 'TG_S', 'TZ', 'TZ_MIN', 'TZ_MAX', 'TG_STATES', 'TG_LEGEND', `${source}\nreturn topoTools;`)(
    esc, () => '<svg class="i"></svg>', () => [], () => [['team', 'Team', 'grid']], { win: 300_000, layers: {} }, { z: 1 }, 1, 4, '', '',
  ) as () => string;
  return `<div class="tl-tools tl-topo" id="tgBar">${build()}</div>`;
}

/** Runs in the page: the time window's choices, and every control of the toolbar that is shown. */
const READ = `(d, w) => {
  const seg = d.getElementById('tgWin'), box = seg.getBoundingClientRect();
  const at = (id) => { const r = d.getElementById(id).getBoundingClientRect(); return [r.left, r.right, r.top + r.height / 2]; };
  return { jump: at('tgJump'), layers: at('tgLayersBtn'), scroll: d.documentElement.scrollWidth, hidden: seg.scrollWidth - seg.clientWidth, left: box.left, right: box.right,
    choices: [...seg.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(), t = d.createRange(); t.selectNodeContents(b);
      return { text: b.textContent, left: r.left, right: r.right, width: r.width, ink: t.getBoundingClientRect().width, bg: w.getComputedStyle(b).backgroundColor,
        top: d.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b }; }),
    controls: [...d.querySelectorAll('#tgBar button, #tgBar input')].filter((e) => e.getClientRects().length).map((e) => { const r = e.getBoundingClientRect(); return { name: e.placeholder || e.textContent.trim(), width: r.width, height: r.height }; }) };
}`;
type Choice = { text: string; left: number; right: number; width: number; ink: number; bg: string; top: boolean };
type Control = { name: string; width: number; height: number };

describe('console: the Map time window', () => {
  it('takes a whole line of its own on phones instead of shrinking', () => {
    expect(css).toContain('.tl-topo #tgWin{flex:1 0 100%;');
    expect(css).toContain('.tl-topo #tgWin button{min-width:var(--h-touch)}');
  });

  it.skipIf(!BROWSER)('shows every choice whole at 360, 390 and 1440 px with no sideways scroll, and tap-sized controls on phones', async () => {
    const seen = await drawn<{ scroll: number; hidden: number; left: number; right: number; jump: number[]; layers: number[]; choices: Choice[]; controls: Control[] }>(toolbar(), [360, 390, 1440], READ);
    expect(seen).toHaveLength(6);
    for (const f of seen) {
      const where = `${f.theme} at ${f.width}`;
      expect(f.choices.map((c) => c.text), where).toEqual(['5m', '1h', '24h', '7d']);
      expect(f.hidden, `${where}: nothing scrolled out of the control`).toBeLessThanOrEqual(0);
      expect(f.scroll, `${where}: no sideways page scroll`).toBeLessThanOrEqual(f.width);
      expect(f.right, where).toBeLessThanOrEqual(f.width);
      // On a phone the line above runs edge to edge: Jump to… then Layers, level with each other, so no control is left alone.
      if (f.width < 768) {
        expect([f.jump[0], f.layers[1], f.layers[2]], `${where}: Jump to… and Layers share a line`).toEqual([f.left, f.right, f.jump[2]]);
        expect(f.controls.map((c) => c.name), where).toEqual(['Jump to…', 'Layers', '5m', '1h', '24h', '7d', 'Overview', 'Details']);
        for (const c of f.controls) expect(Math.min(c.width, c.height), `${where}: ${c.name} is a tap target`).toBeGreaterThanOrEqual(44);
      }
      for (const c of f.choices) expect([c.left >= f.left, c.right <= f.right, c.ink <= c.width, c.top], `${where}: ${c.text} whole and not covered`).toEqual([true, true, true, true]);
      expect(f.choices[0]!.bg, `${where}: the chosen window is marked`).not.toBe(f.choices[1]!.bg);
    }
  }, 120_000);
});
