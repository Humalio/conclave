/** Settings → Database says less (static, like console-nav.test.ts: it reads public/app.js and style.css). */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const db = js.slice(js.indexOf('VIEWS.db = async () => {'), js.indexOf('    after() {', js.indexOf('VIEWS.db = async () => {')));

describe('Database page: no big health sentence', () => {
  it('a healthy database shows only the facts line with a small check, no heading sentence', () => {
    expect(js).not.toContain('Healthy, nothing needs you');
    expect(db).not.toContain('dbh-big');
    expect(css).not.toContain('.dbh-big');
    expect(db).toContain("<p class=\"meta dbh-facts\">${needs ? '' : ic('check')}${esc(quiet)}</p>");
  });

  it('a warning is a few words with the full text as its tooltip, and keeps its button', () => {
    expect(db).toContain("const short = checkFailed ? 'Last check failed' : h.warnings.length ? 'Records grew fast' : 'Needs a look';");
    expect(db).toContain('title="${esc(h.warnings.join(\' \'))}"');
    expect(db).toContain('data-dbh-check>Run full check</button>');
    for (const w of ['Last check failed', 'Records grew fast', 'Needs a look']) expect(w.split(' ').length).toBeLessThanOrEqual(5);
  });
});

describe('Database page: the size is said once', () => {
  it('the total size is in the top facts line only; the Space card keeps the vault store, the backups and the areas', () => {
    const space = db.slice(db.indexOf("const space = `"), db.indexOf("const state = (r)") > 0 ? db.length : undefined);
    expect(db.match(/dbhSize\(h\.file_bytes\)/g)).toHaveLength(1);
    expect(space).not.toContain('<span class="stat-l">Database</span>');
    expect(space).toContain('Vault store');
    expect(space).toContain('Records by area');
    expect(css).toContain('.dbh-stats{--cols:2;');
  });
});

describe('Database page: four sections in order of use, in two columns on large screens', () => {
  const all = js.slice(js.indexOf('VIEWS.db = async () => {'), js.indexOf('VIEWS.db = async () => {') + 14000);

  it('health and actions on top; then Space on the left, Cleanup rules and the History link on the right', () => {
    expect(db).toContain('<div class="dbh"><div class="dbh-top">${answer}${actions}</div><div class="dbh-cols"><div class="dbh-col">${space}</div><div class="dbh-col">${rulesCard}${history}</div></div>${dbDanger()}</div>');
    expect(db).not.toMatch(/Maintenance|aria-label="Backups"|aria-label="Run history"/);
    expect(db).toContain("overline('Cleanup rules', own.length,");
  });

  it('is one column below 1024 px; from 1024 px two equal columns aligned at the top, the actions at the right of the health line', () => {
    const at = css.indexOf('.dbh,.dbh-top,.dbh-cols,.dbh-col{display:flex;flex-direction:column;gap:var(--s3);min-width:0}');
    const wide = css.replace(/\r\n/g, '\n').match(/@media \(min-width:1024px\)\{\n  \.dbh-top\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(at).toBeGreaterThan(-1);
    expect(wide).toContain('.dbh-top{flex-direction:row;align-items:flex-start;gap:var(--s4)}');
    expect(wide).toContain('.dbh-top>.dbh-answer{flex:1;min-width:0;min-height:var(--h-ctl);display:flex;flex-direction:column;justify-content:center}');
    expect(wide).toContain('.dbh-top .dbh-warn{min-height:var(--h-ctl)}');
    expect(wide).toContain('.dbh-top .dbh-warn .btn{margin-left:0}');
    expect(wide).toContain('.dbh-top .dbh-act{align-items:flex-end}');
    expect(wide).toContain('.dbh-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--s4);align-items:start}');
    expect(readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8')).toContain('From 1024 px the Database screen');
  });

  it('every action stays: check integrity, compact and the rules; each action shows its last run in grey', () => {
    expect(db).toContain('data-dbh-check>');
    expect(db).toContain('id="dbhCompact"');
    expect(db).toContain('Check integrity</button><span class="meta">');
    expect(db).toContain("lastRun(lastOf('compact'))");
    expect(db).toContain('data-dbh-change=');
  });

  it('the runs and the backups moved behind History', () => {
    expect(db).toContain('const historyHtml = () =>');
    expect(db).toContain('runs.map(dbhRun)');
    expect(all).toContain("openSheet({ title: 'History', anchor: e.currentTarget, html: historyHtml() })");
  });
});
