/** Roadmap charts stay readable: bars across for long labels, full-width cards, a one-line takeaway, tables that keep words whole. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { roadmapCopySchema } from '../src/blueprint/roadmap.js';

const js = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
const css = readFileSync(join(__dirname, '../public/style.css'), 'utf8');
// The renderer, as app.js has it: the three chart functions, run with the console's own escaper.
const start = js.indexOf('const roadmapBarsAcross');
const end = js.indexOf('/* The Roadmap tab that opens');
if (start < 0 || end < 0) throw new Error('renderer not found in app.js');
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[ch]!);
const { roadmapChart, roadmapSvg } = new Function('esc', `${js.slice(start, end)}\nreturn { roadmapChart, roadmapSvg };`)(esc) as { roadmapChart: (chart: any, sourceLink?: (ref: string) => string) => string; roadmapSvg: (chart: any, format: (v: number) => string, width?: number) => string };

type Chart = { title: string; type: 'line' | 'bar' | 'scatter'; unit: string; labels: string[]; x_values?: number[]; x_label?: string; takeaway?: string; sources: string[]; series: { label: string; values: (number | null)[] }[] };
const chart = (over: Partial<Chart> = {}): Chart => ({ title: 'Blind holdout: wrong edits by cause', type: 'bar', unit: 'edits', labels: ['Wrong set', 'Wrong part', 'Stale data'], sources: ['EXP-1'], series: [{ label: 'Edits', values: [4, 2, 1] }], ...over });
const render = (c: Chart) => roadmapChart(c, (ref) => `<code>${ref}</code>`);

describe('the takeaway', () => {
  const view = (takeaway?: string) => ({ id: 'results', title: 'Results', charts: [{ ...chart(), ...(takeaway === undefined ? {} : { takeaway }) }] });
  const copy = (takeaway?: string) => ({ title: 'Echo', summary: 'Summary.', views: [view(takeaway)] });

  it('is optional and accepts one sentence of up to 160 characters', () => {
    expect(roadmapCopySchema('summary').safeParse(copy()).success).toBe(true);
    expect(roadmapCopySchema('summary').safeParse(copy('x'.repeat(160))).success).toBe(true);
  });

  it('is refused over 160 characters', () => {
    expect(roadmapCopySchema('summary').safeParse(copy('x'.repeat(161))).success).toBe(false);
  });

  it('shows above the chart when present, and not when absent', () => {
    expect(render(chart({ takeaway: 'Most wrong edits come from a wrong set.' }))).toContain('<p class="rm-chart-takeaway">Most wrong edits come from a wrong set.</p>');
    expect(render(chart())).not.toContain('rm-chart-takeaway');
  });
});

describe('bar charts', () => {
  it('draw across when a label is longer than ten characters, and show the label in full', () => {
    const html = render(chart({ labels: ['Wrong set: edits to the wrong part', 'Wrong part of the model', 'Stale data'] }));
    expect(html).toContain('<ol class="rm-bars"');
    expect(html).not.toContain('<svg');
    expect(html).toContain('Wrong set: edits to the wrong part');
    expect(html).not.toContain('…');
  });

  it('draw across when there are more than six labels, even with short ones', () => {
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const html = render(chart({ labels, series: [{ label: 'n', values: [1, 2, 3, 4, 5, 6, 7] }] }));
    expect(html).toContain('<ol class="rm-bars"');
    expect(html.match(/class="rm-bar-row"/g)).toHaveLength(7);
  });

  it('keep short-label column bars as an SVG, with every label whole', () => {
    const html = render(chart({ labels: ['Jan', 'Feb', 'Mar'] }));
    expect(html).toContain('<svg');
    expect(html).not.toContain('<ol class="rm-bars"');
    expect(html).toContain('>Jan</text>');
    expect(html).toContain('>Mar</text>');
  });

  it('an all-zero row draws empty bars rather than failing', () => {
    const html = render(chart({ labels: ['Zero row one of the study', 'Zero row two of the study'], series: [{ label: 'zero', values: [0, 0] }] }));
    expect(html).toContain('rm-bar');
    expect(html).not.toContain('NaN');
  });

  it('a null value shows no bar and an abbr "No measurement"', () => {
    const html = render(chart({ labels: ['Aaaaaaaaaaaaa', 'Bbbbbbbbbbbbb'], series: [{ label: 's', values: [3, null] }] }));
    expect(html).toContain('<abbr title="No measurement">—</abbr>');
  });
});

describe('line and scatter charts', () => {
  it('a line chart with two points draws an SVG', () => {
    const html = render(chart({ type: 'line', labels: ['Week 1', 'Week 2'], series: [{ label: 'Score', values: [1, 2] }] }));
    expect(html).toContain('<svg');
    expect(html).toContain('<line x1=');
  });

  it('a line chart with thirty points draws an SVG and keeps the full text of every label in the table', () => {
    const labels = Array.from({ length: 30 }, (_, i) => `Point ${i + 1}`);
    const html = render(chart({ type: 'line', labels, series: [{ label: 'Score', values: labels.map((_, i) => i) }] }));
    expect(html).toContain('<svg');
    expect(html).toContain('Point 30');
    expect(html.match(/<th scope="row">Point \d+<\/th>/g)).toHaveLength(30);
  });

  it('a scatter chart plots its x values and draws an SVG', () => {
    const html = render(chart({ type: 'scatter', labels: ['A', 'B', 'C'], x_values: [1, 2, 3], series: [{ label: 'y', values: [2, 4, 6] }] }));
    expect(html).toContain('<svg');
    expect(html).toContain('<circle');
    expect(html).toContain('<td class="num">3</td>');
  });
});

describe('series and width', () => {
  it('one to four series each get a legend item and a series class', () => {
    for (const count of [1, 2, 3, 4]) {
      const series = Array.from({ length: count }, (_, i) => ({ label: `S${i}`, values: [1, 2, 3] }));
      const html = render(chart({ type: 'line', labels: ['a', 'b', 'c'], series }));
      expect(html.match(/<li class="rm-chart-series-\d">/g)).toHaveLength(count);
    }
  });

  it('a card with more than six labels or more than two series takes the full row', () => {
    expect(render(chart({ labels: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], series: [{ label: 'n', values: [1, 1, 1, 1, 1, 1, 1] }] }))).toContain('rm-chart-wide');
    expect(render(chart({ type: 'line', series: [{ label: 'a', values: [1, 2, 3] }, { label: 'b', values: [1, 2, 3] }, { label: 'c', values: [1, 2, 3] }] }))).toContain('rm-chart-wide');
    expect(render(chart({ type: 'line', labels: ['a', 'b'], series: [{ label: 'a', values: [1, 2] }] }))).not.toContain('rm-chart-wide');
  });

  it('the card minimum is 22rem in the stylesheet, and the phone takes the full width', () => {
    expect(css).toContain('minmax(min(100%,22rem),1fr)');
    expect(css).not.toContain('minmax(min(100%,15.5rem),1fr)');
    expect(css).toContain('.rm-chart-wide{grid-column:1/-1}');
  });
});

describe('the data table', () => {
  it('keeps words whole, right-aligns numbers and scrolls sideways', () => {
    const html = render(chart({ labels: ['Observation', 'Stale'], series: [{ label: 'Edits', values: [10, 20] }] }));
    expect(html).toContain('<div class="rm-chart-scroll"><table class="rm-chart-table">');
    expect(html).toContain('<td class="num">10</td>');
    expect(html).toContain('<th scope="col" class="num">Edits</th>');
    expect(css).toContain('.rm-chart-table th,.rm-chart-table td{overflow-wrap:normal;word-break:normal;white-space:nowrap}');
    expect(css).toContain('.rm-chart-table .num{text-align:right}');
    expect(css).toContain('.rm-chart-scroll{overflow-x:auto}');
  });

  it('the card no longer splits words anywhere', () => {
    expect(css).not.toContain('.rm-chart-table{width:100%;table-layout:fixed');
    expect(css).toMatch(/\.rm-chart\{[^}]*overflow-wrap:break-word/);
  });
});

describe('sources and the proposal review page', () => {
  it('the same chart renders the same way from the review page and the Roadmap', () => {
    const c = chart({ takeaway: 'Same chart.' });
    // Each drawn chart is numbered for the page to redraw it, so the numbers differ; the drawing and text do not.
    const plain = (h: string) => h.replace(/data-rm-svg="\d+"/g, "");
    expect(plain(render(c))).toBe(plain(roadmapChart(c, (ref) => `<code>${ref}</code>`)));
  });

  it('a source is linked through the given function, and duplicates are shown once', () => {
    const html = render(chart({ sources: ['EXP-1', 'EXP-1'] }));
    expect(html.match(/<li><code>EXP-1<\/code><\/li>/g)).toHaveLength(1);
  });
});

describe('the drawing is laid out at its card width, so its text is never scaled', () => {
  const format = (v: number) => String(v);

  it('a column chart drawn at 300 px has a 300 px viewBox, so one drawing unit is one screen pixel', () => {
    const svg = roadmapSvg(chart({ labels: ['Jan', 'Feb', 'Mar'] }), format, 300);
    expect(svg).toContain('viewBox="0 0 300 190"');
  });

  it('a line chart drawn at 390 px keeps its right edge inside the width', () => {
    const labels = Array.from({ length: 30 }, (_, i) => `Run ${i + 1}`);
    const svg = roadmapSvg({ ...chart({ type: 'line', labels, series: [{ label: 's', values: labels.map((_, i) => i) }] }) }, format, 390);
    expect(svg).toContain('viewBox="0 0 390 190"');
    const xs = [...svg.matchAll(/<circle cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(xs.length).toBe(30);
    expect(Math.max(...xs)).toBeLessThanOrEqual(390 - 24);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(68);
  });

  it('the rendered card holds a host that the page redraws at the card width', () => {
    const html = roadmapChart(chart({ type: 'line', labels: ['a', 'b'], series: [{ label: 'x', values: [1, 2] }] }));
    expect(html).toContain('class="rm-svg-host" data-rm-svg="');
    expect(html).toContain('viewBox="0 0 510 190"');
  });

  it('the page redraws the host at its measured width, and nothing else', () => {
    expect(js).toContain('const rmFitCharts = () =>');
    expect(js).toContain("host.innerHTML = roadmapSvg(entry.chart, entry.format, w);");
    expect(js).toContain("window.addEventListener('resize', rmFitSoon);");
  });
});

describe('a view with six charts', () => {
  const view = (charts: unknown[]) => charts.map((c) => roadmapChart(c as any)).join('');

  it('lays out six charts, each a card, and mixes full-row and normal cards', () => {
    const charts = [
      chart({ title: 'A', labels: ['Wrong set of parts chosen', 'Wrong part', 'Stale', 'Unit', 'Lot', 'Dup', 'Other'] }),
      chart({ title: 'B', labels: ['Wk1', 'Wk2'], series: [{ label: 'x', values: [1, 2] }] }),
      chart({ title: 'C', type: 'line', labels: ['a', 'b'], series: [{ label: 'x', values: [1, 2] }] }),
      chart({ title: 'D', type: 'line', labels: ['a', 'b', 'c'], series: [{ label: 'x', values: [1, 2, 3] }, { label: 'y', values: [2, 3, 4] }, { label: 'z', values: [3, 4, 5] }] }),
      chart({ title: 'E', labels: ['a', 'b'], series: [{ label: 'x', values: [4, 5] }] }),
      chart({ title: 'F', type: 'scatter', labels: ['p', 'q'], x_values: [1, 2], series: [{ label: 'y', values: [2, 4] }] }),
    ];
    const html = view(charts);
    expect(html.match(/<article class="rm-chart/g)).toHaveLength(6);
    // A (long labels, across) and D (three series) take the full row; B, C, E and F are normal cards.
    expect(html.match(/rm-chart-wide/g)).toHaveLength(2);
    expect(html).toContain('<article class="rm-chart rm-chart-wide">');
  });
});
