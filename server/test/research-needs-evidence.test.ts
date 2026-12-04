/**
 * A research summary's needs_evidence bar (docs/blueprint.md §9, the team page's What we know button): the hypotheses the
 * research screen's Needs evidence list holds, untested, testing or inconclusive, of the live ones.
 */
import { describe, expect, it } from 'vitest';
import { BlueprintViews, NEEDS_EVIDENCE } from '../src/blueprint/views.js';
import type { Item } from '../src/blueprint/blueprint.js';

const hyp = (key: string, status: string) => ({ kind: 'hypothesis', key, status, created_at: 0 }) as unknown as Item;
const measures = (items: Item[]) => BlueprintViews.prototype.measures.call({} as BlueprintViews, 'research', items);

describe('the needs_evidence bar', () => {
  it('counts untested, testing and inconclusive hypotheses, not confirmed or refuted ones', () => {
    const items = [hyp('H-L1-01', 'untested'), hyp('H-L1-02', 'testing'), hyp('H-L1-03', 'inconclusive'), hyp('H-L1-04', 'confirmed'), hyp('H-L1-05', 'refuted')];
    const bars = measures(items).bars;
    expect(bars.needs_evidence).toEqual({ done: 3, total: 5 });
    // The decided bar counts inconclusive as decided, so total less decided would miss it (2, not 3).
    expect(bars.hypotheses!.total - bars.hypotheses!.done).toBe(2);
  });

  it('is the Needs evidence list\'s statuses', () => {
    expect(NEEDS_EVIDENCE).toEqual(['untested', 'testing', 'inconclusive']);
    expect(measures([]).bars.needs_evidence).toEqual({ done: 0, total: 0 });
  });
});
