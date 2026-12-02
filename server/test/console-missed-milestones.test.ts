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
    expect(fn('function milestoneFixSheet(')).toContain('milestoneFixFields()');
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
