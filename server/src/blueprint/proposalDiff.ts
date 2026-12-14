/**
 * What a Blueprint proposal sends out, brings in or replaces (the review page, task_cv534zmx4vixhio2). The hub works the diff out
 * here, so the console only draws what comes back: sentence and word level text changes, chart pairs before and after, and every
 * other item kind field by field. The functions are pure: the caller passes the items the proposal compares with, the links and
 * the project version, so every case can be tested without a database.
 */
import type { Op } from './blueprint.js';

/** One piece of text in a track-changes view: unchanged, added or removed. */
export type Seg = { t: 'same' | 'add' | 'del'; s: string };
export interface TextDiff {
  changed: boolean;
  segs: Seg[];
  /** Sentences unchanged, reworded (edited or rewritten), added and removed. */
  counts: { same: number; reworded: number; added: number; removed: number };
}

/** A sentence is at least this similar (shared words, 0 to 1) to be shown as an edit of the old one rather than a rewrite. */
const SIMILAR = 0.6;
/** Largest table (cells) the LCS builds; bigger inputs keep their common ends and show the middle as replaced. */
const LCS_CELLS = 1_000_000;
/**
 * A changed block of more removed × added sentences than this is not paired sentence by sentence: the removed text is shown, then
 * the added text. Pairing compares every removed sentence with the added ones, so a long rewrite would cost seconds (finding 1 of
 * the review of the pushed main: a 16,000-character body took 12 s on the hub's one thread).
 */
const PAIR_BLOCK = 400;
/** Word comparisons (LCS cells) one text may spend on pairing and word-level edits; past it, the rest is shown as rewritten. */
const WORD_CELLS = 1_000_000;

type Edit = { t: 'eq'; a: number; b: number } | { t: 'del'; a: number } | { t: 'ins'; b: number };
/** What is left of a text's word-comparison budget (WORD_CELLS); the sentence-level alignment does not draw on it. */
type Budget = { left: number };

/**
 * Common prefix and suffix are kept, then the middle is aligned with a longest common subsequence. With a budget, the table is
 * built only if it fits in what is left (and that is spent); otherwise the middle is shown as replaced.
 */
function align(a: string[], b: string[], budget?: Budget): Edit[] {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let hiA = a.length, hiB = b.length;
  while (hiA > lo && hiB > lo && a[hiA - 1] === b[hiB - 1]) { hiA--; hiB--; }
  const out: Edit[] = [];
  for (let i = 0; i < lo; i++) out.push({ t: 'eq', a: i, b: i });
  const n = hiA - lo, m = hiB - lo;
  if (n * m <= LCS_CELLS && (!budget || n * m <= budget.left)) {
    if (budget) budget.left -= n * m;
    const w = m + 1, dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = a[lo + i] === b[lo + j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[lo + i] === b[lo + j]) { out.push({ t: 'eq', a: lo + i, b: lo + j }); i++; j++; }
      else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) out.push({ t: 'del', a: lo + i++ });
      else out.push({ t: 'ins', b: lo + j++ });
    }
    for (; i < n; i++) out.push({ t: 'del', a: lo + i });
    for (; j < m; j++) out.push({ t: 'ins', b: lo + j });
  } else {
    for (let i = 0; i < n; i++) out.push({ t: 'del', a: lo + i });
    for (let j = 0; j < m; j++) out.push({ t: 'ins', b: lo + j });
  }
  for (let k = 0; k < a.length - hiA; k++) out.push({ t: 'eq', a: hiA + k, b: hiB + k });
  return out;
}

/**
 * Splits text into sentences. A sentence ends at . ! or ? followed by a space, or at a line end, never inside `code`, so a
 * code span keeps its punctuation. The spaces after a full stop stay with the sentence before it. Joining the pieces gives the original text back.
 */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let cur = '', code = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    cur += c;
    if (c === '`') code = !code;
    else if (!code && (c === '\n' || ((c === '.' || c === '!' || c === '?') && /\s/.test(text.charAt(i + 1))))) {
      // The spaces after the full stop stay with the sentence before them.
      if (c !== '\n') while (i + 1 < text.length && /[ \t]/.test(text.charAt(i + 1))) cur += text.charAt(++i);
      out.push(cur); cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Words with their trailing spaces; a leading space stays in front of the first word (see `words`). */
const wordsOf = (s: string): string[] => s.match(/\S+\s*/g) ?? [];
const normalized = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The share of words two sentences (as normalized words) have in common, 0 to 1. */
function similarity(wa: string[], wb: string[], budget: Budget): number {
  if (!wa.length && !wb.length) return 1;
  if (!wa.length || !wb.length) return 0;
  const same = align(wa, wb, budget).filter((e) => e.t === 'eq').length;
  return (2 * same) / (wa.length + wb.length);
}

/** Word-level track changes for two similar sentences; null when the edits are too scattered to read (then it is a rewrite). */
function wordLevel(a: string, b: string, budget: Budget): Seg[] | null {
  const wa = wordsOf(a), wb = wordsOf(b);
  const ka = wa.map(normalized), kb = wb.map(normalized);
  const edits = align(ka, kb, budget);
  let runs = 0, prevChange = false;
  for (const e of edits) {
    const change = e.t !== 'eq';
    if (change && !prevChange) runs++;
    prevChange = change;
  }
  if (runs > Math.max(1, Math.floor(wa.length / 3))) return null;
  const segs: Seg[] = [];
  const push = (t: Seg['t'], s: string) => {
    if (!s) return;
    const last = segs[segs.length - 1];
    if (last && last.t === t) last.s += s; else segs.push({ t, s });
  };
  for (const e of edits) {
    if (e.t === 'eq') push('same', wb[e.b] ?? '');
    else if (e.t === 'del') push('del', wa[e.a] ?? '');
    else push('add', wb[e.b] ?? '');
  }
  return segs;
}

/**
 * Long texts already compared, by their two sides: the proposals list draws every proposal's diff on each read, so a text is
 * worked out once per proposal version, not once per read. Short texts are cheap and are not kept.
 */
const TEXT_CACHE = new Map<string, TextDiff>();
const TEXT_CACHE_MIN = 2_000, TEXT_CACHE_MAX = 64;

/** Text as track changes: a sentence unchanged, edited word by word, rewritten (struck whole, new one after) or added or removed. */
export function diffText(before: string | null | undefined, after: string | null | undefined): TextDiff {
  const a = before ?? '', b = after ?? '';
  if (a.length + b.length < TEXT_CACHE_MIN) return diffTextNow(a, b);
  const key = `${a.length}:${a}\u0000${b}`;
  const hit = TEXT_CACHE.get(key);
  if (hit) { TEXT_CACHE.delete(key); TEXT_CACHE.set(key, hit); return hit; }
  const d = diffTextNow(a, b);
  TEXT_CACHE.set(key, d);
  if (TEXT_CACHE.size > TEXT_CACHE_MAX) TEXT_CACHE.delete(TEXT_CACHE.keys().next().value!);
  return d;
}

function diffTextNow(a: string, b: string): TextDiff {
  const counts = { same: 0, reworded: 0, added: 0, removed: 0 };
  if (a === b) {
    const n = sentences(a).length;
    return { changed: false, segs: a ? [{ t: 'same', s: a }] : [], counts: { ...counts, same: n } };
  }
  const sa = sentences(a), sb = sentences(b);
  const segs: Seg[] = [];
  const push = (t: Seg['t'], s: string) => {
    if (!s) return;
    const last = segs[segs.length - 1];
    if (last && last.t === t) last.s += s; else segs.push({ t, s });
  };
  const edits = align(sa.map(normalized), sb.map(normalized));
  const budget: Budget = { left: WORD_CELLS };
  const wordKeys = new Map<string, string[]>();
  const keysOf = (s: string) => { let k = wordKeys.get(s); if (!k) { k = wordsOf(s).map(normalized); wordKeys.set(s, k); } return k; };
  let i = 0;
  while (i < edits.length) {
    const e = edits[i]!;
    if (e.t === 'eq') { push('same', sb[e.b] ?? ''); counts.same++; i++; continue; }
    const del: string[] = [], ins: string[] = [];
    while (i < edits.length && edits[i]!.t !== 'eq') {
      const x = edits[i]!;
      if (x.t === 'del') del.push(sa[x.a] ?? ''); else ins.push(sb[x.b] ?? '');
      i++;
    }
    if (del.length * ins.length > PAIR_BLOCK) { // too big to pair: the removed text, then the added text
      for (const d of del) { push('del', d); counts.removed++; }
      for (const s of ins) { push('add', s); counts.added++; }
      continue;
    }
    let j = 0;
    for (const d of del) {
      let best = -1;
      for (let k = j; k < ins.length; k++) if (similarity(keysOf(d), keysOf(ins[k] ?? ''), budget) >= SIMILAR) { best = k; break; }
      if (best < 0) { push('del', d); counts.removed++; continue; }
      for (; j < best; j++) { push('add', ins[j] ?? ''); counts.added++; }
      const words = wordLevel(d, ins[best] ?? '', budget);
      if (words) for (const s of words) push(s.t, s.s);
      else { push('del', d); push('add', ins[best] ?? ''); }
      counts.reworded++;
      j = best + 1;
    }
    for (; j < ins.length; j++) { push('add', ins[j] ?? ''); counts.added++; }
  }
  return { changed: segs.some((s) => s.t !== 'same'), segs, counts };
}

/* ── charts (the Roadmap's results views, held in the summary's roadmap copy) ── */

export interface RoadmapChart { title: string; type: string; unit: string; x_label?: string; labels: string[]; x_values?: number[]; series: { label: string; values: (number | null)[] }[]; sources: string[] }
export interface RoadmapView { id: string; title: string; summary?: string | null; charts: RoadmapChart[] }
export type ChartStatus = 'new' | 'removed' | 'redrawn' | 'renamed' | 'unchanged';
export interface ChartPair {
  view: string; status: ChartStatus; paired_by: 'title' | 'position' | null; moved: boolean;
  today: RoadmapChart | null; proposed: RoadmapChart | null; differs: string[];
}
export interface ViewPair { id: string; title: string; status: 'new' | 'removed' | 'renamed' | 'same'; today_title: string | null }
/** A chart that only changed title (or position): listed in one compact old → new list, not drawn. */
export interface ChartRename { view: string; from: string; to: string; moved: boolean }
export interface ChartDiff {
  views: ViewPair[];
  /** Charts drawn as cards: redrawn, new, removed and unchanged ones. Renames are in `renames` instead. */
  charts: ChartPair[];
  renames: ChartRename[];
  counts: { redrawn: number; new: number; removed: number; renamed: number; unchanged: number };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** What differs between a chart today and the proposed one, as sentences. Labels and series match by name, not position. */
function chartDiffs(t: RoadmapChart, p: RoadmapChart): string[] {
  const d: string[] = [];
  if (t.type !== p.type) d.push(`type ${t.type} → ${p.type}`);
  if (t.unit !== p.unit) d.push(`unit ${t.unit} → ${p.unit}`);
  if ((t.x_label ?? '') !== (p.x_label ?? '')) d.push('x axis label changed');
  const addedLabels = p.labels.filter((l) => !t.labels.includes(l)), removedLabels = t.labels.filter((l) => !p.labels.includes(l));
  if (addedLabels.length) d.push(`${plural(addedLabels.length, 'label')} added: ${addedLabels.join(', ')}`);
  if (removedLabels.length) d.push(`${plural(removedLabels.length, 'label')} removed: ${removedLabels.join(', ')}`);
  if (!addedLabels.length && !removedLabels.length && !sameList(t.labels, p.labels)) d.push('labels reordered');
  if (JSON.stringify(t.x_values ?? null) !== JSON.stringify(p.x_values ?? null)) d.push('x values changed');
  const ts = new Map(t.series.map((s) => [s.label, s])), ps = new Map(p.series.map((s) => [s.label, s]));
  const addedSeries = [...ps.keys()].filter((k) => !ts.has(k)), removedSeries = [...ts.keys()].filter((k) => !ps.has(k));
  if (addedSeries.length) d.push(`${plural(addedSeries.length, 'series', 'series')} added: ${addedSeries.join(', ')}`);
  if (removedSeries.length) d.push(`${plural(removedSeries.length, 'series', 'series')} removed: ${removedSeries.join(', ')}`);
  for (const [label, ps1] of ps) {
    const ts1 = ts.get(label);
    if (!ts1) continue;
    const before = new Map(t.labels.map((l, i) => [l, ts1.values[i] ?? null]));
    const after = new Map(p.labels.map((l, i) => [l, ps1.values[i] ?? null]));
    const names = new Set([...before.keys(), ...after.keys()]);
    let changed = 0, nulls = 0;
    for (const l of names) {
      const x = before.get(l) ?? null, y = after.get(l) ?? null;
      if (x === y) continue;
      changed++;
      if (x === null || y === null) nulls++;
    }
    if (changed) d.push(`${label}: ${plural(changed, 'value')} changed${nulls ? ` (${plural(nulls, 'missing value')})` : ''}`);
  }
  if (!sameList(t.sources, p.sources)) d.push('sources changed');
  return d;
}

/** The charts of one view, paired: by title first, then by position in the view. */
function pairCharts(view: string, today: RoadmapChart[], proposed: RoadmapChart[]): ChartPair[] {
  const usedT = new Set<number>(), pairFor = new Map<number, { ti: number; by: 'title' | 'position' }>();
  proposed.forEach((p, pi) => {
    const ti = today.findIndex((t, k) => !usedT.has(k) && t.title === p.title);
    if (ti >= 0) { usedT.add(ti); pairFor.set(pi, { ti, by: 'title' }); }
  });
  // Position: the charts no title matched, in order, pair with the leftover charts of today in order (a moved or renamed chart).
  const leftT = today.map((_t, k) => k).filter((k) => !usedT.has(k));
  proposed.map((_p, pi) => pi).filter((pi) => !pairFor.has(pi)).forEach((pi, n) => {
    const ti = leftT[n];
    if (ti === undefined) return;
    usedT.add(ti); pairFor.set(pi, { ti, by: 'position' });
  });
  const out: ChartPair[] = [];
  proposed.forEach((p, pi) => {
    const pair = pairFor.get(pi);
    if (!pair) { out.push({ view, status: 'new', paired_by: null, moved: false, today: null, proposed: p, differs: [] }); return; }
    const t = today[pair.ti]!;
    const data = chartDiffs(t, p);
    const titleChanged = t.title !== p.title, moved = pair.ti !== pi;
    const differs = [...(titleChanged ? [`title "${t.title}" → "${p.title}"`] : []), ...(moved ? [`moved from position ${pair.ti + 1} to ${pi + 1}`] : []), ...data];
    const status: ChartStatus = data.length ? 'redrawn' : differs.length ? 'renamed' : 'unchanged';
    out.push({ view, status, paired_by: pair.by, moved, today: t, proposed: p, differs });
  });
  today.forEach((t, ti) => {
    if (usedT.has(ti)) return;
    out.push({ view, status: 'removed', paired_by: null, moved: false, today: t, proposed: null, differs: [] });
  });
  return out;
}

/** The Roadmap's views today and proposed: views pair by id, then by title; charts as in `pairCharts`. */
export function diffRoadmapViews(today: RoadmapView[] | null | undefined, proposed: RoadmapView[] | null | undefined): ChartDiff {
  const T = today ?? [], P = proposed ?? [];
  const usedT = new Set<number>();
  const views: ViewPair[] = [], charts: ChartPair[] = [];
  for (const p of P) {
    let ti = T.findIndex((t, k) => !usedT.has(k) && t.id === p.id);
    if (ti < 0) ti = T.findIndex((t, k) => !usedT.has(k) && t.title === p.title);
    if (ti < 0) {
      views.push({ id: p.id, title: p.title, status: 'new', today_title: null });
      charts.push(...pairCharts(p.id, [], p.charts));
      continue;
    }
    usedT.add(ti);
    const t = T[ti]!;
    views.push({ id: p.id, title: p.title, status: t.title !== p.title ? 'renamed' : 'same', today_title: t.title !== p.title ? t.title : null });
    charts.push(...pairCharts(p.id, t.charts, p.charts));
  }
  T.forEach((t, k) => {
    if (usedT.has(k)) return;
    views.push({ id: t.id, title: t.title, status: 'removed', today_title: t.title });
    charts.push(...t.charts.map((c): ChartPair => ({ view: t.id, status: 'removed', paired_by: null, moved: false, today: c, proposed: null, differs: [] })));
  });
  const renames: ChartRename[] = [], cards: ChartPair[] = [];
  for (const c of charts) {
    if (c.status === 'renamed') renames.push({ view: c.view, from: c.today?.title ?? '', to: c.proposed?.title ?? '', moved: c.moved });
    else cards.push(c);
  }
  const counts = { redrawn: 0, new: 0, removed: 0, renamed: renames.length, unchanged: 0 };
  for (const c of cards) counts[c.status as 'redrawn' | 'new' | 'removed' | 'unchanged']++;
  return { views, charts: cards, renames, counts };
}

/* ── items (every other kind, field by field) ── */

/** An item as the hub keeps it (or as a revision snapshot holds it). */
export interface CurItem { kind: string; key: string; title: string; body: string | null; status: string | null; team_id: string | null; parent_key: string | null; fields: Record<string, unknown>; rev?: number }
export interface LinkRef { from: string; to: string; rel: string }
export interface FieldRow {
  field: string; label: string; kind: 'same' | 'change' | 'add' | 'remove';
  from: string | null; to: string | null; text?: TextDiff; days?: number;
}
/** Something that goes with a removed item: an item under it or linked to it (key), or an open task that names it (key null). */
export interface Takes { key: string | null; title: string; kind: string; why: string }
export type OpStatus = 'new' | 'removed' | 'changed' | 'unchanged' | 'moved' | 'linked' | 'unlinked';
export interface Dependency { from: string; to: string; rel: string }
export interface OpDiff {
  index: number; op: Op['op']; key: string; kind: string | null; title: string; status: OpStatus;
  reason: string | null; rows: FieldRow[]; takes_with: Takes[];
  /** The team (track) the item belongs to; null for the whole project. Re-plans are grouped by it. */
  track: string | null;
  /** For a link or an unlink: the dependency itself, so a retarget or a change of kind can be shown as before → after. */
  dep?: Dependency;
}
export interface Track { id: string | null; name: string; ops: number }

const LABELS: Record<string, string> = { title: 'Title', status: 'Status', team_id: 'Owner', parent_key: 'Sits in', body: 'Text' };
const label = (f: string) => LABELS[f] ?? (f.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const isDate = (f: string) => /(_at|date|due)$/.test(f) || f === 'target_at';
const DAY = 86_400_000;

/** A value as the review shows it: lists joined, objects as text, yes and no for booleans. */
export function shown(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' · ') : null;
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return String(v);
}

/** One field: unchanged, changed (from → to, or track changes for long text), added or removed. */
function fieldRow(field: string, before: unknown, after: unknown, opts: { text?: boolean } = {}): FieldRow | null {
  const from = shown(before), to = shown(after);
  if (from === to) return null;
  const longText = opts.text || (from !== null && to !== null && (from.length > 80 || from.includes('\n') || to.length > 80 || to.includes('\n')));
  const row: FieldRow = { field, label: label(field), kind: from === null ? 'add' : to === null ? 'remove' : 'change', from, to };
  if (longText) row.text = diffText(from ?? '', to ?? '');
  if (isDate(field) && typeof before === 'number' && typeof after === 'number') row.days = Math.round((after - before) / DAY);
  return row;
}

/** Every row of an upsert against the item it compares with (null: the item is new). */
function upsertRows(cur: CurItem | undefined, op: Extract<Op, { op: 'upsert' }>): FieldRow[] {
  const rows: FieldRow[] = [];
  const push = (r: FieldRow | null) => { if (r) rows.push(r); };
  push(fieldRow('title', cur?.title ?? null, op.title ?? cur?.title ?? null));
  if (op.status !== undefined) push(fieldRow('status', cur?.status ?? null, op.status));
  if (op.body !== undefined) push(fieldRow('body', cur?.body ?? null, op.body, { text: true }));
  if (op.team_id !== undefined) push(fieldRow('team_id', cur?.team_id ?? null, op.team_id));
  if (op.parent_key !== undefined) push(fieldRow('parent_key', cur?.parent_key ?? null, op.parent_key));
  for (const [f, v] of Object.entries(op.fields ?? {})) {
    if (op.kind === 'summary' && f === 'roadmap') { rows.push(...roadmapWordingRows(cur?.fields?.[f], v)); continue; } // charts: their own section
    push(fieldRow(f, cur?.fields?.[f] ?? null, v));
  }
  return rows;
}

/** The wording of the summary's Roadmap copy (its title, summary and objective), one text row per part; the views are the charts section. */
function roadmapWordingRows(before: unknown, after: unknown): FieldRow[] {
  const obj = (x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {});
  const b = obj(before), a = obj(after);
  const rows: FieldRow[] = [];
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (k === 'views') continue;
    const r = fieldRow(`roadmap.${k}`, b[k] ?? null, a[k] ?? null, { text: typeof (a[k] ?? b[k]) === 'string' });
    if (r) rows.push({ ...r, label: `Roadmap ${label(k).toLowerCase()}` });
  }
  return rows;
}

/** Shown as a removed item: its text struck through and what links to it, so the reviewer sees what goes with it. */
function removedRows(cur: CurItem): FieldRow[] {
  const rows: FieldRow[] = [{ field: 'title', label: 'Title', kind: 'remove', from: cur.title, to: null }];
  if (cur.body) rows.push({ field: 'body', label: 'Text', kind: 'remove', from: cur.body, to: null, text: diffText(cur.body, '') });
  return rows;
}

export interface ProposalDiffInput {
  ops: Op[];
  /** Compared with: the items now (open proposals) or the ones the proposal was built on (decided ones). */
  item: (key: string) => CurItem | undefined;
  /** The item's links (both directions), for "what it takes with it". */
  links: LinkRef[];
  /** Items whose parent is the key (acceptance criteria under a requirement, for example). */
  children?: (key: string) => CurItem[];
  /** Open tasks that name the key in their Blueprint refs. */
  tasks?: (key: string) => { title: string }[];
  /** Titles of linked items, for the takes-with list. */
  titleOf?: (key: string) => { title: string; kind: string } | undefined;
  /** The name of a team (a track), for the grouping of re-plans. */
  teamName?: (id: string) => string | undefined;
  /** The Roadmap views the summary holds now (today) and the summary's proposed views, when the op carries them. */
  roadmapToday?: RoadmapView[] | null;
  roadmapProposed?: (op: Extract<Op, { op: 'upsert' }>) => RoadmapView[] | null | undefined;
}

export interface ProposalDiff {
  ops: OpDiff[];
  total_ops: number;
  /** The teams the ops belong to, in order of first appearance (a re-plan's items are grouped by these). */
  tracks: Track[];
  charts: ChartDiff | null;
  counts: { charts: ChartDiff['counts'] | null; texts: { reworded: number }; items: { new: number; removed: number; changed: number; moved: number; unchanged: number; linked: number } };
}

/** At most this many ops are sent in full; the counts always cover all of them. */
export const DIFF_OPS_LIMIT = 200;

const depText = (d: Dependency) => `${d.from} ${d.rel} ${d.to}`;

/**
 * A dependency changed, not removed and added: an unlink and a link from the same item that either keep the relation and
 * retarget it, or keep the target and change the relation. They are shown as one change, before → after, in the unlink's place.
 */
function pairDependencies(ops: OpDiff[], counts: ProposalDiff['counts']['items']): OpDiff[] {
  const partner = new Map<number, OpDiff>(); // unlink index → the link that replaces it
  const taken = new Set<number>();
  for (const o of ops) {
    if (o.op !== 'unlink' || !o.dep) continue;
    const before = o.dep;
    const after = ops.find((x) => x.op === 'link' && !taken.has(x.index) && x.dep && x.dep.from === before.from
      && ((x.dep.rel === before.rel && x.dep.to !== before.to) || (x.dep.to === before.to && x.dep.rel !== before.rel)));
    if (after) { taken.add(after.index); partner.set(o.index, after); }
  }
  const out: OpDiff[] = [];
  for (const o of ops) {
    if (o.op === 'link' && taken.has(o.index)) continue; // shown with its unlink
    const after = partner.get(o.index);
    if (o.op === 'unlink' && after?.dep && o.dep) {
      counts.linked--; counts.changed++;
      out.push({ index: o.index, op: 'link', key: o.dep.from, kind: null, title: o.dep.from, status: 'changed', reason: after.reason ?? o.reason, track: o.track,
        rows: [{ field: 'dependency', label: 'Dependency', kind: 'change', from: depText(o.dep), to: depText(after.dep) }], takes_with: [], dep: after.dep });
      continue;
    }
    out.push(o);
  }
  return out;
}

/** The full review diff of a proposal's ops, ops in order. */
export function proposalDiff(input: ProposalDiffInput): ProposalDiff {
  const counts = { texts: { reworded: 0 }, items: { new: 0, removed: 0, changed: 0, moved: 0, unchanged: 0, linked: 0 } };
  let charts: ChartDiff | null = null;
  const all: OpDiff[] = [];
  for (let index = 0; index < input.ops.length; index++) {
    const op = input.ops[index]!;
    let od: OpDiff;
    if (op.op === 'link' || op.op === 'unlink') {
      const dep: Dependency = { from: op.from, to: op.to, rel: op.rel };
      const linkTitle = depText(dep);
      od = { index, op: op.op, key: op.from, kind: null, title: linkTitle, status: op.op === 'link' ? 'linked' : 'unlinked', reason: op.reason ?? null,
        rows: [{ field: 'link', label: 'Link', kind: op.op === 'link' ? 'add' : 'remove', from: op.op === 'link' ? null : linkTitle, to: op.op === 'link' ? linkTitle : null }],
        takes_with: [], track: input.item(op.from)?.team_id ?? null, dep };
      if (op.op === 'link') counts.items.linked++;
    } else if (op.op === 'move') {
      const cur = input.item(op.key);
      od = { index, op: 'move', key: op.key, kind: cur?.kind ?? null, title: cur?.title ?? op.key, status: 'moved', reason: op.reason ?? null,
        rows: [fieldRow('parent_key', cur?.parent_key ?? null, op.parent_key ?? null) ?? { field: 'parent_key', label: 'Sits in', kind: 'change', from: cur?.parent_key ?? null, to: op.parent_key ?? null }],
        takes_with: [], track: cur?.team_id ?? null };
      counts.items.moved++;
    } else if (op.op === 'remove') {
      const cur = input.item(op.key);
      const takes: Takes[] = [];
      for (const c of input.children?.(op.key) ?? []) takes.push({ key: c.key, title: c.title, kind: c.kind, why: 'sits under it' });
      for (const l of input.links) {
        if (l.from !== op.key && l.to !== op.key) continue;
        const other = l.from === op.key ? l.to : l.from;
        const t = input.titleOf?.(other);
        takes.push({ key: other, title: t?.title ?? other, kind: t?.kind ?? '', why: l.rel });
      }
      for (const t of input.tasks?.(op.key) ?? []) takes.push({ key: null, title: t.title, kind: 'task', why: 'open task names it' });
      od = { index, op: 'remove', key: op.key, kind: cur?.kind ?? null, title: cur?.title ?? op.key, status: 'removed', reason: op.reason ?? null,
        rows: cur ? removedRows(cur) : [], takes_with: takes, track: cur?.team_id ?? null };
      counts.items.removed++;
    } else {
      const u = op as Extract<Op, { op: 'upsert' }>;
      const cur = input.item(u.key);
      const rows = upsertRows(cur, u);
      if (u.kind === 'summary' && u.fields && 'roadmap' in u.fields && input.roadmapProposed) {
        // Wording only, with no views: the hub keeps today's charts when it applies it, so they are compared with themselves,
        // never shown as removed; the wording change is in the rows.
        charts = diffRoadmapViews(input.roadmapToday, input.roadmapProposed(u) ?? input.roadmapToday);
      }
      const status: OpStatus = !cur ? 'new' : rows.length ? 'changed' : 'unchanged';
      od = { index, op: 'upsert', key: u.key, kind: u.kind, title: u.title ?? cur?.title ?? u.key, status, reason: op.reason ?? null, rows, takes_with: [],
        track: (u.team_id !== undefined ? u.team_id : cur?.team_id) ?? null };
      if (status === 'new') counts.items.new++;
      else if (status === 'changed') counts.items.changed++;
      else counts.items.unchanged++;
      // Only text edited in place counts as reworded; text added to an empty field or a whole item is not.
      for (const r of rows) if (r.text?.changed && r.kind === 'change') counts.texts.reworded++;
    }
    all.push(od);
  }
  const ops = pairDependencies(all, counts.items);
  // Teams in order of first appearance, counted over every op (the list shown is cut, the counts are not).
  const trackOrder: Track[] = [];
  for (const o of ops) {
    let t = trackOrder.find((x) => x.id === o.track);
    if (!t) { t = { id: o.track, name: o.track === null ? 'Whole project' : input.teamName?.(o.track) ?? o.track, ops: 0 }; trackOrder.push(t); }
    t.ops++;
  }
  return {
    ops: ops.slice(0, DIFF_OPS_LIMIT), total_ops: ops.length, tracks: trackOrder,
    charts: charts ?? null,
    counts: { charts: charts?.counts ?? null, texts: counts.texts, items: counts.items },
  };
}
