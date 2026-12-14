/**
 * The action bar on an open issue or question in the console (the item page): Answer, Ask the owning team, Waiting on… and Close ▾,
 * each carrying the item it acts on. The helpers are loaded from public/app.js in vm and their markup checked. The sheets' writes
 * are the hub's (test/issue-actions.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const line = (start: string) => slice(start, '\n');

const ctx: Record<string, any> = {};
vm.createContext(ctx);
vm.runInContext(
  [line('const esc = '), line('const bpP = '), line('const bpItemArg = '),
    slice('// The action bar of an open issue or question', 'async function bpItemScreen('),
    'this.lib = { iaBar, iaSheet };'].join('\n'),
  ctx,
);
const { iaBar } = ctx.lib;
const item = { key: 'I5', kind: 'issue', rev: 3, status: 'open' };

describe('the item page action bar', () => {
  it('shows Answer as the primary action, then Ask the team, Waiting on… and Close', () => {
    const html = iaBar('prj_1', item, 'Project A');
    expect(html).toMatch(/data-ia="answer"[^>]*>Answer</);
    expect(html).toMatch(/class="btn pri" data-ia="answer"/);
    expect(html).toMatch(/data-ia="ask"[^>]*>Ask Project A</);
    expect(html).toMatch(/data-ia="waiting"[^>]*>Waiting on…</);
    expect(html).toMatch(/data-ia="close"[^>]*>Close ▾</);
    expect(html.indexOf('data-ia="answer"')).toBeLessThan(html.indexOf('data-ia="close"'));
  });

  it('carries the project and item in one attribute, read by the click handler', () => {
    const html = iaBar('prj_1', item, 'Project A');
    expect(html).toContain('data-ia-item="prj_1|I5"');
    expect(html).toContain('aria-label="Actions on I5"');
  });

  it('names the team the ask goes to, and falls back to "the team" when there is none', () => {
    expect(iaBar('prj_1', item, undefined)).toMatch(/>Ask the team</);
    expect(iaBar('prj_1', item, '<b>x</b>')).not.toContain('<b>');
  });

  it('is limited to the four actions, so a question gets the same bar', () => {
    const html = iaBar('prj_1', { ...item, kind: 'question', key: 'Q-ONE-01' }, 'Team');
    // Close appears twice: as the desktop button and as the phone ⋯ button, which opens the same sheet.
    expect([...new Set([...html.matchAll(/data-ia="(\w+)"/g)].map((m) => m[1]))].sort()).toEqual(['answer', 'ask', 'close', 'waiting']);
    expect(html).toContain('data-ia-item="prj_1|Q-ONE-01"');
  });
});
