/** Legacy Backlog route and filter compatibility for Drafts & Backlog. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
type BF = { l?: string; p?: string; team?: string; t?: string; q?: string; from?: string };
const blArg = new Function(`${line('const blArg = ')}\nreturn blArg;`)() as (f: BF) => string;
const ok = new Function(`const RID = /^[a-z]+_[A-Za-z0-9_-]+$/;\nreturn ${line('  backlog: (a) => ').trim().replace(/^backlog: /, '').replace(/, memb.*$/, '')};`)() as (a: string) => boolean;

describe('console: Work → Backlog toolbar', () => {
  it('keeps the search in the route, encoded, and reads back what it writes', () => {
    const f = { l: 'postponed', p: 'prj_a1', team: 'team_b2', t: 'docs', q: 'relay & keys|50%' };
    const a = blArg(f);
    expect(a).toBe('l=postponed&p=prj_a1&team=team_b2&t=docs&q=relay%20%26%20keys%7C50%25');
    expect(Object.fromEntries(new URLSearchParams(a))).toEqual(f);
    expect(ok(a)).toBe(true);
    expect(ok('q=a|b')).toBe(false);
    expect(js).toContain("if (f.q) q.set('q', f.q);");
  });

  it('opens old Backlog links in the planning board with their original filters', () => {
    expect(js).toMatch(/backlog: async \(a\) => \['prep',\s*a\]/);
    expect(js).not.toContain('VIEWS.backlog = async');
    expect(js).toContain("if (filters.get('t')) u.set('tag',filters.get('t'));");
  });
});
