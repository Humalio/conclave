/**
 * Task submissions and reviews share a card surface. The timeline marker and
 * status label carry the verdict color.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const rule = (sel: string) => css.split('\n').filter((l) => l.startsWith(sel + '{'));

describe('the review timeline cards', () => {
  const [card] = rule('.rd-card');
  it('uses the same bordered card for each timeline entry', () => {
    expect(card).toContain('border:1px solid var(--line)');
    expect(card).toContain('border-radius:var(--r-md)');
    expect(card).toContain('padding:var(--s3) var(--s4)');
    expect(card).toContain('background:var(--panel-2)');
    expect(js).toContain('<li class="rd-sub"><article class="rd-card"><header class="rd-h"><h5 class="rd-title">Submission</h5>');
    expect(js).toContain('<li class="rd-rev ${v[1]}"><article class="rd-card"><header class="rd-h"><h5 class="rd-title">Review</h5>');
    expect(js).not.toContain('class="rd-n"');
  });
  it('keeps verdict color on the timeline marker and status label', () => {
    expect(card).not.toMatch(/border-left|border-inline-start/);
    expect(rule('.rd-rev.ok')).toHaveLength(0);
    expect(rule('.rd-rev.warn')).toHaveLength(0);
    expect(rule('.rd-lab.ok-t')[0]).toContain('var(--ok-t)');
    expect(rule('.rd-lab.warn-t')[0]).toContain('var(--warn-t)');
    expect(rule('.rd-events>.rd-rev.ok::before')[0]).toContain('var(--ok-t)');
    expect(rule('.rd-events>.rd-rev.warn::before')[0]).toContain('var(--warn-t)');
  });
});
