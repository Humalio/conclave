import { describe, expect, it } from 'vitest';
import { auditPage, InvalidLogCursor, type Position, type Slice, type TimedEntry } from '../src/audit/page.js';

const now = 30 * 86_400_000;
const compare = (a: Position, b: Position): number => b.at - a.at || b.row - a.row || b.stream - a.stream;
const record = (row: number, group: string | null = null, stream = 0, at = now - 900): TimedEntry<number> =>
  ({ at, row, stream, group, value: row });

function fixture(entries: TimedEntry<number>[]) {
  return {
    ceiling: () => entries.reduce((ceil, e) => {
      ceil[e.stream] = Math.max(ceil[e.stream] ?? 0, e.row);
      return ceil;
    }, [] as number[]),
    read: ({ from, to, ceiling, before, limit }: Slice) => entries
      .filter((e) => e.at >= from && e.at <= to && e.row <= (ceiling[e.stream] ?? 0) && (!before || compare(e, before) > 0))
      .sort(compare).slice(0, limit),
  };
}

describe('bounded audit paging', () => {
  it('freezes simultaneous inserts across the access and revision streams', () => {
    const entries = [record(4), record(3), record(2), record(1), record(3, null, 1), record(2, null, 1)];
    const source = fixture(entries), options = { now, filter: 'all', limit: 2 };
    const first = auditPage(source, options);
    entries.push(record(5), record(4, null, 1));
    const second = auditPage(source, { ...options, cursor: first.next! });
    const third = auditPage(source, { ...options, cursor: second.next! });
    expect([...first.rows, ...second.rows, ...third.rows].map((r) => [r.first.row, r.first.stream]))
      .toEqual([[4, 0], [3, 1], [3, 0], [2, 1], [2, 0], [1, 0]]);
    expect(third.next).toBeNull();
    expect(() => auditPage(source, { ...options, cursor: first.next!, filter: 'changed' })).toThrow(InvalidLogCursor);
  });

  it('splits a repeated run only at the read cap and counts every row exactly once', () => {
    const entries = Array.from({ length: 2_037 }, (_, i) => record(i + 1, 'agent:tool:ok'));
    const source = fixture(entries), options = { now, filter: 'all' };
    const first = auditPage(source, options);
    const next = auditPage(source, { ...options, cursor: first.next! });
    expect(first.rows).toMatchObject([{ count: 2_000, continues: false, more: true }]);
    expect(next.rows).toMatchObject([{ count: 37, continues: true, more: false }]);
    expect(next.next).toBeNull();
  });

  it('reports how far a capped search got and finds a match on the next page', () => {
    const size = 50_020;
    const entries = Array.from({ length: size }, (_, i) => record(i + 1, null, 0, now - size + i));
    const source = fixture(entries), options = { now, filter: 'match 5', match: (id: number) => id === 5 };
    const first = auditPage(source, options);
    expect(first.rows).toEqual([]);
    expect(first.searchedBackTo).toBe(now - 50_000);
    expect(first.next).toBeTruthy();
    const next = auditPage(source, { ...options, cursor: first.next! });
    expect(next.rows.map((r) => r.value)).toEqual([5]);
    expect(next.searchedBackTo).toBeNull();
  });
});
