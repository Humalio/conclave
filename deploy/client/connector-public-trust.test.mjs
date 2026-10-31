// The automatic trust mode (docs/connector.md, "Trust modes"): a hub with a publicly trusted certificate is paired in Public
// mode (no --ca), trusting only the public roots; a hub paired with a pinned CA (Private) never falls back to them.
// The public roots are replaced by a throwaway CA in the tests, so no real certificate authority is needed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { testCa } from '../../server/test/test-ca.mjs';
import { pair, checkHub, PAIR_LINES } from './connector/pairing.mjs';
import { readKeyFile, findHub, putHub, caFingerprint } from './connector/keyfile.mjs';
import { connect, request } from './connector/hubclient.mjs';
import { setPublicRootsForTest, PUBLIC_CA, isPublic } from './connector/tls.mjs';
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-')); // the Codex user config the connector writes trust to

const CODE = 'cnc-pair-' + 'a'.repeat(26);
const APP = 'ah_app_aaaabbbbcccc_' + 'x'.repeat(30);
const HUB_ID = 'hub-aaaabbbbcccc';
const tmp = () => mkdtempSync(join(tmpdir(), 'cnpub-'));
const check16 = (sha) => sha.slice(0, 16);

function stub(pki) {
  const st = { pairBodies: [], origin: '' };
  const server = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'https://x');
      const json = (s, j) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (u.pathname === '/onboard/ca.crt') { res.writeHead(200); return res.end(pki.caPem); }
      if (u.pathname === '/connector/v1/hub') return json(200, { hub_id: HUB_ID, origin: st.origin });
      if (u.pathname === '/connector/v1/pair') {
        const b = JSON.parse(raw); st.pairBodies.push(b);
        return json(200, { app_key: APP, hub: { id: HUB_ID, origin: st.origin }, pc: { id: 'pc_1', name: 'laptop' } });
      }
      json(404, { error: 'not_found' });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => { st.origin = `https://127.0.0.1:${server.address().port}`; ok({ server, st }); }));
}

describe('Public trust mode', () => {
  let pki, other, hub, evil;
  before(async () => { pki = testCa(); other = testCa(); hub = await stub(pki); evil = await stub(other); });
  after(() => { setPublicRootsForTest(null); hub.server.close(); evil.server.close(); });

  test('a hub whose certificate a public root vouches for pairs with no check, and the section is the Public marker', async () => {
    setPublicRootsForTest([pki.caPem]);
    const home = tmp();
    const r = await pair(home, { origin: hub.st.origin, code: CODE });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(hub.st.pairBodies.at(-1).hub_ca_sha256, PUBLIC_CA);
    const sec = Object.values(readKeyFile(home).data.hubs)[0];
    assert.equal(sec.ca_sha256, PUBLIC_CA);
    assert.equal(sec.ca_pem, undefined);
    assert.ok(isPublic(sec));
    assert.ok(findHub(readKeyFile(home).data, HUB_ID, PUBLIC_CA).ok);
    assert.deepEqual(findHub(readKeyFile(home).data, HUB_ID, caFingerprint(pki.caPem)), { ok: false, reason: 'ca_changed' });
    rmSync(home, { recursive: true, force: true });
  });

  test('a certificate no public root vouches for is refused before the code leaves, with a line of its own', async () => {
    setPublicRootsForTest([other.caPem]);
    const home = tmp();
    const n = hub.st.pairBodies.length;
    const r = await pair(home, { origin: hub.st.origin, code: CODE });
    assert.deepEqual(r, { ok: false, reason: 'public_untrusted' });
    assert.equal(hub.st.pairBodies.length, n, 'no code was sent');
    assert.ok(PAIR_LINES.public_untrusted);
    assert.deepEqual(readKeyFile(home).data.hubs, {});
    rmSync(home, { recursive: true, force: true });
  });

  test('a root added through NODE_EXTRA_CA_CERTS is not trusted', async () => {
    const dir = tmp();
    const f = join(dir, 'extra.pem');
    writeFileSync(f, pki.caPem);
    const script = join(dir, 'probe.mjs');
    const url = new URL('./connector/pairing.mjs', import.meta.url).href;
    writeFileSync(script, [
      "process.env.CONCLAVE_KEY_STORE = 'file';",
      `const { checkHub } = await import(${JSON.stringify(url)});`,
      `const r = await checkHub(${JSON.stringify(dir)}, { origin: ${JSON.stringify(hub.st.origin)} });`,
      'console.log(JSON.stringify(r.reason ?? "ok"));',
    ].join('\n'));
    const o = await promisify(execFile)(process.execPath, [script], { env: { ...process.env, NODE_EXTRA_CA_CERTS: f }, encoding: 'utf8' });
    assert.equal(o.stdout.trim(), '"public_untrusted"', o.stderr);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a Private pairing refuses another CA's valid certificate and never falls back to the public roots", async () => {
    setPublicRootsForTest([other.caPem]); // the public roots vouch for the other hub
    const home = tmp();
    const r = await checkHub(home, { origin: evil.st.origin, check: check16(caFingerprint(pki.caPem)) });
    assert.equal(r.ok, false);
    const c = connect({ origin: evil.st.origin, ca_pem: pki.caPem, ca_sha256: caFingerprint(pki.caPem) });
    assert.equal(c.ok, true);
    await assert.rejects(() => request(c.hub, 'GET', '/connector/v1/hub', { timeoutMs: 5000 }), (e) => e.reason === 'tls_refused');
    rmSync(home, { recursive: true, force: true });
  });

  test('a wrong check is refused as bad_check, never read as Public', async () => {
    setPublicRootsForTest([pki.caPem]);
    const home = tmp();
    for (const check of ['', 'zz', 'abc']) assert.deepEqual(await checkHub(home, { origin: hub.st.origin, check }), { ok: false, reason: 'bad_check' }, JSON.stringify(check));
    rmSync(home, { recursive: true, force: true });
  });

  test('changing the mode needs the user to confirm and replaces the old section', async () => {
    setPublicRootsForTest([pki.caPem]);
    const home = tmp();
    putHub(home, { hubId: HUB_ID, origin: hub.st.origin, caPem: pki.caPem, appKey: APP }); // Private first
    const r = await checkHub(home, { origin: hub.st.origin }); // then Public
    assert.equal(r.reason, 'ca_changed');
    const ok = await checkHub(home, { origin: hub.st.origin }, { confirmChange: true });
    assert.equal(ok.ok, true);
    putHub(home, { hubId: HUB_ID, origin: hub.st.origin, appKey: APP, mode: 'public' });
    const secs = Object.values(readKeyFile(home).data.hubs);
    assert.equal(secs.length, 1);
    assert.equal(secs[0].ca_sha256, PUBLIC_CA);
    // and back: a pinned check against a Public section needs the confirmation too
    const back = await checkHub(home, { origin: hub.st.origin, check: check16(caFingerprint(pki.caPem)) });
    assert.equal(back.reason, 'ca_changed');
    rmSync(home, { recursive: true, force: true });
  });

  test('a Public section holding a CA is refused when it is connected to', () => {
    const c = connect({ origin: hub.st.origin, ca_sha256: PUBLIC_CA, ca_pem: pki.caPem });
    assert.deepEqual(c, { ok: false, reason: 'ca_changed' });
  });
});
