import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { flushOutbox, pendingResults, queueResult, resultOutboxFull, sendResult } from './connector/outbox.mjs';

function fixture(t) {
  const tmp = realpathSync(tmpdir());
  const home = mkdtempSync(join(tmp, 'conclave-outbox-test-'));
  const hubKey = 'fixture';
  const requests = [];
  const context = respond => ({ home, hubKey, request: async (_hub, _method, path, { body }) => {
    const id = path.split('/').at(-2);
    requests.push({ id, body });
    return { status: respond(id, body) };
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

for (const status of [0, 401, 403, 429]) {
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
