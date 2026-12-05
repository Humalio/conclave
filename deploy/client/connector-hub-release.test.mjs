/**
 * The connector and the installer fetch a release from the hub first (docs/connector.md, "Releases on the hub"): each file from the hub's
 * public release route over the PC's pinned HTTPS connection, from GitHub only when the hub does not give it. A file the hub gives is
 * checked against the release keys the connector carries like any other; a changed one is refused, never replaced from GitHub, and the
 * worker tells the hub why. Throwaway keys and a stub hub on this machine; no live hub, no GitHub.
 */
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packBundle, releaseNames, keyIdOf, sha256, MANIFEST_FORMAT, platformId, buildInstaller } from './connector/release.mjs';
import { updateTo, updateLine, hubAsset, hubFirst } from './connector/update.mjs';
import { connect } from './connector/hubclient.mjs';
import { putHub, readKeyFile } from './connector/keyfile.mjs';
import { readRelease, checkRelease } from './install.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = [];
const mk = (p = 'conclave-hubrel-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const der = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const KEY = { id: keyIdOf(der), public_key: der };
const trust = { release_base: null, keys: [KEY] };
const GH = 'https://github.com/example/conclave/releases/download';

/** A release signed with the throwaway key, as `connector-release.mjs sign` writes it: `{name: Buffer}`. */
function release(version) {
  const n = releaseNames(version);
  const bundle = packBundle([{ path: 'deploy/client/conclave.mjs', data: Buffer.from(`process.stdout.write('${version}\\n');\n`) }, { path: 'deploy/client/connector/builds.mjs', data: Buffer.from('export {};\n') }]);
  const installer = Buffer.from(buildInstaller(readFileSync(join(HERE, 'install.mjs'), 'utf8'), { version, release_base: GH, keys: [KEY] }), 'utf8');
  const manifest = { format: MANIFEST_FORMAT, version, platforms: [platformId()], bundle: { name: n.bundle, sha256: sha256(bundle), size: bundle.length }, installer: { name: n.installer, sha256: sha256(installer), size: installer.length }, git: null, key_id: KEY.id, rollover: null, created_at: '2026-12-01T10:00:00Z' };
  const text = JSON.stringify(manifest, null, 2) + '\n';
  const files = { [n.manifest]: Buffer.from(text), [n.signature]: Buffer.from(edSign(null, Buffer.from(text), privateKey).toString('base64') + '\n'), [n.bundle]: bundle, [n.installer]: installer };
  files.SHA256SUMS = Buffer.from([n.installer, n.manifest, n.signature, n.bundle].map((x) => `${sha256(files[x])}  ${x}`).join('\n') + '\n');
  return files;
}
/** A GitHub that serves `files` (or nothing) and counts what it is asked. */
const github = (files = {}) => { const g = { asked: [], get: async (name) => { g.asked.push(name); if (!(name in files)) throw Object.assign(new Error('404'), { reason: 'not_published' }); return files[name]; } }; return g; };
const run = (version, o) => updateTo(mk(), { version, approved: [version], current: '1.0.0', trust, selfTest: async () => true, node: '22.11.0', ...o });

function findOpenssl() {
  for (const c of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* next */ }
  }
  return null;
}
const OPENSSL = findOpenssl();
function makePki() {
  const d = mk('conclave-hubrel-pki-');
  const o = (...a) => execFileSync(OPENSSL, a, { cwd: d, stdio: 'ignore' });
  o('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=hubrel-test-ca', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  o('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 's.key', '-out', 's.csr', '-subj', '/CN=localhost');
  writeFileSync(join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n');
  o('x509', '-req', '-in', 's.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 's.pem', '-days', '2', '-extfile', 'ext.cnf');
  return { ca: readFileSync(join(d, 'ca.pem'), 'utf8'), cert: readFileSync(join(d, 's.pem'), 'utf8'), key: readFileSync(join(d, 's.key'), 'utf8') };
}

describe('the connector updates from its hub over the pinned connection', { skip: OPENSSL ? false : 'openssl is not available on this PC' }, () => {
  let srv, hub;
  // What the stub hub serves at /connector/v1/release/<tag>/<name>, and an answer to force for one file.
  const served = { tag: '', files: {}, status: {}, asked: [] };
  before(async () => {
    const pki = makePki();
    srv = https.createServer({ key: pki.key, cert: pki.cert }, (req, res) => {
      served.asked.push(req.url);
      const m = /^\/connector\/v1\/release\/([^/]+)\/([^/]+)$/.exec(req.url);
      const name = m ? decodeURIComponent(m[2]) : null;
      if (name && served.status[name]) { res.writeHead(served.status[name]); return res.end('{}'); }
      if (!m || decodeURIComponent(m[1]) !== served.tag || !(name in served.files)) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not_found"}'); }
      res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(served.files[name]);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const home = mk();
    putHub(home, { hubId: 'hub-rel', origin: `https://127.0.0.1:${srv.address().port}`, caPem: pki.ca, appKey: 'ah_app_FAKEreleaseTESTkey000000000001' });
    const c = connect(Object.values(readKeyFile(home).data.hubs)[0]);
    assert.equal(c.ok, true);
    hub = c.hub;
  });
  after(() => new Promise((r) => srv.close(r)));
  const serve = (version, files, status = {}) => { served.tag = `connector-v${version}`; served.files = files; served.status = status; served.asked = []; };

  test('a release only on the hub installs, with no GitHub request', async () => {
    serve('2.0.0', release('2.0.0'));
    const gh = github();
    const u = await run('2.0.0', { hub, githubGet: gh.get });
    assert.deepEqual([u.ok, u.version, u.signer, u.source], [true, '2.0.0', KEY.id, 'hub']);
    assert.deepEqual(gh.asked, []);
    assert.equal(served.asked.length, 3);
  });

  test('a bundle changed by one byte on the hub is refused, GitHub is not asked instead, and the reason says why', async () => {
    const files = release('2.0.1');
    const bad = Buffer.from(files['conclave-connector-2.0.1.bundle']); bad[bad.length - 3] ^= 1;
    serve('2.0.1', { ...files, 'conclave-connector-2.0.1.bundle': bad });
    const gh = github(release('2.0.1'));
    const u = await run('2.0.1', { hub, githubGet: gh.get });
    assert.deepEqual([u.ok, u.reason, u.source], [false, 'bundle_mismatch', 'hub']);
    assert.deepEqual(gh.asked, []);
    assert.equal(updateLine(u.reason), 'The downloaded files do not match the signed release, so they were refused.');
  });

  test('a manifest changed by one byte on the hub fails its signature', async () => {
    const files = release('2.0.2');
    const m = Buffer.from(files['conclave-connector-2.0.2.json']); m[m.indexOf('2.0.2') + 4] = '3'.charCodeAt(0);
    serve('2.0.2', { ...files, 'conclave-connector-2.0.2.json': m });
    const u = await run('2.0.2', { hub, githubGet: github(release('2.0.2')).get });
    assert.deepEqual([u.ok, u.reason, u.source], [false, 'bad_signature', 'hub']);
  });

  test('a file the hub does not give (404 or an error) comes from GitHub, and the source says both', async () => {
    const files = release('2.0.3');
    serve('2.0.3', files, { 'conclave-connector-2.0.3.bundle': 503 });
    const gh = github(files);
    const u = await run('2.0.3', { hub, githubGet: gh.get });
    assert.deepEqual([u.ok, u.source], [true, 'hub+github']);
    assert.deepEqual(gh.asked, ['conclave-connector-2.0.3.bundle']);
    serve('9.9.9', {});
    const gh2 = github(files);
    const u2 = await run('2.0.3', { hub, githubGet: gh2.get });
    assert.deepEqual([u2.ok, u2.source], [true, 'github']);
    assert.equal(gh2.asked.length, 3);
  });

  test('a hub out of reach: every file comes from GitHub', async () => {
    const files = release('2.0.4');
    const gone = { ...hub, origin: 'https://127.0.0.1:1' }; // nothing listens there
    const gh = github(files);
    const u = await run('2.0.4', { hub: gone, githubGet: gh.get });
    assert.deepEqual([u.ok, u.source], [true, 'github']);
    assert.equal(gh.asked.length, 3);
  });
});

describe('the getters', () => {
  test('hubAsset marks every failure as the hub\'s and names a missing file not_published', async () => {
    const get = hubAsset({ origin: 'https://hub.test' }, 'connector-v1.2.3', async (_h, path) => (path.endsWith('/x') ? { status: 404, body: Buffer.alloc(0) } : { status: 500, body: Buffer.alloc(0) }));
    await assert.rejects(get('x', 10), (e) => e.hub === true && e.reason === 'not_published');
    await assert.rejects(get('y', 10), (e) => e.hub === true && e.reason === 'download_failed');
    const down = hubAsset({ origin: 'https://hub.test' }, 'connector-v1.2.3', async () => { throw new Error('ECONNREFUSED'); });
    await assert.rejects(down('x', 10), (e) => e.hub === true && e.reason === 'download_failed');
    const seen = [];
    await hubAsset({ origin: 'https://hub.test' }, 'connector-v1.2.3', async (_h, path, o) => { seen.push([path, o.maxBytes]); return { status: 200, body: Buffer.from('ok') }; })('conclave-connector-1.2.3.json', 65536);
    assert.deepEqual(seen, [['/connector/v1/release/connector-v1.2.3/conclave-connector-1.2.3.json', 65536]]);
  });
  test('hubFirst never asks GitHub after the hub gave a file, and passes on a GitHub failure', async () => {
    const from = new Set(), tried = new Set();
    const g = github({});
    const get = hubFirst(async () => Buffer.from('hub'), g.get, from, tried);
    assert.equal((await get('a', 9)).toString(), 'hub');
    assert.deepEqual(g.asked, []);
    const get2 = hubFirst(async () => { throw Object.assign(new Error('x'), { reason: 'not_published', hub: true }); }, g.get);
    await assert.rejects(get2('a', 9), (e) => e.reason === 'not_published');
    assert.deepEqual(g.asked, ['a']);
  });
  test('with no hub and no Releases page there is no source', async () => {
    const u = await run('2.1.0', {});
    assert.deepEqual([u.ok, u.reason, u.source], [false, 'no_release_source', null]);
  });
});

describe('the installer reads the release from the hub first', () => {
  const embed = { version: '2.2.0', release_base: GH, keys: [KEY] };
  const files = release('2.2.0');
  const at = (base) => Object.fromEntries(Object.entries(files).map(([n, b]) => [`${base}/connector-v2.2.0/${n}`, b]));
  const fetcher = (map, asked) => async (url) => { asked.push(url); if (!(url in map)) throw new Error('HTTP 404'); return map[url]; };

  test('from the hub named by --hub, with no GitHub request; the release checks out', async () => {
    const asked = [];
    const rel = await readRelease(embed, undefined, 'https://hub.example.org/', fetcher(at('https://hub.example.org/connector/v1/release'), asked));
    assert.ok(asked.every((u) => u.startsWith('https://hub.example.org/connector/v1/release/connector-v2.2.0/')));
    assert.equal(checkRelease({ ...rel, installer: files['conclave-install-2.2.0.mjs'] }, embed).ok, true);
  });
  test('a bundle changed by one byte on the hub is refused, not replaced from GitHub', async () => {
    const asked = [];
    const map = at('https://hub.example.org/connector/v1/release');
    const k = 'https://hub.example.org/connector/v1/release/connector-v2.2.0/conclave-connector-2.2.0.bundle';
    map[k] = Buffer.from(map[k]); map[k][5] ^= 1;
    const rel = await readRelease(embed, undefined, 'https://hub.example.org', fetcher({ ...map, ...at(GH) }, asked));
    assert.ok(!asked.some((u) => u.startsWith(GH)));
    assert.equal(checkRelease({ ...rel, installer: files['conclave-install-2.2.0.mjs'] }, embed).reason, 'bundle_mismatch');
  });
  test('a hub that does not give a file: that file from the Releases page', async () => {
    const asked = [];
    const rel = await readRelease(embed, undefined, 'https://hub.example.org', fetcher(at(GH), asked));
    assert.equal(asked.filter((u) => u.startsWith(GH)).length, 3);
    assert.equal(checkRelease({ ...rel, installer: files['conclave-install-2.2.0.mjs'] }, embed).ok, true);
    // A hub address that is not https is not asked at all.
    const asked2 = [];
    await readRelease(embed, undefined, 'http://hub.example.org', fetcher(at(GH), asked2));
    assert.ok(asked2.every((u) => u.startsWith(GH)));
  });
});
