/**
 * The hub finds new signed connector releases by itself (docs/connector.md, "Connector versions"; docs/connector-release.md, step 4).
 *
 * At start and then every hour it asks GitHub for the release list of the repository its Releases link names (one listing call per
 * check; a not-modified answer costs no allowance, and a rate limit is waited out). For each `connector-v<version>` release it does
 * not know yet, it downloads the manifest and its signature and checks them with the connector's own check (deploy/client/connector/release.mjs)
 * against the release keys the connector carries (release-keys.json). A release that checks out is approved (the setting "Approve signed
 * connector releases automatically", on by default) or waits as "to approve". One that does not is ignored and raises one alert naming it.
 * Nothing from a release is trusted beyond that check: the version comes from the signed manifest, and no file is fetched from a host other than GitHub.
 * No request is made when the Releases link is not GitHub.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Connector } from './connector.js';
import { VERSION_RE } from './connector.js';
import type { Audit } from '../audit/audit.js';
import type { Db } from '../db/db.js';

export const CHECK_EVERY_MS = 60 * 60_000;
const START_DELAY_MS = 5_000, MAX_FILE = 64 * 1024, LISTING = 30, TIMEOUT_MS = 15_000;
const SYSTEM = { kind: 'system', id: null } as const;

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>;
interface ReleaseMod { loadTrust(file?: string): { release_base: string | null; keys: { id: string; public_key: string }[] }; verifyManifest(o: Record<string, unknown>): { ok: boolean; reason?: string; manifest?: { version: string; platforms: string[] } }; releaseNames(v: string): { manifest: string; signature: string; bundle: string }; compareVersions(a: string, b: string): number | null }
export interface CheckResult { skipped?: 'not_github' | 'no_keys' | 'rate_limited' | 'unavailable' | 'not_modified'; seen: number; approved: string[]; waiting: string[]; rejected: { version: string; reason: string }[] }

/** `https://github.com/<owner>/<repo>/releases…` (a Releases page, a tag or a download link) → `owner/repo`; null for anything else. */
export function githubRepoOf(link: string | undefined | null): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases(?:\/|$)/.exec(String(link ?? '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

export class ReleaseWatch {
  private etag: string | null = null;
  private coolUntil = 0;
  private running: Promise<CheckResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private mod: ReleaseMod | null = null;
  private warnedKeys = false;
  /** o.link: the operator's Releases link (CONNECTOR_RELEASE_URL); o.clientDir: the folder holding connector/release.mjs and release-keys.json. */
  constructor(private o: { db: Db; connector: Connector; audit: Audit; link?: string; clientDir: string | null; fetch?: Fetch; now?: () => number; log?: (m: string) => void }) {}
  private now = () => (this.o.now ?? Date.now)();

  /** Starts the checks: one shortly after start, then every hour. Returns the stop function. */
  start(): () => void {
    const first = setTimeout(() => { void this.check(); }, START_DELAY_MS); first.unref?.();
    this.timer = setInterval(() => { void this.check(); }, CHECK_EVERY_MS); this.timer.unref?.();
    return () => { clearTimeout(first); if (this.timer) clearInterval(this.timer); this.timer = null; };
  }

  private async load(): Promise<{ mod: ReleaseMod; trust: ReturnType<ReleaseMod['loadTrust']> } | null> {
    const dir = this.o.clientDir;
    const file = dir ? join(dir, 'connector', 'release.mjs') : null;
    if (!dir || !file || !existsSync(file)) return null;
    this.mod ??= (await import(pathToFileURL(file).href)) as ReleaseMod;
    const trust = this.mod.loadTrust(join(dir, 'connector', 'release-keys.json'));
    return trust.keys.length ? { mod: this.mod, trust } : null;
  }

  /** One check now (one at a time). Never throws. */
  check(): Promise<CheckResult> {
    this.running ??= this.run().catch((e): CheckResult => { this.o.log?.(`connector release check failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`); return { skipped: 'unavailable', seen: 0, approved: [], waiting: [], rejected: [] }; }).finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<CheckResult> {
    const out: CheckResult = { seen: 0, approved: [], waiting: [], rejected: [] };
    const loaded = await this.load();
    if (!loaded) { if (!this.warnedKeys) { this.warnedKeys = true; this.o.log?.(`connector release check skipped: no release keys found (client folder ${this.o.clientDir ?? 'not found'}; connector/release.mjs and connector/release-keys.json must be readable by the hub user)`); } return { ...out, skipped: 'no_keys' }; }
    // The operator's Releases link decides; the page named in release-keys.json is used only when none is set. A link that is not GitHub means no request.
    const repo = this.o.link?.trim() ? githubRepoOf(this.o.link) : githubRepoOf(loaded.trust.release_base);
    if (!repo) return { ...out, skipped: 'not_github' };
    if (this.now() < this.coolUntil) return { ...out, skipped: 'rate_limited' };
    const get = this.o.fetch ?? (async (url, init) => { const r = await fetch(url, { ...init, redirect: 'follow' }); return { status: r.status, headers: r.headers, text: () => r.text() }; });
    const ask = async (url: string, headers: Record<string, string> = {}) => {
      const ac = new AbortController(), t = setTimeout(() => ac.abort(), TIMEOUT_MS);
      try { return await get(url, { headers: { 'User-Agent': 'conclave-hub', ...headers }, signal: ac.signal }); } finally { clearTimeout(t); }
    };
    // The one listing call. A 304 means nothing changed since the last answer and costs no allowance.
    const list = await ask(`https://api.github.com/repos/${repo}/releases?per_page=${LISTING}`, { Accept: 'application/vnd.github+json', ...(this.etag ? { 'If-None-Match': this.etag } : {}) });
    if (list.status === 304) return { ...out, skipped: 'not_modified' };
    if (list.status === 403 || list.status === 429) {
      const reset = Number(list.headers.get('x-ratelimit-reset')) * 1000, after = Number(list.headers.get('retry-after')) * 1000;
      this.coolUntil = this.now() + Math.min(6 * 3_600_000, Math.max(CHECK_EVERY_MS, Number.isFinite(after) && after > 0 ? after : 0, Number.isFinite(reset) && reset > this.now() ? reset - this.now() : 0));
      return { ...out, skipped: 'rate_limited' };
    }
    if (list.status !== 200) return { ...out, skipped: 'unavailable' };
    let releases: unknown;
    try { releases = JSON.parse(await list.text()); } catch { return { ...out, skipped: 'unavailable' }; }
    if (!Array.isArray(releases)) return { ...out, skipped: 'unavailable' };
    this.etag = list.headers.get('etag');
    const base = `https://github.com/${repo}/releases/download/`;
    const cn = this.o.connector;
    for (const r of releases as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: unknown; id?: unknown; browser_download_url?: unknown }[] }[]) {
      const tag = typeof r?.tag_name === 'string' ? r.tag_name : '';
      const version = /^connector-v(.+)$/.exec(tag)?.[1];
      if (!version || !VERSION_RE.test(version) || version.length > 40 || r.draft === true || r.prerelease === true) continue;
      out.seen++;
      if (cn.knowsVersion(version)) continue; // decided already (approved, refused, retired) or waiting: never touched again
      const names = loaded.mod.releaseNames(version);
      const assets = Array.isArray(r.assets) ? r.assets : [];
      // GitHub names the owner and repository in the letter case they were created with, which the configured link may not repeat: that part is compared without case, the tag and file name exactly. The link GitHub gave is the one fetched.
      const url = (n: string) => { const a = assets.find((x) => x?.name === n), u = a?.browser_download_url; return typeof u === 'string' && u.length > base.length && u.slice(0, base.length).toLowerCase() === base.toLowerCase() && u.slice(base.length) === `${tag}/${n}` ? u : null; };
      const fingerprint = assets.map((a) => `${String(a?.name)}:${String(a?.id)}`).sort().join(',');
      const bad = (reason: string) => {
        // One alert per release and set of files: a release left as it is does not alert every hour.
        if (cn.releaseRejection(version) === `${reason}|${fingerprint}`) return;
        cn.rejectRelease(version, reason, fingerprint);
        out.rejected.push({ version, reason });
      };
      const mUrl = url(names.manifest), sUrl = url(names.signature), bUrl = url(names.bundle);
      if (!mUrl) { bad('missing_manifest'); continue; }
      if (!sUrl) { bad('unsigned'); continue; }
      const [m, s] = await Promise.all([ask(mUrl), ask(sUrl)]);
      if (m.status !== 200 || s.status !== 200) { if (m.status === 404 || s.status === 404) bad(s.status === 404 ? 'unsigned' : 'missing_manifest'); continue; }
      const [manifestText, signature] = [await m.text(), await s.text()];
      if (manifestText.length > MAX_FILE || signature.length > 1024) { bad('manifest_invalid'); continue; }
      let platform = '';
      try { platform = String((JSON.parse(manifestText) as { platforms?: string[] }).platforms?.[0] ?? ''); } catch { /* the check below says manifest_invalid */ }
      const v = loaded.mod.verifyManifest({ manifestText, signature: signature.trim(), trust: loaded.trust, wanted: version, current: '0.0.0', platform, approved: [version] });
      if (!v.ok) { bad(v.reason ?? 'manifest_invalid'); continue; }
      // A signed release whose bundle is not up yet is left for the next check, so PCs are never pointed at a version with nothing to download.
      if (!bUrl) continue;
      if (cn.adoptRelease(version, SYSTEM)) out.approved.push(version); else out.waiting.push(version);
    }
    return out;
  }
}
