import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, migrationChecksum, validateCoreMigrations } from '../src/db/db.js';

const shipped = fileURLToPath(new URL('../src/db/migrations/', import.meta.url));
const baseline = '0230_core_baseline.sql';

describe('the packaged core baseline', () => {
  it('initializes a fresh database and preserves its ledger and data on the next start', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      const ledger = db.prepare('SELECT * FROM schema_migrations').all();
      expect(ledger).toEqual([
        expect.objectContaining({ module: '', version: 230, name: baseline }),
        expect.objectContaining({ module: '', version: 231, name: '0231_knowledge_section_progress.sql' }),
        expect.objectContaining({ module: '', version: 232, name: '0232_blueprint_contrary_evidence.sql' }),
      ]);
      db.exec("INSERT INTO machines(id,name,created_at) VALUES ('test-pc','Test PC',1)");
      migrate(db);
      expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger);
      expect(db.prepare('SELECT id FROM machines').all()).toEqual([{ id: 'test-pc' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('reopens a section recorded as complete after receiving only its prefix', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const sql = readFileSync(join(shipped, baseline), 'utf8');
      db.exec(`CREATE TABLE schema_migrations (
        version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
        module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version)
      );`);
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES (?,?,?,?,?)')
        .run('', 230, baseline, 1, migrationChecksum(sql));
      db.exec(`
        INSERT INTO kg_sections(file_id,anchor,heading,rev,hash,start,"end",tokens_est,indexed_hash)
          VALUES ('file','split','Split','rev','h1',0,26000,6500,'h1'),
                 ('file','whole','Whole','rev','h2',26000,26004,1,'h2');
        INSERT INTO kg_note_state(file_id,coverage) VALUES ('file','current');
        INSERT INTO projects(id,key,name,kind,created_by_kind,created_at,updated_at)
          VALUES ('prj_legacy','LEGACY','Legacy','research','operator',1,1);
        INSERT INTO bp_links(project_id,from_key,to_key,rel,created_by_kind,created_at,pin)
          VALUES ('prj_legacy','F-L1-01','PAP-1/C1','evidence','operator',2,'{"rev":1}');
      `);
      db.prepare("INSERT INTO kg_jobs(id,type,priority,tier,scope_ref,dedupe_key,state,input_json,created_at,updated_at) VALUES ('job','index_note',1,'light','file','index_note:file','done',?,1,1)")
        .run(JSON.stringify({ sections: [{ anchor: 'split', hash: 'h1', truncated: true }] }));
      migrate(db);
      expect(db.prepare("SELECT anchor,indexed_hash,indexed_offset FROM kg_sections ORDER BY anchor").all())
        .toEqual([{ anchor: 'split', indexed_hash: null, indexed_offset: 0 }, { anchor: 'whole', indexed_hash: 'h2', indexed_offset: 0 }]);
      expect(db.prepare("SELECT coverage FROM kg_note_state WHERE file_id='file'").get()).toEqual({ coverage: 'stale' });
      expect(db.prepare("SELECT rel,created_at,pin FROM bp_links WHERE project_id='prj_legacy'").all())
        .toEqual([{ rel: 'evidence', created_at: 2, pin: '{"rev":1}' }]);
    } finally { db.close(); }
  });

  it('refuses a pre-baseline ledger without applying the baseline', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER, name TEXT, checksum TEXT, module TEXT);
        INSERT INTO schema_migrations VALUES (225, 'prior.sql', 'prior', '');
      `);
      expect(() => migrate(db)).toThrow(/predates the supported core schema 230/);
      expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 225 }]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='machines'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('refuses an untracked database without changing it', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec("CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES ('kept')");
      expect(() => migrate(db)).toThrow(/no recorded migrations/);
      expect(db.prepare('SELECT value FROM sample').get()).toEqual({ value: 'kept' });
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('refuses missing and altered SQL in the packaged migration directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conclave-migrations-'));
    try {
      cpSync(shipped, dir, { recursive: true });
      expect(() => validateCoreMigrations(dir)).not.toThrow();
      rmSync(join(dir, baseline));
      expect(() => validateCoreMigrations(dir)).toThrow(/missing core baseline/);
      writeFileSync(join(dir, baseline), 'SELECT 1;\n');
      expect(() => validateCoreMigrations(dir)).toThrow(/does not match its manifest checksum/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses the same checksum with LF and CRLF', () => {
    expect(migrationChecksum('SELECT 1;\r\n')).toBe(migrationChecksum('SELECT 1;\n'));
  });
});
