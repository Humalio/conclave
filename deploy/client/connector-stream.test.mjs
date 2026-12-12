/**
 * Tests for the connector's push stream and delivery orders (docs/connector.md, "The push stream", "Delivery orders"): the
 * stream is read over the pinned connection only and refuses a certificate the hub's CA did not sign; the worker fetches the
 * orders after every open and every event (so a dropped stream loses nothing and nothing runs twice); it falls back to a long
 * poll when the stream cannot open; a compute machine opens none; a delivery order is kept on the PC and shown once at the
 * agent's next prompt, in fixed words. Plain node:test, a stub hub over HTTPS made with openssl (skipped if there is none).
 */
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateOrder, wasHandled, markHandled, ORDER_REASONS } from './connector/orders.mjs';
import { pendingResults, queueResult, sendResult, flushOutbox } from './connector/outbox.mjs';
import { runWorker } from './connector/worker.mjs';
import { activeRestores, beginRestore } from './connector/restore.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { connect, openStream } from './connector/hubclient.mjs';
import { recordDelivery, takeFor, waiting, deliveryLine } from './connector/deliveries.mjs';
import { setChecksOff, setSwitch } from './connector/settings.mjs';
import { readReachLog } from './connector/reach.mjs';
import { bindFolder } from './connector/registry.mjs';
import { setWake } from './connector/wake.mjs';

const tmp = [];
const mk = (p = 'conclave-stream-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (ok, ms = 10_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms && !ok()) await sleep(20); return ok(); };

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
const APP = 'ah_app_FAKEappKEYforSTREAMtests0001';
const SECOND_APP = 'ah_app_FAKEappKEYforSTREAMtests0002';

// ───────────── the order shapes ─────────────
describe('the deliver order', () => {
  const ok = { id: 'pca_d1', kind: 'deliver', payload: { agent_id: 'agent-abc12', items: [{ notice: 'task_assigned', task: 'task_x1' }, { notice: 'message' }], agent_msg: true } };
  test('is valid with ids and fixed words only', () => { assert.equal(validateOrder(ok).ok, true); });
  test('is refused as a whole with any other field, a notice that is not a kind id, or an unsafe id', () => {
    for (const bad of [
      { ...ok, payload: { ...ok.payload, extra: 1 } },
      { ...ok, payload: { ...ok.payload, items: [{ notice: 'run this now' }] } },
      { ...ok, payload: { ...ok.payload, items: [{ notice: 'Run_this' }] } },
      { ...ok, payload: { ...ok.payload, items: [{ notice: 'message', body: 'hi' }] } },
      { ...ok, payload: { ...ok.payload, items: [{ notice: 'message', task: '../x' }] } },
      { ...ok, payload: { ...ok.payload, agent_id: 'a/b' } },
      { ...ok, payload: { ...ok.payload, items: [] } },
      { ...ok, payload: { agent_id: 'agent-abc12' } },
    ]) assert.equal(validateOrder(bad).ok, false);
  });
  test('wakes for a kind this connector does not know yet, with the others (1.0.11)', () => {
    assert.equal(validateOrder({ ...ok, payload: { ...ok.payload, items: [...ok.payload.items, { notice: 'run_this' }] } }).ok, true);
  });
});

describe('what a delivery shows on the PC', () => {
  test('keeps items per agent, shows fixed words and counts only, and gives them once', () => {
    const home = mk(), hubKey = 'hub@abc';
    recordDelivery(home, hubKey, { payload: { agent_id: 'agent-a', items: [{ notice: 'task_assigned', task: 'task_secret1' }, { notice: 'review_requested' }, { notice: 'review_requested' }] } });
    assert.equal(waiting(home, hubKey)['agent-a'].length, 3);
    const line = deliveryLine(waiting(home, hubKey)['agent-a']);
    assert.equal(line, 'Conclave: waiting for you: 1 task assigned to you; 2 reviews asked of you. Check `task_list` and `message_read`.');
    assert.ok(!line.includes('secret'));
    assert.equal(takeFor(home, hubKey, 'agent-a').length, 3);
    assert.deepEqual(takeFor(home, hubKey, 'agent-a'), []);
    assert.equal(deliveryLine([]), null);
    assert.equal(deliveryLine([{ notice: 'rm -rf' }]), null);
    assert.equal(deliveryLine([{ notice: 'review_requested' }, { notice: 'newer_kind' }]), 'Conclave: waiting for you: 1 review asked of you; 1 other item. Check `task_list` and `message_read`.');
  });
  test('names a request from the operator in its own words (1.0.11)', () => {
    assert.equal(validateOrder({ id: 'pca_rq1', kind: 'deliver', payload: { agent_id: 'agent-abc12', items: [{ notice: 'request' }] } }).ok, true);
    assert.equal(deliveryLine([{ notice: 'request' }, { notice: 'request' }]),
      'Conclave: waiting for you: 2 requests from the operator. Check `request_list`.');
  });
  test('recovers the task id for the next prompt and falls back when part of an order is unknown', () => {
    const home = mk(), hubKey = 'hub@abc', agentId = 'agent-a';
    recordDelivery(home, hubKey, { payload: { agent_id: agentId, items: [{ notice: 'review_requested', task: 'task_fixture1' }] } });
    const items = takeFor(home, hubKey, agentId);
    assert.match(deliveryLine(items), /Check `task_list \{task_id: "task_fixture1"\}`\.$/);
    assert.match(deliveryLine(items, { exactTask: false }), /Check `task_list`\.$/);
    assert.match(deliveryLine([{ notice: 'task_assigned', task: '../fixture' }, { notice: 'request' }]),
      /Check `task_list` and `message_read` and `request_list`\.$/);
    assert.match(deliveryLine([...items, { notice: 'task_assigned', task: 'task_fixture2' }]), /Check `task_list`\.$/);
    assert.match(deliveryLine(Array.from({ length: 20 }, () => ({ notice: 'message' }))),
      /Check `task_list` and `message_read` and `request_list`\.$/);
  });
});

// ───────────── the stream and the worker against a stub hub ─────────────
describe('the stream against a stub hub over HTTPS', { skip: OPENSSL ? false : 'openssl is not available on this PC' }, () => {
  let pki, hub, other;
  const NEW_KEY = 'ah_ses_FAKEnewAgentKEYfromTheCLI01';
  const s = { tokenAsks: [], openTimes: [], streams: [], opens: 0, checkIns: 0, polls: 0, results: [], installs: new Set(), plain: 0 };
  let retryAfter = 0, queue = [], mode = 'stream', measureOnly = false, resultFail = 0, resultStatus = 200;
  let jobPlan = null, repeatOrders = false, answerPlan = null, rejectFirstAdmission = false, withholdUpdate = false;
  let legacySshRefusal = false;
  let stopOnlyOrders = false;
  let restoredOrders = [], uncertain = [];
  let restorePermit, restoreChecks = 0;
  let generation = 0;
  const approvals = new Map(), approvalPolls = [];
  const workerKey = (app) => `${app}_${generation}`;

  const serve = (p) => https.createServer({ key: p.key, cert: p.cert }, (req, res) => {
    const entered = generation;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const json = (st, b) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      const key = req.headers.authorization?.slice('Bearer '.length);
      // Direct HTTP tests use APP. Give workers a reset-specific key so late requests from a stopped worker cannot enter the next test.
      const app = key === APP || key === workerKey(APP) ? APP : key === workerKey(SECOND_APP) ? SECOND_APP : null;
      if (!app) return json(401, { error: 'unauthorized' });
      const url = new URL(req.url, 'https://x');
      if (url.pathname === '/connector/v1/orders/pca_checkout_resume/progress') {
        restoreChecks++;
        return json(restorePermit.status, restorePermit.body);
      }
      if (url.pathname === '/connector/v1/check-in') { s.checkIns++; return json(200, { ok: true, orders: jobPlan || repeatOrders ? queue.length : 0, ignored_agents: 0, ...(stopOnlyOrders ? { stop_only_orders: true } : {}), ...(jobPlan ? { solo_jobs: true } : {}), ...(jobPlan?.ssh_evidence ? { solo_ssh_evidence: true } : {}), ...(jobPlan?.additional_source ? { solo_additional_source: true } : {}), ...(jobPlan?.model ? { solo_hermes_job_model: true } : {}), ...(measureOnly ? { measure_only: true } : {}) }); }
      if (url.pathname === '/connector/v1/solo-job/plan' && jobPlan) {
        if (legacySshRefusal) return json(409, { error: 'invalid_state', message: 'This order requires a connector with SSH job support.' });
        const body = JSON.parse(raw);
        if (jobPlan.ssh_evidence && (!body.ssh_jobs || !body.ssh_evidence)) return json(400, { error: 'missing_fixture_capability' });
        if (Boolean(jobPlan.additional_source) !== Object.hasOwn(body, 'additional_source') ||
            (jobPlan.additional_source && body.additional_source !== true)) return json(400, { error: 'incorrect_folder_capability' });
        if (Boolean(jobPlan.model) !== Object.hasOwn(body, 'hermes_job_model') ||
            (jobPlan.model && body.hermes_job_model !== true)) return json(400, { error: 'incorrect_model_capability' });
        return json(200, { ...jobPlan, job_id: body.job_id });
      }
      if (url.pathname === '/connector/v1/stream') {
        s.opens++; s.installs.add(url.searchParams.get('installation'));
        if (mode === 'blocked') return; // a proxy that never lets the stream open
        if (mode === 'missing') return json(404, { error: 'not_found' });
        if (mode === 'ratelimit') { s.openTimes.push(Date.now()); res.writeHead(429, { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}) }); return res.end('{"error":"rate_limited"}'); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: orders\ndata: {}\n\n');
        s.streams.push(res);
        return;
      }
      const unresolved = /^\/connector\/v1\/orders\/(pca_[\w-]+)\/uncertain$/.exec(url.pathname);
      if (unresolved) { uncertain.push(unresolved[1]); return json(200, {ok:true}); }
      if (url.pathname === '/connector/v1/orders') {
        const onlyStop = stopOnlyOrders && url.searchParams.get('stop_only') === '1';
        const isStop = o => o.kind === 'deliver' && o.payload?.reason === 'stop';
        const take = () => {
          const o = queue.filter(o => onlyStop ? isStop(o) : !withholdUpdate || o.kind !== 'update');
          if (!repeatOrders) queue = onlyStop ? queue.filter(o => !isStop(o)) : [];
          return o;
        };
        if (entered !== generation) return json(200, { orders: [] });
        if (url.searchParams.get('wait')) {
          s.polls++;
          const t0 = Date.now();
          const tick = () => {
            if (res.destroyed || res.writableEnded) return;
            // A stopped worker may still have an HTTP long poll outstanding. Its timer must not take the next fixture's orders.
            if (entered !== generation) return json(200, { orders: [] });
            if (queue.length || Date.now() - t0 > 400) return json(200, { orders: take(), ...(req.headers['x-conclave-order-replay']==='1' ? {rehanded:restoredOrders} : {}) });
            setTimeout(tick, 20);
          };
          return tick();
        }
        s.plain++;
        return json(200, { orders: take(), ...(req.headers['x-conclave-order-replay']==='1' ? {rehanded:restoredOrders} : {}) });
      }
      const m = /^\/connector\/v1\/orders\/([^/]+)\/result$/.exec(url.pathname);
      if (m) {
        if (resultFail > 0) { resultFail--; return json(503, { error: 'unavailable' }); }
        s.results.push({ id: m[1], ...JSON.parse(raw) });
        if (repeatOrders) queue = queue.filter(o => o.id !== m[1]);
        return resultStatus === 200 ? json(200, { ok: true }) : json(resultStatus, { error: 'not_found' });
      }
      if (url.pathname === '/connector/v1/turn-tokens') { const k = JSON.parse(raw || '{}').session_key; s.tokenAsks.push(k); return k === NEW_KEY ? json(200, { token: 'ah_turn_x', agent_id: 'agent-live1' }) : json(401, { error: 'unauthorized' }); }
      if (url.pathname === '/connector/v1/turn-tokens/revoke') return json(200, { ok: true });
      if (url.pathname === '/connector/v1/versions/approved') { approvalPolls.push(app); return json(200, { versions: approvals.get(app) ?? [] }); }
      if (url.pathname === '/connector/v1/wake/answer-plan') return json(200, { plan: answerPlan });
      if (url.pathname === '/connector/v1/wake/admit') {
        if (rejectFirstAdmission) { rejectFirstAdmission = false; return json(503, { error: 'unavailable' }); }
        return json(200, { state: 'unmetered' });
      }
      if (url.pathname === '/connector/v1/wake/answer-result') return json(200, { ok: true });
      return json(404, { error: 'not_found' });
    });
  });
  const ping = () => { for (const r of s.streams) { try { r.write('event: orders\ndata: {}\n\n'); } catch { /* closed */ } } };
  const reset = () => { generation++; for (const r of s.streams) { try { r.end(); } catch { /* closed */ } } retryAfter = 0; Object.assign(s, { tokenAsks: [], openTimes: [], streams: [], opens: 0, checkIns: 0, polls: 0, results: [], installs: new Set(), plain: 0 }); queue = []; restoredOrders = []; uncertain = []; mode = 'stream'; measureOnly = repeatOrders = rejectFirstAdmission = withholdUpdate = legacySshRefusal = stopOnlyOrders = false; jobPlan = answerPlan = null; approvals.clear(); approvalPolls.length = 0; };

  before(async () => {
    pki = makePki('stream-test-ca'); other = makePki('another-ca');
    hub = serve(pki);
    await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  });
  after(() => new Promise((r) => { for (const x of s.streams) { try { x.destroy(); } catch { /* gone */ } } hub.close(r); }));

  const section = () => ({ hub_id: 'hub-stream', origin: `https://127.0.0.1:${hub.address().port}`, ca_pem: pki.ca, ca_sha256: caFingerprint(pki.ca), app_key: APP });
  const freshHome = () => { const home = mk(); putHub(home, { hubId: 'hub-stream', origin: `https://127.0.0.1:${hub.address().port}`, caPem: pki.ca, appKey: workerKey(APP) }); return home; };
  const run = (home, deps = {}) => {
    const ac = new AbortController();
    // A long check-in interval: orders reach the worker through the stream or the long poll, not through the check-in.
    const done = runWorker({ home, signal: ac.signal, log: () => {}, claudeJson: join(home, 'claude.json'), deps: { noBridge: true, intervalMs: 60_000, exec: () => ({ status: 1, stdout: '', stderr: '' }), streamBackoffMs: 50, ...deps } });
    return { ac, done, stop: async () => { ac.abort(); await done; } };
  };
  const deliver = (id, agent = 'agent-live1', items = [{ notice: 'task_assigned', task: 'task_t1' }]) => ({ id, kind: 'deliver', payload: { agent_id: agent, items } });

  test('an order made after the stream opened reaches the worker on the next event, and is handled once', async () => {
    reset();
    const home = freshHome(), w = run(home);
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1), 'the stream opened and the worker fetched at once');
    queue = [deliver('pca_ev1')];
    ping();
    assert.ok(await waitFor(() => s.results.length === 1), 'the order was fetched and answered');
    assert.equal(s.results[0].id, 'pca_ev1');
    assert.equal(s.results[0].state, 'failed');
    assert.match(s.results[0].result.reason, /no folder registered for that agent/); // this stub PC has no folder for the agent, so no turn starts
    const hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    assert.equal(waiting(home, hubKey)['agent-live1'].length, 1); // kept for the screen and the prompt hook
    // The same id again (a replay) does nothing.
    queue = [deliver('pca_ev1')]; ping();
    await sleep(300);
    assert.equal(s.results.length, 1);
    assert.equal(waiting(home, hubKey)['agent-live1'].length, 1);
    assert.equal(s.installs.size, 1);
    await w.stop();
  });

  test('a running job leaves periodic check-in and ordinary orders responsive', async () => {
    reset();
    const id = 'job_checkinfixture';
    jobPlan = { operation: 'solo_start', job_id: id };
    const job = { id: 'pca_job', kind: 'check', payload: jobPlan };
    queue = [job];
    let launches = 0, finish;
    const completion = new Promise(resolve => { finish = resolve; });
    const w = run(freshHome(), { noStream: true, intervalMs: 30, runSoloJob: async () => { launches++; return completion; } });
    try {
      assert.ok(await waitFor(() => launches === 1), 'the tick started the job');
      const checkIns = s.checkIns;
      queue = [job, deliver('pca_during_job')];
      assert.ok(await waitFor(() => s.checkIns > checkIns && s.results.some(r => r.id === 'pca_during_job')));
      assert.equal(launches, 1, 'a repeated fetch did not run the job twice');
      finish({ state: 'done', result: { answer: 'fixture' } });
      assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_job')));
    } finally { finish({ state: 'failed', result: { problem: 'interrupted' } }); await w.stop(); jobPlan = null; }
  });

  test('an updated hub negotiates a second folder while old hubs receive no extra plan fields', async () => {
    reset();
    const order = 'pca_two_sources', id = 'job_two_sources_fixture';
    jobPlan = { operation: 'solo_start', job_id: id, additional_source: true };
    queue = [{ id: order, kind: 'check', payload: { operation: 'solo_start', job_id: id } }];
    let advertised;
    const w = run(freshHome(), { noStream: true, intervalMs: 30, runSoloJob: async ({ plan }) => {
      advertised = plan.additional_source;
      return { state: 'done', result: { answer: 'fixture' } };
    } });
    try {
      assert.ok(await waitFor(() => s.results.some(r => r.id === order)));
      assert.equal(advertised, true);
      assert.equal(s.results.find(r => r.id === order).state, 'done');
    } finally { await w.stop(); }
  });

  test('a hub that advertises Hermes job models receives the capability on the job plan request', async () => {
    reset();
    const order = 'pca_hermes_model', id = 'job_hermes_model_fixture';
    jobPlan = { operation: 'solo_start', job_id: id, client: 'hermes', model: 'local/available-model' };
    queue = [{ id: order, kind: 'check', payload: { operation: 'solo_start', job_id: id } }];
    let selected;
    const w = run(freshHome(), { noStream: true, intervalMs: 30, runSoloJob: async ({ plan }) => {
      selected = plan.model;
      return { state: 'done', result: { answer: 'fixture' } };
    } });
    try {
      assert.ok(await waitFor(() => s.results.some(r => r.id === order)));
      assert.equal(selected, jobPlan.model);
      assert.equal(s.results.find(r => r.id === order).state, 'done');
    } finally { await w.stop(); }
  });

  for (const variant of ['old plan', 'old refusal', 'receipt capable']) test(`SSH dispatch protects remote work with the ${variant} hub`, async () => {
    reset();
    const capable = variant === 'receipt capable', id = 'job_sshcapfixture', order = 'pca_sshcap';
    legacySshRefusal = variant === 'old refusal';
    jobPlan = { operation: 'solo_start', job_id: id, ssh_target: 'fixture', ...(capable ? { ssh_evidence: true } : {}) };
    queue = [{ id: order, kind: 'check', payload: { operation: 'solo_start', job_id: id } }];
    let launches = 0;
    const ready = { answer: 'Verified result', ssh: { attempted: 2, failed: 0, unknown: 0, verification: 'passed' } };
    const w = run(freshHome(), { noStream: true, intervalMs: 30, runSoloJob: async () => { launches++; return { state: 'done', result: ready }; } });
    try {
      assert.ok(await waitFor(() => s.results.some(r => r.id === order)));
      assert.equal(launches, capable ? 1 : 0);
      assert.deepEqual(s.results.find(r => r.id === order), capable
        ? { id: order, state: 'done', result: ready }
        : { id: order, state: 'failed', result: { problem: 'file_run_failed' } });
    } finally { await w.stop(); }
  });

  for (const [mode, operation] of [['manual', 'solo_start'], ['automatic', 'solo_cleanup']]) {
    test(`${mode} update drains ${operation} and resumes with no second job launch`, async () => {
      reset();
      const home = freshHome();
      const version = '9.0.3';
      repeatOrders = true;
      if (mode === 'automatic') setSwitch(home, 'auto-update', false);
      jobPlan = { operation, job_id: 'job_updatefixture' };
      queue = [{ id: 'pca_job_upgrade', kind: 'check', payload: jobPlan }];
      let finish, active = false, nextJob = 0;
      const completion = new Promise(resolve => { finish = resolve; });
      const attempted = [];
      const w = run(home, {
        noStream: true, intervalMs: 30,
        runSoloJob: ({ orderId, signal }) => {
          if (orderId !== 'pca_job_upgrade') { nextJob++; return { state: 'failed', result: { problem: 'interrupted' } }; }
          active = true;
          signal.addEventListener('abort', () => finish({ state: 'failed', result: { problem: 'interrupted' } }), { once: true });
          return completion;
        },
        updateTo: async (_home, params) => { attempted.push([params.version, s.results.find(r => r.id === 'pca_job_upgrade')?.state]); return { ok: true, source: 'hub' }; },
      });
      try {
        assert.ok(await waitFor(() => active));
        if (mode === 'manual') {
          queue.push({ id: 'pca_update_during_job', kind: 'update', payload: { version } });
        } else {
          approvals.set(APP, [version]);
          setSwitch(home, 'auto-update', true);
        }
        queue.push({ id: 'pca_later_job', kind: 'check', payload: { operation, job_id: 'job_laterfixture' } });
        const checkIns = s.checkIns;
        assert.ok(await waitFor(() => s.checkIns > checkIns + 1));
        assert.deepEqual(attempted, []);
        if (mode === 'manual') {
          // An older hub leases the previously fetched update and omits it from later order lists.
          withholdUpdate = true;
          const fetches = s.plain;
          assert.ok(await waitFor(() => s.plain > fetches + 1));
        }
        finish({ state: 'done', result: operation === 'solo_start' ? { answer: 'fixture' } : null });
        if (mode === 'manual') {
          assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_job_upgrade')));
          const fetches = s.plain;
          assert.ok(await waitFor(() => s.plain > fetches + 1));
          assert.equal(nextJob, 0, 'the temporary omission did not let another job overtake the update');
          withholdUpdate = false;
        }
        assert.ok(await waitFor(() => attempted.length === 1), 'installs after the existing result is sent');
        assert.equal(await w.done, 'restart');
        assert.deepEqual(attempted, [[version, 'done']]);
        assert.equal(nextJob, 0);
        if (mode === 'manual') assert.equal(s.results.find(r => r.id === 'pca_update_during_job')?.state, 'done');
      } finally { finish({ state: 'failed', result: { problem: 'interrupted' } }); await w.stop(); }
    });
  }

  test('automatic update checks all paired hubs and chooses the newest approved version once', async () => {
    reset();
    const home = freshHome();
    putHub(home, { hubId: 'hub-second', origin: `https://127.0.0.1:${hub.address().port}`, caPem: pki.ca, appKey: workerKey(SECOND_APP) });
    approvals.set(APP, ['9.0.2']);
    approvals.set(SECOND_APP, ['9.0.3']);
    const installed = [];
    const w = run(home, { noStream: true, intervalMs: 40,
      updateTo: async (_home, { version }) => { installed.push(version); return { ok: true, source: 'hub' }; } });
    try {
      assert.ok(await waitFor(() => installed.length > 0));
      assert.equal(await w.done, 'restart');
      assert.deepEqual(approvalPolls, [APP, SECOND_APP]);
      assert.deepEqual(installed, ['9.0.3']);
    } finally { await w.stop(); }
  });

  for (const retry of [false, true]) {
    test(`a slow typed answer ${retry ? 'retried on a tick' : 'from a delivery'} leaves check-in and orders responsive`, async () => {
      reset();
      const home = freshHome();
      const hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
      const folder = join(home, 'work');
      mkdirSync(folder);
      bindFolder(home, folder, { hubId: 'hub-stream', caSha256: caFingerprint(pki.ca), agent: 'dev', provider: 'codex' });
      putAgentKey(home, hubKey, 'dev', NEW_KEY);
      setWake(home, 'dev', true);
      answerPlan = { id: 'request_fixture', attempt: 0, text: 'Which is larger, 7 or 3?' };
      repeatOrders = true;
      rejectFirstAdmission = retry;
      queue = [deliver('pca_typed_answer', 'agent-live1', [{ notice: 'request' }])];
      let responses = 0, finish;
      const answer = new Promise(resolve => { finish = resolve; });
      const w = run(home, { noStream: true, intervalMs: 30, noBroker: true, runReach: async () => [], wake: {
        bin: () => process.execPath, answerOnly: async () => { responses++; return answer; },
      } });
      try {
        assert.ok(await waitFor(() => responses === 1), 'the connector started the typed answer');
        const checkIns = s.checkIns;
        queue.push({ id: 'pca_during_answer', kind: 'reach', payload: { targets: [{ machine_id: 'pc-lab1', host: '127.0.0.1' }] } });
        assert.ok(await waitFor(() => s.checkIns > checkIns + 1 && s.results.some(r => r.id === 'pca_during_answer')));
        finish('7');
        assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_typed_answer' && r.state === 'done')));
        assert.equal(responses, 1);
      } finally { finish('7'); await w.stop(); }
    });
  }

  test('a reach order runs the fixed check and reports typed results only; with checks off it is refused', async () => {
    reset();
    const home = freshHome(), seen = [];
    const w = run(home, { runReach: async (targets) => { seen.push(targets); return targets.map((t) => ({ machine_id: t.machine_id, state: 'reachable', ports: [22], ping: true, rtt_ms: 2 })); } });
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [{ id: 'pca_r1', kind: 'reach', payload: { targets: [{ machine_id: 'pc-lab1', host: '192.168.1.20' }] } }]; ping();
    assert.ok(await waitFor(() => s.results.length === 1));
    assert.deepEqual(s.results[0], { id: 'pca_r1', state: 'done', result: { results: [{ machine_id: 'pc-lab1', state: 'reachable', ports: [22], ping: true, rtt_ms: 2 }] } });
    assert.deepEqual(seen, [[{ machine_id: 'pc-lab1', host: '192.168.1.20' }]]);
    assert.equal(readReachLog(home)[0].machines, 1);
    // A bad host refuses the whole order: nothing runs.
    queue = [{ id: 'pca_r2', kind: 'reach', payload: { targets: [{ machine_id: 'pc-lab1', host: 'lab-1' }, { machine_id: 'pc-lab2', host: '-oProxyCommand=x' }] } }]; ping();
    assert.ok(await waitFor(() => s.results.length === 2));
    assert.equal(s.results[1].state, 'failed');
    assert.equal(seen.length, 1);
    setChecksOff(home, true);
    queue = [{ id: 'pca_r3', kind: 'reach', payload: { targets: [{ machine_id: 'pc-lab1', host: 'lab-1' }] } }]; ping();
    assert.ok(await waitFor(() => s.results.length === 3));
    assert.deepEqual(s.results[2], { id: 'pca_r3', state: 'failed', result: { reason: ORDER_REASONS.checks_off, code: 'checks_off' } });
    assert.equal(seen.length, 1);
    await w.stop();
  });

  test('keys added from the command line while the worker runs are used by the next delivery, with no restart', async () => {
    reset();
    const home = freshHome(), w = run(home);
    const hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [deliver('pca_k1')]; ping();
    assert.ok(await waitFor(() => s.results.length === 1), 'the first delivery fails: the PC has no key for the agent yet');
    assert.deepEqual(s.tokenAsks, []);
    // a pairing from the command line writes the agent's key into the file the running worker already read
    putAgentKey(home, hubKey, 'dev', NEW_KEY);
    queue = [deliver('pca_k2')]; ping();
    assert.ok(await waitFor(() => s.tokenAsks.includes(NEW_KEY)), 'the next delivery signs in with the new key: the worker read the file again');
    await w.stop();
  });

  test('a result the hub could not take is kept in the outbox and sent again at the next check-in, once', async () => {
    reset(); resultFail = 2;
    const home = freshHome(), hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    const w = run(home, { intervalMs: 150 });
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [deliver('pca_ob1')];
    ping();
    assert.ok(await waitFor(() => s.results.length === 1, 15_000), 'the result reached the hub at a later check-in');
    assert.equal(s.results[0].id, 'pca_ob1');
    await sleep(500);
    assert.equal(s.results.length, 1, 'exactly once');
    assert.deepEqual(pendingResults(home, hubKey), [], 'the outbox is empty once the hub has it');
    await w.stop();
  });

  test('a full outbox retains finished work and waits to take new orders until there is capacity', async () => {
    reset();
    resultFail = 10_000;
    const home = freshHome(), hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    const ids = Array.from({ length: 201 }, (_, i) => `pca_backlog_${i}`);
    // At its intake limit, the worker can still journal the result of an order already in progress.
    for (const id of ids) {
      queueResult(home, hubKey, id, 'done', null);
      markHandled(home, hubKey, id);
    }
    assert.deepEqual(pendingResults(home, hubKey).map(row => row.id), ids);
    const w = run(home, { intervalMs: 150 });
    try {
      assert.ok(await waitFor(() => s.streams.length === 1 && s.checkIns >= 2));
      const newId = 'pca_backlog_new';
      queue = [deliver(ids[0]), deliver(newId)];
      const previousCheckIns = s.checkIns;
      ping();
      assert.ok(await waitFor(() => s.checkIns > previousCheckIns));
      assert.equal(wasHandled(home, hubKey, newId), false);
      assert.equal(s.plain, 0, 'pending orders stay at the hub during result backpressure');
      assert.deepEqual(pendingResults(home, hubKey).map(row => row.id), ids);
      resultFail = 0;
      assert.ok(await waitFor(() => s.results.length === ids.length + 1, 20_000));
      assert.deepEqual(s.results.map(row => row.id).sort(), [...ids, newId].sort());
      assert.deepEqual(pendingResults(home, hubKey), []);
    } finally { resultFail = 0; await w.stop(); }
  });

  test('a full outbox takes an operator Stop from a capable hub while leaving new work queued', async () => {
    reset();
    stopOnlyOrders = true;
    resultFail = 10_000;
    const home = freshHome(), hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    for (let i = 0; i < 200; i++) queueResult(home, hubKey, `pca_pending_${i}`, 'done', null);
    const w = run(home, { intervalMs: 150 });
    const pending = deliver('pca_pending_new');
    const stop = { id: 'pca_pending_stop', kind: 'deliver', payload: { agent_id: 'agent-live1', items: [], reason: 'stop' } };
    try {
      assert.ok(await waitFor(() => s.streams.length === 1));
      queue = [pending, stop];
      ping();
      assert.ok(await waitFor(() => wasHandled(home, hubKey, stop.id)));
      assert.equal(wasHandled(home, hubKey, pending.id), false);
      assert.deepEqual(queue, [pending]);
      assert.equal(pendingResults(home, hubKey).at(-1).id, stop.id);
      resultFail = 0;
      assert.ok(await waitFor(() => s.results.some(result => result.id === pending.id), 20_000));
      assert.equal(s.results.filter(result => result.id === stop.id).length, 1);
    } finally { resultFail = 0; await w.stop(); }
  });

  test('"not found" from the hub means it has the result already: the entry is dropped and not sent again', async () => {
    reset(); resultStatus = 404;
    try {
      const home = freshHome(), hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
      const w = run(home, { intervalMs: 150 });
      assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
      queue = [deliver('pca_ob2')];
      ping();
      assert.ok(await waitFor(() => s.results.length >= 1));
      await sleep(500);
      assert.equal(s.results.length, 1);
      assert.deepEqual(pendingResults(home, hubKey), []);
      await w.stop();
    } finally { resultStatus = 200; }
  });

  test('a journaled checkout waits through a hold or unreachable hub and resumes only with an open order', async () => {
    reset();
    const home = freshHome(), hubKey = 'hub-stream@' + caFingerprint(pki.ca);
    const order = { id: 'pca_checkout_resume', kind: 'restore', payload: { checkout_id: 'cko_test', destination_id: 'dst_test' } };
    beginRestore(home, hubKey, order);
    markHandled(home, hubKey, order.id);
    let runs = 0;
    for (const [status, body] of [[404, { error: 'not_found' }], [503, {}], [200, {}], [200, { ok: true }]]) {
      restoreChecks = 0;
      restorePermit = { status, body };
      queue = [order];
      restoredOrders = [order.id];
      const worker = run(home, { runRestore: async () => { runs++; return { phase: 'waiting' }; } });
      try {
        assert.ok(await waitFor(() => restoreChecks > 0 && s.plain > 0));
      } finally { await worker.stop(); }
      assert.equal(runs, body.ok ? 1 : 0);
      assert.deepEqual(uncertain, []);
      assert.equal(activeRestores(home, hubKey)[0].order_id, order.id);
    }
  });

  test('an explicit rehand after restart replays the saved receipt and holds unknown outcomes', async () => {
    reset();
    const home = freshHome(), hubKey = 'hub-stream@'+caFingerprint(pki.ca);
    const known = 'pca_known_restore', missing = 'pca_missing_restore';
    await sendResult({home,hubKey,request:async()=>({status:200,json:{ok:true}})},known,'done',{code:'open_session'});
    markHandled(home,hubKey,known);
    const worker=run(home);
    try {
      assert.ok(await waitFor(()=>s.streams.length===1 && s.plain>=1));
      restoredOrders=[known,missing];
      queue=[deliver(known),deliver(missing)];
      ping();
      assert.ok(await waitFor(()=>uncertain.includes(missing) && s.results.some(r=>r.id===known)));
      assert.equal(s.results.filter(r=>r.id===known).length,1);
      assert.equal(s.results.find(r=>r.id===known).result.code,'open_session');
      assert.ok(!s.results.some(r=>r.id===missing));
      assert.equal(wasHandled(home,hubKey,missing),false);
    } finally { await worker.stop(); }
  });

  test('an order handed out again (the hub does so until a result arrives) runs once; one cut short before it ran runs on the next fetch', async () => {
    reset();
    const home = freshHome(), hubKey = `hub-stream@${caFingerprint(pki.ca)}`;
    // A crash in the middle of a batch: the first order of an earlier batch was handled, the second never ran (so it was never marked).
    markHandled(home, hubKey, 'pca_cr1');
    assert.equal(wasHandled(home, hubKey, 'pca_cr1'), true);
    assert.equal(wasHandled(home, hubKey, 'pca_cr2'), false);
    const w = run(home);
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [deliver('pca_cr1'), deliver('pca_cr2')]; // the hub hands both out again
    ping();
    assert.ok(await waitFor(() => s.results.length === 1));
    await sleep(300);
    assert.deepEqual(s.results.map((r) => r.id), ['pca_cr2']); // cr1 is skipped, cr2 runs
    assert.equal(wasHandled(home, hubKey, 'pca_cr2'), true);
    queue = [deliver('pca_cr2')]; ping();
    await sleep(300);
    assert.equal(s.results.length, 1);
    await w.stop();
  });

  test('the operator Stop is a valid order; with no run of that agent going it is answered failed with the fixed reason, never done', async () => {
    assert.equal(validateOrder({ id: 'pca_s0', kind: 'deliver', payload: { agent_id: 'agent-live1', items: [], reason: 'stop' } }).ok, true);
    reset();
    const home = freshHome(), w = run(home);
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [{ id: 'pca_stop1', kind: 'deliver', payload: { agent_id: 'agent-live1', items: [], reason: 'stop' } }];
    ping();
    assert.ok(await waitFor(() => s.results.length === 1), 'the Stop was answered');
    assert.equal(s.results[0].id, 'pca_stop1');
    assert.equal(s.results[0].state, 'failed');
    assert.equal(s.results[0].result.reason, ORDER_REASONS.no_run);
    await w.stop();
  });

  test('after a dropped stream the worker reconnects, fetches what waited, and loses and repeats nothing', async () => {
    reset();
    const home = freshHome(), w = run(home);
    assert.ok(await waitFor(() => s.streams.length === 1));
    queue = [deliver('pca_gap1')]; // made while the stream is down: no event can say so
    for (const r of s.streams.splice(0)) r.destroy();
    assert.ok(await waitFor(() => s.opens >= 2 && s.results.length === 1), 'reconnected, and the order made during the gap was fetched');
    await sleep(300);
    assert.equal(s.results.filter((r) => r.id === 'pca_gap1').length, 1);
    await w.stop();
  });

  test('a 429 on the stream backs off: the Retry-After the hub sends is obeyed, and without one the wait grows from the base', async (t) => {
    reset(); mode = 'ratelimit'; retryAfter = 1;
    let home = freshHome(), w = run(home, { longPollWait: 1, random: () => 0.5 });
    try {
      assert.ok(await waitFor(() => s.openTimes.length >= 2, 6000), 'it tried again');
      assert.ok(s.openTimes[1] - s.openTimes[0] >= 950, 'not before the second the hub named');
    } finally { await w.stop(); }
    reset(); mode = 'ratelimit';
    // Observe the two retry timers themselves. HTTPS requests and process
    // scheduling can add unrelated time between the server's timestamps.
    const streamBackoffMs = 137;
    const steps = [2 * streamBackoffMs, 4 * streamBackoffMs];
    const scheduled = [];
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (steps.includes(ms)) scheduled.push(ms);
      return realSetTimeout(callback, ms, ...args);
    });
    home = freshHome(); w = run(home, { longPollWait: 1, random: () => 0.5, streamBackoffMs });
    try {
      assert.ok(await waitFor(() => s.openTimes.length >= 3, 6000));
      assert.deepEqual(scheduled, steps);
    } finally { await w.stop(); }
  });

  test('after the long poll window the stream is tried again, and orders then come by the stream', async () => {
    reset(); mode = 'missing';
    const home = freshHome(), w = run(home, { longPollWait: 1, longPollWindowMs: 700 });
    try {
      assert.ok(await waitFor(() => s.polls >= 1), 'long polling first');
      const opens = s.opens;
      mode = 'stream';
      assert.ok(await waitFor(() => s.streams.length === 1 && s.plain > 0, 8000), 'the stream opened again and fetched orders (' + opens + ' opens before)');
      queue = [deliver('pca_back1')]; ping();
      assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_back1')));
    } finally { await w.stop(); }
  });

  test('a disconnect order on the normal poll is refused with the fixed reason: it is fetched with its own credential, never here', async () => {
    reset();
    const home = freshHome(), w = run(home);
    assert.ok(await waitFor(() => s.streams.length === 1 && s.plain >= 1));
    queue = [{ id: 'pca_dc1', kind: 'disconnect', payload: {} }];
    ping();
    assert.ok(await waitFor(() => s.results.length === 1), 'it was answered');
    assert.equal(s.results[0].id, 'pca_dc1');
    assert.equal(s.results[0].state, 'failed');
    assert.equal(s.results[0].result.reason, ORDER_REASONS.disconnect_elsewhere);
    await w.stop();
  });

  test('when the stream cannot open (a hub without it) the same orders come by the long poll', async () => {
    reset(); mode = 'missing';
    const home = freshHome(), w = run(home, { longPollWait: 1 });
    try {
      assert.ok(await waitFor(() => s.polls >= 1), 'long polling');
      queue = [deliver('pca_lp1')];
      assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_lp1')), 'the long poll delivered the order');
    } finally { await w.stop(); }
  });

  test('when a proxy blocks the stream behind an open connection, the long poll takes over', async () => {
    reset(); mode = 'blocked';
    const home = freshHome(), w = run(home, { longPollWait: 1, streamTimings: { openMs: 200 } });
    try {
      assert.ok(await waitFor(() => s.polls >= 1), 'long polling after the stream never opened');
      queue = [deliver('pca_blk1')];
      assert.ok(await waitFor(() => s.results.some(r => r.id === 'pca_blk1')), 'the proxy fallback delivered the order');
    } finally { await w.stop(); }
  });

  test('a compute machine opens no stream', async () => {
    reset(); measureOnly = true;
    const home = freshHome(), w = run(home, { intervalMs: 100 });
    assert.ok(await waitFor(() => s.checkIns >= 3));
    await w.stop();
    assert.equal(s.opens, 0);
  });

  test('the stream refuses a hub whose certificate its own CA did not sign, and sends nothing', async () => {
    reset();
    const hits = { n: 0 }, wrong = https.createServer({ key: other.key, cert: other.cert }, (_q, res) => { hits.n++; res.end('x'); });
    await new Promise((r) => wrong.listen(0, '127.0.0.1', r));
    try {
      // The section pins the stub hub's CA, but the server answering is signed by another CA.
      const c = connect({ origin: `https://127.0.0.1:${wrong.address().port}`, ca_pem: pki.ca, ca_sha256: caFingerprint(pki.ca) });
      assert.equal(c.ok, true);
      let events = 0;
      const r = await openStream(c.hub, { headers: { Authorization: `Bearer ${APP}` }, onOrders: () => { events++; }, openMs: 3000 });
      assert.deepEqual({ status: r.status, reason: r.reason }, { status: 0, reason: 'tls_refused' });
      assert.equal(events, 0);
      assert.equal(hits.n, 0); // no request, and so no app key, reached the wrong server
    } finally { await new Promise((r) => wrong.close(r)); }
  });

  test('an open stream says "orders waiting" at each event, and ends when the hub ends it', async () => {
    reset();
    const c = connect(section());
    let events = 0, opened = false;
    const p = openStream(c.hub, { headers: { Authorization: `Bearer ${APP}` }, onOpen: () => { opened = true; }, onOrders: () => { events++; } });
    assert.ok(await waitFor(() => events === 1 && opened));
    ping();
    assert.ok(await waitFor(() => events === 2));
    for (const r of s.streams) r.end();
    assert.deepEqual(await p, { status: 200, reason: 'closed' });
  });
});
