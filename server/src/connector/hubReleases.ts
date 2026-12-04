/**
 * Signed connector releases kept on the hub (docs/connector.md, "Releases on the hub"; docs/connector-release.md).
 *
 * The hub is the first place a release lives: the maintainer's release script uploads the five files the `sign` step wrote
 * (the manifest, its signature, the bundle, the installer and SHA256SUMS), one admin request per file. The bytes go to the
 * hub's content-addressed blob store; `connector_release_files` names them. The hub checks each file as soon as it can, with
 * the connector's own check (deploy/client/connector/release.mjs) against the release keys the connector carries
 * (release-keys.json): the manifest's signature, the version, the bundle's and the installer's size and SHA-256 against the
 * signed manifest, and SHA256SUMS against the four files. A set that fails a check is dropped and the upload is refused with
 * the reason. Once all five are there and checked, the release is recorded in `connector_releases` and adopted as a signed
 * release (approved by itself when "Approve signed connector releases automatically" is on), and the hub serves it at
 * `/connector/v1/release/connector-v<version>/<file>` with no GitHub release needed. A checked release never changes: a later
 * upload of other bytes under the same name is refused, so the copy published on GitHub later is the same, byte for byte.
 *
 * Trust does not change: the connector and the installer check every file against the keys they carry, so the hub is only a mirror.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Connector } from './connector.js';
import { VERSION_RE } from './connector.js';
import { KeyError } from '../keys/keys.js';

interface Key { id: string; public_key: string }
interface ReleaseMod {
  loadTrust(file?: string): { release_base: string | null; keys: Key[] };
  verifyManifest(o: Record<string, unknown>): { ok: boolean; reason?: string; manifest?: { version: string; platforms: string[]; key_id: string; created_at?: unknown; bundle: { name: string; sha256: string; size: number }; installer?: { name: string; sha256: string; size: number } }; signer?: string };
  releaseNames(v: string): { tag: string; manifest: string; signature: string; bundle: string; installer: string };
  installerMatches?(manifest: unknown, installer: Buffer): boolean | null;
  MAX_BUNDLE: number;
}
/** The blob store the hub keeps every other blob in (src/vault/store.ts). */
export interface BlobStore { putBlob(buf: Buffer, limit?: number): Promise<{ hash: string; stored: boolean }>; getBlob(hash: string): Promise<Buffer | null> }

export const SUMS = 'SHA256SUMS';
const MAX_BUNDLE = 25 * 1024 * 1024;
/** The five files of a release and the largest each may be. */
export function releaseFileNames(version: string): { tag: string; manifest: string; signature: string; bundle: string; installer: string; all: string[]; limits: Record<string, number> } {
  const n = { tag: `connector-v${version}`, manifest: `conclave-connector-${version}.json`, signature: `conclave-connector-${version}.json.sig`, bundle: `conclave-connector-${version}.bundle`, installer: `conclave-install-${version}.mjs` };
  return { ...n, all: [n.manifest, n.signature, n.bundle, n.installer, SUMS], limits: { [n.manifest]: 64 * 1024, [n.signature]: 4096, [n.bundle]: MAX_BUNDLE, [n.installer]: 1024 * 1024, [SUMS]: 4096 } };
}

/** Why an uploaded set was refused, in the operator's words (the release script prints it). */
export const UPLOAD_REFUSALS: Record<string, string> = {
  unsigned: 'The release has no signature.',
  unknown_key: 'The release is signed by a key the connector does not carry (release-keys.json).',
  bad_signature: 'The signature does not match the manifest: a file was changed after it was signed.',
  manifest_invalid: 'The release manifest is not valid.',
  version_mismatch: 'The manifest is for another version than the one uploaded.',
  installer_unsigned: 'The manifest does not sign the installer; sign the release again with the current release script.',
  bundle_mismatch: 'The bundle does not match the size and SHA-256 the signed manifest states.',
  installer_mismatch: 'The installer does not match the SHA-256 the signed manifest states.',
  sums_mismatch: 'SHA256SUMS does not list the four release files with their SHA-256.',
  no_keys: 'The hub has no release keys to check against (connector/release-keys.json in its client folder).',
};

export interface HubReleaseInfo { version: string; key_id: string; created_at: string | null; checked_at: number; files: { name: string; size: number; sha256: string }[] }
export interface UploadState { version: string; checked: boolean; received: string[]; missing: string[]; adopted?: boolean; approved?: boolean }

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const who = (a: Actor) => (a.id ? `${a.kind}:${a.id}` : a.kind);

export class HubReleases {
  private mod: ReleaseMod | null = null;
  private readonly uploads = new Map<string, Promise<UploadState>>();
  /** Small files read back from the blob store, by hash (a release's manifest and signature are read on every check). */
  private cache = new Map<string, Buffer>();
  constructor(private o: { db: Db; store: BlobStore; connector: Connector; audit: Audit; clientDir: string | null; now?: () => number }) {}
  private now = () => (this.o.now ?? Date.now)();

  private async load(): Promise<{ mod: ReleaseMod; trust: ReturnType<ReleaseMod['loadTrust']> } | null> {
    const dir = this.o.clientDir;
    const file = dir ? join(dir, 'connector', 'release.mjs') : null;
    if (!dir || !file || !existsSync(file)) return null;
    this.mod ??= (await import(pathToFileURL(file).href)) as ReleaseMod;
    const trust = this.mod.loadTrust(join(dir, 'connector', 'release-keys.json'));
    return trust.keys.length ? { mod: this.mod, trust } : null;
  }

  private rows(version: string) {
    return this.o.db.prepare('SELECT name, blob_hash, size, sha256, uploaded_at FROM connector_release_files WHERE version=? ORDER BY name').all(version) as { name: string; blob_hash: string; size: number; sha256: string; uploaded_at: number }[];
  }
  private async bytes(hash: string): Promise<Buffer | null> {
    const c = this.cache.get(hash);
    if (c) return c;
    const b = await this.o.store.getBlob(hash);
    if (b && b.length <= 64 * 1024) this.cache.set(hash, b);
    return b;
  }

  /** A checked release held on the hub, or null. */
  info(version: string): HubReleaseInfo | null {
    const r = this.o.db.prepare('SELECT version, key_id, created_at, checked_at FROM connector_releases WHERE version=?').get(version) as Omit<HubReleaseInfo, 'files'> | undefined;
    return r ? { ...r, files: this.rows(version).map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })) } : null;
  }
  /** Every checked release on the hub, by version. */
  all(): Map<string, HubReleaseInfo> {
    const out = new Map<string, HubReleaseInfo>();
    for (const r of this.o.db.prepare('SELECT version FROM connector_releases').all() as { version: string }[]) { const i = this.info(r.version); if (i) out.set(r.version, i); }
    return out;
  }
  /** The installer's SHA-256 of a checked release, for the prompt; null when the hub holds no checked release of that version. */
  installerSha(version: string): string | null {
    if (!this.info(version)) return null;
    const n = releaseFileNames(version);
    return this.rows(version).find((f) => f.name === n.installer)?.sha256 ?? null;
  }
  /** One file of a checked release, for the public route: null for any other tag, name or a release not checked. */
  async file(tag: string, name: string): Promise<Buffer | null> {
    const version = /^connector-v(.+)$/.exec(tag)?.[1];
    if (!version || !VERSION_RE.test(version) || !this.info(version)) return null;
    if (!releaseFileNames(version).all.includes(name)) return null;
    const row = this.rows(version).find((f) => f.name === name);
    if (!row) return null;
    const b = await this.bytes(row.blob_hash);
    // The blob must still be the bytes that were checked.
    return b && b.length === row.size && sha256(b) === row.sha256 ? b : null;
  }

  /**
   * Keeps one uploaded file and checks what can be checked so far. Refuses a set that fails a check (nothing of it stays) and any
   * change to a checked release. Answers the state of the upload: which files are in, which are missing, and whether it is checked.
   */
  async upload(version: string, name: string, body: Buffer, actor: Actor): Promise<UploadState> {
    if (!VERSION_RE.test(version) || version.length > 40) throw new KeyError('invalid_argument', 'The version must look like 1.4.0.');
    const n = releaseFileNames(version);
    if (!n.all.includes(name)) throw new KeyError('invalid_argument', `A release file is one of ${n.all.join(', ')}.`);
    if (!Buffer.isBuffer(body) || body.length === 0) throw new KeyError('invalid_argument', 'Send the file as raw bytes (application/octet-stream).');
    if (body.length > n.limits[name]!) throw new KeyError('too_large', `${name} is larger than a release file may be (${n.limits[name]} bytes).`);
    const sha = sha256(body);

    // Checks read a set of files across awaits. Keep uploads for this version in order until the entire set has been checked.
    const previous = this.uploads.get(version);
    const pending = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => this.storeUpload(version, name, body, actor, sha, n));
    this.uploads.set(version, pending);
    try { return await pending; }
    finally { if (this.uploads.get(version) === pending) this.uploads.delete(version); }
  }

  private async storeUpload(version: string, name: string, body: Buffer, actor: Actor, sha: string, n: ReturnType<typeof releaseFileNames>): Promise<UploadState> {
    const had = this.rows(version).find((f) => f.name === name);
    if (this.info(version)) {
      // A checked release never changes: the same bytes again are fine (a repeated run of the script), anything else is refused.
      if (had?.sha256 === sha) return this.state(version);
      throw new KeyError('conflict', `Release ${version} is already on the hub and checked; its files do not change. Make a new version instead.`);
    }
    const loaded = await this.load();
    if (!loaded) throw new KeyError('release_refused', UPLOAD_REFUSALS.no_keys!, { reason: 'no_keys' });
    const blob = await this.o.store.putBlob(body, n.limits[name]);
    if (!blob.stored) throw new KeyError('too_large', `${name} could not be stored.`);
    const at = this.now();
    this.o.db.prepare(`INSERT INTO connector_release_files(version,name,blob_hash,size,sha256,uploaded_at,uploaded_by) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(version,name) DO UPDATE SET blob_hash=excluded.blob_hash, size=excluded.size, sha256=excluded.sha256, uploaded_at=excluded.uploaded_at, uploaded_by=excluded.uploaded_by`)
      .run(version, name, blob.hash, body.length, sha, at, who(actor));
    this.o.audit.event(actor, 'connector.release_upload', { kind: 'connector_release', id: version }, { version, name, size: body.length, sha256: sha });
    const checked = await this.check(version, loaded);
    if (!checked.ok) {
      // Nothing of a refused set stays: the rows go now, the blobs with the hub's blob sweep.
      this.o.db.prepare('DELETE FROM connector_release_files WHERE version=?').run(version);
      this.o.audit.event(actor, 'connector.release_upload_refused', { kind: 'connector_release', id: version }, { version, reason: checked.reason });
      throw new KeyError('release_refused', `Release ${version} was refused and nothing of it was kept: ${UPLOAD_REFUSALS[checked.reason] ?? checked.reason}`, { reason: checked.reason });
    }
    if (!checked.complete) return this.state(version);
    const m = checked.manifest!;
    tx(this.o.db, () => {
      this.o.db.prepare('INSERT INTO connector_releases(version,key_id,created_at,checked_at,checked_by) VALUES (?,?,?,?,?) ON CONFLICT(version) DO NOTHING')
        .run(version, m.key_id, typeof m.created_at === 'string' ? m.created_at.slice(0, 40) : null, this.now(), who(actor));
    });
    this.o.audit.event(actor, 'connector.release_checked', { kind: 'connector_release', id: version }, { version, key_id: m.key_id, files: n.all.length });
    // The same path as a signed release the hub finds on GitHub: approved by itself when the setting is on, else waiting for the operator.
    const known = this.o.connector.knowsVersion(version);
    const approved = known ? false : this.o.connector.adoptRelease(version, actor);
    return { ...this.state(version), adopted: !known, approved };
  }

  private state(version: string): UploadState {
    const have = this.rows(version).map((f) => f.name), all = releaseFileNames(version).all;
    return { version, checked: !!this.info(version), received: all.filter((x) => have.includes(x)), missing: all.filter((x) => !have.includes(x)) };
  }

  /** Every check the files that are in allow. `complete` once all five are in and every check passed. */
  private async check(version: string, { mod, trust }: { mod: ReleaseMod; trust: ReturnType<ReleaseMod['loadTrust']> }): Promise<{ ok: true; complete: boolean; manifest?: NonNullable<ReturnType<ReleaseMod['verifyManifest']>['manifest']> } | { ok: false; reason: string }> {
    const n = releaseFileNames(version);
    const rows = this.rows(version);
    const get = async (name: string) => { const r = rows.find((f) => f.name === name); return r ? this.bytes(r.blob_hash) : null; };
    const [manifest, signature] = [await get(n.manifest), await get(n.signature)];
    if (!manifest || !signature) return { ok: true, complete: false };
    const manifestText = manifest.toString('utf8');
    let platform = '';
    try { platform = String((JSON.parse(manifestText) as { platforms?: string[] }).platforms?.[0] ?? ''); } catch { /* verifyManifest says manifest_invalid */ }
    const v = mod.verifyManifest({ manifestText, signature: signature.toString('utf8').trim(), trust, wanted: version, current: '0.0.0', platform, approved: [version] });
    if (!v.ok || !v.manifest) return { ok: false, reason: v.reason ?? 'manifest_invalid' };
    const m = v.manifest;
    // Uploads come from the current release script, whose manifest signs the installer too.
    if (!m.installer) return { ok: false, reason: 'installer_unsigned' };
    const bundleRow = rows.find((f) => f.name === n.bundle);
    if (bundleRow && (bundleRow.size !== m.bundle.size || bundleRow.sha256 !== m.bundle.sha256)) return { ok: false, reason: 'bundle_mismatch' };
    const instRow = rows.find((f) => f.name === n.installer);
    if (instRow && (instRow.size !== m.installer.size || instRow.sha256 !== m.installer.sha256)) return { ok: false, reason: 'installer_mismatch' };
    const sums = await get(SUMS);
    const four = [n.installer, n.manifest, n.signature, n.bundle];
    if (sums && four.every((x) => rows.some((f) => f.name === x))) {
      const listed = new Map<string, string>();
      for (const l of sums.toString('utf8').split(/\r?\n/)) { const x = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(l.trim()); if (x) listed.set(x[2]!, x[1]!); else if (l.trim()) return { ok: false, reason: 'sums_mismatch' }; }
      if (listed.size !== four.length || !four.every((x) => listed.get(x) === rows.find((f) => f.name === x)!.sha256)) return { ok: false, reason: 'sums_mismatch' };
    }
    const complete = n.all.every((x) => rows.some((f) => f.name === x));
    return { ok: true, complete, manifest: m };
  }
}
