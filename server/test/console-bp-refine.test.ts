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
    const render = new Function('esc', 'mdText', 'rowLine', 'prose', 'bpPropTeam', 'viaTxt', 'plural', 'ago', 'bpSt', 'BP_DIFF_MAX', 'bpK', 'bpOpVerdict', 'ic',
      `${fn('function bpProposal(')}\n${line('const bpRfNeed = ')}\n${line('const bpRfBy = ')}\n${line('const bpRfKind = ')}\n${line('const bpRfSel = ')}\n${fn('function bpRfRow(')}\n${fn('function bpRefineReview(')}\nreturn { bpProposal, bpRfRow, bpRefineReview };`)(
      esc, (text: string) => esc(mdPlain(text)), (text: string) => mdInline(text, { links: false }), mdRender, () => '', () => '', () => '', () => '', esc, 20, String, () => '', () => '');
    const proposal = render.bpProposal({ reason: 'Reason\n\n- **Check** output', ops: [
      { op: 'upsert', key: 'FR-1', body: 'Proposed wording', status: 'agreed' },
    ], status: 'open', id: 'proposal' }, new Map([['FR-1', { title: 'First requirement', status: 'draft' }]]));
    expect(proposal).toContain('<li><strong>Check</strong> output');
    expect(proposal).toContain('<h3>Proposal review</h3>');
    expect(proposal).toContain('<h5 class="bp-rf-subject">FR-1 <strong>First requirement</strong>');
    expect(proposal).toContain('<details class="bp-rf-detail" data-bp-change="proposal|0"><summary>Compare text</summary>');
    expect(proposal).toContain('data-bp-rf-current="FR-1"');
    expect(proposal).toContain('Apply proposal');
    expect(proposal).not.toContain('data-rfk=');
    const reason = render.bpRfRow({ op: 'upsert', key: 'FR-1', reason: '**Keep** [the link](https://example.test)' }, 0, null, false, [], null);
    expect(reason).toContain('<strong>Keep</strong> the link');
    expect(reason).not.toContain('<a ');
    const refinement = render.bpRefineReview({ id: 'refine', reason: 'One summary', ops: [
      { op: 'upsert', key: 'FR-1', body: 'Proposed wording', status: 'agreed' },
      { op: 'upsert', key: 'FR-2', status: 'dropped' },
    ], needs: [[], [0]] }, new Map([
      ['FR-1', { title: 'First requirement', status: 'draft' }],
      ['FR-2', { title: 'Second requirement', status: 'agreed' }],
    ]));
    for (const label of ['Coordinator’s summary', 'Status changes', 'Dropped', 'Compare text', 'Proposed wording', 'Needed by FR-2', 'Requires FR-1', 'Apply 2 of 2']) expect(refinement).toContain(label);
    expect(refinement.match(/data-rfk=/g)).toHaveLength(2);
  });
  it('has the accent button just before ⋯ in the header on desktop, in the ⋯ menu on a phone, and the sheet fields', () => {
    expect(line('+ `<button type="button" class="btn sm bp-fbtn" id="bpFilt"')).not.toContain('bpRefine');
    expect(js).toContain(`a: (canRefine ? '<button type="button" class="btn sm pri only-d" id="bpRefine" aria-haspopup="dialog">Refine with coordinator</button>' : '')
      + (chatTeam ? '<button type="button" class="btn sm pri only-d" id="bpChat" aria-haspopup="dialog">Chat with coordinator</button>' : '') + (tab === '1' ? '' : moreBtn()),`);
    expect(js).toContain("canRefine && !wide ? { label: 'Refine with coordinator'");
    expect(js).toContain("const acceptanceCriteria = tab0 === '2' && bpFilt(filt0).kind === 'ac'");
    expect(js).toContain("const secLabel = acceptanceCriteria ? 'Acceptance criteria'");
    expect(js).toContain("const canRefine = tab === '2' &&");
    expect(js).toContain("acceptanceCriteria ? { scope: 'criteria' }");
    expect(js).toContain("bpRfKeys(pid, criteria ? { ...q, kind: 'ac' } : q)");
    expect(js).toContain('if (criteria) checks.criteria = true');
    for (const t of ['What should change', "Which ${criteria ? 'acceptance criteria' : 'requirements'}", 'The ones shown', 'Consistency', 'Duplicates', 'Missing acceptance criteria', 'Send to coordinator']) expect(fn('function prjRefineSheet('), t).toContain(t);
    expect(js).toMatch(/data-bprfc="\$\{k\}"\$\{on \? ' checked' : ''\}/);
    expect(js).toContain("maxlength=\"${max}\"");
    expect(js).toMatch(/fbArea\('bpRfN', 'What should change', 2000/);
  });
  it('shows a waiting refine under For awareness, and applies only the ticked changes', () => {
    expect(js).toContain("refine_waiting: ['Refining requirements'");
    expect(js).toContain('Apply ${sel.size} of ${pr.ops.length}');
    expect(js).toMatch(/\/apply`, \{ ops \}/);
    expect(js).toContain('Needed by ${names(by)}');
  });
});
