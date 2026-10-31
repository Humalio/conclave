/** The team page: Needs you across the page, the board right after (docs/dashboard-ux.md, The team page). Source-level. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const pub = (f: string) => readFileSync(join(__dirname, '..', 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = pub('app.js'), css = pub('style.css');

/* The team page's cards from app.js (teamAttention), with small stubs: the team has no warnings and an empty board. */
const at = js.indexOf('function teamAttention('), sec = js.slice(js.indexOf('const sec = ('), js.indexOf('\n', js.indexOf('const sec = (')));
const attention = (ny: unknown, screen = true) => new Function('VIEWS', 'nyCards', 'awRow', 'planAttentionRows', 'row', 'esc', 'none',
  `${sec}\n${js.slice(at, js.indexOf('\n}\n', at) + 3)}\nreturn teamAttention;`)(screen ? { needs: 1 } : {}, (L: string[]) => L, (r: string) => r, () => [], () => '', (x: unknown) => String(x),
  (_: string, label: string, _ok?: boolean, act = '') => `<div class="empty"><span>${label}</span>${act}</div>`)(
  { warnings: [], board: [], status_requested_at: null }, 'team_a', () => '', null, ny) as string;
const list = (need: number, aw: number, later = 0) => ({ items: Array.from({ length: need }, (_, i) => `<article>need${i}</article>`), total: need,
  awareness: { items: Array.from({ length: aw }, (_, i) => `<div>aw${i}</div>`) }, later: { total: later } });

describe('team page', () => {
  it('Needs you shows five rows then "Show all N"', () => {
    expect(js).toContain('const SHOW = 5, capped =');
    expect(js).toContain('title: `Show all ${L.length}`');
  });
  it('says it could not check when the list was not read, never an all-clear', () => {
    const h = attention(null);
    expect(h.startsWith('<section class="sec"><h4>Needs you</h4>')).toBe(true);
    expect(h).toContain('Could not check what waits for you');
    expect(h).toContain('<button type="button" class="btn sm" data-tm-ny-retry>Try again</button>');
    // The page reads the list again on Try again, and a failed read reaches the card as no list.
    expect(js).toContain("$$('[data-tm-ny-retry]').forEach((b) => (b.onclick = () => openD('team', id, true)));");
    expect(js).toContain('nyRead(`${NY_Q}&team=${encodeURIComponent(id)}`).catch(() => null)');
    expect(attention(list(0, 0))).not.toContain('Could not check');
  });
  it('draws no Needs you card when nothing waits: For awareness comes first, and nothing is left when it is empty too', () => {
    expect(attention(list(0, 0))).toBe('');
    const aw = attention(list(0, 2));
    expect(aw.startsWith('<section class="sec"><h4>For awareness · 2</h4>')).toBe(true);
    expect(aw).not.toContain('Needs you');
    expect(js).not.toContain('Nothing is waiting for you');
    expect(css).not.toContain('tm-ny0');
  });
  it('leaves no room above the board when no card is drawn', () => {
    // The checkout and clean-up slots are empty boxes until they have something to say.
    expect(css).toContain('.tm-a:not(:has(>:not(:empty))){display:none}');
    expect(css).toContain('#coTeam:empty,#tfStale:empty{display:none}');
    expect(css).toMatch(/@media \(min-width:768px\)\{\n(?:[^\n]*\n){0,2}?  \.tm-grid:not\(:has\(>\.tm-a>:not\(:empty\)\)\)\{display:none\}/);
  });
  it('draws the card as soon as the list read at a refresh holds an item', () => {
    const h = attention(list(1, 1));
    expect(h.indexOf('<h4>Needs you · 1')).toBeGreaterThan(-1);
    expect(h.indexOf('<h4>Needs you · 1')).toBeLessThan(h.indexOf('<h4>For awareness · 1'));
    expect(h).toContain('See all');
  });
  it('keeps the Later link: on the Needs you header, else on For awareness', () => {
    const both = attention(list(1, 1, 3));
    expect(both.match(/>Later · 3</g)).toHaveLength(1);
    expect(both.indexOf('Later · 3')).toBeLessThan(both.indexOf('For awareness'));
    const aw = attention(list(0, 1, 3));
    expect(aw).toContain('<h4>For awareness · 1<span class="sec-links"><a href="#needs/s=later&team=team_a" data-ny-go="s=later&team=team_a">Later · 3</a></span></h4>');
    expect(aw).not.toContain('See all');
    expect(attention(list(0, 1, 3), false)).not.toContain('Later · 3');
    expect(attention(list(0, 0, 3))).toBe('');
  });
  it('is one column at every width, with no side column beside Needs you', () => {
    expect(css).toContain('.tm-grid{display:flex;flex-direction:column;gap:var(--s3)}');
    expect(css).not.toContain('.tm-grid{display:grid');
    expect(css).not.toMatch(/\.tm-a\{grid-column/);
    expect(js).toContain('<div class="tm-tasks only-m">');
    expect(js).toContain('class="sec tm-board only-d"');
  });
});
