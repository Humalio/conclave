/**
 * The hub's own copy of the approved connector release (docs/connector.md, "The hub fetches the release itself").
 *
 * Nobody copies release files onto the server. When a PC asks for a file of the newest approved version, or the console makes a
 * prompt, the hub downloads that version's four files from the GitHub release of the repository its Releases link names
 * (CONNECTOR_RELEASE_URL, else `release_base` in release-keys.json), and checks them as the connector does before it keeps or
 * serves anything: the manifest's signature against the release keys, the version, and the bundle's size and SHA-256 against
 * the signed manifest. A newer manifest signs the installer's hash too, and the installer must match it. An older one does not
 * cover the installer, so its embedded block must name this version and only release keys the hub trusts (or the rollover key
 * the signed manifest vouches for). Either way it must match `installer_sha256` when the version was approved with one. A file that fails is neither served nor kept and raises one `connector_release_fetch_failed`
 * alert. The checked files live in `<DATA_DIR>/connector-release/connector-v<version>/`, the approved version only; other
 * folders are removed on the next fetch. One download runs at a time, and a failed one is not tried again for a minute.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import type { Connector } from './connector.js';
import type { Audit } from '../audit/audit.js';
import { githubRepoOf } from './releaseWatch.js';

export const RETRY_AFTER_MS = 60_000;
const MAX_MANIFEST = 64 * 1024, MAX_SIGNATURE = 1024, MAX_INSTALLER = 1024 * 1024, TIMEOUT_MS = 60_000;

interface Key { id: string; public_key: string }
interface ReleaseMod {
  loadTrust(file?: string): { release_base: string | null; keys: Key[] };
  verifyManifest(o: Record<string, unknown>): { ok: boolean; reason?: string; manifest?: { version: string; platforms: string[]; bundle: { name: string; sha256: string; size: number } }; newKey?: Key | null };
  releaseNames(v: string): { tag: string; manifest: string; signature: string; bundle: string; installer: string };
  MAX_BUNDLE: number;
  /** true or false against the manifest's signed installer hash; null for an older manifest with none (absent in an older release.mjs). */
  installerMatches?(manifest: unknown, installer: Buffer): boolean | null;
}
/** A response the cache reads as bytes; `body` (a web stream) lets a large answer be cut off at its limit. */
export interface BinResponse { status: number; headers?: { get(n: string): string | null }; body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }
export type BinFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<BinResponse>;
/** The approved version's checked files: the folder holding them and the installer's SHA-256. */
export interface HeldRelease { version: string; dir: string; installerSha: string }

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
class Refused extends Error { constructor(readonly reason: string, readonly checked: boolean) { super(reason); } }

export class ReleaseCache {
  private mod: ReleaseMod | null = null;
  private running: Promise<HeldRelease | null> | null = null;
  /** The last failed fetch. refused: a check failed (the release is never sent to a PC); otherwise GitHub was out of reach or the copy could not be written. */
  private failed: { version: string; at: number; refused: boolean } | null = null;
  private alerted = new Set<string>();
  private shas = new Map<string, string>();
  /** o.dataDir: the hub's data folder; o.link: the operator's Releases link; o.clientDir: the folder holding connector/release.mjs and release-keys.json. */
  constructor(private o: { dataDir: string; connector: Connector; audit: Audit; link?: string; clientDir: string | null; fetch?: BinFetch; now?: () => number; log?: (m: string) => void }) {}
  private now = () => (this.o.now ?? Date.now)();
  private root = () => join(this.o.dataDir, 'connector-release');

  /** The newest approved version, or null while none is. */
  approved(): string | null { return this.o.connector.approvedVersions().at(-1) ?? null; }

  /** The approved version's files when the hub holds all five (the four release files and SHA256SUMS); null otherwise. Reads no network. */
  current(): HeldRelease | null {
    const version = this.approved();
    if (!version) return null;
    const dir = join(this.root(), `connector-v${version}`);
    const n = this.names(version);
    if (!n || ![n.installer, n.manifest, n.signature, n.bundle, 'SHA256SUMS'].every((x) => existsSync(join(dir, x)))) return null;
    let sha = this.shas.get(version);
    if (!sha) {
      try { sha = sha256(readFileSync(join(dir, n.installer))); } catch { return null; }
      this.shas.set(version, sha);
    }
    // An installer SHA-256 recorded after the copy was kept (a repeated approval pins it): a copy that does not match is neither served nor named.
    const recorded = this.o.connector.installerSha(version);
    if (recorded && recorded.toLowerCase() !== sha) {
      this.refuse(version, 'installer_sha_mismatch');
      rmSync(dir, { recursive: true, force: true });
      this.shas.delete(version);
      return null;
    }
    return { version, dir, installerSha: sha };
  }

  /** The approved version when its last fetch failed for want of GitHub (or of disk) and nothing is held: a prompt names the GitHub files and says so. */
  unavailable(): string | null {
    const v = this.approved();
    return v && this.failed?.version === v && !this.failed.refused && !this.current() ? v : null;
  }

  /** The approved version when the hub checked it and refused it: no prompt sends a PC to it, and the route says it was refused. */
  refused(): string | null {
    const v = this.approved();
    return v && this.failed?.version === v && this.failed.refused && !this.current() ? v : null;
  }

  private refuse(version: string, reason: string): void {
    this.failed = { version, at: this.now(), refused: true };
    // One alert per version and reason: a release left as it is does not alert on every request.
    const k = `${version}|${reason}`;
    if (!this.alerted.has(k)) { this.alerted.add(k); this.o.audit.alert('warning', 'connector_release_fetch_failed', version, { version, reason }); }
  }

  /** The approved version's files, fetched and checked first when the hub does not hold them yet. One fetch at a time. Never throws. */
  ensure(): Promise<HeldRelease | null> {
    const held = this.current();
    if (held) return Promise.resolve(held);
    const version = this.approved();
    if (!version) return Promise.resolve(null);
    if (this.failed?.version === version && this.now() - this.failed.at < RETRY_AFTER_MS) return Promise.resolve(null);
    this.running ??= this.fetchVersion(version).finally(() => { this.running = null; });
    return this.running;
  }

  private names(version: string) {
    try { return this.mod?.releaseNames(version) ?? { tag: `connector-v${version}`, manifest: `conclave-connector-${version}.json`, signature: `conclave-connector-${version}.json.sig`, bundle: `conclave-connector-${version}.bundle`, installer: `conclave-install-${version}.mjs` }; } catch { return null; }
  }

  private async load(): Promise<{ mod: ReleaseMod; trust: ReturnType<ReleaseMod['loadTrust']> } | null> {
    const dir = this.o.clientDir;
    const file = dir ? join(dir, 'connector', 'release.mjs') : null;
    if (!dir || !file || !existsSync(file)) return null;
    this.mod ??= (await import(pathToFileURL(file).href)) as ReleaseMod;
    const trust = this.mod.loadTrust(join(dir, 'connector', 'release-keys.json'));
    return trust.keys.length ? { mod: this.mod, trust } : null;
  }

  /** Reads one answer as bytes, refusing one larger than `max` without reading it all. */
  private async get(url: string, max: number): Promise<Buffer> {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const f: BinFetch = this.o.fetch ?? ((u, init) => fetch(u, { ...init, redirect: 'follow' }) as unknown as Promise<BinResponse>);
      let r: BinResponse;
      try { r = await f(url, { headers: { 'User-Agent': 'conclave-hub' }, signal: ac.signal }); } catch { throw new Refused('unreachable', false); }
      if (r.status === 404) throw new Refused('missing', false);
      if (r.status !== 200) throw new Refused('unreachable', false);
      const len = Number(r.headers?.get('content-length'));
      if (Number.isFinite(len) && len > max) throw new Refused('too_large', true);
      if (r.body && typeof r.body.getReader === 'function') {
        const reader = r.body.getReader(), parts: Buffer[] = [];
        let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > max) { await reader.cancel().catch(() => {}); throw new Refused('too_large', true); }
          parts.push(Buffer.from(value));
        }
        return Buffer.concat(parts);
      }
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length > max) throw new Refused('too_large', true);
      return b;
    } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused('unreachable', false);
    } finally { clearTimeout(t); }
  }

  private async fetchVersion(version: string): Promise<HeldRelease | null> {
    try {
      const loaded = await this.load();
      if (!loaded) return null; // no release keys: nothing can be checked, so nothing is fetched (the release watcher logs it)
      const repo = this.o.link?.trim() ? githubRepoOf(this.o.link) : githubRepoOf(loaded.trust.release_base);
      if (!repo) return null; // a Releases link that is not GitHub: no request
      const { mod, trust } = loaded;
      const n = mod.releaseNames(version);
      const base = `https://github.com/${repo}/releases/download/${n.tag}/`;
      const [manifest, signature, installer] = await Promise.all([this.get(base + n.manifest, MAX_MANIFEST), this.get(base + n.signature, MAX_SIGNATURE), this.get(base + n.installer, MAX_INSTALLER)]);
      const manifestText = manifest.toString('utf8');
      let platform = '';
      try { platform = String((JSON.parse(manifestText) as { platforms?: string[] }).platforms?.[0] ?? ''); } catch { /* verifyManifest says manifest_invalid */ }
      const v = mod.verifyManifest({ manifestText, signature: signature.toString('utf8').trim(), trust, wanted: version, current: '0.0.0', platform, approved: [version] });
      if (!v.ok || !v.manifest) throw new Refused(v.reason ?? 'manifest_invalid', true);
      // The installer's hash in the signed manifest, when the release script put one there; older releases fall back to the embedded-key check.
      const signed = mod.installerMatches ? mod.installerMatches(v.manifest, installer) : null;
      if (signed === false) throw new Refused('installer_mismatch', true);
      this.checkInstaller(installer, version, trust.keys, v.newKey ?? null, signed === true);
      const bundle = await this.get(base + n.bundle, Math.min(mod.MAX_BUNDLE, v.manifest.bundle.size));
      if (bundle.length !== v.manifest.bundle.size || sha256(bundle) !== v.manifest.bundle.sha256) throw new Refused('bundle_mismatch', true);
      // Kept only once all four checked out: written to a temporary folder, then renamed into place, so a half-written release is never served.
      const sums = ([[n.installer, installer], [n.manifest, manifest], [n.signature, signature], [n.bundle, bundle]] as const).map(([name, b]) => `${sha256(b)}  ${name}`).join('\n') + '\n';
      const root = this.root(), final = join(root, n.tag), tmp = join(root, `.tmp-${randomBytes(6).toString('hex')}`);
      try {
        mkdirSync(tmp, { recursive: true });
        writeFileSync(join(tmp, n.installer), installer); writeFileSync(join(tmp, n.manifest), manifest);
        writeFileSync(join(tmp, n.signature), signature); writeFileSync(join(tmp, n.bundle), bundle);
        writeFileSync(join(tmp, 'SHA256SUMS'), sums);
        rmSync(final, { recursive: true, force: true });
        renameSync(tmp, final);
      } catch (e) {
        // A full disk or a folder the hub cannot write: nothing half-written stays, and the log says it was the hub, not GitHub.
        rmSync(tmp, { recursive: true, force: true });
        throw new Refused(`write_failed: ${String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e).slice(0, 60)}`, false);
      }
      // The approved version only: any other version's folder, and any leftover temporary one, goes.
      for (const e of readdirSync(root)) if (e !== n.tag && (/^connector-v/.test(e) || e.startsWith('.tmp-'))) rmSync(join(root, e), { recursive: true, force: true });
      this.failed = null;
      this.shas.set(version, sha256(installer));
      this.o.log?.(`connector release ${version}: fetched from GitHub and checked`);
      return this.current();
    } catch (e) {
      const reason = e instanceof Refused ? e.reason : 'unreachable';
      if (e instanceof Refused && e.checked) this.refuse(version, reason);
      else {
        // A refusal stays for that version until a fetch passes every check: a later failure to reach GitHub does not undo it.
        const wasRefused = this.failed?.version === version && this.failed.refused;
        this.failed = { version, at: this.now(), refused: wasRefused };
        this.o.log?.(reason.startsWith('write_failed') ? `connector release ${version}: fetched and checked, but the hub could not keep it (${reason})` : `connector release ${version}: could not get it from GitHub (${reason})`);
      }
      return null;
    }
  }

  /**
   * The installer must match a recorded SHA-256 in every case. A newer manifest signs the installer (signed: the caller checked it
   * against that hash). An older one does not, so then its embedded block must name this version and only keys the hub trusts.
   */
  private checkInstaller(b: Buffer, version: string, trusted: Key[], newKey: Key | null, signed: boolean): void {
    const recorded = this.o.connector.installerSha(version);
    if (recorded && sha256(b) !== recorded.toLowerCase()) throw new Refused('installer_sha_mismatch', true);
    if (signed) return;
    const text = b.toString('utf8'), mark = '{"version":';
    const at = text.indexOf(mark);
    if (at < 0 || text.indexOf(mark, at + 1) >= 0) throw new Refused('installer_invalid', true);
    const end = text.indexOf(']}', at);
    let embed: { version?: unknown; keys?: unknown };
    try { embed = JSON.parse(text.slice(at, end + 2)) as typeof embed; } catch { throw new Refused('installer_invalid', true); }
    if (embed.version !== version) throw new Refused('installer_invalid', true);
    const keys = Array.isArray(embed.keys) ? (embed.keys as Key[]) : [];
    const ok = (k: Key) => [...trusted, ...(newKey ? [newKey] : [])].some((t) => t.id === k?.id && t.public_key === k?.public_key);
    if (!keys.length || !keys.every(ok)) throw new Refused('installer_invalid', true);
  }
}
