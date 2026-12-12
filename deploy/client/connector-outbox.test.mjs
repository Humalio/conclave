import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { flushOutbox, pendingResults, queueResult, resultOutboxFull, sendResult, replayOrderReceipt, reconcileHeldOrders } from './connector/outbox.mjs';

function fixture(t) {
  const tmp = realpathSync(tmpdir());
  const home = mkdtempSync(join(tmp, 'conclave-outbox-test-'));
  const hubKey = 'fixture';
  const requests = [];
  const context = respond => ({ home, hubKey, request: async (_hub, _method, path, { body }) => {
    const id = path.split('/').at(-2);
    requests.push({ id, body });
    const status = respond(id, body);
    return { status, json: status === 200 ? { ok: true } : status === 400 ? { error: 'invalid_argument' } : null };
  } });
  const enqueue = (id, value = null, job) => queueResult(home, hubKey, id, 'done', value, job);
  const pending = () => pendingResults(home, hubKey).map(row => row.id);
  const posted = () => requests.map(request => request.id);
  t.after(() => {
    const resolved = realpathSync(home);
    assert.equal(dirname(resolved), tmp);
    assert.match(basename(resolved), /^conclave-outbox-test-[A-Za-z0-9]+$/);
    rmSync(resolved, { recursive: true, force: true });
  });
  return { context, enqueue, home, hubKey, pending, posted, requests };
}

test('one unavailable result does not block independent orders and its own dependent result stays in order', async t => {
  const f = fixture(t);
  f.enqueue('pca_start', { answer: 'First result' }, 'job_fixture');
  let recover = false;
  const ctx = f.context(id => id === 'pca_start' && !recover ? 503 : 200);
  assert.equal(await sendResult(ctx, 'pca_cleanup', 'done', null, 'job_fixture'), false);
  assert.deepEqual(f.posted(), []);
  f.enqueue('pca_other', { value: 42 });
  f.enqueue('pca_start', { answer: 'Replaced result' }, 'job_fixture');
  assert.deepEqual(f.pending(), ['pca_start', 'pca_cleanup', 'pca_other']);
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(f.posted(), ['pca_start', 'pca_other']);
  assert.deepEqual(f.requests[0].body.result, { answer: 'Replaced result' });
  assert.deepEqual(f.pending(), ['pca_start', 'pca_cleanup']);
  recover = true;
  assert.equal(await flushOutbox(ctx), 2);
  assert.deepEqual(f.posted(), ['pca_start', 'pca_other', 'pca_start', 'pca_cleanup']);
  assert.deepEqual(f.pending(), []);
});

test('a concurrent check-in neither duplicates an in-flight post nor clears a replacement on a stale acknowledgement', async t => {
  const f = fixture(t);
  let acknowledge;
  const posts = [];
  const cleaned = [];
  const ctx = { home: f.home, hubKey: f.hubKey, onSoloSettled: job => cleaned.push(job),
    request: async (_hub, _method, _path, { body }) => {
      posts.push(body);
      if (posts.length === 1) return new Promise(resolve => { acknowledge = resolve; });
      return { status: 200, json: { ok: true } };
    } };
  const first = sendResult(ctx, 'pca_a', 'done', { code: 'new_session' }, 'job_fixture');
  assert.equal(await flushOutbox(ctx), 0);
  assert.equal(await sendResult(ctx, 'pca_a', 'done', { code: 'open_session' }, 'job_fixture'), false);
  assert.equal(posts.length, 1);
  acknowledge({ status: 400, json: { error: 'invalid_argument' } });
  assert.equal(await first, false);
  assert.deepEqual(cleaned, []);
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(posts.map(post => post.result.code), ['new_session', 'open_session']);
  assert.deepEqual(cleaned, ['job_fixture']);
  assert.deepEqual(f.pending(), []);
});

test('caps failed HTTP posts on each pass and picks up beyond multiple blocked orders', async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) f.enqueue(`pca_blocked_${i}`);
  f.enqueue('pca_available');
  const respond = id => id === 'pca_available' ? 200 : 503;
  assert.equal(await flushOutbox(f.context(respond)), 0);
  assert.deepEqual(f.posted(), ['pca_blocked_0', 'pca_blocked_1', 'pca_blocked_2']);
  assert.equal(await flushOutbox(f.context(respond)), 0);
  assert.deepEqual(f.posted().slice(3), ['pca_blocked_3', 'pca_blocked_4', 'pca_blocked_5']);
  assert.equal(await flushOutbox(f.context(respond)), 1);
  assert.equal(f.posted()[6], 'pca_available');
  assert.deepEqual(f.pending(), Array.from({ length: 6 }, (_, index) => `pca_blocked_${index}`));
});

test('a relay route 404 or login page keeps the result until the hub acknowledges it', async t => {
  const f = fixture(t);
  f.enqueue('pca_waiting');
  assert.equal(await flushOutbox(f.context(() => 404)), 0);
  assert.equal(await flushOutbox({ ...f.context(() => 200), request: async () => ({ status: 200, json: null }) }), 0);
  assert.equal(await flushOutbox(f.context(() => 409)), 0);
  assert.deepEqual(f.pending(), ['pca_waiting']);
  const ctx = { ...f.context(() => 404), request: async () => ({ status: 404, json: { error: 'not_found' } }) };
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(f.pending(), []);
});

for (const status of [0, 401, 403, 423, 429]) {
  test(`hub-wide ${status || 'transport'} failure does not probe other queued orders`, async t => {
    const f = fixture(t);
    f.enqueue('pca_first');
    f.enqueue('pca_second');
    assert.equal(await flushOutbox(f.context(() => status)), 0);
    assert.deepEqual(f.posted(), ['pca_first']);
    assert.deepEqual(f.pending(), ['pca_first', 'pca_second']);
  });
}

test('persists the legacy fallback for a delivery result before retrying it', async t => {
  const f = fixture(t);
  f.enqueue('pca_legacy', { code: 'new_session' });
  f.enqueue('pca_other');
  const first = f.context((id, { result }) => id === 'pca_other' ? 200 : result ? 400 : 503);
  assert.equal(await flushOutbox(first), 1);
  assert.deepEqual(f.posted(), ['pca_legacy', 'pca_legacy', 'pca_other']);
  assert.deepEqual(f.pending(), ['pca_legacy']);
  const second = f.context((id, { result }) => { assert.equal(result, null); return 200; });
  assert.equal(await flushOutbox(second), 1);
  assert.deepEqual(f.pending(), []);
});

test('a failed local completion receipt cleanup keeps that order pending while other results settle', async t => {
  const f = fixture(t);
  f.enqueue('pca_first', null, 'job_fixture');
  f.enqueue('pca_second');
  const ctx = f.context(() => 200);
  ctx.onSoloSettled = () => { throw new Error('Temporary file lock'); };
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(f.posted(), ['pca_first', 'pca_second']);
  assert.deepEqual(f.pending(), ['pca_first']);
  ctx.onSoloSettled = () => {};
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(f.pending(), []);
});

test('a transient read failure refuses append and leaves earlier results available for retry', t => {
  const f = fixture(t);
  f.enqueue('pca_first', { answer: 'First result' });
  f.enqueue('pca_second', { answer: 'Second result' });
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    if (typeof path === 'string' && path.endsWith('.outbox.json')) throw Object.assign(new Error('File locked'), { code: 'EACCES' });
    return read(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(resultOutboxFull(f.home, f.hubKey), true);
    assert.throws(() => f.enqueue('pca_latest'), { reason: 'outbox_unavailable' });
  } finally { fs.readFileSync = read; syncBuiltinESMExports(); }
  assert.deepEqual(f.pending(), ['pca_first', 'pca_second']);
  f.enqueue('pca_latest');
  assert.deepEqual(f.pending(), ['pca_first', 'pca_second', 'pca_latest']);
});

test('a malformed outbox is neither overwritten nor mistaken for available intake', async t => {
  const f = fixture(t);
  f.enqueue('pca_first');
  const folder = join(f.home, 'orders');
  const file = join(folder, readdirSync(folder).find(name => name.endsWith('.outbox.json')));
  const bytes = '{"results":[null]}';
  writeFileSync(file, bytes);
  assert.equal(resultOutboxFull(f.home, f.hubKey), true);
  await assert.rejects(sendResult(f.context(() => 200), 'pca_latest', 'done', null), { reason: 'outbox_unavailable' });
  assert.equal(readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(f.posted(), []);
});

test('a restored hub can recover an acknowledged result without repeating work or local cleanup', async t => {
  const f = fixture(t);
  const {home, hubKey} = f.context(() => 200);
  const requested = [], reported = [], result = {code:'open_session'};
  let cleanup = 0;
  const ctx = {home, hubKey, onSoloSettled:()=>cleanup++, request:async (_hub, _method, path, {body}) => {
    if (path.endsWith('/recovery-receipts')) {
      requested.push(body);
      return {status:200,json:{needed:['pca_saved','pca_other_pc']}};
    }
    reported.push({path,body});
    return {status:200,json:{ok:true}};
  }};
  await sendResult(ctx,'pca_saved','done',result,'job_fixture');
  assert.equal(cleanup,1);
  assert.deepEqual(pendingResults(home,hubKey),[]);
  await reconcileHeldOrders(ctx);
  assert.deepEqual(requested,[{ids:['pca_saved']}]);
  assert.equal(reported.length,2);
  assert.deepEqual(reported[1],reported[0]);
  assert.equal(cleanup,1);
  assert.equal(await replayOrderReceipt(ctx,'pca_other_pc'),false);
});