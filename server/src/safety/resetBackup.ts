/**
 * The backup Reset takes before it deletes anything (docs/operations.md, "Backups"; docs/getting-started.md): the same four
 * things the deploy backup holds, in one folder `reset-<date>-<time>` of the backups folder: the database (SQLite's online
 * backup), the stored files (blobs), the vault folder, and the settings the hub was started with (`config.env`, which holds
 * KEY_PEPPER), each file with its sha256 in `SHA256SUMS`. The folder is written under a temporary name and renamed only when
 * every part is on disk and its checksum is written, so a reset never runs against half a backup. Any failure throws; the
 * caller deletes nothing.
 */
import { chmodSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';

export const RESET_BACKUP_PREFIX = 'reset-';

export interface ResetBackup { name: string; dir: string; path: string; files: number; bytes: number }

export const backupDirOf = (c: Pick<Config, 'backupDir' | 'dataDir'>): string => c.backupDir ?? join(c.dataDir, 'backups');

/** Where the next Reset writes, as the confirmation shows it. The name carries the time the reset starts. */
export const resetBackupPlan = (c: Pick<Config, 'backupDir' | 'dataDir'>): { dir: string; name_pattern: string } => ({ dir: backupDirOf(c), name_pattern: `${RESET_BACKUP_PREFIX}<date>-<time>` });

const stampOf = (now: number): string => new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.isFile()) out.push(p);
  }
  return out;
}

const sha256 = (file: string): Promise<string> => new Promise((ok, fail) => {
  const h = createHash('sha256');
  createReadStream(file).on('data', (d) => h.update(d)).on('error', fail).on('end', () => ok(h.digest('hex')));
});

/** The settings the hub runs with that a restore needs and the hub can know. Secrets are in it: the folder and file are owner-only. */
const configText = (c: Config): string => [
  '# Written by Conclave before a Reset. KEY_PEPPER is needed to read every stored key again; keep this file private.',
  `KEY_PEPPER=${c.pepper}`, `PUBLIC_URL=${c.publicUrl}`, `VAULT_ALIAS=${c.vaultAlias}`, `NODE_ENV=${c.production ? 'production' : 'development'}`, '',
].join('\n');

export async function writeResetBackup(db: Db, config: Config, now = Date.now()): Promise<ResetBackup> {
  const root = backupDirOf(config);
  const base = `${RESET_BACKUP_PREFIX}${stampOf(now)}`;
  let name = base;
  let tmp = '';
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try { chmodSync(root, 0o700); } catch { /* not every filesystem keeps modes */ }
    for (let i = 1; existsSync(join(root, name)); i++) name = `${base}-${i}`;
    tmp = join(root, `${name}.partial`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { mode: 0o700 });
    // Keep the backup folder and application-owned secrets out even when the vault contains the data folder.
    const excluded = [root, join(config.dataDir, 'secrets')];
    const outside = (src: string) => excluded.every((path) => {
      const relativePath = relative(path, src);
      return relativePath === '..' || relativePath.startsWith('..' + sep) || isAbsolute(relativePath);
    });
    await sqliteBackup(db, join(tmp, 'agent-hub.db'));
    const blobs = join(config.dataDir, 'blobs');
    if (existsSync(blobs)) cpSync(blobs, join(tmp, 'blobs'), { recursive: true, filter: outside });
    if (!existsSync(config.vaultDir)) throw new Error(`the vault folder ${config.vaultDir} is missing`);
    cpSync(config.vaultDir, join(tmp, 'vault'), { recursive: true, filter: outside });
    writeFileSync(join(tmp, 'config.env'), configText(config), { mode: 0o600 });
    const files = walk(tmp);
    const sums: string[] = [];
    let bytes = 0;
    for (const f of files) { bytes += statSync(f).size; sums.push(`${await sha256(f)}  ${relative(tmp, f).split(sep).join('/')}`); }
    writeFileSync(join(tmp, 'SHA256SUMS'), sums.join('\n') + '\n', { mode: 0o600 });
    renameSync(tmp, join(root, name));
    return { name, dir: root, path: join(root, name), files: files.length + 1, bytes };
  } catch (e) {
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* nothing more to do */ } }
    throw new KeyError('backup_failed', `The backup could not be written, so nothing was deleted: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export const PROJECT_DELETE_BACKUP_PREFIX = 'project-delete-';

/**
 * The backup a project delete takes first (docs/blueprint.md §3, "Deleting a project"): the database only, since a project that
 * may be deleted has no files in the vault. One file `project-delete-<key>-<date>-<time>.db` in the backups folder, written
 * under a temporary name and renamed when whole. Any failure throws backup_failed; the caller deletes nothing.
 */
export async function writeDbBackup(db: Db, config: Pick<Config, 'backupDir' | 'dataDir'>, label: string, now = Date.now()): Promise<{ name: string; dir: string; path: string; bytes: number }> {
  const root = backupDirOf(config);
  const base = `${PROJECT_DELETE_BACKUP_PREFIX}${label.replace(/[^A-Za-z0-9_-]/g, '')}-${stampOf(now)}`;
  let name = `${base}.db`, tmp = '';
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try { chmodSync(root, 0o700); } catch { /* not every filesystem keeps modes */ }
    for (let i = 1; existsSync(join(root, name)); i++) name = `${base}-${i}.db`;
    tmp = join(root, `${name}.partial`);
    rmSync(tmp, { force: true });
    await sqliteBackup(db, tmp);
    const path = join(root, name);
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* as above */ }
    return { name, dir: root, path, bytes: statSync(path).size };
  } catch (e) {
    if (tmp) { try { rmSync(tmp, { force: true }); } catch { /* nothing more to do */ } }
    throw new KeyError('backup_failed', `The backup could not be written, so nothing was deleted: ${e instanceof Error ? e.message : String(e)}`);
  }
}
