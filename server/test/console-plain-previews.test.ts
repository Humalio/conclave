/**
 * One-line previews of Markdown text (docs/design-guidelines.md, List row): a directive's summary line in the Directives list,
 * a request's stop labels and a Preparation card's drop note go through the one helper, mdPlain in md.js, so they read as
 * clean text: no list dash, no bold or code marks, a link keeps its text. The helpers are loaded from public/app.js in vm with
 * md.js's own functions.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { mdPlain } from '../public/md.js';

const read = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), asks = read('asks.js');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };

const ctx: Record<string, unknown> = { mdPlain };
vm.createContext(ctx);
vm.runInContext(`${line('const dirFirstLine = ')}\nthis.out = { dirFirstLine };`, ctx);
const { dirFirstLine } = ctx.out as { dirFirstLine: (b: string) => string };

describe('console: one-line previews of Markdown show plain text', () => {
  it('a directive row shows its first line without the list dash, bold, link syntax or code marks', () => {
    const body = '- **Acceptance criteria to paste:** each line states only the rule, see [the guide](https://example.com/g) and run `npm test`.\n- Second point';
    const t = dirFirstLine(body);
    expect(t).toBe('Acceptance criteria to paste: each line states only the rule, see the guide and run npm test.');
    expect(t).not.toMatch(/^-|\*\*|`|\]\(|https:/);
  });
  it('a heading, a blank start and a fence line are skipped to the first line with text; names with underscores stay', () => {
    expect(dirFirstLine('\n\n## Commit style\nOne line.')).toBe('Commit style');
    expect(dirFirstLine('```\nrun_tests --all\n```')).toBe('run_tests --all');
    expect(dirFirstLine('1. Call `task_list` with task_one_two')).toBe('Call task_list with task_one_two');
    expect(dirFirstLine('')).toBe('');
  });
  it('every one-line preview of this kind uses the helper', () => {
    // The Directives list rows (and the Review screen's rows) take the body's first line through dirFirstLine.
    expect(js).toContain('dirFirstLine(d.body)');
    expect(js).toContain('dirFirstLine(x.body)');
    // A Preparation card's drop note is the coordinator's text.
    expect(js).toContain("'<p class=\"meta\">Coordinator suggests dropping this: '+esc(mdPlain(p.drop_reason))+'</p>'");
    // Requests: the stop labels use the same helper; the second, narrower copy is gone.
    expect(asks).toMatch(/import \{[^}]*\bmdPlain\b[^}]*\} from '\.\/md\.js';/);
    expect(asks).not.toContain('rqPlain');
    expect(asks).toContain('esc(rqCut(mdPlain(s.label), 80))');
  });
});
