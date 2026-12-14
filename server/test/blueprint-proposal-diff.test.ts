/**
 * The proposal review diff (task_cv534zmx4vixhio2): text as track changes, the Roadmap's charts paired before and after, and every
 * other item kind field by field. One test per case in the task's list; the functions are pure, so no database is needed except for
 * the stale and decided checks, which use a small stand-in.
 */
import { describe, it, expect } from 'vitest';
import { diffText, diffRoadmapViews, proposalDiff, sentences, shown, DIFF_OPS_LIMIT, type RoadmapChart, type RoadmapView, type CurItem } from '../src/blueprint/proposalDiff.js';
import { reviewDiff } from '../src/blueprint/proposalReview.js';
import type { Op, Proposal } from '../src/blueprint/blueprint.js';

/** The text of one side of a diff: the same and removed pieces (before) or the same and added ones (after). */
const side = (segs: { t: string; s: string }[], which: 'before' | 'after') =>
  segs.filter((x) => x.t === 'same' || (which === 'before' ? x.t === 'del' : x.t === 'add')).map((x) => x.s).join('');
/** Whitespace-insensitive: an unchanged piece takes the new side's spacing, so only the spacing can differ between the sides. */
const words = (text: string) => text.replace(/\s+/g, ' ').trim();
const changedKinds = (segs: { t: string }[]) => new Set(segs.filter((x) => x.t !== 'same').map((x) => x.t));

describe('text: track changes', () => {
  it('shows unchanged text as unchanged', () => {
    const d = diffText('Same sentence. And another one.', 'Same sentence. And another one.');
    expect(d.changed).toBe(false);
    expect(d.segs).toEqual([{ t: 'same', s: 'Same sentence. And another one.' }]);
  });

  it('marks one edited word inside a sentence, keeping the rest plain', () => {
    const a = 'The reader checks every reference before the submission goes out.';
    const b = 'The reader checks every citation before the submission goes out.';
    const d = diffText(a, b);
    expect(d.changed).toBe(true);
    expect(d.counts.reworded).toBe(1);
    expect(d.segs.filter((x) => x.t === 'del').map((x) => x.s.trim())).toEqual(['reference']);
    expect(d.segs.filter((x) => x.t === 'add').map((x) => x.s.trim())).toEqual(['citation']);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
  });

  it('strikes a rewritten sentence whole and shows the new one after it, never word by word', () => {
    const a = 'Old framing about the lab and its aims.';
    const b = 'Completely different claim about certified machines.';
    const d = diffText(a, b);
    expect(d.counts.reworded).toBe(0);
    expect(d.segs.map((x) => x.t)).toEqual(['del', 'add']);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
  });

  it('counts sentences added, removed and reordered', () => {
    const a = 'First point. Second point. Third point.';
    const b = 'Third point. First point. Fourth point.';
    const d = diffText(a, b);
    expect(d.changed).toBe(true);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
    expect(d.counts.added + d.counts.removed + d.counts.reworded).toBeGreaterThan(0);
    expect(d.segs.some((x) => x.t === 'add' && x.s.includes('Fourth point'))).toBe(true);
  });

  it('shows a field emptied as all removed and a field filled as all added', () => {
    const emptied = diffText('Something that was there.', '');
    expect(emptied.segs).toEqual([{ t: 'del', s: 'Something that was there.' }]);
    const filled = diffText('', 'Something new.');
    expect(filled.segs).toEqual([{ t: 'add', s: 'Something new.' }]);
  });

  it('keeps Markdown intact: a code span is not split at its full stops, and links stay whole', () => {
    const code = 'Run `npm test. Then stop.` before you submit.';
    expect(sentences(code)).toEqual([code]);
    const a = 'See [the spec](https://example.org/spec.md) for the rules.';
    const b = 'See [the spec](https://example.org/spec.md) for the rules and the limits.';
    const d = diffText(a, b);
    expect(d.segs.some((x) => x.t !== 'same' && /https?:\/\//.test(x.s))).toBe(false);
    expect(words(side(d.segs, 'after'))).toBe(words(b));
  });

  it('keeps lists and line breaks, one line per sentence', () => {
    const a = '- first item\n- second item\n';
    const b = '- first item\n- second item changed\n';
    const d = diffText(a, b);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
  });

  it('handles non-Latin text and accents as words', () => {
    const a = 'Verificação das referências antes da submissão.';
    const b = 'Verificação das citações antes da submissão.';
    const d = diffText(a, b);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
    const cjk = diffText('検証は提出の前に行う。', '検証は提出後に行う。');
    expect(side(cjk.segs, 'after')).toBe('検証は提出後に行う。');
  });

  it('stays fast on very long fields (thousands of words)', () => {
    const list = Array.from({ length: 6000 }, (_, i) => `word${i % 97}`);
    const a = list.join(' ') + '.';
    const b = [...list.slice(0, 3000), 'changed', ...list.slice(3001)].join(' ') + '.';
    const t0 = Date.now();
    const d = diffText(a, b);
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(2000);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
  });
});

const chart = (over: Partial<RoadmapChart> = {}): RoadmapChart => ({
  title: 'Present parts called absent', type: 'bar', unit: '%', labels: ['SAM 2.1', 'Edge cue', 'Hybrid'],
  series: [{ label: 'Share', values: [3.1, 20.1, 19.1] }], sources: ['CAD-TEX'], ...over,
});
const view = (id: string, charts: RoadmapChart[], title = id): RoadmapView => ({ id, title, charts });

describe('charts: paired before and after', () => {
  it('reports a series added and a series removed', () => {
    const t = chart({ series: [{ label: 'A', values: [1, 2, 3] }, { label: 'B', values: [1, 1, 1] }] });
    const p = chart({ series: [{ label: 'A', values: [1, 2, 3] }, { label: 'C', values: [5, 5, 5] }] });
    const d = diffRoadmapViews([view('v', [t])], [view('v', [p])]);
    expect(d.charts[0]!.status).toBe('redrawn');
    expect(d.charts[0]!.differs.join(' ')).toMatch(/series added: C/);
    expect(d.charts[0]!.differs.join(' ')).toMatch(/series removed: B/);
  });

  it('reports labels added, removed and reordered', () => {
    const added = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ labels: ['SAM 2.1', 'Edge cue', 'Hybrid', 'Pose'], series: [{ label: 'Share', values: [3.1, 20.1, 19.1, 18.8] }] })])]);
    expect(added.charts[0]!.differs.join(' ')).toMatch(/label added: Pose/);
    const removed = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ labels: ['SAM 2.1', 'Hybrid'], series: [{ label: 'Share', values: [3.1, 19.1] }] })])]);
    expect(removed.charts[0]!.differs.join(' ')).toMatch(/label removed: Edge cue/);
    const reordered = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ labels: ['Hybrid', 'SAM 2.1', 'Edge cue'], series: [{ label: 'Share', values: [19.1, 3.1, 20.1] }] })])]);
    expect(reordered.charts[0]!.differs).toEqual(['labels reordered']);
    expect(reordered.charts[0]!.status).toBe('redrawn');
  });

  it('reports values changed by label, not by position, so a reordered chart with equal values is unchanged', () => {
    const p = chart({ labels: ['Hybrid', 'SAM 2.1', 'Edge cue'], series: [{ label: 'Share', values: [19.1, 3.1, 20.1] }] });
    const d = diffRoadmapViews([view('v', [chart()])], [view('v', [p])]);
    expect(d.charts[0]!.differs).toEqual(['labels reordered']);
    const changed = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ series: [{ label: 'Share', values: [3.1, 25, 19.1] }] })])]);
    expect(changed.charts[0]!.differs.join(' ')).toMatch(/Share: 1 value changed/);
  });

  it('counts null values as changes and names the missing ones', () => {
    const d = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ series: [{ label: 'Share', values: [3.1, null, 19.1] }] })])]);
    expect(d.charts[0]!.differs.join(' ')).toMatch(/Share: 1 value changed \(1 missing value\)/);
    const same = diffRoadmapViews([view('v', [chart({ series: [{ label: 'S', values: [null, 1, 2] }] })])], [view('v', [chart({ series: [{ label: 'S', values: [null, 1, 2] }] })])]);
    expect(same.charts[0]!.status).toBe('unchanged');
  });

  it('reports a changed unit, type or axis label', () => {
    const d = diffRoadmapViews([view('v', [chart()])], [view('v', [chart({ unit: 'cases', type: 'line', x_label: 'route' })])]);
    const text = d.charts[0]!.differs.join(' ');
    expect(text).toMatch(/unit % → cases/);
    expect(text).toMatch(/type bar → line/);
    expect(text).toMatch(/x axis label changed/);
  });

  it('shows a whole tab added, removed or renamed', () => {
    const added = diffRoadmapViews([], [view('new-tab', [chart({ title: 'Brand new' })])]);
    expect(added.views[0]!.status).toBe('new');
    expect(added.charts[0]!.status).toBe('new');
    const removed = diffRoadmapViews([view('old-tab', [chart()])], []);
    expect(removed.views[0]!.status).toBe('removed');
    expect(removed.charts[0]!.status).toBe('removed');
    const renamed = diffRoadmapViews([view('t', [chart()], 'Results')], [view('t', [chart()], 'Outcomes')]);
    expect(renamed.views[0]!.status).toBe('renamed');
    expect(renamed.views[0]!.today_title).toBe('Results');
    expect(renamed.charts[0]!.status).toBe('unchanged');
  });

  it('pairs views by title when the id changed', () => {
    const d = diffRoadmapViews([view('results', [chart()], 'Results')], [view('outcomes', [chart()], 'Results')]);
    expect(d.views.map((v) => v.status)).toEqual(['same']);
  });

  it('pairs two charts with the same title in one tab in order', () => {
    const a1 = chart({ title: 'Same', labels: ['x'], series: [{ label: 's', values: [1] }] });
    const a2 = chart({ title: 'Same', labels: ['x'], series: [{ label: 's', values: [9] }] });
    const d = diffRoadmapViews([view('v', [a1, a2])], [view('v', [a1, a2])]);
    expect(d.charts.map((c) => c.status)).toEqual(['unchanged', 'unchanged']);
    expect(d.charts.map((c) => c.paired_by)).toEqual(['title', 'title']);
  });

  it('a title change with the chart moved to another position is renamed and marked moved', () => {
    const c1 = chart({ title: 'One' }), c2 = chart({ title: 'Two' });
    const d = diffRoadmapViews([view('v', [c1, c2])], [view('v', [chart({ title: 'Two' }), chart({ title: 'One renamed' })])]);
    // Title-only and moved-only charts are not drawn: they are listed once, as old → new.
    expect(d.charts).toEqual([]);
    expect(d.renames).toEqual([
      { view: 'v', from: 'Two', to: 'Two', moved: true },
      { view: 'v', from: 'One', to: 'One renamed', moved: true },
    ]);
    expect(d.counts.renamed).toBe(2);
  });

  it('counts every status for the summary row', () => {
    const d = diffRoadmapViews([view('v', [chart({ title: 'a' }), chart({ title: 'b' }), chart({ title: 'gone' })])],
      [view('v', [chart({ title: 'a', unit: 'n' }), chart({ title: 'b' }), chart({ title: 'added' })])]);
    // 'gone' and 'added' sit in the same place, so they pair as a rename, not as a removal and an addition.
    expect(d.counts).toEqual({ redrawn: 1, new: 0, removed: 0, renamed: 1, unchanged: 1 });
  });

  it('a chart added past the end, or one dropped from the end, is new or removed', () => {
    const added = diffRoadmapViews([view('v', [chart({ title: 'a' })])], [view('v', [chart({ title: 'a' }), chart({ title: 'extra' })])]);
    expect(added.counts).toEqual({ redrawn: 0, new: 1, removed: 0, renamed: 0, unchanged: 1 });
    const dropped = diffRoadmapViews([view('v', [chart({ title: 'a' }), chart({ title: 'b' })])], [view('v', [chart({ title: 'a' })])]);
    expect(dropped.counts).toEqual({ redrawn: 0, new: 0, removed: 1, renamed: 0, unchanged: 1 });
  });
});

const cur = (over: Partial<CurItem> & { key: string }): CurItem => ({ kind: 'fr', title: 'Title', body: null, status: 'draft', team_id: null, parent_key: null, fields: {}, rev: 1, ...over });
const run = (ops: Op[], items: CurItem[], extra: Partial<Parameters<typeof proposalDiff>[0]> = {}) => {
  const byKey = new Map(items.map((i) => [i.key, i]));
  return proposalDiff({ ops, item: (k) => byKey.get(k), links: [], ...extra });
};

describe('items: field by field', () => {
  it('a new item shows every field as added', () => {
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-09', title: 'Export', body: 'Users export a file.', fields: { priority: 'must' } }], []);
    const o = d.ops[0]!;
    expect(o.status).toBe('new');
    expect(o.rows.every((r) => r.kind === 'add')).toBe(true);
    expect(o.rows.map((r) => r.field)).toEqual(expect.arrayContaining(['title', 'body', 'priority']));
  });

  it('a removed item shows its content struck through and what takes it with it', () => {
    const d = run([{ op: 'remove', key: 'FR-TEAM-01', reason: 'Out of scope' }],
      [cur({ key: 'FR-TEAM-01', title: 'Old', body: 'Old text.' })],
      {
        children: () => [cur({ key: 'FR-TEAM-01/AC1', kind: 'ac', title: 'Criterion' })],
        links: [{ from: 'FR-TEAM-01', to: 'PAPER-1', rel: 'supports' }],
        titleOf: () => ({ title: 'Paper one', kind: 'paper' }),
      });
    const o = d.ops[0]!;
    expect(o.status).toBe('removed');
    expect(o.rows.every((r) => r.kind === 'remove')).toBe(true);
    expect(o.takes_with.map((t) => t.key)).toEqual(['FR-TEAM-01/AC1', 'PAPER-1']);
    expect(o.reason).toBe('Out of scope');
  });

  it('a removed item with no links has nothing to take with it, and one with many lists them all', () => {
    const none = run([{ op: 'remove', key: 'FR-TEAM-02' }], [cur({ key: 'FR-TEAM-02' })]);
    expect(none.ops[0]!.takes_with).toEqual([]);
    const links = Array.from({ length: 40 }, (_, i) => ({ from: `T-${i}`, to: 'FR-TEAM-03', rel: 'depends' }));
    const many = run([{ op: 'remove', key: 'FR-TEAM-03' }], [cur({ key: 'FR-TEAM-03' })], { links });
    expect(many.ops[0]!.takes_with.length).toBe(40);
  });

  it('an unchanged item is reported as unchanged in the counts', () => {
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-04', title: 'Title', status: 'draft' }], [cur({ key: 'FR-TEAM-04' })]);
    expect(d.ops[0]!.status).toBe('unchanged');
    expect(d.counts.items.unchanged).toBe(1);
  });

  it('a changed item shows only the changed fields', () => {
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-05', status: 'agreed', fields: { priority: 'must', unclear: false } }],
      [cur({ key: 'FR-TEAM-05', status: 'draft', fields: { priority: 'must', unclear: false } })]);
    const o = d.ops[0]!;
    expect(o.status).toBe('changed');
    expect(o.rows.map((r) => r.field)).toEqual(['status']);
    expect(o.rows[0]).toMatchObject({ kind: 'change', from: 'draft', to: 'agreed' });
  });

  it('a status change shows as from and to', () => {
    const d = run([{ op: 'upsert', kind: 'line', key: 'L1', status: 'closed' }], [cur({ key: 'L1', kind: 'line', status: 'active' })]);
    expect(d.ops[0]!.rows[0]).toMatchObject({ field: 'status', from: 'active', to: 'closed' });
  });

  it('a moved date shows old and new and the difference in days', () => {
    const day = 86_400_000;
    const d = run([{ op: 'upsert', kind: 'milestone', key: 'M1', fields: { target_at: 1_000_000_000_000 + 14 * day } }],
      [cur({ key: 'M1', kind: 'milestone', fields: { target_at: 1_000_000_000_000 } })]);
    expect(d.ops[0]!.rows[0]).toMatchObject({ field: 'target_at', days: 14 });
    const back = run([{ op: 'upsert', kind: 'milestone', key: 'M1', fields: { target_at: 1_000_000_000_000 - 3 * day } }],
      [cur({ key: 'M1', kind: 'milestone', fields: { target_at: 1_000_000_000_000 } })]);
    expect(back.ops[0]!.rows[0]!.days).toBe(-3);
  });

  it('links added and removed are shown as rows of their own', () => {
    const d = run([{ op: 'link', from: 'FR-TEAM-06', to: 'NFR-SEC-01', rel: 'constrains' }, { op: 'unlink', from: 'FR-TEAM-06', to: 'NFR-SEC-02', rel: 'constrains' }], []);
    // Same item and relation, different target: a changed dependency (below). Unrelated links stay separate rows.
    const apart = run([{ op: 'link', from: 'FR-TEAM-06', to: 'NFR-SEC-01', rel: 'governs' }, { op: 'unlink', from: 'FR-TEAM-07', to: 'NFR-SEC-02', rel: 'constrains' }], []);
    expect(apart.ops.map((o) => o.status)).toEqual(['linked', 'unlinked']);
    expect(apart.ops[0]!.rows[0]).toMatchObject({ kind: 'add' });
    expect(apart.ops[1]!.rows[0]).toMatchObject({ kind: 'remove' });
  });

  it('a dependency retargeted is one change, before and after', () => {
    const d = run([{ op: 'link', from: 'FR-TEAM-06', to: 'NFR-SEC-01', rel: 'constrains' }, { op: 'unlink', from: 'FR-TEAM-06', to: 'NFR-SEC-02', rel: 'constrains' }], []);
    expect(d.ops.map((o) => o.status)).toEqual(['changed']);
    expect(d.ops[0]!.rows[0]).toMatchObject({ field: 'dependency', from: 'FR-TEAM-06 constrains NFR-SEC-02', to: 'FR-TEAM-06 constrains NFR-SEC-01' });
    expect(d.counts.items).toMatchObject({ linked: 0, changed: 1 });
  });

  it('a dependency whose relation changed is one change, before and after', () => {
    const d = run([{ op: 'link', from: 'FR-TEAM-06', to: 'NFR-SEC-02', rel: 'governs' }, { op: 'unlink', from: 'FR-TEAM-06', to: 'NFR-SEC-02', rel: 'constrains' }], []);
    expect(d.ops.map((o) => o.status)).toEqual(['changed']);
    expect(d.ops[0]!.rows[0]).toMatchObject({ from: 'FR-TEAM-06 constrains NFR-SEC-02', to: 'FR-TEAM-06 governs NFR-SEC-02' });
  });

  it('a key renamed is a removal of the old key and a new item under the new key', () => {
    const d = run([{ op: 'remove', key: 'FR-TEAM-07' }, { op: 'upsert', kind: 'fr', key: 'FR-TEAM-08', title: 'Title' }],
      [cur({ key: 'FR-TEAM-07' })]);
    expect(d.ops.map((o) => [o.key, o.status])).toEqual([['FR-TEAM-07', 'removed'], ['FR-TEAM-08', 'new']]);
  });

  it('a move reports the new parent', () => {
    const d = run([{ op: 'move', key: 'FR-TEAM-10', parent_key: 'NFR' }], [cur({ key: 'FR-TEAM-10', parent_key: 'TEAM' })]);
    expect(d.ops[0]!.status).toBe('moved');
    expect(d.ops[0]!.rows[0]).toMatchObject({ field: 'parent_key', from: 'TEAM', to: 'NFR' });
  });

  it('a long text field is shown as track changes', () => {
    const before = 'The first sentence is long enough to pass the limit for a short field value in the review. Second.';
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-11', body: before.replace('Second.', 'Second, reworded.') }],
      [cur({ key: 'FR-TEAM-11', body: before })]);
    const row = d.ops[0]!.rows.find((r) => r.field === 'body')!;
    expect(row.text?.changed).toBe(true);
    expect(d.counts.texts.reworded).toBeGreaterThan(0);
  });

  it('shows values as plain text: lists joined, booleans as yes and no', () => {
    expect(shown(['a', 'b'])).toBe('a · b');
    expect(shown(true)).toBe('yes');
    expect(shown(false)).toBe('no');
    expect(shown(null)).toBeNull();
    expect(shown('')).toBeNull();
  });
});

describe('proposals: the whole review', () => {
  it('a single op is one row in one list', () => {
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-12', title: 'Only' }], []);
    expect(d.total_ops).toBe(1);
    expect(d.ops).toHaveLength(1);
    expect(d.counts.items.new).toBe(1);
  });

  it('many ops across kinds are counted in full and sent in order', () => {
    const ops: Op[] = [
      { op: 'upsert', kind: 'fr', key: 'FR-TEAM-13', title: 'New' },
      { op: 'remove', key: 'RISK-1' },
      { op: 'upsert', kind: 'decision', key: 'DEC-1', title: 'Changed', status: 'agreed' },
      { op: 'link', from: 'FR-TEAM-13', to: 'DEC-1', rel: 'decided_by' },
    ];
    const d = run(ops, [cur({ key: 'RISK-1', kind: 'risk' }), cur({ key: 'DEC-1', kind: 'decision', title: 'Changed', status: 'open' })]);
    expect(d.ops.map((o) => o.index)).toEqual([0, 1, 2, 3]);
    expect(d.counts.items).toMatchObject({ new: 1, removed: 1, changed: 1, linked: 1 });
  });

  it('a very large proposal is cut to the first ops in full, while the counts cover all of them', () => {
    const ops: Op[] = Array.from({ length: DIFF_OPS_LIMIT + 5 }, (_, i) => ({ op: 'upsert', kind: 'fr', key: `FR-TEAM-${String(i + 20).padStart(2, '0')}`, title: 'x' } as Op));
    const d = run(ops, []);
    expect(d.ops).toHaveLength(DIFF_OPS_LIMIT);
    expect(d.total_ops).toBe(DIFF_OPS_LIMIT + 5);
    expect(d.counts.items.new).toBe(DIFF_OPS_LIMIT + 5);
  });

  it('a summary op carrying a Roadmap copy gets the chart section, and the other fields are not repeated there', () => {
    const today = [view('results', [chart()], 'Results')];
    const proposed = [view('results', [chart({ unit: 'cases' })], 'Results')];
    const d = proposalDiff({
      ops: [{ op: 'upsert', kind: 'summary', key: 'SUM', fields: { roadmap: { views: proposed }, vision: 'Better' } }],
      item: (k) => (k === 'SUM' ? cur({ key: 'SUM', kind: 'summary', fields: { vision: 'Old' } }) : undefined),
      links: [], roadmapToday: today, roadmapProposed: () => proposed,
    });
    expect(d.charts!.counts.redrawn).toBe(1);
    expect(d.ops[0]!.rows.map((r) => r.field)).toEqual(['vision']);
  });

  it('an op with no visible change is shown as unchanged, not hidden', () => {
    const d = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-30', title: 'Title' }], [cur({ key: 'FR-TEAM-30' })]);
    expect(d.ops[0]!.status).toBe('unchanged');
  });
});

describe('proposals: stale and decided', () => {
  // A stand-in for the database and the Blueprint service: only the calls reviewDiff makes.
  const fakeDb = { prepare: () => ({ all: () => [], get: () => undefined }) } as unknown as Parameters<typeof reviewDiff>[0];
  const proposal = (over: Partial<Proposal>): Proposal => ({
    id: 'prop_1', project_id: 'proj_1', team_id: 't', agent_id: 'a', ops: [{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-40', title: 'Renamed' }],
    base_version: 3, reason: null, status: 'open', decided_by: null, decided_at: null, note: null, created_at: 0, revs: { 'FR-TEAM-40': 2 },
    type: 'ops', replan_id: null, request_id: null, declined: null, applied_ops: null, ...over,
  } as Proposal);
  const bp = (current: number, live: Record<string, { id: string; kind: string; key: string; title: string; body: string | null; status: string | null; team_id: string | null; parent_key: string | null; fields: Record<string, unknown>; rev: number }>, revisions: Record<string, { rev: number; snapshot: Record<string, unknown> }[]> = {}) => ({
    project: () => ({ version: current }),
    item: (_p: string, key: string) => live[key],
    links: () => [],
    revisions: (id: string) => revisions[id] ?? [],
  }) as unknown as Parameters<typeof reviewDiff>[1];
  const liveRow = { id: 'bpi_1', kind: 'fr', key: 'FR-TEAM-40', title: 'Now', body: null, status: 'draft', team_id: null, parent_key: null, fields: {}, rev: 5 };

  it('an open proposal built on the current version is compared with the items now, and is not stale', () => {
    const r = reviewDiff(fakeDb, bp(3, { 'FR-TEAM-40': liveRow }), proposal({}));
    expect(r.stale).toBe(false);
    expect(r.against).toBe('current');
    expect(r.ops[0]!.rows[0]).toMatchObject({ from: 'Now', to: 'Renamed' });
  });

  it('an open proposal built on an older version is stale, and its diff is against the current items and says so', () => {
    const r = reviewDiff(fakeDb, bp(7, { 'FR-TEAM-40': liveRow }), proposal({ base_version: 3 }));
    expect(r.stale).toBe(true);
    expect(r.against).toBe('current');
    expect(r.base_version).toBe(3);
    expect(r.current_version).toBe(7);
  });

  it('a proposal already marked stale is stale', () => {
    const r = reviewDiff(fakeDb, bp(3, { 'FR-TEAM-40': liveRow }), proposal({ status: 'stale' }));
    expect(r.stale).toBe(true);
  });

  it('an applied or rejected proposal is read-only and compares with the item as it was when proposed', () => {
    const snap = { rev: 2, snapshot: { title: 'Then', body: null, status: 'draft', fields: {}, team_id: null, parent_key: null } };
    const r = reviewDiff(fakeDb, bp(9, { 'FR-TEAM-40': liveRow }, { bpi_1: [snap] }), proposal({ status: 'applied' }));
    expect(r.against).toBe('base');
    expect(r.stale).toBe(false);
    expect(r.ops[0]!.rows[0]).toMatchObject({ from: 'Then', to: 'Renamed' });
  });

  it('a decided proposal for an item that was new when proposed shows it as new', () => {
    const r = reviewDiff(fakeDb, bp(9, { 'FR-TEAM-40': liveRow }), proposal({ status: 'rejected', revs: { 'FR-TEAM-40': null } }));
    expect(r.ops[0]!.status).toBe('new');
  });
});

describe('re-plans, open tasks and decided proposals', () => {
  it('a re-plan\'s items are grouped by track, in order of first appearance, and counted over every op', () => {
    const names: Record<string, string> = { t1: 'Signals Lab', t2: 'Tern-9 Keepers' };
    const d = run([
      { op: 'upsert', kind: 'fr', key: 'A', title: 'a', team_id: 't2' },
      { op: 'upsert', kind: 'fr', key: 'B', title: 'b', team_id: 't1' },
      { op: 'upsert', kind: 'fr', key: 'C', title: 'c', team_id: 't2' },
    ], [cur({ key: 'B', team_id: 't1', title: 'old' })], { teamName: (id) => names[id] });
    expect(d.tracks).toEqual([{ id: 't2', name: 'Tern-9 Keepers', ops: 2 }, { id: 't1', name: 'Signals Lab', ops: 1 }]);
    expect(d.ops.map((o) => o.track)).toEqual(['t2', 't1', 't2']);
  });

  it('an op with no team is in the whole-project track', () => {
    const d = run([{ op: 'upsert', kind: 'summary', key: 'SUM', title: 'Summary' }], []);
    expect(d.tracks).toEqual([{ id: null, name: 'Whole project', ops: 1 }]);
  });

  it('an open task that names a removed item is listed with what it takes with it', () => {
    const d = run([{ op: 'remove', key: 'FR-TEAM-09' }], [cur({ key: 'FR-TEAM-09', title: 'Old' })], { tasks: () => [{ title: 'Write the methods' }] });
    expect(d.ops[0]!.takes_with).toEqual([{ key: null, title: 'Write the methods', kind: 'task', why: 'open task names it' }]);
  });
});

describe('decided proposals read the Blueprint as it was made', () => {
  const liveRow = (key: string, over: Record<string, unknown> = {}) => ({ id: `bpi_${key}`, kind: key.startsWith('SUM') ? 'summary' : 'fr', key, title: 'Now', body: null, status: 'draft', team_id: null, parent_key: null, fields: {}, rev: 5, ...over });
  /** Revisions per item id, and the links; the stand-in answers the one revision query reviewDiff makes. */
  const fakeDb = (history: { snapshot: string; at: number }[]) => ({
    prepare: (sql: string) => ({ all: () => (sql.includes('bp_revisions') ? history : []), get: () => (sql.includes("kind='summary'") ? { key: 'SUM' } : undefined) }),
  }) as unknown as Parameters<typeof reviewDiff>[0];
  const bpWith = (live: Record<string, ReturnType<typeof liveRow>>, revisions: Record<string, { rev: number; snapshot: Record<string, unknown> }[]> = {}, version = 9) => ({
    project: () => ({ version }),
    item: (_p: string, key: string) => live[key],
    links: () => [],
    revisions: (id: string) => revisions[id.replace(/^bpi_/, '')] ?? [],
  }) as unknown as Parameters<typeof reviewDiff>[1];
  const proposal = (over: Partial<Proposal>): Proposal => ({
    id: 'prop_2', project_id: 'proj_1', team_id: 't', agent_id: 'a', ops: [], base_version: 3, reason: null, status: 'applied', decided_by: null, decided_at: null,
    note: null, created_at: 1000, revs: {}, type: 'ops', replan_id: null, request_id: null, declined: null, applied_ops: null, ...over,
  } as Proposal);

  it('a removal is read against the revision made before the proposal, not the item as it is now', () => {
    const before = JSON.stringify({ title: 'Then', body: null, status: 'draft', fields: {}, team_id: null, parent_key: null });
    const later = JSON.stringify({ title: 'Later', body: null, status: 'draft', fields: {}, team_id: null, parent_key: null });
    const r = reviewDiff(fakeDb([{ snapshot: before, at: 500 }, { snapshot: later, at: 2000 }]), bpWith({ 'FR-TEAM-40': liveRow('FR-TEAM-40', { title: 'Now' }) }),
      proposal({ ops: [{ op: 'remove', key: 'FR-TEAM-40' }] }));
    expect(r.ops[0]!.rows[0]).toMatchObject({ kind: 'remove', from: 'Then' });
  });

  it('an item created after the proposal was made is not in it', () => {
    const later = JSON.stringify({ title: 'Later', body: null, status: 'draft', fields: {}, team_id: null, parent_key: null });
    const r = reviewDiff(fakeDb([{ snapshot: later, at: 2000 }]), bpWith({ 'FR-TEAM-41': liveRow('FR-TEAM-41') }),
      proposal({ ops: [{ op: 'remove', key: 'FR-TEAM-41' }] }));
    expect(r.ops[0]!.rows).toEqual([]);
  });

  it('the Roadmap an applied summary change is drawn against is the one recorded when proposed', () => {
    const views = (title: string) => ({ views: [{ id: 'results', title, charts: [] }] });
    const snap = { title: 'Summary', body: null, status: null, fields: { roadmap: views('Then') }, team_id: null, parent_key: null };
    const r = reviewDiff(fakeDb([]), bpWith({ SUM: liveRow('SUM', { fields: { roadmap: views('Now') } }) }, { SUM: [{ rev: 2, snapshot: snap }] }),
      proposal({ ops: [{ op: 'upsert', kind: 'summary', key: 'SUM', fields: { roadmap: views('Next') } }], revs: { SUM: 2 } }));
    expect(r.against).toBe('base');
    expect(r.charts!.views[0]).toMatchObject({ status: 'renamed', today_title: 'Then' });
  });
});

describe('the text counts', () => {
  it('text added to an empty field is not counted as reworded; text edited in place is', () => {
    const added = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-70', body: 'A new sentence.' }], [cur({ key: 'FR-TEAM-70', body: null })]);
    expect(added.counts.texts.reworded).toBe(0);
    const edited = run([{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-71', body: 'The reader checks citations.' }], [cur({ key: 'FR-TEAM-71', body: 'The reader checks references.' })]);
    expect(edited.counts.texts.reworded).toBe(1);
  });
});

describe('long rewrites stay fast (finding 1 of the review of the pushed main)', () => {
  const longText = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_x, i) => f(i)).join(' ');

  it('a 16,000-character body rewritten sentence by sentence is worked out in well under 200 ms, removed text then added text', () => {
    const a = longText(480, (i) => `Item ${i} keeps team ${i % 7} in good order.`);
    const b = longText(480, (i) => `Line ${i} covers group ${i % 5} from now.`);
    expect(a.length).toBeGreaterThan(16_000);
    const t0 = performance.now();
    const d = diffText(a, b);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(200);
    expect(d.changed).toBe(true);
    expect(words(side(d.segs, 'before'))).toBe(words(a));
    expect(words(side(d.segs, 'after'))).toBe(words(b));
    expect(d.segs.map((s) => s.t)).toEqual(['del', 'add']);
  });

  it('a small changed block is still paired sentence by sentence and edited word by word', () => {
    const a = longText(200, (i) => `Point ${i} stays as it is.`) + ' The reader checks every reference first. ' + longText(200, (i) => `Tail ${i} stays too.`);
    const b = longText(200, (i) => `Point ${i} stays as it is.`) + ' The reader checks every citation first. ' + longText(200, (i) => `Tail ${i} stays too.`);
    const d = diffText(a, b);
    expect(d.counts.reworded).toBe(1);
    expect(d.segs.filter((x) => x.t === 'del').map((x) => x.s.trim())).toEqual(['reference']);
  });

  it('one long paragraph with one word changed is shown word by word, and quickly', () => {
    const para = (w: string) => longText(1500, (i) => (i === 700 ? w : `word${i % 40}`));
    const t0 = performance.now();
    const d = diffText(para('alpha'), para('beta'));
    expect(performance.now() - t0).toBeLessThan(200);
    expect(d.segs.filter((x) => x.t !== 'same').map((x) => x.s.trim())).toEqual(['alpha', 'beta']);
  });

  it('a long text is worked out once: the same two sides give back the same diff', () => {
    const a = longText(100, (i) => `Kept sentence ${i} for the cache.`), b = a + ' One more sentence.';
    expect(diffText(a, b)).toBe(diffText(a, b));
  });
});

describe('a Roadmap wording change with no charts (finding 10)', () => {
  const today = [view('results', [chart({ title: 'Recall' })], 'Results')];
  const op: Op = { op: 'upsert', kind: 'summary', key: 'SUM', fields: { roadmap: { title: 'Roadmap', summary: 'Where we are.', objective: 'Ship the new reader.' } } };
  const summary = cur({ key: 'SUM', kind: 'summary', fields: { roadmap: { title: 'Roadmap', summary: 'Where we are.', objective: 'Ship the reader.', views: today } } });

  it('compares the charts with today\'s, so none shows as removed', () => {
    const d = run([op], [summary], { roadmapToday: today, roadmapProposed: () => null });
    expect(d.charts!.counts).toMatchObject({ removed: 0, new: 0, unchanged: 1 });
  });

  it('shows the wording change as text rows', () => {
    const d = run([op], [summary], { roadmapToday: today, roadmapProposed: () => null });
    const rows = d.ops[0]!.rows;
    expect(rows.map((r) => r.label)).toEqual(['Roadmap objective']);
    expect(rows[0]).toMatchObject({ kind: 'change', from: 'Ship the reader.', to: 'Ship the new reader.' });
    expect(rows[0]!.text?.changed).toBe(true);
  });
});

describe('what a person reads in a proposal review (findings 12 and 13)', () => {
  const liveRow = { id: 'bpi_1', kind: 'fr', key: 'FR-TEAM-40', title: 'Now', body: null, status: 'draft', team_id: null, parent_key: null, fields: {}, rev: 5 };
  const db = { prepare: (sql: string) => ({ all: () => (sql.includes('FROM tasks') ? [{ title: 'Another team\'s task' }] : []), get: () => undefined }) } as unknown as Parameters<typeof reviewDiff>[0];
  const bp = { project: () => ({ version: 9 }), item: (_p: string, key: string) => (key === 'FR-TEAM-40' ? liveRow : undefined), links: () => [],
    revisions: () => [{ rev: 2, snapshot: { title: 'Then', body: null, status: 'draft', fields: {}, team_id: null, parent_key: null } }] } as unknown as Parameters<typeof reviewDiff>[1];
  const proposal = (over: Partial<Proposal>): Proposal => ({
    id: 'prop_3', project_id: 'proj_1', team_id: 't', agent_id: 'a', ops: [{ op: 'upsert', kind: 'fr', key: 'FR-TEAM-40', title: 'Renamed' }], base_version: 9,
    reason: null, status: 'open', decided_by: null, decided_at: null, note: null, created_at: 0, revs: { 'FR-TEAM-40': 2 }, type: 'ops', replan_id: null,
    request_id: null, declined: null, applied_ops: null, ...over,
  } as Proposal);
  const member = (tasks: boolean, owns = false) => ({ member: { tasks, owns: () => owns } });
  const removal = proposal({ ops: [{ op: 'remove', key: 'FR-TEAM-40' }] });

  it('a removal lists the open tasks that name the item only for a reader who may see tasks', () => {
    expect(reviewDiff(db, bp, removal).ops[0]!.takes_with.map((t) => t.title)).toEqual(['Another team\'s task']);
    expect(reviewDiff(db, bp, removal, member(true)).ops[0]!.takes_with.map((t) => t.title)).toEqual(['Another team\'s task']);
    expect(reviewDiff(db, bp, removal, member(false)).ops[0]!.takes_with).toEqual([]);
  });

  it('a decided proposal shows a person no earlier values of an item they did not create', () => {
    const applied = proposal({ status: 'applied' });
    expect(reviewDiff(db, bp, applied).ops[0]!.rows[0]).toMatchObject({ from: 'Then', to: 'Renamed' });
    const r = reviewDiff(db, bp, applied, member(true));
    expect(r.ops[0]!.rows[0]).toMatchObject({ from: 'Now', to: 'Renamed' });
    expect(r.earlier_hidden).toBe(true);
  });

  it('a person still sees the earlier values of an item they created', () => {
    const r = reviewDiff(db, bp, proposal({ status: 'applied' }), member(true, true));
    expect(r.ops[0]!.rows[0]).toMatchObject({ from: 'Then', to: 'Renamed' });
    expect(r.earlier_hidden).toBeUndefined();
  });
});
