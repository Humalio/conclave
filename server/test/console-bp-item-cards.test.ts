/**
 * A Blueprint item page in cards (docs/blueprint.md §9, Item page): the head card holds the parent line, the title, the kind
 * chip, a question's steps and the short facts as tiles; then one card per part, each with a small coloured icon and its
 * label (Purpose, the answer or summary, each ## section, the kind's own parts such as Options or Acceptance criteria); then
 * Sources and Records side by side at the end, Records folded with its entry count. A part with nothing in it has no card.
 * Static, like console-member-item.test.ts: it reads public/app.js and runs bpItemScreen with its own helpers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const decl = (head: string) => {
  const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1);
  const rest = js.slice(i + head.length), m = /\n(?=const |function |async function |let |\/\*|\/\/|VIEWS\.)/.exec(rest);
  return js.slice(i, i + head.length + (m ? m.index : rest.length));
};
const helpers = ['const esc = ', 'const plural = ', 'const pill = ', 'const cap = ', 'const raw = ', 'const txt = ', 'const safeHref = ', 'function row(', 'const kv = ',
  'const overline = ', 'const REQ_ST = ', 'const MS_ST = ', 'const PRI = ', 'const BP_ST = ', 'const bpSt = ', 'const bpLabel = ', 'const bpK = ', 'const bpT = ', 'const bpUn = ',
  'const bpTM = ', 'const bpItemArg = ', 'const BP_KIND = ', 'const BP_REL = ', 'function bpBody(', 'const bpRec = ', 'const bpStand = ', 'function bpCheck(',
  'function bpSources(', 'const trunc = ', 'function mdText(', 'const bpWait = ', 'const BP_RECORDS = ', 'function bpDetailSections(', 'const BP_Q_HINT = ',
  'const bpDays = ', 'function bpQSteps(', 'const bpAcCount = '].map(decl).join('\n');
const i0 = js.indexOf('async function bpItemScreen('), screen = js.slice(i0, js.indexOf('\n}\n', i0) + 3);

const STUBS: Record<string, unknown> = {
  ic: () => '', prose: (t: string, cls = '') => `<div class="md prose${cls ? ' ' + cls : ''}">${String(t)}</div>`, proseLine: (t: string) => String(t), planDate: () => '11 Nov',
  dt: () => '15 Dec, 10:19', vlHref: (p: string) => '#vault/' + p, bpWho: (x: string) => x, bpP: (p: string) => '/projects/' + p, moreBtn: () => '', admBpOlder: () => '', mdPlain,
  bpLoad: async () => ({ items: AC_ITEMS }),
};
const PID = 'prj_sample';
function load(items: Record<string, unknown>) {
  const api = async (path: string) => {
    const m = /\/items\/([^/]+)$/.exec(path), key = m ? decodeURIComponent(m[1]!) : '';
    if (key in items) return items[key];
    throw Object.assign(new Error('No such item.'), { status: 404 });
  };
  const scope = new Proxy({ api, MU: { on: false } } as Record<string | symbol, unknown>, {
    has: (_t, k) => typeof k === 'string',
    get: (t, k) => (typeof k !== 'string' ? undefined : k in t ? t[k] : k in STUBS ? STUBS[k] : k in globalThis ? (globalThis as Record<string, unknown>)[k] : () => ''),
  });
  // eslint-disable-next-line no-new-func
  return new Function('scope', `with (scope) { ${helpers}\n${screen}\n return { bpItemScreen }; }`)(scope) as {
    bpItemScreen: (pid: string, key: string, viewer?: string, o?: unknown) => Promise<{ b: string }>;
  };
}
const base = { links: { out: [], in: [] }, tasks: { items: [], done: 0, total: 0 }, children: [], history: { revisions: [], total: 1 }, actions: [], project: { name: 'Sample' } };
const question = {
  ...base,
  item: { kind: 'question', key: 'Q-L4-12', parent: 'L4', title: 'Do hub questions work as the way to decide?', status: 'open', updated_at: 1, created_by: 'x', updated_by: 'y',
    fields: { purpose: 'Decides whether hub questions replace chat.', asked_to: 'SH-1', asked_at: 2 } },
  plain: { summary: '**Open · mostly yes**\n\n**By 15 Dec, 63 questions had gone through.**\n\nTwo limits remain.\n\n## What is still open\n\nMany decisions are still taken in chat.', records: '- Restart pack, 11 Nov.\n- Decision log 15 Dec.', issues: [] },
  sources: [{ text: '02 Projects/Sample/Decisions log.md', where: 'vault', path: '02 Projects/Sample/Decisions log.md' }],
};
const AC_ITEMS = [{ kind: 'ac', key: 'FR-01/AC1', parent: 'FR-01', title: 'Signs in', status: 'passing', fields: { given: 'a user', when: 'they sign in', then: 'they see Home' } }];
const requirement = {
  ...base,
  item: { kind: 'fr', key: 'FR-01', title: 'Sign in with a key', status: 'agreed', updated_at: 1, fields: { priority: 'must', owner: 'Team A', rationale: 'A long reason that is clearly more than forty characters.' } },
  plain: { summary: 'The hub signs a user in with a key.', records: null, issues: [] },
  children: AC_ITEMS,
};
const decision = {
  ...base,
  item: { kind: 'decision', key: 'D-07', title: 'Use hub questions', status: 'accepted', body: 'We use them.', updated_at: 1,
    fields: { context: 'Chat loses decisions.', options: [{ key: 'A', label: 'Hub questions', pros: 'kept', cons: 'slower' }, { key: 'B', label: 'Chat' }], chosen: 'A', consequences: 'Every decision is logged.' } },
  plain: { summary: 'We use them.', records: null, issues: [] }, sources: [],
};
const ITEMS = { 'Q-L4-12': question, 'FR-01': requirement, 'D-07': decision };
const labels = (b: string) => [...b.matchAll(/<span class="bp-pcl">([^<]+)<\/span>/g)].map((m) => m[1]);

describe('a Blueprint item in cards', () => {
  it('a question: the head card with its kind, steps and fact tiles, then Purpose, Answer so far, Still open, Sources and Records', async () => {
    const { b } = await load(ITEMS).bpItemScreen(PID, 'Q-L4-12', 'member');
    const head = b.slice(b.indexOf('bp-pc-head'), b.indexOf('bp-pc"'));
    expect(head).toContain('<span class="pill idle bp-kind">Question</span>');
    expect(head).toContain('class="bp-steps"');
    expect(head).toContain('<span class="bp-fk">Asked to</span><span class="kv-v">SH-1</span>');
    expect(head).toContain('<span class="bp-fk">Asked</span>');
    expect(head).toContain('<span class="bp-fk">Last change</span><span class="kv-v">15 Dec, 10:19</span>');
    expect(labels(b)).toEqual(['Purpose', 'Answer so far', 'What is still open', 'Sources · 1', 'Records']);
    // The status chip sits in the answer's head, and the bold first paragraph is the lead line.
    expect(b).toContain('<span class="pill warn bp-pc-chip">Open · mostly yes</span>');
    expect(b).toContain('<p class="bp-pc-lead">By 15 Dec, 63 questions had gone through.</p>');
    expect(b).toContain('bp-pci-i" aria-hidden="true">?</span><span class="bp-pcl">Purpose');
    expect(b).toContain('bp-pci-w" aria-hidden="true">!</span><span class="bp-pcl">What is still open');
    // Sources and Records side by side at the end; Records folded, with its entry count.
    expect(b).toContain('<div class="bp-two">');
    expect(b).toMatch(/<details class="sec bp-sec bp-pc bp-rec"><summary[^>]*>.*Records<\/span><span class="meta bp-pcr">2 entries<\/span>/);
    expect(b).not.toMatch(/<details class="sec bp-sec bp-pc bp-rec" open/);
  });

  it('a requirement: Summary, Details for a long field, and the Acceptance criteria card; short fields are tiles', async () => {
    const { b } = await load(ITEMS).bpItemScreen(PID, 'FR-01', 'member');
    expect(labels(b)[0]).toBe('Summary');
    expect(labels(b).some((l) => l.startsWith('Acceptance criteria'))).toBe(true);
    expect(b).toContain('<span class="bp-fk">Owner</span><span class="kv-v">Team A</span>');
    expect(b).toContain('class="kv kv-long"');
    // Nothing for Sources or Records: no card, no empty pair.
    expect(b).not.toContain('bp-two');
    expect(b).not.toContain('Sources');
  });

  it('a decision: Context, Options considered, Decision and Consequences, each its own card', async () => {
    const { b } = await load(ITEMS).bpItemScreen(PID, 'D-07', 'member');
    expect(labels(b)).toEqual(['Context', 'Options considered', 'Decision', 'Consequences']);
    expect(b).toContain('<span class="pill idle bp-kind">Decision</span>');
  });

  it('search highlighting covers the lead line, and the cards have their styles', () => {
    expect(js).toContain(".bp-ih-t, .bp-sum, .bp-lead, .bp-pc-lead, .bp-gwt dd'");
    for (const s of ['.bp-facts{', '.bp-pci-i{', '.bp-two{', 'details.bp-pc>summary.bp-pch{']) expect(css).toContain(s);
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.bp-two\{grid-template-columns:minmax\(0,1fr\)\}\}/);
  });
});
