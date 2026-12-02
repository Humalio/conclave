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

/**
 * Release 2.0.0's core ledger: 0212 to 0225 with these checksums. 0212 is either 2.0.0's compact baseline (a hub created
 * on 2.0.0) or the retired 0212 of the 1.0 chain (a hub upgraded from 1.0.36, whose rows 0100 to 0211 come before it).
 * 0230_core_baseline.sql creates exactly the schema these leave, with the same seeded rows.
 */
export const RELEASE_2_0: ReadonlyMap<number, readonly string[]> = new Map([
  [212, ['a5cf2df2d55d0b39b08f884795f5c5b6c95126c818644f972cd2c375aee21929', 'ca973446d838d3eab0c00b385f5c2a9c2ca6dc171bd9a4c0eedc5e892c07cd47']],
  [213, ['82040af00941b9a998f819617e119d47201224a0797e9ebbb35b3fd77428558e']],
  [214, ['2ce014d3d60a556c312bb6730a10fd8f66e352f1662c930202063f480b41799d']],
  [215, ['ff3765a71232ac542d2fe28f7ae560d6b2432b49418d604f9250301cd5bae634']],
  [216, ['eaf7e77722748d7e26a1ef23757a6909ae960e473d90c270f1ee2f79e43f3818']],
  [217, ['4362090faa5c3594211e7fb78c4f9ae4e2ec7bae64544c3dd68a070ec8046426']],
  [218, ['e70a0bba6f185b41311c79af5ed62afb7d68d16a5fae1f30374ede9cef6a2831']],
  [219, ['4841a0696c083e0b66071a0cb71d1844bd573c971c751bba136e44d51e236844']],
  [220, ['362e2bc256de5bbd16b88b6562781d76cf3d1b52ad527c12aca89136a79a8e40']],
  [221, ['01ac8374d6e0bcb2987cff53fca7f64f0427c37c29ff70fb20282a501562f8ef']],
  [222, ['496a6068308d2e21f328b037de5efeb4d1cfce486bd90803ba93368d75df87a3']],
  [223, ['1e9184bff99239f5d9a5d50711ab314de9157edb53107d40c7c272dc1beb6518']],
  [224, ['8c5501294e1faa155f6ac7ee0978b5322535df7aa2e09148ddd34319afccb877']],
  [225, ['6418d11b91cbb10704627b26fb99d2a4dcc5c8f55bd61e39e4bba369a1f87246']],
]);
const RELEASE_2_0_LAST = 225;
const RETIRED_0212 = RELEASE_2_0.get(212)![1]!;

function hasModuleLedger(db: Db): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('schema_migrations') WHERE name='module'").get();
}

/** sqlite_master keyed by "type name" with its table and exact SQL; SQLite's own rows and the ledger are left out. */
function schemaSet(db: Db): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all() as { type: string; name: string; tbl_name: string; sql: string | null }[]) {
    if (r.name === 'sqlite_sequence' || /^sqlite_stat\d$/.test(r.name) || r.tbl_name === 'schema_migrations') continue;
    m.set(`${r.type} ${r.name}`, `${r.tbl_name}\n${r.sql === null ? '' : normaliseEol(r.sql)}`);
  }
  return m;
}

/** The definitions inside a CREATE TABLE's parentheses (columns and table constraints), trimmed and sorted. */
function tableParts(sql: string): string[] {
  const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'));
  const parts: string[] = [];
  let depth = 0, quote = '', cur = '';
  for (const ch of body) {
    if (quote) { if (ch === quote) quote = ''; }
    else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '[') quote = ']';
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur.trim());
  return parts.sort();
}

const quoteId = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Rebuild `name` with the baseline's definition, its indexes and triggers, keeping every row and rowid unchanged: the
 * rows are copied back before the indexes and triggers exist, so no trigger fires on them. Foreign keys are off (the
 * caller's job): other tables keep referring to it by name.
 */
function rebuildTable(db: Db, name: string, sql: string, dependents: readonly string[]): void {
  const columns = (db.prepare('SELECT name, type, pk FROM pragma_table_info(?)').all(name) as { name: string; type: string; pk: number }[]);
  const keys = columns.filter((c) => c.pk > 0);
  const rowidAlias = keys.length === 1 && keys[0]!.type.toUpperCase() === 'INTEGER';
  const keepRowid = !rowidAlias && !/\bWITHOUT\s+ROWID\b/i.test(sql);
  const list = columns.map((c) => quoteId(c.name)).join(', ');
  const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM ${quoteId(name)}`).get() as { n: number }).n;
  const before = count();
  const hasSequence = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get();
  const seq = hasSequence ? db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name) as { seq: number } | undefined : undefined;
  const tmp = quoteId(`adopt_${name}`);
  db.exec(`CREATE TEMP TABLE ${tmp} AS SELECT ${keepRowid ? 'rowid AS adopt_rowid, ' : ''}${list} FROM ${quoteId(name)}`);
  db.exec(`DROP TABLE ${quoteId(name)}`);
  db.exec(sql);
  db.exec(`INSERT INTO ${quoteId(name)}(${keepRowid ? 'rowid, ' : ''}${list}) SELECT ${keepRowid ? 'adopt_rowid, ' : ''}${list} FROM temp.${tmp}`);
  db.exec(`DROP TABLE temp.${tmp}`);
  // Indexes and triggers only after the rows are back: an insert trigger (prep_backlog_insert) would rewrite them.
  for (const s of dependents) db.exec(s);
  if (seq) db.prepare('UPDATE sqlite_sequence SET seq=max(seq, ?) WHERE name=?').run(seq.seq, name);
  if (count() !== before) throw new Error(`rebuilding ${name} kept ${count()} of its ${before} rows`);
}

/**
 * Adopt a release 2.0.0 database: record 0230 in place of its core ledger rows, without running the baseline. Done in
 * one BEGIN IMMEDIATE after checking integrity, foreign keys, the recorded 2.0.0 migrations and every object the
 * baseline creates. A hub that came through the 1.0 chain has `tasks` with the baseline's columns in another order;
 * a table that differs only in the order of its definitions is rebuilt with the baseline's, keeping every row, so the
 * schema then equals a fresh hub's. Objects the baseline does not create belong to modules and stay, as do module ledger
 * rows. Anything else is refused with what differs, and nothing is changed.
 */
function adoptRelease20(db: Db, baseline: { f: string; version: number; sql: string; checksum: string }): void {
  const fkWasOn = (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys === 1;
  if (fkWasOn) db.exec('PRAGMA foreign_keys=OFF');
  try { adoptRelease20Locked(db, baseline); } finally { if (fkWasOn) db.exec('PRAGMA foreign_keys=ON'); }
}

function adoptRelease20Locked(db: Db, baseline: { f: string; version: number; sql: string; checksum: string }): void {
  tx(db, () => {
    const core = () => db.prepare(`SELECT version, checksum FROM schema_migrations${hasModuleLedger(db) ? " WHERE module=''" : ''}`).all() as { version: number; checksum: string }[];
    const rows = core();
    if (rows.some((r) => r.version === baseline.version)) return; // Adopted by another process meanwhile.
    const problems: string[] = [];
    const quick = (db.prepare('PRAGMA quick_check').all() as { quick_check: string }[]).map((r) => r.quick_check);
    if (quick.join() !== 'ok') problems.push(`quick_check: ${quick.slice(0, 5).join('; ')}`);
    const fk = db.prepare('PRAGMA foreign_key_check').all() as { table: string; parent: string }[];
    if (fk.length) problems.push(`foreign_key_check: ${fk.length} violation(s), the first in ${fk[0]!.table} (parent ${fk[0]!.parent})`);
    const have = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const [version, sums] of RELEASE_2_0) {
      const sum = have.get(version);
      if (sum === undefined) problems.push(`migration ${version} of release 2.0.0 is not recorded`);
      else if (!sums.includes(sum)) problems.push(`migration ${version} is recorded with another checksum than in release 2.0.0`);
    }
    for (const r of rows) {
      if (r.version > RELEASE_2_0_LAST) problems.push(`migration ${r.version} is recorded but is not part of release 2.0.0`);
      else if (r.version < 212 && have.get(212) !== RETIRED_0212) problems.push(`migration ${r.version} is recorded before the 2.0.0 baseline`);
    }
    const fresh = new DatabaseSync(':memory:');
    let want: Map<string, string>;
    const reorder: { name: string; sql: string; dependents: string[] }[] = [];
    try {
      fresh.exec(baseline.sql);
      want = schemaSet(fresh);
      const actual = schemaSet(db);
      for (const [k, v] of want) {
        const got = actual.get(k);
        if (got === undefined) { problems.push(`missing ${k}`); continue; }
        if (got === v) continue;
        const name = k.slice('table '.length);
        const sql = v.slice(v.indexOf('\n') + 1);
        if (k.startsWith('table ') && JSON.stringify(tableParts(got.slice(got.indexOf('\n') + 1))) === JSON.stringify(tableParts(sql))) {
          const dependents = (fresh.prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid").all(name) as { sql: string }[]).map((r) => r.sql);
          reorder.push({ name, sql, dependents });
        } else problems.push(`differs ${k}`);
      }
    } finally { fresh.close(); }
    if (problems.length) {
      throw new Error(`This database records release 2.0.0 (core schema ${RELEASE_2_0_LAST}) but does not match it, so this release does not adopt it. Nothing was changed.\n  ${problems.slice(0, 20).join('\n  ')}`);
    }
    for (const t of reorder) rebuildTable(db, t.name, t.sql, t.dependents);
    if (reorder.length) {
      const after = schemaSet(db);
      const left = [...want].filter(([k, v]) => after.get(k) !== v).map(([k]) => k);
      if (left.length) throw new Error(`Rebuilding ${reorder.map((t) => t.name).join(', ')} left ${left.join(', ')} unlike the baseline. Nothing was changed.`);
      const fkAfter = db.prepare('PRAGMA foreign_key_check').all().length;
      if (fkAfter) throw new Error(`Rebuilding ${reorder.map((t) => t.name).join(', ')} left ${fkAfter} foreign key violation(s). Nothing was changed.`);
    }
    if (!hasModuleLedger(db)) {
      db.exec(`ALTER TABLE schema_migrations RENAME TO schema_migrations_old;
        CREATE TABLE schema_migrations (
          version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
          module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version));
        INSERT INTO schema_migrations(version,name,applied_at,checksum) SELECT version,name,applied_at,checksum FROM schema_migrations_old;
        DROP TABLE schema_migrations_old;`);
    }
    const dropped = db.prepare("DELETE FROM schema_migrations WHERE module=''").run().changes;
    db.prepare('INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (?,?,?,?)')
      .run(baseline.version, baseline.f, Date.now(), baseline.checksum);
    const rebuilt = reorder.length ? `; rebuilt ${reorder.map((t) => t.name).join(', ')} with the baseline's column order` : '';
    console.warn(`[db] adopted a release 2.0.0 database: recorded ${baseline.f} in place of ${dropped} core migration rows${rebuilt}`);
  });
}

/** Apply the shipped core migrations after validating their manifest. */
export function migrate(db: Db): void {
  const migrations = readCoreMigrations(migrationsDir());
  const ledgerExists = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get();
  const oldLedger = 'This database predates the supported core schema 230. See docs/getting-started.md.';
  const first = migrations[0]!;
  if (ledgerExists) {
    const versions = (db.prepare(`SELECT version FROM schema_migrations${hasModuleLedger(db) ? " WHERE module=''" : ''}`).all() as { version: number }[]).map((r) => r.version);
    if (versions.includes(RELEASE_2_0_LAST) && !versions.includes(first.version)) adoptRelease20(db, first);
  }
  if (ledgerExists && !hasModuleLedger(db)) {
    throw new Error(oldLedger);
  }
  const recorded = ledgerExists
    ? db.prepare("SELECT version, name, checksum FROM schema_migrations WHERE module=''").all() as {
        version: number; name: string; checksum: string;
      }[]
    : [];
  const applied = new Map(recorded.map((row) => [row.version, row]));
  // A database a newer build migrated may have lost columns this build reads: the way back is the backup taken before the upgrade.
  const newer = recorded.filter((row) => !migrations.some((m) => m.version === row.version) && row.version > migrations.at(-1)!.version);
  if (newer.length) {
    throw new Error(`This database was upgraded by a newer hub (core migration ${newer.map((r) => r.name).join(', ')}). Nothing was changed. Run the newer hub, or restore the backup taken before the upgrade (docs/operations.md).`);
  }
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
