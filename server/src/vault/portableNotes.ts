import { constants, type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import { reservedOf } from '../policy/engine.js';
import { sha256Hex } from '../util/crypto.js';
import { MIRROR_FOLDER } from '../mirror/folder.js';
import type { Vault } from './vault.js';
import type { FileRow, RevisionEvent } from './store.js';
import { portableHeader, PORTABLE_BYTES } from './portableMarkdown.js';

interface Binding { reference_id: string; portable_id: string; last_path: string; physical_id: string | null; verified_revision: string | null }
interface Candidate { file_id: string; path: string; physical_id: string | null; revision: string }
interface Snapshot { bytes: Buffer; physical: string | null; revision: string; stamp: string }
const stamp = (s: BigIntStats) => [s.dev,s.ino,s.birthtimeNs,s.mtimeNs,s.ctimeNs,s.size,s.nlink].join('/');
export class PortableNotes {
  constructor(private db: Db, private vault: Vault) {}

  safePath(path: string): boolean {
    const rel = path.split('/');
    try { this.vault.normalise(this.vault.virtual(rel)); } catch { return false; }
    return /\.md$/i.test(path) && rel[0]?.toLowerCase() !== MIRROR_FOLDER.toLowerCase() && !reservedOf(this.vault.virtual(rel));
  }

  /** Verify both the content and the filesystem identity from one open file. Unsupported filesystems require confirmation after a move. */
  snapshot(path: string): Snapshot | null {
    if (!this.safePath(path)) return null;
    const abs = resolve(this.vault.root, ...path.split('/'));
    let fd: number | undefined;
    try {
      if (realpathSync.native(abs) !== abs) return null;
      fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const s = fstatSync(fd,{ bigint:true });
      if (!s.isFile() || s.size > BigInt(PORTABLE_BYTES) || s.nlink !== 1n) return null;
      const bytes = Buffer.alloc(Number(s.size));
      let at = 0;
      while (at < bytes.length) {
        const n = readSync(fd,bytes,at,bytes.length-at,at);
        if (!n) return null;
        at += n;
      }
      const end = fstatSync(fd,{bigint:true});
      const entry = lstatSync(abs,{bigint:true});
      if (realpathSync.native(abs) !== abs || !entry.isFile() || stamp(end) !== stamp(s) || stamp(entry) !== stamp(end)) return null;
      return { bytes, stamp: stamp(s), revision: 'sha256:' + sha256Hex(bytes),
        physical: s.ino > 0n && s.birthtimeNs > 0n ? [s.dev,s.ino,s.birthtimeNs].join('/') : null };
    } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
  }

  binding(ref: string): Binding | undefined {
    return this.db.prepare('SELECT * FROM task_note_identities WHERE reference_id=?').get(ref) as Binding | undefined;
  }
  retainedHistory(file: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM portable_note_histories WHERE file_id=?').get(file);
  }
  managed(file: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM task_knowledge k JOIN task_note_identities i ON i.reference_id=k.id WHERE k.file_id=? LIMIT 1').get(file);
  }
  unchanged(file: FileRow): boolean {
    const row = this.db.prepare('SELECT stat_stamp FROM vault_note_markers WHERE file_id=? AND revision=?').get(file.id,file.current_revision) as {stat_stamp:string}|undefined;
    if (!row) return false;
    const abs = resolve(this.vault.root,...file.path.split('/'));
    try { return realpathSync.native(abs) === abs && stamp(lstatSync(abs,{bigint:true})) === row.stat_stamp; } catch { return false; }
  }
  unavailable(file: string): void {
    this.db.prepare('DELETE FROM vault_note_markers WHERE file_id=?').run(file);
    this.db.prepare('UPDATE task_note_identities SET verified_revision=NULL WHERE reference_id IN (SELECT id FROM task_knowledge WHERE file_id=?)').run(file);
  }
  replaced(file: FileRow, revision: string): boolean {
    const s = this.snapshot(file.path);
    if (!s || s.revision !== revision) return true;
    const bindings = this.db.prepare(`SELECT i.physical_id, i.portable_id FROM task_note_identities i JOIN task_knowledge k
      ON k.id=i.reference_id WHERE k.file_id=?`).all(file.id) as {physical_id:string|null;portable_id:string}[];
    const marker = portableHeader(s.bytes)?.id;
    return bindings.length > 0 && !bindings.some(b => b.physical_id ? b.physical_id === s.physical :
      b.portable_id === marker && file.current_revision === revision && this.unchanged(file));
  }
  register(ref: string, marker: string, file: FileRow, s: Snapshot): void {
    this.db.prepare('INSERT INTO task_note_identities(reference_id,portable_id,last_path,physical_id,verified_revision) VALUES (?,?,?,?,?)')
      .run(ref,marker,file.path,s.physical,s.revision);
    this.db.prepare('INSERT OR IGNORE INTO portable_note_histories(file_id) VALUES(?)').run(file.id);
    this.record(file.id,marker,s);
  }
  private record(file: string, marker: string, s: Snapshot): void {
    this.db.prepare(`INSERT INTO vault_note_markers(file_id,portable_id,physical_id,revision,stat_stamp) VALUES(?,?,?,?,?)
      ON CONFLICT(file_id) DO UPDATE SET portable_id=excluded.portable_id,physical_id=excluded.physical_id,revision=excluded.revision,stat_stamp=excluded.stat_stamp`)
      .run(file,marker,s.physical,s.revision,s.stamp);
  }
  candidates(marker: string): Candidate[] {
    return this.db.prepare(`SELECT m.file_id,f.path,m.physical_id,m.revision FROM vault_note_markers m JOIN files f ON f.id=m.file_id
      WHERE m.portable_id=? AND f.current_revision=m.revision AND f.deleted_at IS NULL ORDER BY f.path`).all(marker) as unknown as Candidate[];
  }

  observe(e: RevisionEvent): void {
    if (!/\.md$/i.test(e.path) && !this.managed(e.fileId)) return;
    if (!(e.bytes && e.bytes.length <= PORTABLE_BYTES && e.bytes.includes('conclave_note_id')) && !this.managed(e.fileId)) {
      this.db.prepare('DELETE FROM vault_note_markers WHERE file_id=?').run(e.fileId);
      return;
    }
    const s = e.op !== 'delete' ? this.snapshot(e.path) : null;
    const marker = s?.revision === e.revision ? portableHeader(s.bytes)?.id : null;
    tx(this.db, () => {
      if (marker && s) this.record(e.fileId,marker,s);
      else this.db.prepare('DELETE FROM vault_note_markers WHERE file_id=?').run(e.fileId);
      const bindings = this.db.prepare(`SELECT i.* FROM task_note_identities i JOIN task_knowledge k ON k.id=i.reference_id WHERE k.file_id=?`)
        .all(e.fileId) as unknown as Binding[];
      for (const b of bindings) {
        const trustedWrite = e.origin === 'platform' && b.verified_revision !== null;
        const sameFile = s?.physical && b.physical_id === s.physical && b.last_path === e.path;
        if (marker === b.portable_id && s && (trustedWrite || sameFile)) {
          this.db.prepare('UPDATE task_note_identities SET last_path=?,physical_id=?,verified_revision=? WHERE reference_id=?')
            .run(e.path,s.physical,s.revision,b.reference_id);
        } else this.db.prepare('UPDATE task_note_identities SET verified_revision=NULL WHERE reference_id=?').run(b.reference_id);
      }
    });
  }

  rebind(b: Binding, candidate: Candidate, s: Snapshot): void {
    const changed = this.db.prepare('UPDATE OR IGNORE task_knowledge SET file_id=? WHERE id=?').run(candidate.file_id,b.reference_id);
    if (!changed.changes) throw new KeyError('conflict','This task already links that note and section.');
    this.db.prepare('INSERT OR IGNORE INTO portable_note_histories(file_id) VALUES(?)').run(candidate.file_id);
    this.db.prepare('UPDATE task_note_identities SET last_path=?,physical_id=?,verified_revision=? WHERE reference_id=?')
      .run(candidate.path,s.physical,s.revision,b.reference_id);
  }

  /** Separate file history stays with each file. A portable ID alone never moves a task reference. Two cases rebind:
   *  - a rename in the same folder: the same physical file under a new name, and nothing left at the old path;
   *  - a replacing save (an editor that writes a new file and renames it over the note): a new file at the very path the
   *    reference last saw, with the same marker, while the file it was linked to is gone. Editing in place could change the
   *    note just as much, so this trusts nothing the path did not already have. */
  reconcile(): void {
    const missing = this.db.prepare(`SELECT i.*, k.file_id AS file_id, f.deleted_at AS gone FROM task_note_identities i
      JOIN task_knowledge k ON k.id=i.reference_id LEFT JOIN files f ON f.id=k.file_id WHERE i.verified_revision IS NULL`)
      .all() as unknown as (Binding & { file_id: string | null; gone: number | null })[];
    for (const b of missing) {
      const cs = this.candidates(b.portable_id), c = cs[0];
      if (cs.length !== 1 || !c) continue;
      const resaved = c.path === b.last_path && c.file_id !== b.file_id && b.gone !== null;
      if (!resaved) {
        if (b.physical_id === null || c.physical_id !== b.physical_id || dirname(c.path) !== dirname(b.last_path) || c.path === b.last_path) continue;
        try { lstatSync(join(this.vault.root,...b.last_path.split('/'))); continue; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') continue; }
      }
      const s = this.snapshot(c.path);
      if (!s || (!resaved && s.physical !== b.physical_id) || s.revision !== c.revision || portableHeader(s.bytes)?.id !== b.portable_id) continue;
      try { tx(this.db, () => this.rebind(b,c,s)); }
      catch (e) { if (!(e instanceof KeyError && e.code === 'conflict')) throw e; }
    }
  }

  /** After a task reference is removed: the file it was linked to stops keeping its own history row (so a later file at its
   *  path may reuse the row) once no task reference names that file. A former file of a reference that moved keeps its row:
   *  the revision the task cited lives there, and nothing links the reference back to it. */
  prune(file: string | null): number {
    if (!file) return 0;
    return Number(this.db.prepare('DELETE FROM portable_note_histories WHERE file_id=? AND NOT EXISTS (SELECT 1 FROM task_knowledge WHERE file_id=?)')
      .run(file, file).changes);
  }
}
