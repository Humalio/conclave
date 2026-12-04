/**
 * The context bar in a list row (docs/connector.md, "Context size"): it goes on its own line under the name and role
 * (row({ sub })), never in the row's trail, so it takes no width from the agent's name. Read from the console source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name: string) => readFileSync(join(process.cwd(), 'public', name), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css');
const fnOf = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const row = new Function('esc', 'txt', 'safeHref', 'ic', `${fnOf('function row(')}; return row;`)(esc, esc, (h: string) => h, (n: string) => `<i data-i="${n}"></i>`);

describe('the context bar in a row', () => {
  it('row({ sub }) puts its line under the title and meta, inside the row\'s main part, and the trail keeps only the buttons', () => {
    const html = row({ lead: 'BS', title: 'Acme · Developer', meta: 'Assignee · Worker', sub: '<span class="cx-bar">45k of 1M · 5%</span>', trail: '<button>Chat</button>' });
    expect(html).toContain('<span class="lrow-main"><span class="lrow-title">Acme · Developer</span><span class="lrow-meta">Assignee · Worker</span><span class="lrow-sub"><span class="cx-bar">45k of 1M · 5%</span></span></span><span class="lrow-trail"><button>Chat</button></span>');
    // No sub, no line: every other row is drawn as before.
    expect(row({ title: 'Acme', meta: 'Running' })).toBe('<div class="lrow"><span class="lrow-main"><span class="lrow-title">Acme</span><span class="lrow-meta">Running</span></span></div>');
  });

  it('on the task page\'s People list, the assignee\'s context is under its name and role, and the chat button stays on the right', () => {
    expect(js).toContain("sub: what === 'Assignee' ? cxBar(kcx, { quiet: true }) : '', trail: askBtn(aid) })");
  });

  it('on the agent page, the Context row shows the bar and its words under the title; an unshared one keeps the reason', () => {
    expect(js).toContain("${row({ lead: ic('pulse'), title: 'Context', meta: cx?.shared ? '' : cxMeta, sub: cx?.shared ? cxBar(cx, { quiet: true }) : '', chev: true, attrs: go('activity') })}");
  });

  it('never puts the context bar in a row\'s trail anywhere in the console', () => {
    expect(js).not.toMatch(/trail:[^\n]*cxBar\(/);
  });

  it('styles the line: one line under the role, the row grows for it, long words end in an ellipsis', () => {
    expect(css).toContain('.lrow-sub{display:flex;align-items:center;min-width:0;margin-top:var(--s1);overflow:hidden}');
    expect(css).toContain('.lrow:has(>.lrow-main>.lrow-sub){height:auto;min-height:56px}');
    expect(css).toContain('.lrow-sub .cx-bar{max-width:100%}');
    expect(css).toContain('.lrow-sub .cx-t{overflow:hidden;text-overflow:ellipsis}');
  });
});
