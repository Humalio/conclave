/**
 * Knowledge → Inconsistencies, one case (kgFlagSheet): the words only one of two quotes has are marked, through the Markdown render
 * and with escaping kept; the hint shows only when they are few; exactly one orange action (Send for triage while the case can be
 * routed, Mark fixed otherwise, none once closed); Dismiss is "Not a contradiction" or "Not an issue".
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { esc, mdInline } from '../public/md.js';

const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const cut = (from: string, to: string) => { const a = src.indexOf(from), b = src.indexOf(to, a); expect(a).toBeGreaterThan(-1); expect(b).toBeGreaterThan(a); return src.slice(a, b); };

type Sheet = { title: string; html: string; headerActions: string };
let sheet: Sheet | null = null;
let reply: { evidence: unknown; routing: unknown } = { evidence: { claims: [] }, routing: null };
const stubs: Record<string, unknown> = {
  esc, mdInline, mdCtx: (from = '') => ({ from }), vlHref: (p: string, a = '') => `#vault/${p}${a ? '#' + a : ''}`,
  ic: (n: string) => `<svg class="i"><use href="#i-${n}"/></svg>`, cap: (s: string) => s.charAt(0).toUpperCase() + s.slice(1),
  dt: () => '5 Dec, 03:02', agLabel: (id: string) => `Agent ${id}`, tkStatus: (s: string) => s,
  kv: (k: string, v: string) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`, vaultFileLink: (p: string) => `<a>${esc(p)}</a>`,
  pill: (k: string, tone: string) => `<span class="pill ${tone}">${esc(k)}</span>`,
  api: async (path: string) => (path.endsWith('/evidence') ? reply.evidence : reply.routing),
  openSheet: (o: Sheet) => { sheet = o; return {}; }, $: (sel: string) => (sel === '#kgRoute' || sel === '#kgOpen' ? null : {}),
  run: () => {}, post: async () => ({}), closeSheet: () => {}, toast: () => {}, kgReopen: () => {}, arm: () => {},
};
const body = `${cut('/* The words two claim quotes do not share', 'function kgClaimEvidence(')}
${cut('const kgReviewTasks =', 'async function kgFlags(')}
${cut('const KG_FLAG_KIND =', '/* Knowledge → Merges')}
return { kgQuoteDiff, kgQuote, kgFlagSheet };`;
const K = new Function(...Object.keys(stubs), body)(...Object.values(stubs)) as {
  kgQuoteDiff: (a: string, b: string) => { a: string; b: string; share: number } | null;
  kgQuote: (q: string, from?: string, marked?: boolean) => string;
  kgFlagSheet: (group: object[], anchor: object) => Promise<void>;
};

const A = 'VLM sends this data to **IoT**, which converts it into the real PLC signal (column PLC Signal).';
const B = 'This data is what VLM sends to **IoT**, which converts it into the real PLC signal';
const marks = (html: string) => [...html.matchAll(/<mark class="kg-diff">(.*?)<\/mark>/g)].map((m) => m[1]);

describe('the words two claim quotes do not share', () => {
  it('are marked after the Markdown render, which still renders and escapes', () => {
    const d = K.kgQuoteDiff(A + ' <script>alert(1)</script>', B)!;
    const a = K.kgQuote(d.a, '', true), b = K.kgQuote(d.b, '', true);
    expect(a).toContain('<strong>IoT</strong>');
    expect(b).toContain('<strong>IoT</strong>');
    expect(marks(a).find((m) => m.startsWith('column PLC Signal'))).toMatch(/^column PLC Signal\). &lt;script&gt;alert\(1\)&lt;\/script$/); // a run of differing words is one mark, punctuation between them included
    expect(a).not.toContain('<script>');
    expect(a.replace(/<\/?mark[^>]*>/g, '')).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(a).not.toContain('**');
    expect(a.match(/<mark /g)?.length).toBe(a.match(/<\/mark>/g)?.length);
    expect(a).not.toMatch(/[]/);
    expect(marks(b)).toEqual(['is what VLM sends']);
  });

  it('never land inside a tag: a link to a different address keeps that address whole', () => {
    const d = K.kgQuoteDiff('See [the notes](https://example.org/a) now', 'See [the notes](https://example.org/b) now')!;
    const a = K.kgQuote(d.a, '', true);
    expect(a).toContain('href="https://example.org/a"');
    expect(a).not.toMatch(/[]/);
  });

  it('take no marks from the quote itself, and leave the same quote unmarked', () => {
    expect(K.kgQuote('plain text')).not.toContain('<mark');
    const d = K.kgQuoteDiff('the same words', 'The same words.')!;
    expect(d.share).toBe(0);
    expect(K.kgQuote(d.a, '', true)).not.toContain('<mark');
  });
});

const claim = (id: string, text: string, quote: string, path: string) => ({ id, text, quote, path, anchor: 's3', section: '3 Excel sheets', current_source: true });
const twoClaims = { claims: [claim('c1', 'VLM sends signal data to IoT.', A, '/Clients/Acme/AGV/2026-10-27.md'), claim('c2', 'Signal data is what VLM sends to IoT.', B, '/Clients/Acme/AGV/Meeting notes.md')] };
const flag = (over: object = {}) => ({ id: 'flg-1', kind: 'contradiction', status: 'open', path: '/Clients/Acme/AGV/2026-10-27.md', raised_by: 'hub', created_at: 1, review: null, ...over });
const anchor = { isConnected: true };
const open = async (group: object[], routing: unknown, evidence: unknown = twoClaims) => { reply = { evidence, routing }; sheet = null; await K.kgFlagSheet(group, anchor); return sheet!; };
const primaries = (html: string) => [...html.matchAll(/<button[^>]*class="btn pri"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());

describe('the inconsistency sheet', () => {
  it('with no team to take it: a quiet routing line, Mark fixed is the one orange action, and the hint shows for a small difference', async () => {
    const s = await open([flag()], { options: [], active: [], flags: ['flg-1'] });
    expect(s.title).toBe('Contradiction');
    expect(s.headerActions).toBe('<span class="pill warn">Open · needs routing</span>');
    expect(s.html).toContain('Two notes say different things about the same fact. Raised by the hub on 5 Dec, 03:02 · Acme › AGV.');
    expect(s.html).toContain('class="kg-route-none"');
    expect(s.html).toContain('read both notes');
    expect(primaries(s.html)).toEqual(['Mark fixed']);
    expect(s.html).toMatch(/id="kgDis">[\s\S]*Not a contradiction<\/button>/);
    expect(s.html).not.toContain('Dismiss');
    expect(s.html).toContain('Open both notes');
    expect(s.html).toContain('2026-10-27.md · § 3 Excel sheets');
    expect(s.html).toContain('<b>A</b>Claim');
    expect(s.html).toContain('<b>B</b>Claim');
    expect(s.html).toContain('<mark class="kg-diff">');
    expect(s.html.indexOf('id="kgDis"')).toBeLessThan(s.html.indexOf('id="kgFix"'));
  });

  it('shows no hint when the quotes differ in many words', async () => {
    const far = { claims: [claim('c1', 'One.', 'The pump runs at night on weekdays only.', '/a/b/One.md'), claim('c2', 'Two.', 'Valves close when pressure drops below the mark.', '/a/b/Two.md')] };
    const s = await open([flag()], { options: [], active: [], flags: ['flg-1'] }, far);
    expect(s.html).toContain('<mark class="kg-diff">');
    expect(s.html).not.toContain('class="kg-hint"');
  });

  it('with a team that can take it: the coordinator picker, and Send for triage is the one orange action', async () => {
    const s = await open([flag()], { options: [{ project: 'Acme', team: 'Field', coordinator: 'Field coordinator', team_id: 't1', agent_id: 'a1' }], active: [], flags: ['flg-1'] });
    expect(s.html).toContain('id="kgRoute"');
    expect(s.html).toContain('Acme · Field · Field coordinator');
    expect(primaries(s.html)).toEqual(['Send for triage']);
    expect(s.html).toMatch(/class="btn" id="kgFix"/);
    expect(s.html).not.toContain('kg-route-none');
  });

  it('once routed: its review task as a compact row, no picker, and Mark fixed is the one orange action', async () => {
    const review = { id: 'task-1', team_id: 't1', project: 'Acme', team: 'Field', status: 'in_review', team_status: 'running', assignee: 'Field dev', reviewer: 'Field reviewer' };
    const s = await open([flag({ review })], { options: [], active: [review], flags: ['flg-1'] });
    expect(s.headerActions).toBe('<span class="pill info">Open · in review</span>');
    expect(s.html).toContain('class="kg-task"');
    expect(s.html).toContain('In review · with Field dev · reviewed by Field reviewer');
    expect(s.html).not.toContain('id="kgRoute"');
    expect(s.html).not.toContain('kg-route-none');
    expect(primaries(s.html)).toEqual(['Mark fixed']);
  });

  it('once closed: who decided and when, and no actions', async () => {
    const s = await open([flag({ status: 'dismissed', decided_by: 'admin', resolved_at: 2 })], null);
    expect(s.headerActions).toBe('<span class="pill idle">Dismissed</span>');
    expect(s.html).toContain('Dismissed by you on 5 Dec, 03:02.');
    expect(primaries(s.html)).toEqual([]);
    expect(s.html).not.toContain('kgDis');
    expect(s.html).not.toContain('kg-route');
    expect(s.html).not.toContain('kg-hint');
  });

  it('names the dismissal "Not an issue" for a changed source', async () => {
    const one = { claims: [claim('c1', 'One.', 'A quote.', '/a/b/One.md')] };
    const s = await open([flag({ kind: 'stale', path: '/a/b/One.md' })], { options: [], active: [], flags: ['flg-1'] }, one);
    expect(s.title).toBe('Source changed');
    expect(s.html).toMatch(/id="kgDis">[\s\S]*Not an issue<\/button>/);
    expect(s.html).toContain('Open the note');
    expect(s.html).toContain('read the note');
    expect(s.html).not.toContain('<mark');
  });
});
