import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const db = js.slice(js.indexOf('function dbhHistory('), js.indexOf('/* ---------- account menu:'));
const card = (name: string) => db.split('const ' + name + ' = ')[1]?.split('</section>')[0] ?? '';

describe('Database cards', () => {
  it('puts status and actions with their own data', () => {
    expect(card('healthCard')).toContain('data-dbh-check');
    expect(card('healthCard')).toContain('checkStatus');
    expect(card('storageCard')).toContain('id="dbhCompact"');
    expect(card('storageCard')).toContain('dbhSize(h.file_bytes)');
    for (const label of ['Database', 'Vault store', 'Backups']) expect(card('storageCard')).toContain(label);
    expect(card('recordsCard')).toContain('growthWarning');
    expect(card('recordsCard')).toContain('id="dbhAreas"');
    expect(card('rulesCard')).toContain('built.map');
    expect(card('healthCard')).toContain('data-go="db" data-arg="history"');
  });

  it('stacks cards in reading order and pairs them on wide screens', () => {
    expect(db).toContain('${healthCard}${storageCard}${recordsCard}<div class="dbh-stack">${rulesCard}${dbDanger()}</div>');
    // The screen's own box is dropped, so its cards stand on the page.
    expect(css).toMatch(/#workspaceView:is\([^)]*\[data-view=db\][^)]*\)\{background:none;border:0/);
    expect(css).toContain('.dbh,.dbh-grid,.dbh-stack{display:grid;grid-template-columns:minmax(0,1fr)');
    expect(css).toContain('.dbh-grid{grid-template-columns:repeat(2,minmax(0,1fr))');
  });

  it('keeps the existing maintenance dialogs and the context summary choice', () => {
    expect(db).toContain("post('/db-health/check', { full: true })");
    expect(db).toContain("post('/db-health/compact', { ...proof, summarize_context:");
    expect(db).toContain("pendingLabel: 'Compacting…'");
    expect(db).toContain('data-dbh-change');
  });

  it('opens History under Database and filters out passing scheduled checks by default', () => {
    expect(js).toContain("db: (a) => !a || a === 'history'");
    expect(js).toContain("parent: (a) => a === 'history' ? ['db', ''] : null");
    const body = db.slice(db.indexOf('function dbhHistory('), db.indexOf('VIEWS.db ='));
    const render = new Function(`
      const none = (_icon, text) => text, dbhRun = (r) => '<p>'+r.name+'</p>', kd = (text) => text;
      const kv = (k, v) => k+' '+v;
      ${body}; return dbhHistory;
    `)();
    const { b } = render({ backups: { newest: null } }, [
      { kind: 'check', trigger: 'scheduled', ok: true, name: 'routine pass' },
      { kind: 'check', trigger: 'scheduled', ok: false, name: 'failed check' },
      { kind: 'compact', trigger: 'manual', ok: true, name: 'completed compact' },
    ]);
    expect(b).not.toContain('routine pass');
    expect(b).toContain('failed check');
    expect(b).toContain('completed compact');
    expect(b).toContain('No backups listed.');
    expect(b).not.toContain('7 daily');
    expect(js).toContain('data-go="reset">Delete data…');
  });
});
