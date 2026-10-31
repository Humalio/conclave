/**
 * Migration 0201 (see the optional module documentation): two-factor is optional. An external user who never set it up is no longer
 * asked for it; whoever has it keeps it, and a colleague the admin asked for it is still asked.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/db/db.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'core-212');

describe('migration 0201: two-factor is optional', () => {
  it('stops asking only the external users who never set it up', () => {
    const before = mkdtempSync(join(tmpdir(), 'tfa-0201-'));
    for (const f of readdirSync(MIGRATIONS)) if (/^\d{4}_.+\.sql$/.test(f) && Number(f.slice(0, 4)) < 201) copyFileSync(join(MIGRATIONS, f), join(before, f));
    const db = new DatabaseSync(join(before, 'x.db'));
    db.exec('PRAGMA foreign_keys=ON');
    migrate(db, before);
    const add = (id: string, external: number, required: number, secret: string | null) => db.prepare(
      "INSERT INTO admin_users(id,username,password_hash,status,created_at,role,external,totp_required,totp_secret) VALUES (?,?,'h','active',1,'member',?,?,?)").run(id, id, external, required, secret);
    add('ext-never', 1, 1, null);
    add('ext-enrolled', 1, 1, 'SECRET');
    add('col-asked', 0, 1, null);
    add('col-own', 0, 0, 'SECRET');
    migrate(db, MIGRATIONS);
    expect(db.prepare('SELECT id, totp_required r, totp_secret s FROM admin_users ORDER BY id').all().map((x) => ({ ...x }))).toEqual([
      { id: 'col-asked', r: 1, s: null },
      { id: 'col-own', r: 0, s: 'SECRET' },
      { id: 'ext-enrolled', r: 1, s: 'SECRET' },
      { id: 'ext-never', r: 0, s: null },
    ]);
    db.close();
  });
});
