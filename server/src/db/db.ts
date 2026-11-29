import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '../util/crypto.js';

export type Db = DatabaseSync;

const here = dirname(fileURLToPath(import.meta.url));
/** Migrations live in src/db/migrations; the build copies them to dist/db/migrations. */
function migrationsDir(): string { return join(here, 'migrations'); }

export function openDb(file: string, beforeMigrate?: (db: Db) => void): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;`);
  try {
    beforeMigrate?.(db);
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Line endings normalised to LF, so CRLF and LF checkouts of a migration hash the same. */
function normaliseEol(sql: string): string { return sql.replace(/\r\n/g, '\n'); }

/** Checksum of a migration's text, independent of its line endings. */
export function migrationChecksum(sql: string): string { return sha256Hex(normaliseEol(sql)); }

const CORE_BASELINE = '0230_core_baseline.sql';

function readCoreMigrations(dir: string) {
  const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  if (files[0] !== CORE_BASELINE) {
    throw new Error(`missing core baseline ${CORE_BASELINE} in ${dir}`);
  }
  const migrations = files.map((f) => {
    const sql = normaliseEol(readFileSync(join(dir, f), 'utf8'));
    return { f, version: Number(f.slice(0, 4)), sql, checksum: migrationChecksum(sql) };
  });
  if (new Set(migrations.map((m) => m.version)).size !== files.length) throw new Error('duplicate core migration version');
  const manifest: Record<string, string> = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const packaged = new Map(migrations.map((m) => [m.f, m.checksum]));
  for (const [file, checksum] of Object.entries(manifest)) {
    if (!packaged.has(file)) throw new Error(`required core migration ${file} is missing from ${dir}`);
    if (packaged.get(file) !== checksum) throw new Error(`core migration ${file} does not match its manifest checksum`);
  }
  for (const file of packaged.keys()) {
    if (!Object.hasOwn(manifest, file)) throw new Error(`core migration ${file} is absent from the manifest`);
  }
  return migrations;
}

export function validateCoreMigrations(dir: string): void {
  readCoreMigrations(dir);
}

/** Apply the shipped core migrations after validating their manifest. */
export function migrate(db: Db): void {
  const migrations = readCoreMigrations(migrationsDir());
  const ledgerExists = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get();
  const oldLedger = 'This database predates the supported core schema 230. See docs/getting-started.md.';
  const first = migrations[0]!;
  if (ledgerExists && !db.prepare("SELECT 1 FROM pragma_table_info('schema_migrations') WHERE name='module'").get()) {
    throw new Error(oldLedger);
  }
  const recorded = ledgerExists
    ? db.prepare("SELECT version, name, checksum FROM schema_migrations WHERE module=''").all() as {
        version: number; name: string; checksum: string;
      }[]
    : [];
  const applied = new Map(recorded.map((row) => [row.version, row]));
  if (!applied.size) {
    const object = db.prepare(`SELECT 1 FROM sqlite_schema
      WHERE substr(name, 1, 7) <> 'sqlite_' AND tbl_name <> 'schema_migrations' LIMIT 1`).get();
    if (object) throw new Error('The database has schema objects but no recorded migrations. Nothing was changed.');
  } else if (recorded.some((row) => row.version < first.version) || !applied.has(first.version)) {
    throw new Error(oldLedger);
  }

  if (!ledgerExists) db.exec(`CREATE TABLE schema_migrations (
    version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
    module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version))`);
  const pending: typeof migrations = [];
  for (const migration of migrations) {
    const prev = applied.get(migration.version);
    if (prev === undefined) { pending.push(migration); continue; }
    if (prev.name !== migration.f || prev.checksum !== migration.checksum) throw new Error(`migration ${migration.f} changed after it was applied`);
  }
  for (const m of pending) {
    // A migration that rebuilds a table other tables reference (SQLite cannot change a CHECK in place) has the line
    // "-- migrate: foreign_keys off": foreign keys are off while it runs (the pragma is a no-op inside a transaction),
    // and foreign_key_check must find no violation the migration made before it commits. Orphans that were there before
    // (in any table) are logged, not fatal: an old stray row elsewhere must not stop the hub from starting.
    const fkOff = /^-- migrate: foreign_keys off$/m.test(m.sql);
    const fkWasOn = fkOff && (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
    if (fkWasOn) db.exec('PRAGMA foreign_keys=OFF');
    try {
      tx(db, () => {
        // Counted per (table, parent table): a rebuilt table may renumber its rowids and its foreign keys.
        const fkCount = (): Map<string, number> => {
          const n = new Map<string, number>();
          for (const r of db.prepare('PRAGMA foreign_key_check').all() as Record<string, unknown>[]) { const k = `${r.table}|${r.parent}`; n.set(k, (n.get(k) ?? 0) + 1); }
          return n;
        };
        const before = fkOff ? fkCount() : null;
        if (before?.size) console.warn(`[db] ${[...before.values()].reduce((a, b) => a + b, 0)} foreign key violation(s) predate migration ${m.f}; left as they are`);
        db.exec(m.sql);
        if (before) {
          const added = [...fkCount()].reduce((a, [k, n]) => a + Math.max(0, n - (before.get(k) ?? 0)), 0);
          if (added) throw new Error(`migration ${m.f} left ${added} new foreign key violation(s)`);
        }
        db.prepare('INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (?,?,?,?)')
          .run(m.version, m.f, Date.now(), m.checksum);
      });
    } finally {
      if (fkWasOn) db.exec('PRAGMA foreign_keys=ON');
    }
  }
}

/**
 * Install the migrations shipped by a registered module, even if its routes and tools are switched off.
 */
export function migrateModule(db: Db, id: string, dir: URL, files: readonly string[]): void {
  const pending = [...files].sort().map((file) => {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file)) throw new Error(`invalid migration name: ${id}/${file}`);
    const sql = normaliseEol(readFileSync(new URL(file, dir), 'utf8'));
    return { version: Number(file.slice(0, 4)), name: `${id}/${file}`, sql, checksum: migrationChecksum(sql) };
  });
  if (new Set(pending.map((m) => m.version)).size !== pending.length) throw new Error(`duplicate migration version in ${id}`);
  tx(db, () => {
    const recorded = db.prepare('SELECT name, checksum FROM schema_migrations WHERE module=? AND version=?');
    const record = db.prepare('INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES (?,?,?,?,?)');
    for (const m of pending) {
      const prev = recorded.get(id, m.version);
      if (prev) {
        if (prev.name !== m.name || prev.checksum !== m.checksum) throw new Error(`migration ${m.name} changed after it was applied`);
        continue;
      }
      db.exec(m.sql);
      record.run(id, m.version, m.name, Date.now(), m.checksum);
    }
  });
}

/** Run fn in a transaction (BEGIN IMMEDIATE so writers serialize cleanly). */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
