/**
 * Connector releases on the hub (docs/connector.md, "Releases on the hub"; docs/connector-release.md, "Upload to the hub"). The release
 * script uploads a signed release (a throwaway test key, never a real one) to a hub of the test's own; the hub checks it against the keys
 * in its client folder, keeps it in the blob store, audits every upload and serves it byte for byte. A PC then updates from the hub with
 * no GitHub release at all; a file changed by one byte is refused by the hub on upload and by the connector in transit, and the operator
 * is told why (alert, Connector versions card, PC page); a hub out of reach makes the connector fall back to GitHub. No live hub, no GitHub.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_USERNAME, ADMIN_PASSWORD } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const deploy = (p: string) => join(here, '../../deploy', p);
const sys = { kind: 'system' as const, id: null };
const GH = 'https://github.com/example/conclave/releases/download';
const kp = generateKeyPairSync('ed25519');
const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
const key = { id: createHash('sha256').update(spki).digest('hex').slice(0, 16), public_key: spki.toString('base64') };
const trust = { release_base: null, keys: [key] };
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const template = readFileSync(deploy('client/install.mjs'), 'utf8');

// The connector's own modules, as a PC runs them.
let R: any, HR: any, U: any;
let app: App, dir = '', base = '', cookie = '', csrf = '';
const tmp: string[] = [];
const mk = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };

/** Signs release `v` with the test key the way `connector-release.mjs sign` does, into a new folder: the five files. */
function signRelease(v: string): string {
  const out = mk('hubrel-out-');
  const files = [{ path: 'deploy/client/conclave.mjs', data: Buffer.from(`process.stdout.write('${v}\\n');\n`) }, { path: 'deploy/client/connector/builds.mjs', data: Buffer.from('export {};\n') }];
  const bundle: Buffer = R.packBundle(files);
  const installer = Buffer.from(R.buildInstaller(template, { version: v, release_base: GH, keys: [key] }), 'utf8');
  const n = R.releaseNames(v);
  const manifest = { format: R.MANIFEST_FORMAT, version: v, platforms: [...new Set([R.platformId(), 'win32-x64', 'linux-x64'])], bundle: { name: n.bundle, sha256: sha(bundle), size: bundle.length }, installer: { name: n.installer, sha256: sha(installer), size: installer.length }, git: null, key_id: key.id, rollover: null, created_at: '2026-12-01T10:00:00.000Z' };
  const text = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(join(out, n.manifest), text);
  writeFileSync(join(out, n.signature), sign(null, Buffer.from(text), kp.privateKey).toString('base64') + '\n');
  writeFileSync(join(out, n.bundle), bundle);
  writeFileSync(join(out, n.installer), installer);
  writeFileSync(join(out, 'SHA256SUMS'), [n.installer, n.manifest, n.signature, n.bundle].map((x) => `${sha(readFileSync(join(out, x)))}  ${x}`).join('\n') + '\n');
  return out;
}
const credentials = { username: ADMIN_USERNAME, password: ADMIN_PASSWORD };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const put = (v: string, name: string, body: Buffer, headers: Record<string, string> = { cookie, 'x-csrf-token': csrf }) =>
  fetch(`${base}/api/connector/versions/${v}/files/${name}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', ...headers }, body }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as any }));
const pub = async (v: string, name: string) => { const r = await fetch(`${base}/connector/v1/release/connector-v${v}/${name}`); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };
const audits = (action: string, v: string) => (app.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE action=? AND target_id=?').get(action, v) as { n: number }).n;
/** The connector's download over the hub's public route (plain HTTP here; a PC uses its pinned HTTPS connection, tested in the helper suite). */
const httpDl = async (_hub: unknown, path: string, { maxBytes }: { maxBytes: number }) => {
  const r = await fetch(`${base}${path}`); const b = Buffer.from(await r.arrayBuffer());
  if (b.length > maxBytes) throw new Error('answer too large');
  return { status: r.status, body: b };
};
/** A GitHub that must not be asked: every call is counted and fails. */
const noGithub = () => { const g = { calls: 0, get: async () => { g.calls++; throw Object.assign(new Error('GitHub must not be asked'), { reason: 'download_failed' }); } }; return g; };
/** A GitHub serving the files of a release folder. */
const githubFrom = (folder: string) => { const g = { calls: 0, get: async (name: string) => { g.calls++; return readFileSync(join(folder, name)); } }; return g; };
const update = (v: string, o: Record<string, unknown>) => U.updateTo(mk('hubrel-pc-'), { version: v, approved: [v], current: '1.0.0', trust, selfTest: async () => true, node: '22.11.0', ...o });

let pcId = '', pcKey = '';
const report = async (body: unknown) => {
  const r = await fetch(`${base}/connector/v1/update-result`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${pcKey}` }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

beforeAll(async () => {
  R = await import(pathToFileURL(deploy('client/connector/release.mjs')).href);
  HR = await import(pathToFileURL(deploy('release/hub-release.mjs')).href);
  U = await import(pathToFileURL(deploy('client/connector/update.mjs')).href);
  dir = mk('hubrel-');
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const clientDir = join(dir, 'client'); mkdirSync(join(clientDir, 'connector'), { recursive: true });
  copyFileSync(deploy('client/connector/release.mjs'), join(clientDir, 'connector', 'release.mjs'));
  writeFileSync(join(clientDir, 'restore-prompt.md'), 'test');
  writeFileSync(join(clientDir, 'connector', 'release-keys.json'), JSON.stringify({ format: 'conclave-release-keys/1', release_base: GH, keys: [key] }));
  app = await buildApp(testConfig(dir, { clientDir }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  pcId = (await api('POST', '/pcs', { name: 'release-pc' })).body.pc.id;
  pcKey = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
});
afterAll(async () => { await app?.close(); for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

describe('the release script uploads a signed release to the hub', () => {
  it('uploads the five files, the hub checks them, audits each upload, approves the version and serves the same bytes', async () => {
    const out = signRelease('50.0.0');
    const lines: string[] = [];
    const r = await HR.uploadRelease({ dir: out, hub: base, version: '50.0.0', trust, credentials, log: (l: string) => lines.push(l) });
    expect(r.checked).toBe(true);
    expect(r.signer).toBe(key.id);
    expect(r.files.map((f: any) => f.name)).toEqual(HR.releaseSet('50.0.0'));
    expect(lines).toHaveLength(5);
    expect(lines.join('\n')).not.toContain(ADMIN_PASSWORD);
    expect(audits('connector.release_upload', '50.0.0')).toBe(5);
    expect(audits('connector.release_checked', '50.0.0')).toBe(1);
    // Byte for byte, from the public route, with no GitHub release anywhere.
    for (const name of HR.releaseSet('50.0.0')) expect((await pub('50.0.0', name)).body.equals(readFileSync(join(out, name)))).toBe(true);
    // The Connector versions card: version, date, signature checked, PCs on it.
    const v = (await api('GET', '/connector/versions')).body.versions.find((x: any) => x.version === '50.0.0');
    expect(v.status).toBe('approved');
    expect(v.hub_release).toMatchObject({ checked: true, created_at: '2026-12-01T10:00:00.000Z', key_id: key.id, files: 5 });
    expect(v.update_refused).toEqual([]);
    expect(app.hubReleases.installerSha('50.0.0')).toBe(sha(readFileSync(join(out, 'conclave-install-50.0.0.mjs'))));
    // The same bytes again (a repeated run) are accepted; other bytes under a checked release are refused.
    const again = await HR.uploadRelease({ dir: out, hub: base, version: '50.0.0', trust, credentials });
    expect(again.checked).toBe(true);
    const changed = await put('50.0.0', 'SHA256SUMS', Buffer.from(readFileSync(join(out, 'SHA256SUMS'), 'utf8') + '\n'));
    expect(changed.status).toBe(409);
    expect(changed.body.error).toBe('conflict');
    // fetch writes the hub's set for GitHub, the same bytes.
    const copy = mk('hubrel-copy-'); rmSync(copy, { recursive: true });
    await HR.fetchRelease({ hub: base, version: '50.0.0', out: copy });
    for (const name of HR.releaseSet('50.0.0')) expect(readFileSync(join(copy, name)).equals(readFileSync(join(out, name)))).toBe(true);
  });

  it('refuses a release with one byte changed, keeps nothing of it and says why', async () => {
    const out = signRelease('50.0.1');
    const bundle = readFileSync(join(out, 'conclave-connector-50.0.1.bundle'));
    bundle[bundle.length - 2] ^= 1;
    writeFileSync(join(out, 'conclave-connector-50.0.1.bundle'), bundle);
    // The script checks the folder first and sends nothing.
    await expect(HR.uploadRelease({ dir: out, hub: base, version: '50.0.1', trust, credentials })).rejects.toThrow(/does not verify \(bundle_mismatch\); nothing was uploaded/);
    expect(audits('connector.release_upload', '50.0.1')).toBe(0);
    // Sent by hand anyway, the hub refuses it as soon as it can tell.
    for (const name of ['conclave-connector-50.0.1.json', 'conclave-connector-50.0.1.json.sig']) expect((await put('50.0.1', name, readFileSync(join(out, name)))).status).toBe(200);
    const bad = await put('50.0.1', 'conclave-connector-50.0.1.bundle', bundle);
    expect(bad.status).toBe(409);
    expect(bad.body).toMatchObject({ error: 'release_refused', reason: 'bundle_mismatch' });
    expect(bad.body.message).toMatch(/does not match the size and SHA-256 the signed manifest states/);
    expect(app.db.prepare("SELECT COUNT(*) n FROM connector_release_files WHERE version='50.0.1'").get()).toEqual({ n: 0 });
    expect(audits('connector.release_upload_refused', '50.0.1')).toBe(1);
    expect((await pub('50.0.1', 'conclave-connector-50.0.1.json')).status).toBe(404);
  });

  it('refuses a manifest signed by a key the connector does not carry, and an upload without the admin session or CSRF token', async () => {
    const out = signRelease('50.0.2');
    const n = 'conclave-connector-50.0.2.json';
    const stranger = generateKeyPairSync('ed25519');
    expect((await put('50.0.2', n, readFileSync(join(out, n)))).status).toBe(200);
    const r = await put('50.0.2', `${n}.sig`, Buffer.from(sign(null, readFileSync(join(out, n)), stranger.privateKey).toString('base64') + '\n'));
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe('bad_signature');
    expect((await put('50.0.2', n, readFileSync(join(out, n)), { cookie })).status).toBe(403);
    expect((await put('50.0.2', n, readFileSync(join(out, n)), {})).status).toBe(401);
    expect((await put('50.0.2', 'other.txt', Buffer.from('x'))).status).toBe(400);
  });
});

describe('a PC updates from the hub', () => {
  it('takes a release uploaded to the hub with no GitHub release, and the PC page says so', async () => {
    const gh = noGithub();
    const u = await update('50.0.0', { hubGet: U.hubAsset({ origin: base }, 'connector-v50.0.0', httpDl), githubGet: gh.get });
    expect(u).toMatchObject({ ok: true, version: '50.0.0', signer: key.id, source: 'hub' });
    expect(gh.calls).toBe(0);
    expect((await report({ version: '50.0.0', ok: true, reason: null, source: 'hub' })).status).toBe(200);
    const pc = (await api('GET', '/pcs')).body.pcs.find((p: any) => p.id === pcId);
    expect(pc.connector.last_update).toMatchObject({ version: '50.0.0', ok: true, source: 'hub', reason: null });
  });

  it('refuses a file changed by one byte on the way from the hub, does not take it from GitHub instead, and the operator is told why', async () => {
    const gh = noGithub();
    const fromHub = U.hubAsset({ origin: base }, 'connector-v50.0.0', httpDl);
    const tampered = async (name: string, max: number) => { const b = Buffer.from(await fromHub(name, max)); if (name.endsWith('.bundle')) b[10] ^= 1; return b; };
    const u = await update('50.0.0', { hubGet: tampered, githubGet: gh.get });
    expect(u).toMatchObject({ ok: false, reason: 'bundle_mismatch', source: 'hub' });
    expect(gh.calls).toBe(0);
    // The worker reports it; the hub raises one alert with the reason, and the PC page and the versions card show it.
    expect((await report({ version: '50.0.0', ok: false, reason: u.reason, source: u.source })).status).toBe(200);
    const alerts = app.db.prepare("SELECT details FROM security_alerts WHERE type='connector_update_refused' AND subject=?").all(pcId) as { details: string }[];
    expect(alerts).toHaveLength(1);
    expect(JSON.parse(alerts[0]!.details).message).toBe('release-pc refused connector 50.0.0 from this hub: The downloaded files do not match the signed release. The PC stays on the version it runs.');
    const pc = (await api('GET', '/pcs')).body.pcs.find((p: any) => p.id === pcId);
    expect(pc.connector.last_update).toMatchObject({ ok: false, reason: 'bundle_mismatch', line: 'The downloaded files do not match the signed release.', source: 'hub' });
    const v = (await api('GET', '/connector/versions')).body.versions.find((x: any) => x.version === '50.0.0');
    expect(v.update_refused).toEqual([expect.objectContaining({ machine_id: pcId, name: 'release-pc', reason: 'bundle_mismatch', source: 'hub' })]);
    // A later update that goes through clears the alert and the refusal.
    expect((await report({ version: '50.0.0', ok: true, source: 'hub' })).status).toBe(200);
    expect((await api('GET', '/connector/versions')).body.versions.find((x: any) => x.version === '50.0.0').update_refused).toEqual([]);
    expect(app.db.prepare("SELECT COUNT(*) n FROM security_alerts WHERE type='connector_update_refused' AND subject=? AND status='open'").get(pcId)).toEqual({ n: 0 });
  });

  it('falls back to GitHub when the hub is out of reach or does not hold the release', async () => {
    const out = signRelease('50.0.3');
    // The hub does not answer at all.
    const down = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { reason: 'hub_unreachable' }); };
    const gh = githubFrom(out);
    const u = await update('50.0.3', { hubGet: U.hubAsset({ origin: base }, 'connector-v50.0.3', down), githubGet: gh.get });
    expect(u).toMatchObject({ ok: true, version: '50.0.3', source: 'github' });
    expect(gh.calls).toBe(3);
    // The hub answers but has no such release (404): GitHub again.
    const gh2 = githubFrom(out);
    const u2 = await update('50.0.3', { hubGet: U.hubAsset({ origin: base }, 'connector-v50.0.3', httpDl), githubGet: gh2.get });
    expect(u2).toMatchObject({ ok: true, source: 'github' });
    // Neither has it: the reason says so.
    const u3 = await update('50.0.9', { hubGet: U.hubAsset({ origin: base }, 'connector-v50.0.9', httpDl), githubGet: async () => { throw Object.assign(new Error('404'), { reason: 'not_published' }); } });
    expect(u3).toMatchObject({ ok: false, reason: 'not_published', source: 'hub+github' });
    // An older hub knows no update-result route: the connector ignores the 404; this hub refuses a malformed report.
    expect((await report({ version: '50.0.3', ok: false, reason: 'Not A Code' })).status).toBe(400);
  });
});

it('keeps checked files when an overlapping upload of different bytes reaches storage late', async () => {
  const version = '50.0.10';
  const out = signRelease(version), names = R.releaseNames(version);
  for (const name of [names.manifest, names.signature, names.bundle, names.installer]) {
    await app.hubReleases.upload(version, name, readFileSync(join(out, name)), sys);
  }
  const sums = readFileSync(join(out, 'SHA256SUMS'));
  const stale = Buffer.from('different bundle');
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const resumeStale = Promise.withResolvers<void>();
  const original = app.store.putBlob.bind(app.store);
  const writes = vi.spyOn(app.store, 'putBlob').mockImplementation(async (body, limit) => {
    if (body === sums) { entered.resolve(); await finish.promise; }
    if (body === stale) await resumeStale.promise;
    return original(body, limit);
  });
  try {
    const completing = app.hubReleases.upload(version, 'SHA256SUMS', sums, sys);
    await entered.promise;
    const competing = Promise.allSettled([app.hubReleases.upload(version, names.bundle, stale, sys)]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    finish.resolve();
    await expect(completing).resolves.toMatchObject({ checked: true });
    resumeStale.resolve();
    expect(await competing).toMatchObject([{ status: 'rejected', reason: { code: 'conflict' } }]);
    expect(app.hubReleases.info(version)?.files).toHaveLength(5);
    const installer = await pub(version, names.installer);
    expect(installer.status).toBe(200);
    expect(installer.body).toEqual(readFileSync(join(out, names.installer)));
  } finally {
    finish.resolve();
    resumeStale.resolve();
    writes.mockRestore();
  }
});
