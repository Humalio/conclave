/**
 * Read-only vault provider for Phase 1 (SPECIFICATION F5). The vault is a folder on the
 * server (an Obsidian vault). Paths are "/<alias>/<relative path>". Every path is
 * normalised, confined to the vault root (no "..", no symlink escape) and checked for
 * hidden folders before anything touches the disk.
 */
import { promises as fs, realpathSync, existsSync } from 'node:fs';
import { join, relative, sep, isAbsolute } from 'node:path';
import { sha256Hex } from '../util/crypto.js';

export const DEFAULT_HIDDEN = ['.obsidian', '.trash', '.git', '.stfolder', '.stversions', '.sync', '.syncthing', '.DS_Store', '.hub-tmp', 'shares', 'secrets', '.conclave-demo'];
export const MAX_READ_BYTES = 90_000;

export class VaultError extends Error {
  constructor(public readonly code: 'invalid_path' | 'denied' | 'too_large' | 'invalid_argument' | 'conflict' | 'not_found' | 'lockdown' | 'patch_failed' | 'binary', message: string, public readonly extra?: Record<string, unknown>) { super(message); }
}

/** Longest name the file systems under a vault hold (bytes of UTF-8 on Linux; Windows counts UTF-16 units, never more). */
export const MAX_NAME_BYTES = 255;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Bidirectional embedding, override and isolate controls: a name using them reads differently from how it is stored. */
const BIDI_NAME = /[\u202a-\u202e\u2066-\u2069]/;
/** Embedding and override controls only: the isolates (U+2066 to U+2069) are what right-to-left text is properly written with. */
const BIDI_TEXT = /[\u202a-\u202e]/;

/**
 * Why a text an agent writes cannot be stored as it is, or null. Each case would otherwise be stored silently changed
 * (an unpaired surrogate becomes U+FFFD in UTF-8), unreadable as text (NUL) or able to make text read differently from
 * how it is stored (a bidirectional override).
 */
export function textProblem(text: string): string | null {
  const lone = text.search(LONE_SURROGATE);
  if (lone >= 0) return `The text contains an unpaired surrogate at character ${lone} (not valid Unicode; stored as UTF-8 it would silently become U+FFFD). Remove or replace it.`;
  if (text.includes('\u0000')) return 'The text contains a NUL character (U+0000). A file with NUL is binary, and file_read could not show it as text. Remove it.';
  if (BIDI_TEXT.test(text)) return 'The text contains a bidirectional embedding or override character (U+202A to U+202E), which can make text read differently from how it is stored. Remove it.';
  return null;
}

export interface Entry { name: string; path: string; type: 'file' | 'folder'; size: number | null; modified: number; }

export class Vault {
  readonly root: string;
  constructor(rootDir: string, readonly alias: string, private readonly hidden: string[] = DEFAULT_HIDDEN) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(alias) || alias === 'shares') throw new Error(`invalid vault alias "${alias}"`);
    this.root = realpathSync(rootDir);
    this.hiddenLower = new Set(hidden.map((h) => h.toLowerCase()));
  }

  /** Normalise a virtual path to "/<alias>/a/b" and its relative segments. Throws invalid_path. */
  normalise(virtualPath: string): { path: string; rel: string[] } {
    if (typeof virtualPath !== 'string' || virtualPath.length === 0 || virtualPath.length > 1024) throw new VaultError('invalid_path', 'path is required');
    if (/[\x00-\x1f]/.test(virtualPath)) throw new VaultError('invalid_path', 'control characters are not allowed');
    const p = virtualPath.normalize('NFC').replace(/\\/g, '/');
    const segs = p.split('/').filter((s) => s.length > 0 && s !== '.');
    if (segs[0] !== this.alias) throw new VaultError('invalid_path', `paths start with /${this.alias}/`);
    const rel = segs.slice(1);
    for (const s of rel) {
      if (Buffer.byteLength(s, 'utf8') > MAX_NAME_BYTES) throw new VaultError('invalid_path', `a name is at most ${MAX_NAME_BYTES} bytes of UTF-8 (this one is ${Buffer.byteLength(s, 'utf8')}): shorten it`);
      if (s === '..') throw new VaultError('invalid_path', '".." is not allowed');
      if (/^[a-zA-Z]:$/.test(s) || s.includes(':')) throw new VaultError('invalid_path', 'drive letters and ":" are not allowed');
      // Windows drops trailing dots and spaces, so ".obsidian." or "secret.md " would reach ".obsidian" or "secret.md"
      // past the hidden-folder check and path rules. Refused on every platform so a path means the same everywhere.
      if (/[. ]$/.test(s)) throw new VaultError('invalid_path', 'a name cannot end with a dot or a space');
      if (this.isHidden(s)) throw new VaultError('denied', 'not allowed, or does not exist');
    }
    return { path: '/' + [this.alias, ...rel].join('/'), rel };
  }

  /**
   * Names a NEW file or folder may not have: an unpaired surrogate (the disk would store U+FFFD) or a bidirectional control (spoofing).
   * Checked where a path is created, never where an existing one is read, so a file that already has such a name stays reachable.
   */
  assertNewName(rel: string[]): void {
    for (const s of rel) {
      if (LONE_SURROGATE.test(s)) throw new VaultError('invalid_path', 'a name cannot contain an unpaired surrogate (not valid Unicode: the disk would store a different name)');
      if (BIDI_NAME.test(s)) throw new VaultError('invalid_path', 'a name cannot contain bidirectional control characters (U+202A to U+202E, U+2066 to U+2069): the name would read differently from how it is stored');
    }
  }

  /** Hidden from agents: configured names, hub temp files, and names ending in a dot or space (unreachable by path, see normalise). */
  isHidden(segment: string): boolean { return this.hidden.includes(segment) || this.hiddenLower.has(segment.toLowerCase()) || segment.endsWith('.hub-tmp') || /[. ]$/.test(segment); }
  private readonly hiddenLower: Set<string>;

  /** Whether a normalised vault path exists on disk (no symlink checks; for warnings only, never for access). */
  exists(virtualPath: string): boolean { try { return existsSync(join(this.root, ...this.normalise(virtualPath).rel)); } catch { return false; } }

  /** Resolve to a real absolute path inside the root, following symlinks safely. */
  async resolve(rel: string[]): Promise<string> {
    const abs = join(this.root, ...rel);
    let real: string;
    try { real = await fs.realpath(abs); } catch { throw new VaultError('denied', 'not allowed, or does not exist'); }
    const r = relative(this.root, real);
    if (r !== '' && (r.startsWith('..') || isAbsolute(r) || r.split(sep).includes('..'))) throw new VaultError('denied', 'not allowed, or does not exist');
    for (const s of r.split(sep)) if (s && this.isHidden(s)) throw new VaultError('denied', 'not allowed, or does not exist');
    // On a case-insensitive file system "SECRET.md" opens "secret.md", but path rules compare names exactly. A path
    // that reaches a file only through a case difference is refused, so a rule on the real name cannot be sidestepped.
    if (real !== abs && real.toLowerCase() === abs.toLowerCase()) throw new VaultError('denied', 'not allowed, or does not exist');
    return real;
  }

  virtual(rel: string[]): string { return '/' + [this.alias, ...rel].join('/'); }

  async list(rel: string[]): Promise<Entry[]> {
    const dir = await this.resolve(rel);
    const st = await fs.stat(dir);
    if (!st.isDirectory()) throw new VaultError('invalid_argument', 'not a folder');
    const out: Entry[] = [];
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      if (this.isHidden(d.name)) continue;
      const childRel = [...rel, d.name];
      try {
        const real = await this.resolve(childRel);
        const s = await fs.stat(real);
        out.push({ name: d.name, path: this.virtual(childRel), type: s.isDirectory() ? 'folder' : 'file', size: s.isDirectory() ? null : s.size, modified: Math.round(s.mtimeMs) });
      } catch { /* escapes the root or vanished: skip */ }
    }
    return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
  }

  async stat(rel: string[]): Promise<{ path: string; type: 'file' | 'folder'; size: number | null; modified: number; revision: string | null; is_text: boolean | null }> {
    const real = await this.resolve(rel);
    const s = await fs.stat(real);
    if (s.isDirectory()) return { path: this.virtual(rel), type: 'folder', size: null, modified: Math.round(s.mtimeMs), revision: null, is_text: null };
    const buf = s.size <= 16 * 1024 * 1024 ? await fs.readFile(real) : null;
    return { path: this.virtual(rel), type: 'file', size: s.size, modified: Math.round(s.mtimeMs), revision: buf ? `sha256:${sha256Hex(buf)}` : null, is_text: buf ? isText(buf) : null };
  }

  /** sha256 revision of a file up to maxBytes (default 1 MB), else null. */
  async revisionOf(rel: string[], maxBytes = 1024 * 1024): Promise<string | null> {
    try {
      const real = await this.resolve(rel);
      const s = await fs.stat(real);
      if (!s.isFile() || s.size > maxBytes) return null;
      return `sha256:${sha256Hex(await fs.readFile(real))}`;
    } catch { return null; }
  }

  /** Notes (.md, <= 2 MB, at most 2000 scanned) whose text links to [[name]] or [[name|...]]. */
  async linkedFrom(rel: string[], canRead: (virtualPath: string) => boolean): Promise<string[]> {
    const name = (rel[rel.length - 1] ?? '').replace(/.md$/i, '');
    if (!name) return [];
    const needles = [`[[${name}]]`, `[[${name}|`];
    const out: string[] = [];
    let scanned = 0;
    for await (const f of this.walk([], 20000, { agent: true })) {
      if (!/.md$/i.test(f.rel[f.rel.length - 1]!) || f.size > 2 * 1024 * 1024) continue;
      if (++scanned > 2000) break;
      const vp = this.virtual(f.rel);
      if (!canRead(vp)) continue;
      try {
        const text = await fs.readFile(await this.resolve(f.rel), 'utf8');
        if (needles.some((n) => text.includes(n))) out.push(vp);
      } catch { /* vanished */ }
    }
    return out.sort();
  }

  /** The whole file as bytes (hub-internal use, such as appending to a log note); not_found when it does not exist. */
  async readBytes(rel: string[]): Promise<Buffer> {
    // resolve() refuses a missing file like a forbidden one; here the difference matters (a log note not created yet).
    try { await fs.lstat(join(this.root, ...rel)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new VaultError('not_found', 'no such file'); throw e; }
    return fs.readFile(await this.resolve(rel));
  }
  async read(rel: string[], offset = 0, length = MAX_READ_BYTES, inspect?: (text: string) => void, max = MAX_READ_BYTES): Promise<{ path: string; revision: string; size: number; offset: number; content: string; truncated: boolean }> {
    if (!Number.isInteger(offset) || offset < 0) throw new VaultError('invalid_argument', 'offset must be a non-negative integer');
    if (!Number.isInteger(length) || length <= 0) throw new VaultError('invalid_argument', 'length must be a positive integer');
    const real = await this.resolve(rel);
    const s = await fs.stat(real);
    if (s.isDirectory()) throw new VaultError('invalid_argument', 'this is a folder; use file_list');
    if (s.size > 64 * 1024 * 1024) throw new VaultError('too_large', 'file is larger than 64 MB; large files move through file_download (Phase 4)');
    const buf = await fs.readFile(real);
    if (!isText(buf)) throw new VaultError('invalid_argument', 'binary file; binary attachments move through file_download (Phase 4)');
    inspect?.(buf.toString('utf8'));
    const len = Math.min(length, max); // max is the agents' cap unless the console's preview asks for more
    const slice = buf.subarray(offset, offset + len);
    return { path: this.virtual(rel), revision: `sha256:${sha256Hex(buf)}`, size: buf.length, offset, content: slice.toString('utf8'), truncated: offset + slice.length < buf.length };
  }

  /**
   * Folders an agent's walk never enters (vault-relative segments, e.g. [["99 Conclave"]]): the hub's own folder, so
   * file_search and linkedFrom neither read it nor spend their file budget on it. Set once at boot (app.ts).
   */
  agentSkip: string[][] = [];
  private skipped(rel: string[]): boolean { return this.agentSkip.some((s) => s.length <= rel.length && s.every((x, i) => x === rel[i])); }

  /**
   * Walk every visible file below rel (depth-first, bounded). An agent's walk (`o.agent`) skips the agentSkip folders.
   * `accept` keeps a file out of the walk and out of the count (a file the caller may not read must not use up its cap).
   * `maxExamined` bounds the entries looked at, accepted or not. `stats` says why a walk ended early: `capped` when more
   * accepted files than `maxFiles` exist, `examined` when `maxExamined` was reached first.
   */
  async *walk(rel: string[], maxFiles = 20000, o: { agent?: boolean; accept?: (rel: string[], size: number) => boolean; maxExamined?: number; stats?: { capped: boolean; examined: boolean }; includeRootFile?: boolean; onUnavailable?: (rel: string[]) => void } = {}): AsyncGenerator<{ rel: string[]; size: number }> {
    let count = 0, looked = 0;
    if (o.agent && this.skipped(rel)) return;
    if (o.includeRootFile) {
      try {
        const start = await fs.stat(await this.resolve(rel));
        if (!start.isDirectory()) {
          if (start.isFile() && (!o.accept || o.accept(rel, start.size))) yield { rel, size: start.size };
          return;
        }
      } catch { o.onUnavailable?.(rel); return; }
    }
    const stack: string[][] = [rel];
    while (stack.length) {
      const cur = stack.pop()!;
      let entries;
      try { entries = await fs.readdir(await this.resolve(cur), { withFileTypes: true }); } catch { o.onUnavailable?.(cur); continue; }
      for (const d of entries) {
        if (this.isHidden(d.name)) continue;
        const child = [...cur, d.name];
        if (o.agent && this.skipped(child)) continue;
        if (o.maxExamined !== undefined && ++looked > o.maxExamined) { if (o.stats) o.stats.examined = true; return; }
        let real: string;
        try { real = await this.resolve(child); } catch { o.onUnavailable?.(child); continue; }
        const s = await fs.stat(real).catch(() => null);
        if (!s) { o.onUnavailable?.(child); continue; }
        if (s.isDirectory()) stack.push(child);
        else {
          if (o.accept && !o.accept(child, s.size)) continue;
          if (count >= maxFiles) { if (o.stats) o.stats.capped = true; return; }
          count++;
          yield { rel: child, size: s.size };
        }
      }
    }
  }
}

export function isText(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)); return true; }
  catch { return n === 8192; /* a cut multi-byte char at the boundary is fine */ }
}
