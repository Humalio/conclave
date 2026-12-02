/**
 * A signed connector release to and from a hub (docs/connector-release.md, "Upload to the hub"). `connector-release.mjs upload`
 * and `fetch` run these; tests call them against a hub of their own.
 *
 * Upload: the folder `sign` wrote is checked here first, as a PC checks it; then each of its five files goes to the hub as raw
 * bytes over the operator's admin session (`PUT /api/connector/versions/<v>/files/<name>`, session cookie and CSRF token, as
 * the console), and the hub checks the set against the release keys. Last, every file is read back from the hub's public
 * release route and compared with the folder byte for byte. Fetch writes the hub's set of a version into an empty folder, so
 * the same files, byte for byte, can be published on GitHub. The admin password is never printed.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { verifyManifest, unpackBundle, releaseNames, installerMatches, platformId, sha256 } from '../client/connector/release.mjs';

/** The five files of a release, in the order they are uploaded: SHA256SUMS last, so the hub checks the set once it is whole. */
export const releaseSet = (version) => { const n = releaseNames(version); return [n.manifest, n.signature, n.bundle, n.installer, 'SHA256SUMS']; };

/** A hub address: https, or http only to this machine (a test or a dev hub). */
export function hubOrigin(hub) {
  let u;
  try { u = new URL(String(hub ?? '').replace(/\/+$/, '')); } catch { throw new Error('Name the hub by its address, for example --hub https://hub.example.org'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error('Use https for a hub that is not on this machine.');
  return u.origin;
}

/**
 * Checks a release folder as a PC would (signature against `trust`, bundle, installer hash, SHA256SUMS): the five files, read, or
 * an error saying what is wrong. Nothing is sent before this passes.
 */
export function readReleaseFolder(dir, version, trust) {
  const names = releaseSet(version), n = releaseNames(version);
  const files = {};
  for (const name of names) {
    const p = join(dir, name);
    if (!existsSync(p)) throw new Error(`${name} is not in ${dir}; sign the release first.`);
    files[name] = readFileSync(p);
  }
  const v = verifyManifest({ manifestText: files[n.manifest].toString('utf8'), signature: files[n.signature].toString('utf8').trim(), trust, wanted: version, current: '0.0.0', platform: platformId(), approved: [version] });
  if (!v.ok) throw new Error(`The release in ${dir} does not verify (${v.reason}); nothing was uploaded.`);
  const u = unpackBundle(files[n.bundle], v.manifest.bundle);
  if (!u.ok) throw new Error(`The bundle in ${dir} does not verify (${u.reason}); nothing was uploaded.`);
  if (installerMatches(v.manifest, files[n.installer]) !== true) throw new Error(`The installer in ${dir} is not the one the manifest signs; nothing was uploaded.`);
  const sums = new Map(files.SHA256SUMS.toString('utf8').split(/\r?\n/).map((l) => /^([0-9a-f]{64}) [ *]?(.+)$/.exec(l.trim())).filter(Boolean).map((m) => [m[2], m[1]]));
  for (const name of names.slice(0, 4)) if (sums.get(name) !== sha256(files[name])) throw new Error(`SHA256SUMS in ${dir} does not match ${name}; nothing was uploaded.`);
  return { files, signer: v.signer };
}

/** Logs in with the admin account: `{cookie, csrf}`. `credentials` is {username, password, totp?}; none of it is printed. */
async function login(origin, credentials, fetchImpl) {
  const r = await fetchImpl(`${origin}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: credentials.username, password: credentials.password, ...(credentials.totp ? { totp: credentials.totp } : {}) }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.csrf) throw new Error(`The hub refused the admin login (${r.status}${j?.error ? ` ${j.error}` : ''}).`);
  const cookie = (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie')]).filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  return { cookie, csrf: j.csrf };
}

/**
 * Uploads the release in `dir` to the hub and reads it back. Resolves `{version, checked, signer, files: [{name, size, sha256}]}`;
 * throws an Error whose message says what went wrong (the hub's own sentence when it refused the release).
 */
export async function uploadRelease({ dir, hub, version, trust, credentials, log = () => {}, fetchImpl = fetch }) {
  const origin = hubOrigin(hub);
  if (!credentials?.username || !credentials?.password) throw new Error('Set ADMIN_USERNAME and ADMIN_PASSWORD (and ADMIN_TOTP when the account has one), or pass --env <file>.');
  const { files, signer } = readReleaseFolder(resolve(dir), version, trust);
  const s = await login(origin, credentials, fetchImpl);
  let last = null;
  for (const name of releaseSet(version)) {
    const r = await fetchImpl(`${origin}/api/connector/versions/${encodeURIComponent(version)}/files/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', cookie: s.cookie, 'x-csrf-token': s.csrf }, body: files[name] });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`The hub refused ${name} (${r.status}${j?.error ? ` ${j.error}` : ''}): ${j?.message ?? 'no reason given'}`);
    last = j.upload;
    log(`Uploaded ${name} (${files[name].length} bytes).`);
  }
  if (!last?.checked) throw new Error(`The hub has the files but did not mark release ${version} as checked (missing: ${(last?.missing ?? []).join(', ') || 'none'}).`);
  // Read back what PCs and installers will get, from the public route, and compare it with the folder byte for byte.
  for (const name of releaseSet(version)) {
    const r = await fetchImpl(`${origin}/connector/v1/release/${encodeURIComponent(`connector-v${version}`)}/${encodeURIComponent(name)}`);
    const b = Buffer.from(await r.arrayBuffer());
    if (r.status !== 200 || !b.equals(files[name])) throw new Error(`The hub serves ${name} differently from the folder (${r.status}); do not publish this release.`);
  }
  return { version, checked: true, signer, files: releaseSet(version).map((name) => ({ name, size: files[name].length, sha256: sha256(files[name]) })) };
}

/** Writes the hub's set of `version` into the empty folder `out`, for `gh release create` with the same bytes. Resolves the names. */
export async function fetchRelease({ hub, version, out, fetchImpl = fetch }) {
  const origin = hubOrigin(hub), to = resolve(out);
  mkdirSync(to, { recursive: true });
  if (readdirSync(to).length) throw new Error('The output folder must be empty.');
  const got = {};
  for (const name of releaseSet(version)) {
    const r = await fetchImpl(`${origin}/connector/v1/release/${encodeURIComponent(`connector-v${version}`)}/${encodeURIComponent(name)}`);
    if (r.status !== 200) throw new Error(`The hub does not serve ${name} of release ${version} (${r.status}).`);
    got[name] = Buffer.from(await r.arrayBuffer());
  }
  for (const [name, b] of Object.entries(got)) writeFileSync(join(to, name), b);
  return Object.keys(got);
}
