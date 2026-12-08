/**
 * Operator console, Refine with coordinator (docs/dashboard-ux.md): the ticks of the review follow what each change needs,
 * and the button, the sheet and the For awareness row exist where the brief puts them.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { esc, mdInline, mdPlain, mdRender } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
const lib = new Function(`${line('const bpRfNeed = ')}\n${line('const bpRfBy = ')}\n${fn('function bpRfToggle(')}\n${line('const bpRfKind = ')}
return { bpRfNeed, bpRfBy, bpRfToggle, bpRfKind };`)() as {
  bpRfBy: (n: number[][], i: number) => number[]; bpRfToggle: (s: Set<number>, n: number[][], i: number, on: boolean) => Set<number>;
  bpRfKind: (o: Record<string, unknown>, cur: unknown) => string;
};

// Five ops: 0 changes FR-1, 1 removes FR-2 (needs 0), 2 adds FR-9, 3 links FR-9 (needs 2), 4 is alone.
const needs = [[], [0], [], [2], []];
const all = new Set([0, 1, 2, 3, 4]);

describe('console: refine review ticks', () => {
  it('unticking a change unticks what needs it, and the change shows what needs it', () => {
    expect([...lib.bpRfToggle(all, needs, 0, false)].sort()).toEqual([2, 3, 4]);
    expect(lib.bpRfBy(needs, 0)).toEqual([1]);
  });
  it('ticking a change ticks what it needs', () => {
    expect([...lib.bpRfToggle(new Set([4]), needs, 3, true)].sort()).toEqual([2, 3, 4]);
    expect([...lib.bpRfToggle(new Set([0, 4]), needs, 1, false)].sort()).toEqual([0, 4]);
  });
  it('names each change Added, Changed or Removed (removed means dropped)', () => {
    expect(lib.bpRfKind({ op: 'upsert', key: 'FR-9' }, undefined)).toBe('Added');
    expect(lib.bpRfKind({ op: 'upsert', key: 'FR-2', status: 'dropped' }, {})).toBe('Removed');
    expect(lib.bpRfKind({ op: 'upsert', key: 'FR-1', title: 'x' }, {})).toBe('Changed');
  });
});

describe('console: refine surfaces', () => {
  it('renders the proposal reason as a document and the checkbox reason as inline text without links', () => {
    const render = new Function('esc', 'mdText', 'rowLine', 'prose', 'bpPropTeam', 'viaTxt', 'plural', 'ago', 'bpSt', 'BP_DIFF_MAX', 'bpK', 'bpOpVerdict',
      `${fn('function bpProposal(')}\n${line('const bpRfBy = ')}\n${line('const bpRfKind = ')}\n${fn('function bpRfRow(')}\nreturn { bpProposal, bpRfRow };`)(
      esc, (text: string) => esc(mdPlain(text)), (text: string) => mdInline(text, { links: false }), mdRender, () => '', () => '', () => '', () => '', () => '', 20, String, () => '');
    const proposal = render.bpProposal({ reason: 'Reason\n\n- **Check** output', ops: [], status: 'done' }, new Map());
    expect(proposal).toContain('<li><strong>Check</strong> output');
    const reason = render.bpRfRow({ op: 'upsert', key: 'FR-1', reason: '**Keep** [the link](https://example.test)' }, 0, null, false, [], null);
    expect(reason).toContain('<strong>Keep</strong> the link');
    expect(reason).not.toContain('<a ');
  });
  it('has the accent button just before ⋯ in the header on desktop, in the ⋯ menu on a phone, and the sheet fields', () => {
    expect(line('+ `<button type="button" class="btn sm bp-fbtn" id="bpFilt"')).not.toContain('bpRefine');
    expect(js).toContain(`a: (!emptyTeamPlan && tab === '2' && (sum.parts || []).length ? '<button type="button" class="btn sm pri only-d" id="bpRefine" aria-haspopup="dialog">Refine with coordinator</button>' : '')
      + (chatTeam ? '<button type="button" class="btn sm pri only-d" id="bpChat" aria-haspopup="dialog">Chat with coordinator</button>' : '') + moreBtn(),`);
    expect(js).toContain("!emptyTeamPlan && !wide && tab === '2' && (sum.parts || []).length ? { label: 'Refine with coordinator'");
    for (const t of ['What should change', 'Which requirements', 'The ones shown', 'Consistency', 'Duplicates', 'Missing acceptance criteria', 'Send to coordinator']) expect(js, t).toContain(t);
    expect(js).toMatch(/data-bprfc="\$\{k\}"\$\{on \? ' checked' : ''\}/);
    expect(js).toContain("maxlength=\"${max}\"");
    expect(js).toMatch(/fbArea\('bpRfN', 'What should change', 2000/);
  });
  it('shows a waiting refine under For awareness, and applies only the ticked changes', () => {
    expect(js).toContain("refine_waiting: ['Refining requirements'");
    expect(js).toContain('Apply ${sel.size} of ${pr.ops.length}');
    expect(js).toMatch(/\/apply`, \{ ops \}/);
    expect(js).toContain('needed by ${by.map');
  });
});
