// A PC already connected to a hub is never paired again by accident (docs/onboarding.md, "Pairing"): while the hub accepts the
// PC's key for it, `pair`, `conclave pair` and the installer's pairing send no code and change nothing, so the agents already
// there keep signing in. A key the hub refuses (Re-enrol PC revokes it) pairs again; only --replace-key replaces a working one.
// Everything runs against a stub HTTPS hub with throwaway certificates, in temporary folders.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { testCa } from '../../server/test/test-ca.mjs';
import { pair, PAIR_LINES } from './connector/pairing.mjs';
import { readKeyFile, putHub, putAgentKey, hubKeyOf } from './connector/keyfile.mjs';
import { markerPath } from './connector/isolation.mjs';
import { agentRows, SUSPENDED_LINE } from './connector/onboard.mjs';
process.env.CONCLAVE_KEY_STORE = 'file';

const here = dirname(fileURLToPath(import.meta.url));
const code = (c) => 'cnc-pair-' + c.repeat(26);
const made = [];
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), `cnrp-${p}-`)); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const check16 = (sha) => sha.slice(0, 16).match(/.{4}/g).join(' ');

/** A stub hub: every pairing gives a new app key; `/connector/v1/setup` accepts only keys it has not revoked. */
function stubHub(pki, hubId = 'hub-aaaabbbbcccc') {
  const st = { codes: [], auths: [], live: new Set(), held: new Map(), n: 0, origin: '', down: false };
  const server = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const json = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      const u = new URL(req.url, 'https://x');
      if (u.pathname === '/onboard/ca.crt') { res.writeHead(200); return res.end(pki.caPem); }
      if (u.pathname === '/connector/v1/hub') return json(200, { hub_id: hubId, origin: st.origin });
      if (u.pathname === '/connector/v1/pair') {
        const body = JSON.parse(raw);
        st.codes.push(body.pairing_code);
        const key = `ah_app_aaaabbbbcccc_${String(++st.n).padStart(30, 'k')}`;
        st.live.add(key);
        return json(200, { app_key: key, hub: { id: hubId, origin: st.origin }, pc: { id: `pc_${st.n}`, name: 'laptop' } });
      }
      if (u.pathname === '/connector/v1/setup') {
        st.auths.push(String(req.headers.authorization ?? ''));
        if (st.down) return json(503, { error: 'unavailable' });
        const held = st.held.get(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
        // The hub's answer to a genuine key whose PC or key it holds: 423 suspended (only on this check), or 401 key_expired.
        if (held) return held === 'pc_suspended' ? json(423, { error: 'suspended', message: 'This PC is suspended on this hub; ask the operator to reactivate it.' }) : json(401, { error: held, message: 'held' });
        return st.live.has(String(req.headers.authorization ?? '').replace(/^Bearer /, '')) ? json(200, { steps: [], agents: [] }) : json(401, { error: 'unauthorized' });
      }
      json(404, { error: 'not_found' });
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => { st.origin = `https://127.0.0.1:${server.address().port}`; ok({ server, st, origin: st.origin }); }));
}

describe('a PC already connected to a hub is not paired again', () => {
  let pki, hub;
  before(async () => { pki = testCa('Conclave hub CA'); hub = await stubHub(pki); });
  after(() => hub.server.close());

  /** A PC paired once, with an agent key and another hub's section beside it. */
  async function pairedPc(name) {
    const home = tmp(name);
    const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('a') });
    assert.equal(r.ok, true);
    putAgentKey(home, r.hubKey, 'CONCLAVE_T_DEV_SESSION_KEY', 'ah_ses_devdevdevdev_secret');
    const other = testCa('Another hub CA');
    putHub(home, { hubId: 'hub-zzzzyyyyxxxx', origin: 'https://other.test', caPem: other.caPem, appKey: 'ah_app_zzzzyyyyxxxx_' + 'o'.repeat(30) });
    return { home, hubKey: r.hubKey, before: readFileSync(join(home, 'keys.json'), 'utf8') };
  }

  test('a working key is kept: no code is sent, the key file is unchanged, and its agents still sign in', async () => {
    const { home, hubKey, before } = await pairedPc('kept');
    const sent = hub.st.codes.length;
    const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('b') });
    assert.deepEqual(r, { ok: false, reason: 'already_paired', hub: { id: 'hub-aaaabbbbcccc', origin: hub.origin } });
    assert.equal(PAIR_LINES.already_paired, 'This PC is already connected to this hub, and its key still works. The code was not used and nothing changed.');
    assert.equal(hub.st.codes.length, sent, 'the code never left the PC');
    assert.equal(readFileSync(join(home, 'keys.json'), 'utf8'), before);
    const s = readKeyFile(home).data.hubs[hubKey];
    assert.ok(hub.st.live.has(s.app_key), 'the hub still accepts the key the agents sign in through');
    assert.equal(s.agents.CONCLAVE_T_DEV_SESSION_KEY.session_key, 'ah_ses_devdevdevdev_secret');
  });

  test('the three rules on one PC: a working key is kept, a suspended PC stops, and only a revoked key pairs again', async () => {
    const { home, hubKey, before } = await pairedPc('three-rules');
    const key = readKeyFile(home).data.hubs[hubKey].app_key;
    const sent = hub.st.codes.length;
    const again = () => pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('h') });
    assert.equal((await again()).reason, 'already_paired'); // paired with this hub
    hub.st.held.set(key, 'pc_suspended'); // the hub answers 423 suspended
    try {
      assert.equal((await agentRows(home, hubKey)).hub, 'suspended');
      assert.equal((await again()).reason, 'pc_suspended');
    } finally { hub.st.held.delete(key); }
    assert.equal(hub.st.codes.length, sent, 'no code left the PC while its key worked or was suspended');
    assert.equal(readFileSync(join(home, 'keys.json'), 'utf8'), before);
    hub.st.live.delete(key); // revoked, as Re-enrol PC does: the hub answers 401
    assert.equal((await agentRows(home, hubKey)).hub, 'key_refused');
    const r = await again();
    assert.equal(r.ok, true);
    assert.equal(hub.st.codes.length, sent + 1);
    assert.notEqual(readKeyFile(home).data.hubs[r.hubKey].app_key, key);
  });

  test('a hub that cannot answer keeps the key too', async () => {
    const { home, before } = await pairedPc('down');
    hub.st.down = true;
    try {
      const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('c') });
      assert.equal(r.reason, 'already_paired');
    } finally { hub.st.down = false; }
    assert.equal(readFileSync(join(home, 'keys.json'), 'utf8'), before);
  });

  test('a key the hub refused (Re-enrol PC revoked it) pairs again, and the other hub is left as it was', async () => {
    const { home, hubKey } = await pairedPc('refused');
    const old = readKeyFile(home).data.hubs[hubKey].app_key;
    hub.st.live.delete(old);
    const otherBefore = JSON.stringify(Object.values(readKeyFile(home).data.hubs).find((s) => s.hub_id === 'hub-zzzzyyyyxxxx'));
    const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('d') });
    assert.equal(r.ok, true);
    assert.notEqual(readKeyFile(home).data.hubs[r.hubKey].app_key, old);
    assert.equal(JSON.stringify(Object.values(readKeyFile(home).data.hubs).find((s) => s.hub_id === 'hub-zzzzyyyyxxxx')), otherBefore);
  });

  for (const held of ['pc_suspended', 'key_expired']) {
    test(`a PC the hub holds (${held}) is never paired again: setup status says so, and pairing sends nothing`, async () => {
      const { home, hubKey, before } = await pairedPc(`held-${held}`);
      hub.st.held.set(readKeyFile(home).data.hubs[hubKey].app_key, held);
      const sent = hub.st.codes.length;
      assert.equal((await agentRows(home, hubKey)).hub, held === 'pc_suspended' ? 'suspended' : held, 'not read as a refused key');
      const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('g') });
      assert.deepEqual(r, { ok: false, reason: held, hub: { id: 'hub-aaaabbbbcccc', origin: hub.origin } });
      assert.match(PAIR_LINES[held], held === 'pc_suspended' ? /^This PC is suspended on this hub; ask the operator to reactivate it. The code was not used/ : /re-enrol this PC/);
      assert.equal(hub.st.codes.length, sent);
      assert.equal(readFileSync(join(home, 'keys.json'), 'utf8'), before);
    });
  }

  test('a protected (hardened) PC is asked through its key service, so its working key is kept', async () => {
    const home = tmp('hardened');
    const hubKey = hubKeyOf('hub-aaaabbbbcccc', pki.caSha256);
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\cnrp-${Date.now()}-${Math.random().toString(16).slice(2)}` : join(home, 'v.sock');
    // The key service: it puts the real key in where the placeholder is, and the hub accepts it.
    const relayed = [];
    const svc = http.createServer((req, res) => {
      relayed.push(`${req.url} ${req.headers.authorization}`);
      res.writeHead(req.url === `/relay/${encodeURIComponent(hubKey)}/connector/v1/setup` && req.headers.authorization === 'Bearer vault:app' ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ steps: [], agents: [] }));
    });
    await new Promise((ok) => svc.listen(address, ok));
    try {
      const view = join(home, 'keyview.json');
      const section = { hub_id: 'hub-aaaabbbbcccc', origin: hub.origin, ca_sha256: pki.caSha256, ca_pem: pki.caPem, app_key: 'vault:app', agents: { CONCLAVE_T_DEV_SESSION_KEY: { session_key: 'vault:ses:1' } }, relay: { address, hub_key: hubKey } };
      writeFileSync(view, JSON.stringify({ version: 1, hubs: { [hubKey]: section } }));
      writeFileSync(markerPath(home), JSON.stringify({ level: 'hardened', address, view }));
      const before = readFileSync(view, 'utf8');
      const sent = hub.st.codes.length, asked = hub.st.auths.length;
      const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('h') });
      assert.equal(r.reason, 'already_paired');
      assert.deepEqual(relayed, [`/relay/${encodeURIComponent(hubKey)}/connector/v1/setup Bearer vault:app`], 'the check went through the key service');
      assert.equal(hub.st.auths.length, asked, 'the placeholder never went to the hub directly');
      assert.equal(hub.st.codes.length, sent);
      assert.equal(readFileSync(view, 'utf8'), before);
    } finally { await new Promise((ok) => svc.close(ok)); }
  });

  for (const change of ['certificate', 'address']) {
    test(`after a confirmed ${change} change, the stored key is never sent to the new hub, and pairing goes ahead`, async () => {
      const { home, hubKey } = await pairedPc(`moved-${change}`);
      const old = readKeyFile(home).data.hubs[hubKey].app_key;
      const pki2 = change === 'certificate' ? testCa('Conclave hub CA, new') : pki;
      const moved = await stubHub(pki2);
      try {
        const at = { origin: moved.origin, check: check16(pki2.caSha256), code: code('i') };
        assert.equal((await pair(home, at)).reason, change === 'certificate' ? 'ca_changed' : 'origin_changed', 'not without the user confirming');
        const r = await pair(home, at, { confirmChange: true });
        assert.equal(r.ok, true);
        assert.deepEqual(moved.st.auths, [], 'no key was sent to the new address or certificate');
        assert.equal(moved.st.codes.length, 1);
        assert.notEqual(readKeyFile(home).data.hubs[r.hubKey].app_key, old);
        assert.equal(readKeyFile(home).data.hubs[r.hubKey].origin, moved.origin);
      } finally { moved.server.close(); }
    });
  }

  test('only replaceKey replaces a working key', async () => {
    const { home, hubKey } = await pairedPc('replace');
    const old = readKeyFile(home).data.hubs[hubKey].app_key;
    const r = await pair(home, { origin: hub.origin, check: check16(pki.caSha256), code: code('e') }, { replaceKey: true });
    assert.equal(r.ok, true);
    assert.notEqual(readKeyFile(home).data.hubs[r.hubKey].app_key, old);
  });

  test('`conclave pair` says so in one line, prints already_connected, sends nothing and exits 0; --replace-key pairs', async () => {
    const { home, before } = await pairedPc('cli');
    const sent = hub.st.codes.length;
    const env = { ...process.env, CONCLAVE_HOME: home, CONCLAVE_KEY_STORE: 'file' };
    // Not spawnSync: the stub hub answers from this process, so the child must run while this one keeps serving.
    const run = (extra) => new Promise((ok) => {
      const c = spawn(process.execPath, [join(here, 'conclave.mjs'), 'pair', '--hub', hub.origin, '--check', pki.caSha256, ...extra], { env });
      let stdout = '', stderr = '';
      c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
      c.on('close', (status) => ok({ status, stdout, stderr }));
      c.stdin.end(code('f'));
    });
    const r = await run([]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${PAIR_LINES.already_paired}\nalready_connected: hub-aaaabbbbcccc\n`);
    assert.doesNotMatch(r.stdout, /code_kind/);
    assert.equal(hub.st.codes.length, sent);
    assert.equal(readFileSync(join(home, 'keys.json'), 'utf8'), before);
    // A suspended PC: `conclave setup status` and `conclave pair` each say so in their own line, and nothing is sent.
    const key = readKeyFile(home).data.hubs[Object.keys(readKeyFile(home).data.hubs).find((k) => readKeyFile(home).data.hubs[k].hub_id === 'hub-aaaabbbbcccc')].app_key;
    hub.st.held.set(key, 'pc_suspended');
    const status = await new Promise((ok) => { const c = spawn(process.execPath, [join(here, 'conclave.mjs'), 'setup', 'status', '--hub', 'hub-aaaabbbbcccc'], { env }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => ok(o)); });
    assert.ok(status.startsWith(`${SUSPENDED_LINE} No agent here can be shown as connected, and pairing again is not the way back.\n`), status);
    assert.doesNotMatch(status, /refused this PC's key/);
    const susp = await run([]);
    assert.equal(susp.status, 0, susp.stderr);
    assert.equal(susp.stdout, `${PAIR_LINES.pc_suspended}\nalready_connected: hub-aaaabbbbcccc\n`);
    assert.equal(hub.st.codes.length, sent);
    hub.st.held.delete(key);
    const again = await run(['--replace-key']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^Paired with the hub\.\nhub: hub-aaaabbbbcccc\ncode_kind: pc\n$/);
    assert.equal(hub.st.codes.length, sent + 1);
  });
});

describe("the installer's pairing", () => {
  const src = readFileSync(join(here, 'install.mjs'), 'utf8');
  test('passes --replace-key on only when it was given, and redeems no invite on a PC it left as it was', () => {
    assert.ok(src.includes("...(pair.replaceKey ? ['--replace-key'] : [])"));
    assert.ok(src.includes("replaceKey: has('--replace-key')"));
    assert.ok(src.includes("const kept = /^already_connected: /m.test(String(r.stdout ?? ''));"));
    assert.ok(src.includes('if (inv && !kept) {'));
  });
});
