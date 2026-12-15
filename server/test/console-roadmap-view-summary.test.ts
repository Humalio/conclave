/**
 * A Roadmap view's summary (task_bqqssb27pu4d2v7e) sits in its own card above the view's charts, with the head of the
 * Blueprint item cards (a small coloured icon and the label Summary); a view with no summary has no card. Read from app.js.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const line = /^const rmViewSummary = .*$/m.exec(js)![0];
const prose = (t: string) => `<div class="md prose">${t}</div>`;
const rmViewSummary = new Function('prose', `${line}\nreturn rmViewSummary;`)(prose) as (t?: string | null) => string;

describe('Roadmap view summary card', () => {
  it('puts the summary inside a card with the icon and the Summary label', () => {
    const h = rmViewSummary('Two of three papers are on time.');
    expect(h).toMatch(/^<section class="rm-sum" aria-label="Summary"><h4 class="bp-pch"><span class="bp-pci bp-pci-o" aria-hidden="true">✓<\/span><span class="bp-pcl">Summary<\/span><\/h4>/);
    expect(h).toContain('<div class="md prose">Two of three papers are on time.</div></section>');
  });

  it('draws no card without a summary', () => {
    for (const t of [undefined, null, '', '  \n ']) expect(rmViewSummary(t)).toBe('');
  });

  it('each view panel, and its preview in a proposal, draws the summary through the card, above the charts', () => {
    expect(js).toContain('${rmViewSummary(view.summary)}\n      <div class="rm-charts">');
    expect(js).toContain('${rmViewSummary(view.summary)}<div class="rm-charts">');
    expect(js).not.toContain("${view.summary ? prose(view.summary) : ''}");
  });

  it('the card has the chart cards\' box and the cards\' uppercase label', () => {
    expect(css).toMatch(/\.rm-sum\{max-inline-size:72rem;min-width:0;padding:var\(--s3\);border:1px solid var\(--line\);border-radius:var\(--r-lg\);background:var\(--panel-2\)/);
    expect(css).toContain('.rm-sum>h4.bp-pch{font:var(--t-cap);letter-spacing:var(--track-cap);text-transform:uppercase');
  });
});
