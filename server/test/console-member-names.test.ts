/**
 * Operator console, a team's Members list on a narrow phone (docs/dashboard-ux.md, "Members"): every row keeps its name. The
 * stylesheet wraps the name and role and moves Stalled under them.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name: string) => readFileSync(join(process.cwd(), 'public', name), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css');
const at = css.indexOf('/* Members list on a narrow phone');
const rules = css.slice(at, css.indexOf('\n}', at) + 2);

describe('the Members list on a narrow phone', () => {
  it('keeps the name in the row title and offers Run location in the trail', () => {
    expect(js).toContain('<div id="memL">${list(t)}</div>');
    const row = js.slice(js.indexOf('const memberRow = '), js.indexOf('\n/*', js.indexOf('const memberRow = ')));
    expect(row).toContain('class="mem-name"');
    expect(row).toContain('data-member-run=');
    expect(row).not.toContain('cxBar(');
  });
  it('wraps the name and role in full and never cuts them', () => {
    expect(at).toBeGreaterThan(-1);
    expect(rules).toContain('@media (max-width:559.98px){');
    expect(rules).toContain('#memL>.lrow{flex-wrap:wrap;height:auto;min-height:56px;row-gap:0;');
    expect(rules).toContain('#memL>.lrow :is(.lrow-title,.mem-name,.lrow-meta){white-space:normal;overflow-wrap:anywhere}');
  });
  it('puts status pills on their own line, so they take no width from the name', () => {
    expect(rules).toContain('#memL>.lrow::after{content:"";order:1;flex-basis:100%}');
    expect(rules).toContain('#memL>.lrow .lrow-trail{display:contents}');
    expect(rules).toContain('#memL>.lrow .lrow-trail>.pill{order:2;margin-top:var(--s1)}');
  });
  it('keeps wrapped lines aligned with the name', () => {
    // The whole row is indented and only the avatar steps back into the indent, so no later line can start under the avatar.
    expect(rules).toContain('padding-left:calc(32px + var(--s3))}');
    expect(rules).toContain('#memL>.lrow>.lrow-lead{margin-left:calc(-32px - var(--s3))}');
    expect(rules).not.toContain(':first-child');
  });
  it('is recorded as an exception in the design guide', () => {
    const guide = readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8');
    const row = guide.slice(guide.indexOf('## Exceptions')).split('\n').find((l) => l.includes('#memL'));
    expect(row).toContain('56 px');
    expect(row).toContain('560 px');
  });
});
