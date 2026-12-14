/** Completed work: each row's badges (shown only when they say something), the Results section without Records, and the time from start to done. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
const start = js.indexOf('/* Time from start to done, as the list badge reads it');
const end = js.indexOf('VIEWS.completed = async (teamId) => {');
if (start < 0 || end < 0) throw new Error('completed-work helpers not found in app.js');
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[ch]!);
const ic = (n: string, c = '') => `<svg class="i ${c}"><use href="#i-${n}"/></svg>`;
const plural = (n: number, w: string, ws = w + 's') => `${n} ${n === 1 ? w : ws}`;
const { cwDuration, cwBadges, cwResults } = new Function('esc', 'ic', 'plural', `${js.slice(start, end)}\nreturn { cwDuration, cwBadges, cwResults };`)(esc, ic, plural) as {
  cwDuration: (ms: number) => string; cwBadges: (t: Record<string, unknown>) => string; cwResults: (text: string) => string;
};
const H = 3_600_000;
const task = (over: Record<string, unknown> = {}) => ({ reviews: 0, returned: 0, files: 0, questions: 0, started_at: null, done_at: 0, ...over });

describe('the row badges', () => {
  it('shows review rounds, files, questions and time from start to done', () => {
    const html = cwBadges(task({ reviews: 2, files: 4, questions: 1, started_at: 0, done_at: 27 * H }));
    expect(html).toContain('2 reviews');
    expect(html).toContain('4 files');
    expect(html).toContain('1 question');
    expect(html).toContain('1 d 3 h');
    expect(html).toContain('class="cw-badges"');
  });

  it('marks review rounds amber only when the task went back for changes', () => {
    expect(cwBadges(task({ reviews: 2, returned: 1 }))).toContain('class="warn"');
    expect(cwBadges(task({ reviews: 1, returned: 0 }))).not.toContain('warn');
  });

  it('leaves out every badge that has nothing to say', () => {
    expect(cwBadges(task())).toBe('');
    expect(cwBadges(task({ reviews: 1 }))).toContain('1 review');
    expect(cwBadges(task({ reviews: 1 }))).not.toContain('file');
    expect(cwBadges(task({ reviews: 1 }))).not.toContain('question');
    expect(cwBadges(task({ reviews: 1 }))).not.toContain('min');
    expect(cwBadges(task({ files: 1, started_at: null, done_at: 5 * H }))).not.toMatch(/ h</);
  });

  it('reads durations as minutes, hours, and days with hours', () => {
    expect(cwDuration(40 * 60_000)).toBe('40 min');
    expect(cwDuration(5 * H)).toBe('5 h');
    expect(cwDuration(48 * H)).toBe('2 d');
    expect(cwDuration(27 * H)).toBe('1 d 3 h');
    expect(cwDuration(0)).toBe('1 min');
  });
});

describe('the Results section', () => {
  it('keeps the main points and drops the Records part', () => {
    const text = '**What changed**\n- Wrong issuer → 401.\n- 12 tests pass.\n\n## Records\n\nHash abc123, path server/x.ts.';
    const out = cwResults(text);
    expect(out).toContain('What changed');
    expect(out).toContain('12 tests pass');
    expect(out).not.toMatch(/Records|abc123|server\/x\.ts/);
  });

  it('keeps all of a summary that has no Records part, and returns nothing for an empty one', () => {
    expect(cwResults('Plain result.')).toBe('Plain result.');
    expect(cwResults(null as unknown as string)).toBe('');
  });
});
