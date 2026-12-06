/**
 * The connector keeps its hub connection alive (docs/connector.md, "Staying connected"): a push stream that aborts, a hub that
 * restarts, or a hub that moves to another address (behind a relay) is picked up again with backoff and jitter, forever; a
 * worker that reaches no hub for a while restarts itself; and `conclave service status` shows the last check-in and says
 * plainly when it is stale. Plain node:test, stub hubs over HTTPS made with openssl (skipped if there is none).
 */
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWorker } from './connector/worker.mjs';
import { putHub, caFingerprint } from './connector/keyfile.mjs';
import { spawn } from 'node:child_process';
import { recordStarted } from './connector/processes.mjs';
import { alive } from './connector/run.mjs';
import { serviceStatus, checkInLine, recordCheckIn, lastCheckIn, STALE_CHECK_IN_MS } from './connector/service.mjs';

const tmp = [];
const mk = (p = 'conclave-recon-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ok, ms = 10_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms && !ok()) await sleep(20); return ok(); };
const APP = 'ah_app_FAKEappKEYforRECONNECTtests01';

function findOpenssl() {
  for (const c of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* next */ }
  }
  return null;
}
const OPENSSL = findOpenssl();
function makePki(cn) {
  const d = mk('conclave-pki-');
  const o = (...a) => execFileSync(OPENSSL, a, { cwd: d, stdio: 'ignore' });
  o('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', `/CN=${cn}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  o('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 's.key', '-out', 's.csr', '-subj', '/CN=localhost');
  writeFileSync(join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n');
  o('x509', '-req', '-in', 's.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 's.pem', '-days', '2', '-extfile', 'ext.cnf');
  return { ca: readFileSync(join(d, 'ca.pem'), 'utf8'), cert: readFileSync(join(d, 's.pem'), 'utf8'), key: readFileSync(join(d, 's.key'), 'utf8') };
}

/** A stub hub: counts check-ins and stream opens; `checkIns: 'down'` answers 503; `killStreams()` aborts every open stream. */
function stubHub(pki) {
  const s = { checkIns: 0, opens: 0, streams: [], mode: 'up', server: null, port: 0 };
  const sockets = new Set();
  const make = () => {
    const srv = https.createServer({ key: pki.key, cert: pki.cert }, (req, res) => {
      const json = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      req.resume();
      req.on('end', () => {
        const url = new URL(req.url, 'https://x');
        if (req.headers.authorization !== `Bearer ${APP}`) return json(401, { error: 'unauthorized' });
        if (url.pathname === '/connector/v1/check-in') { s.checkIns++; return s.mode === 'down' ? json(503, { error: 'unavailable' }) : s.mode === 'refuse' ? json(401, { error: 'unauthorized' }) : json(200, { ok: true, orders: 0, ignored_agents: 0 }); }
        if (url.pathname === '/connector/v1/stream') {
          s.opens++;
          if (s.mode === 'down') return json(503, { error: 'unavailable' });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('event: orders\ndata: {}\n\n');
          s.streams.push(res);
          return;
        }
        if (url.pathname === '/connector/v1/orders') return json(200, { orders: [] });
        if (url.pathname === '/connector/v1/versions/approved') return json(200, { versions: [] });
        return json(404, { error: 'not_found' });
      });
    });
    srv.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
    return srv;
  };
  s.start = (port = 0) => new Promise((r) => { s.server = make(); s.server.listen(port, '127.0.0.1', () => { s.port = s.server.address().port; r(); }); });
  s.killStreams = () => { for (const x of s.streams) { try { x.destroy(); } catch { /* gone */ } } s.streams = []; };
  s.stop = () => new Promise((r) => { for (const c of sockets) c.destroy(); s.streams = []; s.server.close(r); });
  s.origin = () => `https://127.0.0.1:${s.port}`;
  return s;
}

describe('the connector keeps its hub connection', { skip: !OPENSSL }, () => {
  let pki;
  before(() => { pki = makePki('reconnect-test-ca'); });
  const homeFor = (hub) => { const home = mk(); putHub(home, { hubId: 'hub-recon', origin: hub.origin(), caPem: pki.ca, appKey: APP }); return home; };
  const run = (home, deps = {}) => {
    const ac = new AbortController();
    const done = runWorker({ home, signal: ac.signal, log: () => {}, claudeJson: join(home, 'claude.json'), deps: { noBridge: true, intervalMs: 150, exec: () => ({ status: 1, stdout: '', stderr: '' }), streamBackoffMs: 30, longPollWindowMs: 400, longPollWait: 1, forceExit: () => {}, ...deps } });
    return { ac, done, stop: async () => { ac.abort(); return done; } };
  };

  test('a stream the hub aborts is opened again, again and again', async () => {
    const hub = stubHub(pki); await hub.start();
    const w = run(homeFor(hub));
    assert.ok(await waitFor(() => hub.streams.length === 1));
    for (let i = 2; i <= 4; i++) { hub.killStreams(); assert.ok(await waitFor(() => hub.opens >= i, 8000), `opened again (${i})`); }
    await w.stop(); await hub.stop();
  });

  test('a hub that restarts (same address) gets its stream and check-ins back', async () => {
    const hub = stubHub(pki); await hub.start();
    const port = hub.port;
    const w = run(homeFor(hub));
    assert.ok(await waitFor(() => hub.streams.length === 1 && hub.checkIns >= 1));
    await hub.stop();
    await sleep(400); // down for a while
    Object.assign(hub, { opens: 0, checkIns: 0 });
    await hub.start(port);
    assert.ok(await waitFor(() => hub.checkIns >= 2, 10_000), 'check-ins resumed');
    assert.ok(await waitFor(() => hub.streams.length === 1, 10_000), 'the stream is open again');
    await w.stop(); await hub.stop();
  });

  test('a hub that moves to another address: the stream is opened on the new one and left on the old', async () => {
    const a = stubHub(pki), b = stubHub(pki); await a.start(); await b.start();
    const home = homeFor(a);
    const w = run(home);
    assert.ok(await waitFor(() => a.streams.length === 1));
    putHub(home, { hubId: 'hub-recon', origin: b.origin(), caPem: pki.ca, appKey: APP }); // the key file now names the hub behind the relay
    assert.ok(await waitFor(() => b.streams.length === 1 && b.checkIns >= 1, 10_000), 'the stream opened on the new address');
    const opensA = a.opens;
    await sleep(500);
    assert.equal(a.opens, opensA, 'nothing keeps knocking on the old address');
    await w.stop(); await a.stop(); await b.stop();
  });

  test('the backoff between stream attempts has jitter', async () => {
    const hub = stubHub(pki); await hub.start();
    let calls = 0;
    const w = run(homeFor(hub), { random: () => { calls++; return 0.5; } });
    assert.ok(await waitFor(() => hub.streams.length === 1));
    hub.killStreams();
    assert.ok(await waitFor(() => hub.opens >= 2, 8000));
    assert.ok(calls > 0, 'the jitter source was used');
    await w.stop(); await hub.stop();
  });

  test('a worker that gets no answer from any hub for the watchdog time restarts; one that does not need one does not', async () => {
    const hub = stubHub(pki); await hub.start();
    const home = homeFor(hub);
    await hub.stop(); // nothing listens: connection refused
    const w = run(home, { watchdogMs: 500, watchdogCheckMs: 50 });
    const why = await Promise.race([w.done, sleep(6000).then(() => 'still running')]);
    assert.equal(why, 'restart');
    // A hub that answers: no restart.
    const ok = stubHub(pki); await ok.start();
    const w2 = run(homeFor(ok), { watchdogMs: 500, watchdogCheckMs: 50 });
    assert.ok(await waitFor(() => ok.checkIns >= 6, 10_000));
    assert.notEqual(await Promise.race([w2.done, sleep(300).then(() => 'running')]), 'restart');
    await w2.stop(); await ok.stop();
  });

  test('a watchdog restart never ends a live agent run: a detached run recorded in the home is still alive after the worker restarts', async () => {
    const hub = stubHub(pki); await hub.start();
    const home = homeFor(hub);
    await hub.stop();
    // A woken run as the wake starts it: detached, its own process, recorded with its process id (wake.mjs).
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    recordStarted(home, { pid: child.pid, image: process.execPath, what: 'woken turn for a test agent' });
    try {
      const w = run(home, { watchdogMs: 400, watchdogCheckMs: 50 });
      assert.equal(await Promise.race([w.done, sleep(6000).then(() => 'still running')]), 'restart');
      assert.equal(alive(child.pid), true, 'the run is still alive after the restart');
      const w2 = run(home, { watchdogMs: 400, watchdogCheckMs: 50 }); // the next worker starts and restarts the same way
      assert.equal(await Promise.race([w2.done, sleep(6000).then(() => 'still running')]), 'restart');
      assert.equal(alive(child.pid), true, 'and after the next one');
    } finally { try { process.kill(child.pid); } catch { /* gone */ } }
  });

  test('a hub that answers with a refusal (401, suspended PC or revoked key) or an error (503) is reachable: no restart, and the status says what happened', async () => {
    for (const mode of ['refuse', 'down']) {
      const hub = stubHub(pki); await hub.start(); hub.mode = mode;
      const home = homeFor(hub);
      const watchdogMs = 2500;
      const w = run(home, { watchdogMs, watchdogCheckMs: 50 });
      try {
        assert.ok(await waitFor(() => hub.checkIns >= 2), mode + ': the worker reached the hub');
        const checkIns = hub.checkIns;
        assert.equal(await Promise.race([w.done, sleep(2 * watchdogMs).then(() => 'running')]), 'running', mode + ': the worker stayed up across two watchdog periods');
        assert.ok(hub.checkIns >= checkIns + 2, mode + ': check-ins continued');
        if (mode === 'refuse') { const l = lastCheckIn(home); assert.ok(l.refused_at > 0 && l.at === null); assert.ok(checkInLine(true, l).startsWith('the hub refused the key (PC suspended or key revoked)')); }
      } finally { await w.stop(); await hub.stop(); }
    }
  });

  test('every check-in a hub answers is recorded for `service status`', async () => {
    const hub = stubHub(pki); await hub.start();
    const home = homeFor(hub);
    const w = run(home);
    assert.ok(await waitFor(() => lastCheckIn(home) !== null));
    assert.ok(Date.now() - lastCheckIn(home).at < 5000);
    assert.equal(lastCheckIn(home).hub_id, 'hub-recon');
    assert.ok(serviceStatus(home, { platform: 'linux', exec: () => ({ status: 1, stdout: '', stderr: '' }) }).last_check_in.at > 0);
    await w.stop(); await hub.stop();
  });
});

describe('what `conclave service status` says about the last check-in', () => {
  const now = 1_700_000_000_000;
  test('a recent one is shown as a time', () => { assert.equal(checkInLine(true, { at: now - 3 * 60_000 }, now), 'last check-in 3 min ago'); });
  test('a stale one while the service runs is said plainly', () => {
    const line = checkInLine(true, { at: now - 24 * 60_000 }, now);
    assert.match(line, /^STALE: running, but the last check-in with a hub was 24 min ago/);
    assert.ok(STALE_CHECK_IN_MS < 24 * 60_000);
  });
  test('a refusal newer than the last check-in is not called stale; an old refusal after a fresh check-in is not shown', () => {
    assert.equal(checkInLine(true, { at: now - 30 * 60_000, refused_at: now - 60_000 }, now), 'the hub refused the key (PC suspended or key revoked) 1 min ago; last check-in 30 min ago');
    assert.equal(checkInLine(true, { at: now - 60_000, refused_at: now - 30 * 60_000 }, now), 'last check-in 1 min ago');
  });
  test('none yet, and a stopped service with an old one, are not called stale', () => {
    assert.equal(checkInLine(true, null, now), 'no check-in recorded yet');
    assert.equal(checkInLine(false, null, now), 'no check-in recorded');
    assert.equal(checkInLine(false, { at: now - 5 * 3600_000 }, now), 'last check-in 5 h ago');
  });
  test('the record is read back, and a damaged one reads as none', () => {
    const home = mk();
    recordCheckIn(home, 'hub-x', 1234);
    assert.deepEqual(lastCheckIn(home), { at: 1234, refused_at: null, hub_id: 'hub-x' });
    writeFileSync(join(home, 'run', 'checkin.json'), '{not json');
    assert.equal(lastCheckIn(home), null);
  });
});
