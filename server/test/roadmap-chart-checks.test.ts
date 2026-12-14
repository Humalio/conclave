/** Write-time checks of roadmap charts (chartChecks): plain warnings; the write still goes through. */
import { describe, it, expect } from 'vitest';
import { chartChecks } from '../src/blueprint/plain.js';

const good = { title: 'Wrong edits', type: 'bar', unit: 'edits', labels: ['Wrong set', 'Wrong part'], takeaway: 'Most come from a wrong set.', series: [{ label: 'Edits', values: [4, 2] }] };
const view = (charts: unknown[], title = 'Results') => ({ id: 'results', title, charts });
const kinds = (roadmap: unknown) => chartChecks('SUM', 'Summary', roadmap).map((w) => w.kind).sort();

describe('chart checks on write', () => {
  it('a well-made chart gives no warning', () => {
    expect(kinds({ views: [view([good])] })).toEqual([]);
  });

  it('warns when a label is over 32 characters, in plain words', () => {
    const long = 'x'.repeat(33);
    const w = chartChecks('SUM', 'Summary', { views: [view([{ ...good, labels: [long, 'b'] }])] });
    expect(w.map((x) => x.kind)).toEqual(['chart_label']);
    expect(w[0]!.message).toContain('over 32 characters');
  });

  it('warns when a series name is over 24 characters', () => {
    expect(kinds({ views: [view([{ ...good, series: [{ label: 'y'.repeat(25), values: [1, 2] }] }])] })).toContain('chart_series_name');
  });

  it('warns on more than three series in a bar chart, but not in a line chart', () => {
    const series = [1, 2, 3, 4].map((i) => ({ label: `S${i}`, values: [i, i + 1] }));
    expect(kinds({ views: [view([{ ...good, series }])] })).toContain('chart_bars_series');
    expect(kinds({ views: [view([{ ...good, type: 'line', series }])] })).not.toContain('chart_bars_series');
  });

  it('warns when a chart has no takeaway', () => {
    const { takeaway: _drop, ...bare } = good;
    expect(kinds({ views: [view([bare])] })).toContain('chart_takeaway');
  });

  it('warns when a series is in two units within one view', () => {
    const a = { ...good, unit: 'edits', series: [{ label: 'Score', values: [1, 2] }] };
    const b = { ...good, unit: '%', series: [{ label: 'Score', values: [3, 4] }] };
    expect(kinds({ views: [view([a, b])] })).toContain('chart_unit');
  });

  it('warns when every value of a series is the same', () => {
    expect(kinds({ views: [view([{ ...good, series: [{ label: 'Flat', values: [5, 5, 5] }] }])] })).toContain('chart_flat');
  });

  it('a null value is not counted as a value, so a series of one value and nulls is flat', () => {
    expect(kinds({ views: [view([{ ...good, series: [{ label: 'Flat', values: [5, null] }] }])] })).not.toContain('chart_flat');
  });

  it('gives every warning the item key and title, so the message names the page it is on', () => {
    const w = chartChecks('SUM', 'Summary', { views: [view([{ ...good, takeaway: undefined }])] });
    expect(w[0]).toMatchObject({ key: 'SUM', title: 'Summary' });
  });
});
