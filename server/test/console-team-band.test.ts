/** The team page: Needs you across the page, the board right after (docs/dashboard-ux.md, The team page). Source-level. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const pub = (f: string) => readFileSync(join(__dirname, '..', 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = pub('app.js'), css = pub('style.css');

/* The team page's cards from app.js (teamAttention), with small stubs: the team has no warnings and an empty board. */
const at = js.indexOf('function teamAttention('), sec = js.slice(js.indexOf('const sec = ('), js.indexOf('\n', js.indexOf('const sec = (')));
const line = (start: string) => { const a = js.indexOf(start); return js.slice(a, js.indexOf('\n', a)); };
const helpers = [line('const attentionOrder = '), line('const teamNeedsFilter = '), line('const nyArg = '), line('const laterOf = ')].join('\n');
const fnOf = (start: string) => { const a = js.indexOf(start); return js.slice(a, js.indexOf('\n}\n', a) + 3); };
const attention = (ny: unknown, screen = true) => new Function('VIEWS', 'nyCards', 'awRow', 'planAttentionRows', 'row', 'esc', 'none', 'S', 'milestoneBulkButton',
  `${sec}\n${helpers}\n${js.slice(at, js.indexOf('\n}\n', at) + 3)}\nreturn teamAttention;`)(screen ? { needs: 1 } : {}, (L: string[]) => L, (r: string) => r, () => [], () => '', (x: unknown) => String(x),
  (_: string, label: string, _ok?: boolean, act = '') => `<div class="empty"><span>${label}</span>${act}</div>`, { me: { role: 'admin' } }, () => '')(
  { warnings: [], board: [], status_requested_at: null }, 'team_a', () => '', null, ny) as string;
const list = (need: number, aw: number, later = 0) => ({ items: Array.from({ length: need }, (_, i) => `<article>need${i}</article>`), total: need,
  awareness: { items: Array.from({ length: aw }, (_, i) => `<div>aw${i}</div>`) }, later: { total: later } });
/* The same card with the real plan rows and row(): a team whose plan holds one unclear requirement, "Moving a team to Codex" (Could). */
const real = (ny: unknown, board: unknown[] = []) => new Function('VIEWS', 'nyCards', 'awRow', 'esc', 'none', 'S', 'milestoneBulkButton', 'ic', 'tkText', 'ago',
  `${sec}\n${helpers}\n${[line('const raw = '), line('const txt = '), fnOf('function row('), line('const PRI = '), fnOf('function planModel('), line('const planGlyph = '), line('const planTitle = '),
    fnOf('function laterAwRow('), fnOf('function planAttentionRows(')].join('\n')}\n${js.slice(at, js.indexOf('\n}\n', at) + 3)}\nreturn teamAttention;`)(
  { needs: 1 }, (L: string[]) => L, (r: { record: string }) => `<div class="ny-row aw">${r.record}</div>`, (x: unknown) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  () => '', { me: { role: 'admin' } }, () => '', () => '', () => null, () => '1 min')(
  { warnings: [], board, status_requested_at: null, plan: { requirements: [{ key: 'FR-9', title: 'Moving a team to Codex', priority: 'could', status: 'unclear', revision: 3 }], milestones: [] } },
  'team_a', () => 'Ada', null, ny) as string;

describe('team page', () => {
  it('Needs you shows five rows then "Show all N"', () => {
    expect(js).toContain('const SHOW = 5, capped =');
    expect(js).toContain('title: `Show all ${L.length}`');
  });
  it('says it could not check when the list was not read, never an all-clear', () => {
    const h = attention(null);
    expect(h).toContain('<div class="bh"><h4 id="teamNeedsHeading">Needs you</h4></div>');
    expect(h).toContain('Could not check what waits for you');
    expect(h).toContain('<button type="button" class="btn sm" data-tm-ny-retry>Try again</button>');
    // The page reads the list again on Try again, and a failed read reaches the card as no list.
    expect(js).toContain("$$('[data-tm-ny-retry]').forEach((b) => (b.onclick = () => openD('team', id, true)));");
    expect(js).toContain("nyRead(NY_Q + '&' + nyArg(teamNeedsFilter(id, project))).catch(() => null)");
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
    expect(h.indexOf('id="teamNeedsHeading">Needs you · 1')).toBeGreaterThan(-1);
    expect(h.indexOf('id="teamNeedsHeading">Needs you · 1')).toBeLessThan(h.indexOf('<h4>For awareness · 1'));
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
    // Both cards empty with rows set aside: no empty card, only the Later link, which keeps them one click away.
    expect(attention(list(0, 0, 3))).toBe('<p class="tm-later"><a href="#needs/s=later&team=team_a" data-ny-go="s=later&team=team_a">Later · 3</a></p>');
    expect(attention(list(0, 0, 3), false)).toBe('');
    expect(css).toContain('.tm-later{margin:0;font:var(--t-meta)}');
  });
  it('Later on a For awareness row: the card disappears when it held only that row, and "Later · 1" holds it until it changes', () => {
    // Before: one unclear Could requirement is the card's one row, with a Later that names it by record and revision.
    const before = real({ items: [], total: 0, awareness: { items: [] }, later: { items: [], total: 0 } });
    expect(before.startsWith('<section class="sec"><h4>For awareness · 1</h4>')).toBe(true);
    expect(before).toContain('Moving a team to Codex');
    expect(before).toContain('Requirement · Could · Unclear');
    expect(before).toContain('role="button" tabindex="0" data-later-row="plan:team_a:FR-9"');
    expect(before).toContain('data-plan="team_a|req|FR-9"');
    expect(before).toContain('<button type="button" class="btn sm row-later" data-ny-later="plan:team_a:FR-9|3" data-later-aw="1" aria-haspopup="true" aria-label="Later: Moving a team to Codex">Later</button>');
    // After Later: the hub lists it under later; the card is gone and the Later link holds it.
    const after = real({ items: [], total: 0, awareness: { items: [] }, later: { items: [{ id: 'plan:team_a:FR-9' }], total: 1 } });
    expect(after).not.toContain('For awareness');
    expect(after).not.toContain('Moving a team to Codex');
    expect(after).toContain('>Later · 1</a>');
    // Its revision changed (the hub no longer holds it aside): it is back, and says so.
    const back = real({ items: [], total: 0, awareness: { items: [] }, later: { items: [], total: 0, back: ['plan:team_a:FR-9'] } });
    expect(back).toContain('<h4>For awareness · 1</h4>');
    expect(back).toContain('Back from Later · Requirement · Could · Unclear');
    expect(back).not.toContain('Later · 0');
  });
  it('a hub For awareness row and an overdue task are counted the same way: one left, the card stays', () => {
    const task = { id: 'k1', title: 'Overdue work', overdue_at: 1, version: 4, updated_at: 99, assignee: 'a1', review_rounds: 0 };
    const h = real({ items: [], total: 0, awareness: { items: [{ record: 'milestone:p:M1' }] }, later: { items: [{ id: 'plan:team_a:FR-9' }, { id: 'task:k1' }], total: 2 } }, [task]);
    expect(h).toContain('<h4>For awareness · 1<span class="sec-links"><a href="#needs/s=later&team=team_a" data-ny-go="s=later&team=team_a">Later · 2</a></span></h4>');
    expect(h).not.toContain('Overdue work');
    const shown = real({ items: [], total: 0, awareness: { items: [] }, later: { items: [], total: 0 } }, [task]);
    expect(shown).toContain('data-ny-later="task:k1|4:99"');
    expect(shown).toContain('data-task="team_a|k1"');
  });
  it('Later is a button like Dismiss, always shown; long-press or swipe on a phone too, with Undo, and Bring back in the Later list', () => {
    // Every For awareness row carries Later beside Dismiss, in the same button style: never hidden, faded or muted.
    const aw = fnOf('function awBtns(');
    expect(aw).toContain('<button type="button" class="btn${s}" data-${pfx}-dis=');
    expect(aw).toContain('<button type="button" class="btn${s} row-later" data-${pfx}-later="${esc(`${r.record}|${r.episode}`)}" data-later-aw="1"');
    expect(js).not.toContain('ghost row-later');
    expect(css).not.toMatch(/\.row-later\{/);
    // A Needs you row wraps its actions below the title when they do not fit beside it, at every width, so none is cut off.
    expect(css).toContain('.lrow.ny-row{flex-wrap:wrap;row-gap:var(--s2)}\n.lrow.ny-row .lrow-main{flex:1 1 16rem}\n.lrow.ny-row .lrow-trail{flex:0 1 auto;max-width:100%;margin-left:auto;justify-content:flex-end;flex-wrap:wrap}');
    // A phone opens the same menu on a long press or a swipe to the left; a scroll cancels it.
    expect(js).toContain("const LATER_SEL = '[data-ny-later],[data-mu-ny-later]';");
    expect(js).toContain('setTimeout(() => { if (laterTouch?.r === r) { laterTouch = null; laterOpenFor(r); } }, 500)');
    expect(js).toContain('if (dx < -64 && Math.abs(dy) < 24)');
    // The click as the finger lifts lands on the row or the menu's backdrop: it is swallowed, so the menu stays open.
    expect(js).toContain("const laterLift = (e) => laterHeld && !e.target.closest?.('[role=menu]');");
    expect(js).toContain("document.addEventListener('click', (e) => { if (laterLift(e)) { e.preventDefault(); e.stopImmediatePropagation(); } laterHeld = null; }, true);");
    // Both say what happened and offer Undo; the Later list's rows have Bring back.
    expect(js).toContain("const undo = { label: 'Undo', fn: () => run(async () => { await post('/needs-you/bring-back', { record: id });");
    expect(js).toContain("toast(aw ? `Moved to Later ${what}` : `Set aside ${what} · it still waits`, false, undo)");
    expect(js).toContain(`aria-label="\${esc('Bring back: ' + r.title)}">Bring back</button>`);
    expect(js).not.toContain('Bring back now');
  });
  it('is one column at every width, with no side column beside Needs you', () => {
    expect(css).toContain('.tm-grid{display:flex;flex-direction:column;gap:var(--s3)}');
    expect(css).not.toContain('.tm-grid{display:grid');
    expect(css).not.toMatch(/\.tm-a\{grid-column/);
    expect(js).toContain('<div class="tm-tasks only-m">');
    expect(js).toContain('class="sec tm-board only-d"');
  });
});
