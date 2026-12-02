/**
 * Self-update (docs/connector.md "Self-update"). The hub says which versions the operator approved; the code comes from
 * the hub's own release route first (a release the release script uploaded, docs/connector.md "Releases on the hub"), and
 * from the GitHub Releases page named in this build's own signed `release-keys.json` when the hub cannot give a file.
 * Wherever it comes from, it is trusted only after `verifyManifest` and `unpackBundle` (release.mjs) pass: a file the hub
 * gave that fails them is refused, never replaced from GitHub. Then the build is unpacked beside the current one, started once
 * to confirm it reports its version, and made current. The previous build stays for a rollback.
 */
import https from 'node:https';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadTrust, verifyManifest, unpackBundle, releaseNames, compareVersions, platformId, sha256, MAX_BUNDLE } from './release.mjs';
import { installVerified, activate, readBuilds, appDir, discard } from './builds.mjs';
import { CONNECTOR_VERSION, MIN_NODE } from './version.mjs';
import { download } from './hubclient.mjs';

const ASSET_HOSTS = /^(?:github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com|[a-z0-9-]+\.githubusercontent\.com)$/;

/**
 * Fetches one release asset from GitHub over the operating system's trust store (integrity comes from the signature,
 * not from TLS), following at most five redirects and only to GitHub's own hosts. Resolves a Buffer of at most `max`.
 */
export function githubAsset(base, tag) {
  const get = (url, max, hops) => new Promise((res, rej) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !ASSET_HOSTS.test(u.hostname)) return rej(Object.assign(new Error('not a GitHub address'), { reason: 'download_failed' }));
    const req = https.get(u, { timeout: 60_000, headers: { 'user-agent': 'conclave-connector', accept: 'application/octet-stream' } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); if (hops >= 5) return rej(Object.assign(new Error('too many redirects'), { reason: 'download_failed' })); return get(new URL(r.headers.location, u).href, max, hops + 1).then(res, rej); }
      if (r.statusCode !== 200) { r.resume(); return rej(Object.assign(new Error(`HTTP ${r.statusCode}`), { reason: r.statusCode === 404 ? 'not_published' : 'download_failed' })); }
      const parts = []; let n = 0;
      r.on('data', (c) => { n += c.length; if (n > max) r.destroy(Object.assign(new Error('too large'), { reason: 'download_failed' })); else parts.push(c); });
      r.on('end', () => res(Buffer.concat(parts)));
      r.on('error', (e) => rej(Object.assign(e, { reason: e.reason ?? 'download_failed' })));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { reason: 'download_failed' })));
    req.on('error', (e) => rej(Object.assign(e, { reason: e.reason ?? 'download_failed' })));
  });
  return (name, max) => get(`${base}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, max, 0);
}

/**
 * Fetches one release file from the hub's public release route (`/connector/v1/release/<tag>/<name>`) over this PC's own pinned
 * connection to it. Every failure is marked `hub: true`: the hub did not give the file (not there, unreachable, an error), so the
 * update may ask GitHub for it. A file the hub did give is checked like any other and never replaced. `dl` is for tests.
 */
export function hubAsset(hub, tag, dl = download) {
  return async (name, max) => {
    let r;
    try { r = await dl(hub, `/connector/v1/release/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, { maxBytes: max, timeoutMs: 60_000 }); }
    catch (e) { throw Object.assign(new Error(e?.message ?? 'the hub did not answer'), { reason: 'download_failed', hub: true }); }
    if (r.status !== 200) throw Object.assign(new Error(`HTTP ${r.status}`), { reason: r.status === 404 ? 'not_published' : 'download_failed', hub: true });
    return r.body;
  };
}

/**
 * One getter over the hub and GitHub: each file from the hub first, and from GitHub only when the hub did not give it (an error
 * marked `hub`). `from` collects where the files came from and `tried` where they were asked for, for the update's `source`.
 */
export function hubFirst(fromHub, fromGithub, from = new Set(), tried = new Set()) {
  return async (name, max) => {
    if (fromHub) {
      tried.add('hub');
      try { const b = await fromHub(name, max); from.add('hub'); return b; } catch (e) { if (!e?.hub || !fromGithub) throw e; }
    }
    if (!fromGithub) throw Object.assign(new Error('no release source'), { reason: 'no_release_source' });
    tried.add('github');
    const b = await fromGithub(name, max); from.add('github'); return b;
  };
}
/** Where an update's files came from: 'hub', 'github' or 'hub+github' (where they were asked for, when none came); null when none was asked. */
const sourceOf = (from, tried) => { const s = from.size ? from : tried; return s.size ? ['hub', 'github'].filter((x) => s.has(x)).join('+') : null; };

/**
 * Starts the new build once, in its own folder: it must print the version it claims and exit 0 within 20 s. True, or false, or
 * `{ok: false, needs_node}` when the build refused to start only because this PC's Node.js is older than the one it needs (the
 * build says so in its own words, "The connector needs Node.js N or later"), so the update can say that and not only "did not start".
 */
export function selfTestDefault(home, version) {
  const r = spawnSync(process.execPath, [join(appDir(home), version, 'deploy', 'client', 'conclave.mjs'), 'version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true, env: { ...process.env, CONCLAVE_HOME: home } });
  if (r.status === 0 && String(r.stdout).trim() === version) return true;
  const m = /needs Node\.js (\d{1,3}) or later/.exec(String(r.stderr ?? ''));
  return m ? { ok: false, needs_node: Number(m[1]) } : false;
}

/** The newest approved version above the running one that has not failed here before, or null. */
export function pickUpdate(approved, current = CONNECTOR_VERSION, failed = []) {
  const up = (approved ?? []).filter((v) => compareVersions(v, current) === 1 && !failed.includes(v));
  return up.sort((a, b) => compareVersions(a, b)).at(-1) ?? null;
}

/**
 * Updates this installation to `version`: `{ok: true, version, signer, source}` or `{ok: false, reason, source}`. `approved` is
 * the hub's list; `hub` the pinned connection to it (hubclient.mjs connect), whose release route is asked first. `source` says
 * where the files came from ('hub', 'github', 'hub+github'). `hubGet(name, maxBytes)`, `githubGet`, `getAsset` (one source for
 * everything, no `source` in the result) and `selfTest(home, version)` are for tests; by default they are the hub, GitHub and a real start.
 */
export async function updateTo(home, { version, approved, current = CONNECTOR_VERSION, platform = platformId(), trust = loadTrust(), hub = null, hubGet, githubGet, getAsset, selfTest = selfTestDefault, node = process.versions.node }) {
  const from = new Set(), tried = new Set();
  const names = releaseNames(version);
  let get = getAsset;
  if (!get) {
    const h = hubGet ?? (hub ? hubAsset(hub, names.tag) : null);
    const g = githubGet ?? (trust.release_base ? githubAsset(trust.release_base, names.tag) : null);
    get = h || g ? hubFirst(h, g, from, tried) : null;
  }
  const r = await updateWith(home, { version, approved, current, platform, trust, get, names, selfTest, node });
  return getAsset ? r : { ...r, source: sourceOf(from, tried) };
}

async function updateWith(home, { version, approved, current, platform, trust, get, names, selfTest, node }) {
  // A PC whose Node.js is too old would end up with a connector that refuses to start: leave the running one in place.
  if (Number(String(node).split('.')[0]) < MIN_NODE) return { ok: false, reason: 'old_node' };
  if (!get) return { ok: false, reason: 'no_release_source' };
  let manifestText, signature = null;
  try { manifestText = (await get(names.manifest, 64 * 1024)).toString('utf8'); } catch (e) { return { ok: false, reason: e.reason ?? 'download_failed' }; }
  try { signature = (await get(names.signature, 4096)).toString('utf8').trim() || null; } catch (e) { if (e.reason !== 'not_published') return { ok: false, reason: e.reason ?? 'download_failed' }; }
  const v = verifyManifest({ manifestText, signature, trust, wanted: version, current, platform, approved });
  if (!v.ok) return v;
  let bundle;
  try { bundle = await get(names.bundle, MAX_BUNDLE); } catch (e) { return { ok: false, reason: e.reason ?? 'download_failed' }; }
  const u = unpackBundle(bundle, v.manifest.bundle);
  if (!u.ok) return u;
  installVerified(home, version, u.files, sha256(manifestText));
  const st = await selfTest(home, version);
  if (st !== true && !(st && st.ok === true)) {
    discard(home, version);
    if (st && typeof st === 'object' && Number.isInteger(st.needs_node)) return { ok: false, reason: 'new_needs_node', needs_node: st.needs_node, have_node: Number(String(node).split('.')[0]) };
    return { ok: false, reason: 'self_test_failed' };
  }
  activate(home, version);
  return { ok: true, version, signer: v.signer };
}

/** The fixed sentence for each refusal, for the order's result and the log (at most 200 characters). */
export const UPDATE_REASONS = {
  unsigned: 'The release has no signature, so it was refused.',
  unknown_key: 'The release is signed by a key this connector does not carry, so it was refused.',
  bad_signature: 'The release signature does not match, so it was refused.',
  manifest_invalid: 'The release manifest is not valid, so it was refused.',
  version_mismatch: 'The release is for another version than the one approved, so it was refused.',
  wrong_platform: 'The release is not for this platform, so it was refused.',
  old_node: `This PC's Node.js is older than ${MIN_NODE}, which the connector needs. Install a newer Node.js, then update.`,
  downgrade: 'The version is not above the one running; downgrades are refused.',
  not_approved: 'The operator has not approved this version, so it was refused.',
  bundle_mismatch: 'The downloaded files do not match the signed release, so they were refused.',
  bundle_invalid: 'The downloaded bundle is not valid, so it was refused.',
  bundle_path: 'The bundle names a file outside the connector, so it was refused.',
  self_test_failed: 'The new version did not start, so this PC stays on the current one.',
  new_needs_node: 'The new version needs a newer Node.js than this PC has, so this PC stays on the current one. Install a newer Node.js, then update.',
  not_published: 'The release is not on the hub or the Releases page yet.',
  download_failed: 'The release could not be downloaded.',
  no_release_source: 'This connector has no hub to ask and names no Releases page, so it cannot update.',
};
/** The one command (or page) that fixes an old Node.js on this platform. */
const nodeFix = (n, platform) => (platform === 'win32' ? 'winget install OpenJS.NodeJS.LTS' : platform === 'darwin' ? 'brew install node' : `install Node ${n} or later from nodejs.org (a tarball in your home folder needs no root)`);
/** The sentence for a refusal. `detail` is the refused result: a build that needs a newer Node.js says which one this PC has and needs (at most 200 characters). */
export const updateLine = (reason, detail = null, platform = process.platform) => (reason === 'new_needs_node' && Number.isInteger(detail?.needs_node)
  ? `The new version needs Node ${detail.needs_node}, this PC has ${detail.have_node ?? 'an older one'}; update stays off. Fix: ${nodeFix(detail.needs_node, platform)}, then update.`.slice(0, 200)
  : (UPDATE_REASONS[reason] ?? 'The update failed.'));
export const failedVersions = (home) => readBuilds(home).failed ?? [];
