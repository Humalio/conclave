/**
 * What we know (docs/blueprint.md §9, ADR-027), a research project's first page: the address state and the older m: and h:
 * links, the two sorts (Latest result first, Oldest open first), groups by paper with "Not in a paper" and counts that
 * follow the filter, Needs evidence as the default chip, the row's one date and the empty states. Static, like
 * console-paper.test.ts: it reads public/app.js and runs the screen's own functions; anything else they call is a stub.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
/* One top-level declaration of app.js, up to the next one. */
const decl = (head: string) => {
  const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1);
  const rest = js.slice(i + head.length), m = /\n(?=const |function |async function |let |\/\*|\/\/|VIEWS\.|document\.)/.exec(rest);
  return js.slice(i, i + head.length + (m ? m.index : rest.length));
};
const code = ['const esc = ', 'const plural = ', 'const BP_ST = ', 'const bpLabel = ', 'const bpK = ', 'const bpItemArg = ',
  'const WN_ST = ', 'const WN_NEED = ', 'const WN_G = ', 'const WN_S = ', 'const wnState = ', 'const wnStr = ', 'const wnStatuses = ', 'const wnMatch = ',
  'const wnKey = ', 'const wnSort = ', 'const wnWhen = ', 'const wnClaims = ', 'const wnCount = ', 'function wnGroups(', 'function wnCard(', 'function wnChips(', 'function wnList('].map(decl).join('\n');

const STUBS: Record<string, unknown> = {
  mdPlain, planDate: () => '15 Jan', ic: () => '',
  pill: (t: string) => `<pill>${t}</pill>`, tmPaperState: (p: { status: string }) => ({ text: p.status, tone: '' }),
  bpRow: (_pid: string, h: { key: string }, meta: string) => `<row ${h.key}>${meta}</row>`,
  none: (_i: string, t: string) => `<none>${t}</none>`, noneQ: (_i: string, t: string) => `<none>${t}</none>`, emptyAct: (l: string) => `<act>${l}</act>`,
};
const scope = new Proxy({} as Record<string | symbol, unknown>, {
  has: (_t, k) => typeof k === 'string',
  get: (_t, k) => (typeof k !== 'string' ? undefined : k in STUBS ? STUBS[k] : k in globalThis ? (globalThis as Record<string, unknown>)[k] : () => ''),
});
type F = { q: string; st: string; g: string; s: string; m: string };
type H = { key: string; status: string; paper_keys?: string[]; status_at?: number | null; result_at?: number | null; milestones?: string[]; line?: string; line_title?: string; title?: string; claims?: { key: string; paper: string }[] };
type G = { k: string; total: number; rows: H[]; title: string };
// eslint-disable-next-line no-new-func
const W = new Function('scope', `with (scope) { ${code}\n return { BP_ST, wnState, wnStr, wnSort, wnWhen, wnClaims, wnGroups, wnCard, wnChips, wnList }; }`)(scope) as {
  BP_ST: Record<string, string[]>; wnState: (s: string) => F; wnStr: (f: F) => string; wnSort: (L: H[], s: string) => H[]; wnWhen: (h: H) => string; wnClaims: (h: H) => string;
  wnGroups: (r: unknown, f: F) => G[]; wnCard: (pid: string, g: G) => string; wnChips: (r: unknown, f: F) => string; wnList: (pid: string, r: unknown, f: F) => string;
};

const hyp: H[] = [
  { key: 'H-1', status: 'untested', paper_keys: ['PAP-1'], status_at: 100, result_at: null, milestones: ['M1'] },
  { key: 'H-2', status: 'testing', paper_keys: ['PAP-1'], status_at: 50, result_at: null, claims: [{ key: 'PAP-1/C1', paper: 'PAP-1' }] },
  { key: 'H-3', status: 'confirmed', paper_keys: ['PAP-2'], status_at: 300, result_at: 300 },
  { key: 'H-4', status: 'inconclusive', paper_keys: [], status_at: 200, result_at: 200 },
  { key: 'H-5', status: 'dropped', paper_keys: [], status_at: 20, result_at: null },
  { key: 'H-10', status: 'refuted', paper_keys: [], status_at: 400, result_at: 400 },
];
const papers = [{ key: 'PAP-1', title: 'A field model', status: 'planned', supported: 1, total: 3 }, { key: 'PAP-2', title: 'Symmetry, measured', status: 'published', supported: 2, total: 2 }];
const r = { papers, hypotheses: hyp };
const keys = (L: H[]) => L.map((h) => h.key);

describe('names', () => {
  it('declares every top-level name of app.js once, so no screen replaces another one\'s function (wn here, wk for Work on this machine)', () => {
    const names = [...js.matchAll(/^(?:async )?function ([A-Za-z0-9_$]+)\(|^(?:const|let) ([A-Za-z0-9_$]+) =/gm)].map((x) => x[1] || x[2]);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});

describe('the address (state slot)', () => {
  it('opens on Needs evidence, grouped by paper, latest result first, and writes nothing for the defaults', () => {
    const f = W.wnState('');
    expect(f).toEqual({ q: '', st: 'needs', g: 'paper', s: 'latest', m: '' });
    expect(W.wnStr(f)).toBe('');
  });
  it('keeps each choice, drops unknown statuses, and reads back what it wrote', () => {
    expect(W.wnState('st=confirmed,bogus&g=line&s=old')).toMatchObject({ st: 'confirmed', g: 'line', s: 'old' });
    expect(W.wnState('g=nope&s=nope')).toMatchObject({ g: 'paper', s: 'latest' });
    expect(W.wnStr(W.wnState('q=coil&st=all&s=id&m=M2'))).toBe('q=coil&st=all&s=id&m=M2');
    expect(W.wnStr(W.wnState('st=confirmed,refuted'))).toBe('st=confirmed,refuted');
  });
  it('the console accepts the state in a link, so a reload keeps the view', () => {
    const line = /^ {2}blueprint: \(a\) => (\/.*\/)\.test\(a\),/m.exec(js);
    expect(line).not.toBeNull();
    // eslint-disable-next-line no-new-func
    const ok = new Function(`return ${line![1]};`)() as RegExp;
    for (const st of ['', 'needs', 'm:M1', 'h:H-L1-02', W.wnStr(W.wnState('q=coil drift&st=confirmed,refuted&g=line&s=old&m=M2'))]) expect(ok.test(`prj_1|res|tm_a|${st}`), st).toBe(true);
    expect(ok.test('prj_1|res|tm_a|<script>')).toBe(false);
  });
  it('still opens an older link: h:<key> searches that hypothesis under All, m:<key> filters by that milestone', () => {
    expect(W.wnState('h:H-L1-02')).toEqual({ q: 'H-L1-02', st: 'all', g: 'paper', s: 'latest', m: '' });
    expect(W.wnState('m:M1')).toEqual({ q: '', st: 'needs', g: 'paper', s: 'latest', m: 'M1' });
  });
});

describe('sorting', () => {
  it('Oldest open first: what needs evidence first, longest in its status at the top, then the rest by ID', () => {
    expect(keys(W.wnSort(hyp, 'old'))).toEqual(['H-2', 'H-1', 'H-4', 'H-3', 'H-5', 'H-10']);
  });
  it('Latest result first: by last result, a run by when it started, never tested last', () => {
    expect(keys(W.wnSort(hyp, 'latest'))).toEqual(['H-10', 'H-3', 'H-4', 'H-2', 'H-1', 'H-5']);
  });
  it('By ID counts the number', () => {
    expect(keys(W.wnSort(hyp, 'id'))).toEqual(['H-1', 'H-2', 'H-3', 'H-4', 'H-5', 'H-10']);
  });
});

describe('groups and counts', () => {
  it('groups by paper, then Not in a paper; a group with nothing in the filter is hidden; counts follow the filter', () => {
    const G = W.wnGroups(r, W.wnState(''));
    expect(G.map((g) => [g.title, keys(g.rows), g.total])).toEqual([['A field model', ['H-2', 'H-1'], 2], ['Not in a paper', ['H-4'], 3]]);
    const card = W.wnCard('prj', G[1]!);
    expect(card).toContain('1 of 3 hypotheses');
    const paper = W.wnCard('prj', G[0]!);
    expect(paper).toContain('2 hypotheses · 1 of 3 claims supported');
    expect(paper).toContain('data-bp="prj|PAP-1"');
  });
  it('All shows every paper; a milestone keeps only what it delivers', () => {
    expect(W.wnGroups(r, W.wnState('st=all')).map((g) => g.title)).toEqual(['A field model', 'Symmetry, measured', 'Not in a paper']);
    expect(W.wnGroups(r, W.wnState('st=all&m=M1')).flatMap((g) => keys(g.rows))).toEqual(['H-1']);
  });
  it('groups by line or not at all', () => {
    const L = hyp.map((h, i) => ({ ...h, line: i < 3 ? 'L1' : 'L2', line_title: i < 3 ? 'Field shape' : 'Coils' }));
    expect(W.wnGroups({ papers, hypotheses: L }, W.wnState('st=all&g=line')).map((g) => [g.title, g.rows.length])).toEqual([['Field shape', 3], ['Coils', 3]]);
    expect(W.wnGroups(r, W.wnState('g=none')).map((g) => g.rows.length)).toEqual([3]);
  });
});

describe('chips, rows and empty states', () => {
  it('Needs evidence is the default chip and counts Not tested, Testing and Inconclusive', () => {
    const c = W.wnChips(r, W.wnState(''));
    expect(c).toContain('data-wn-st="needs" aria-pressed="true">Needs evidence <span class="bp-stn">3</span>');
    expect(c).toContain('data-wn-st="all" aria-pressed="false">All <span class="bp-stn">6</span>');
    expect(c).toContain('>Not tested <span class="bp-stn">1</span>');
  });
  it('says "Not tested" everywhere, never "Untested"', () => {
    expect(W.BP_ST['untested']![0]).toBe('Not tested');
    expect(js).not.toMatch(/['">]Untested\b/);
  });
  it('gives each row one date: Last result, Run started, Dropped or Not tested yet', () => {
    expect(W.wnWhen(hyp[2]!)).toBe('Last result 15 Jan');
    expect(W.wnWhen(hyp[1]!)).toBe('Run started 15 Jan');
    expect(W.wnWhen(hyp[4]!)).toBe('Dropped 15 Jan');
    expect(W.wnWhen(hyp[0]!)).toBe('Not tested yet');
    expect(W.wnClaims(hyp[1]!)).toBe('carries PAP-1/C1');
    expect(W.wnClaims(hyp[0]!)).toBe('no claim yet');
  });
  it('says why the list is empty', () => {
    expect(W.wnList('prj', { papers, hypotheses: [] }, W.wnState(''))).toContain('No hypotheses yet');
    expect(W.wnList('prj', { papers, hypotheses: [hyp[2]] }, W.wnState(''))).toContain('Nothing needs evidence');
    expect(W.wnList('prj', r, W.wnState('q=nothing-like-this'))).toContain('No hypothesis matches');
    expect(W.wnList('prj', { papers, hypotheses: [hyp[2]] }, W.wnState('st=refuted'))).toContain('No hypothesis in this view');
  });
});
