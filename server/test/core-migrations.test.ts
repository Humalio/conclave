import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
      expect(ledger).toEqual([expect.objectContaining({ module: '', version: 230, name: baseline })]);
      db.exec("INSERT INTO machines(id,name,created_at) VALUES ('test-pc','Test PC',1)");
      migrate(db);
      expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger);
      expect(db.prepare('SELECT id FROM machines').all()).toEqual([{ id: 'test-pc' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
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
