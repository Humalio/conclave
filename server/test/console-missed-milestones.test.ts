/**
 * Operator console, team page For awareness (docs/dashboard-ux.md): a missed milestone has a Resolve sheet (move its date,
 * mark it reached, or drop it with a reason), and two or more get one "Resolve N milestones" sheet that applies one action to
 * the chosen ones. The outcome check runs from app.js with stubbed helpers; the rest reads the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };

type Sheet = Record<string, string>;
const outcome = (() => {
  const src = `${fn('function milestoneOutcome(')}\nreturn milestoneOutcome;`;
  const $ = (sel: string, sh: Sheet) => ({ value: sh[sel.slice(1)] ?? '' });
  const fbVal = (sh: Sheet, id: string) => String(sh[id] ?? '').trim();
  return new Function('$', 'fbVal', src)($, fbVal) as (sh: Sheet) => unknown;
})();
const future = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);

describe('Resolve a missed milestone', () => {
  it('needs a future date to move it and a reason to drop it', () => {
    expect(outcome({ msAction: 'move', msDate: '' })).toEqual(['Choose a future date.', 'msDate']);
    expect(outcome({ msAction: 'move', msDate: '2020-01-01' })).toEqual(['Choose a future date.', 'msDate']);
    expect(outcome({ msAction: 'drop', msReason: '   ' })).toEqual(['Say why you drop it.', 'msReason']);
  });

  it('sends the action, the date only for a move, and the reason when given', () => {
    expect(outcome({ msAction: 'move', msDate: future, msReason: 'Waiting on data' })).toEqual({ action: 'move', target_at: Date.parse(future + 'T12:00:00Z'), reason: 'Waiting on data' });
    expect(outcome({ msAction: 'reach', msDate: future })).toEqual({ action: 'reach' });
    expect(outcome({ msAction: 'drop', msReason: ' Folded into spring ' })).toEqual({ action: 'drop', reason: 'Folded into spring' });
  });

  it('shares its fields between one milestone and several, with the reason hint tied to the field', () => {
    const fields = js.slice(js.indexOf('const milestoneFixFields'), js.indexOf('const milestoneFixWire'));
    for (const id of ['msAction', 'msDateField', 'msDate', 'msReason', 'msReasonHint']) expect(fields).toContain(`id="${id}"`);
    expect(fields).toContain('aria-describedby="msReasonHint"');
    expect(fields).toContain('maxlength="500"');
    expect(fn('function milestoneFixSheet(')).toContain('milestoneFixFields(button.dataset.msOpen ? 1 : 0)');
    expect(fn('function milestoneBulkSheet(')).toContain('milestoneFixFields()');
  });
});

describe('Resolve several missed milestones', () => {
  const sheet = fn('function milestoneBulkSheet(');

  it('posts the chosen milestones with their revisions to the bulk route', () => {
    expect(sheet).toContain("title: 'Resolve missed milestones'");
    expect(sheet).toContain('data-ms-pick=');
    expect(sheet).toContain('/milestones/resolve-missed');
    expect(sheet).toContain("['Choose at least one milestone.', null]");
    expect(sheet).toContain('milestones updated');
  });

  it('shows the bulk button in For awareness only for an admin with two or more missed milestones', () => {
    const team = js.slice(js.indexOf('const missed = '), js.indexOf("For awareness · ${items.length}"));
    expect(team).toContain('missed.length > 1 ? milestoneBulkButton(id, missed)');
    expect(js).toContain("const milestoneBulk = t.closest('[data-milestone-bulk]'); if (milestoneBulk) { milestoneBulkSheet(milestoneBulk); return; }");
  });
});

describe('Mark reached warns while delivering work is still open (D10.4)', () => {
  type El = { value?: string; hidden?: boolean; textContent?: string; checked?: boolean; dataset?: Record<string, string>; onchange?: (e: unknown) => void; listeners?: (() => void)[]; addEventListener?: (t: string, f: () => void) => void };
  const head = (h: string) => { const i = js.indexOf(h); expect(i, h).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', js.indexOf(':', i + h.length + 40)) + 1); };
  const lib = new Function('esc', `${head('const msReachWarn = ')}\n${js.slice(js.indexOf('const milestoneFixWire = '), js.indexOf('\n};\n', js.indexOf('const milestoneFixWire = ')) + 3)}\nreturn { msReachWarn, milestoneFixWire };`)(String) as
    { msReachWarn: (n: number, of?: number) => string; milestoneFixWire: (sheet: unknown) => void };
  const sheet = (open: boolean, picks: { open: boolean; checked: boolean }[] = []) => {
    const els: Record<string, El> = { msAction: { value: 'move' }, msDateField: { hidden: false }, msReasonHint: { textContent: '' }, msReachWarn: { hidden: true, textContent: open ? lib.msReachWarn(1) : '' } };
    const boxes: El[] = picks.map((p) => { const b: El = { checked: p.checked, dataset: p.open ? { msOpen: '1' } : {}, listeners: [] }; b.addEventListener = (_t, f) => b.listeners!.push(f); return b; });
    (globalThis as any).$ = (sel: string) => els[sel.slice(1)];
    (globalThis as any).$$ = () => boxes;
    lib.milestoneFixWire({});
    const pick = (action: string) => { els.msAction!.value = action; els.msAction!.onchange!({ target: els.msAction }); };
    return { warn: els.msReachWarn!, pick, boxes };
  };

  it('shows the warning for Mark reached only, and only when the milestone still delivers open work', () => {
    const s = sheet(true);
    expect(s.warn.hidden).toBe(true);
    s.pick('reach');
    expect(s.warn).toMatchObject({ hidden: false, textContent: 'Work this milestone delivers is still open. Marking it reached does not close that work.' });
    s.pick('drop');
    expect(s.warn.hidden).toBe(true);
    const closed = sheet(false);
    closed.pick('reach');
    expect(closed.warn.hidden).toBe(true);
  });

  it('counts the chosen milestones that still deliver open work in the bulk sheet', () => {
    const s = sheet(false, [{ open: true, checked: true }, { open: false, checked: true }, { open: true, checked: true }]);
    s.pick('reach');
    expect(s.warn).toMatchObject({ hidden: false, textContent: '2 of the 3 selected milestones still deliver open work. Marking them reached does not close it.' });
    s.boxes[0]!.checked = false; s.boxes[2]!.checked = false; s.boxes[0]!.listeners!.forEach((f) => f());
    expect(s.warn.hidden).toBe(true);
    expect(js).toContain("data-ms-pick=\"${esc(`${r.open.id}|${r.revision}`)}\"${r.open_work ? ' data-ms-open=\"1\"' : ''} checked>");
    expect(js).toContain('milestoneFixButton(r.open.project_id, r.open.id, r.revision, !!r.open_work)');
    expect(js).toContain('<p class="meta warn-t" id="msReachWarn" role="status" hidden>');
  });

  it('names the resolution in the audit trail in words, with the new date as a date', () => {
    expect(js).toContain("'blueprint.milestone_resolved': 'resolved a missed milestone'");
    expect(js).toContain("target_at: 'new date'");
    expect(js).toContain("if (k === 'target_at' && Number.isFinite(+v)) return esc(planDate(+v));");
    // The console keeps no late test of its own: the hub's one definition (kinds.ts) decides which rows show.
    expect(js).not.toContain('const planLate');
  });
});
