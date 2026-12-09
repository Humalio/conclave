/**
 * No fold-out for one or two lines or fields (docs/design-guidelines.md, layout rule 11): the content shows. These were
 * fold-outs that hid a few fields or two lines; fold-outs that hide long content (logs, long lists, raw data) stay.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const guide = readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8');

describe('short fold-outs show their content', () => {
  it('states the rule in the design guidelines', () => {
    expect(guide).toContain('11. **No fold-out for one or two lines or fields: show the content.** Fold only long content (logs, long lists, raw data).');
  });

  it('shows saved starting point values on Usage and opens a dialog to edit them', () => {
    expect(js).toContain('periods.unshift(comparison(b.label,');
    expect(js).toContain("fbSheet({ title: b ? 'Edit starting point' : 'Add starting point'");
    expect(js).not.toContain('class="tm-base"');
  });

  it('shows a PC\'s old setup lines beside the pill, the row growing to fit', () => {
    expect(js).toContain("`<div class=\"cn-old-setup\">${pill('Left on this PC', 'warn')}");
    expect(js).not.toContain('<details class="cn-old-setup">');
    expect(css).toContain('.kv:has(.cn-old-setup){height:auto;min-height:var(--h-touch);padding:var(--s2) 0;align-items:flex-start}');
  });

  it('shows the Move sheet\'s app and account as a section, keeping only the longer account help folded', () => {
    expect(js).toContain('<section class="tf-sec tf-adv" id="tfAdv" aria-label="Different app or account">');
    expect(js).not.toMatch(/adv\.open = true|tfAdvS/);
    expect(js).toContain('<details class="tf-account-help"><summary>Using a different account?</summary>');
  });

  it('keeps the fold-outs that hide long content', () => {
    for (const k of ['<details class="tk-brec">', '<details class="solo-settings" data-solo-settings>', '<details class="tb-new" id="bNew">', '<details class="demo-panels">'])
      expect(js, k).toContain(k);
  });
});
