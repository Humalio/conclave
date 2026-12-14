import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { sameStartedProcess, START_GUESS_MS } from '../../deploy/client/connector/wake.mjs';
import { beginExecution, finishExecution, holdOrder, needsReceipt, wasHeld } from '../../deploy/client/connector/orders.mjs';
import { activeRestores, beginRestore, restoreAnswer, save as saveRestore } from '../../deploy/client/connector/restore.mjs';
import { flushOutbox, MAX_REFUSALS, pendingResults, replayOrderReceipt, sendResult } from '../../deploy/client/connector/outbox.mjs';

// The connector keeps its work straight across a restart (code review findings 2, 3, 4, 22 and 23). Each "restart" here is a
// fresh read of what the connector left on disk, with nothing kept in memory.
const home = () => mkdtempSync(join(tmpdir(), 'connector-restart-'));
const source = (file: string) => readFileSync(new URL(`../../deploy/client/connector/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('a running turn after a restart (finding 2)', () => {
  const launched = 1_700_000_000_000;
  it('takes a turn whose start time was read up again only when the process reports exactly that start', () => {
    const run = JSON.parse(JSON.stringify({ pid: 4242, started: launched }));
    expect(sameStartedProcess(run, true, launched)).toBe(true);
    // Another process that reused the id has another start time, however close: the turn ended.
    expect(sameStartedProcess(run, true, launched + 500)).toBe(false);
    expect(sameStartedProcess(run, true, launched + 60_000)).toBe(false);
    expect(sameStartedProcess(run, false, launched)).toBe(false);
  });

  it('keeps a turn whose start time was only guessed at launch, so no second turn starts beside it', () => {
    // The launch could not read the start time, so it kept the launch clock, marked as a guess, a little after the real start.
    const run = JSON.parse(JSON.stringify({ pid: 4242, started: launched + 25_000, started_guess: true }));
    expect(sameStartedProcess(run, true, launched)).toBe(true);
    expect(sameStartedProcess({ ...run, started_guess: undefined }, true, launched)).toBe(false);
    expect(sameStartedProcess(run, true, launched + 25_000 + START_GUESS_MS)).toBe(true);
    expect(sameStartedProcess(run, true, launched - START_GUESS_MS - 25_001)).toBe(false);
  });

  it('counts a live process whose start time cannot be read now as still running', () => {
    expect(sameStartedProcess({ pid: 4242, started: launched }, true, null)).toBe(true);
    expect(sameStartedProcess({ pid: 4242, started: launched }, false, null)).toBe(false);
  });

  it('records a guessed start time as a guess, and checks a run against the process only through that rule', () => {
    const wake = source('wake.mjs');
    expect(wake).toContain("return Number.isFinite(at) ? { started: at } : { started: now(), started_guess: true };");
    expect(wake).toContain('return sameStartedProcess(run, alive, alive ? startTime(run.pid) : null);');
    expect(wake).not.toContain('startTime(run.pid) === run.started');
  });
});

describe('an order held back while a job runs (finding 3)', () => {
  it('runs after a restart instead of landing in needs attention, since the journal says it never started', () => {
    const h = home();
    holdOrder(h, 'hub-a', 'pca_held');
    // Restart: nothing deferred in memory; the hub hands the order out again as already fetched.
    expect(wasHeld(h, 'hub-a', 'pca_held')).toBe(true);
    expect(needsReceipt(h, 'hub-a', 'pca_held', { rehanded: true, deferredHere: false })).toBe(false);
    // An order this PC knows nothing about, handed out before the restart, still needs a receipt or the operator's review.
    expect(needsReceipt(h, 'hub-a', 'pca_unknown', { rehanded: true, deferredHere: false })).toBe(true);
    // Another hub's journal is its own.
    expect(needsReceipt(h, 'hub-b', 'pca_held', { rehanded: true })).toBe(true);
  });

  it('stops counting an order as held once it starts, and never holds one that started or finished', () => {
    const h = home();
    holdOrder(h, 'hub-a', 'pca_job');
    beginExecution(h, 'hub-a', 'pca_job');
    expect(wasHeld(h, 'hub-a', 'pca_job')).toBe(false);
    expect(needsReceipt(h, 'hub-a', 'pca_job', { rehanded: true })).toBe(true);
    holdOrder(h, 'hub-a', 'pca_job');
    expect(wasHeld(h, 'hub-a', 'pca_job')).toBe(false);
    finishExecution(h, 'hub-a', 'pca_job');
    holdOrder(h, 'hub-a', 'pca_job');
    expect(wasHeld(h, 'hub-a', 'pca_job')).toBe(false);
    expect(needsReceipt(h, 'hub-a', 'pca_job')).toBe(true);
  });

  it('notes every order the worker holds back in the journal', () => {
    const worker = source('worker.mjs');
    expect(worker).toContain('if (job && (activeJob || updating || updateWaiting())) { hold(); continue; }');
    expect(worker).toContain('if (delivery && (updating || updateWaiting())) { hold(); continue; }');
    expect(worker).toContain('if (delivery && wakeDeliveries.has(hubKey)) { hold(); moreDeliveries.add(hubKey); continue; }');
    expect(worker).toContain('if (needsReceipt(home, hubKey, raw.id, { rehanded: rehanded.includes(raw.id), deferredHere: deferredOrders.has(key) })) {');
  });
});

describe('an order that fails (finding 4)', () => {
  it('stays marked as started after a failure while running, and the log says it is not run again here', () => {
    const h = home();
    beginExecution(h, 'hub-a', 'pca_failed');
    // The order threw while running; then the connector restarted.
    expect(needsReceipt(h, 'hub-a', 'pca_failed', { rehanded: true })).toBe(true);
    const worker = source('worker.mjs');
    expect(worker).not.toContain('failed to run (${e.reason ?? e.message}); it is handed out again');
    expect(worker).toContain('so it is not run again here: the hub asks the operator to review it unless its result was kept');
    expect(worker).toContain('could not start (${e.reason ?? e.message}); nothing ran, and it is handed out again');
  });
});

describe('a checkout restore whose order the hub closed (finding 22)', () => {
  const notFound = { status: 404, json: { error: 'not_found' } };
  const open = { status: 200, json: { ok: true } };
  const order = { id: 'pca_restore', kind: 'restore', payload: { checkout_id: 'co_fixture', destination_id: 'dst_fixture' } };

  it('stops after repeated not-found answers over hours, keeping the count across restarts', () => {
    const h = home(), hour = 3600_000, t0 = 1_700_000_000_000;
    beginRestore(h, 'hub-a', order);
    for (let i = 0; i < 4; i++) {
      // Each check-in reads the restore fresh from disk, as after a restart.
      const s = activeRestores(h, 'hub-a')[0];
      expect(restoreAnswer(s, notFound, t0 + i * 2 * hour)).toBe('gone');
      saveRestore(h, s);
    }
    const s = activeRestores(h, 'hub-a')[0];
    expect(s.gone).toEqual({ answers: 4, since: t0 });
    expect(restoreAnswer(s, notFound, t0 + 8 * hour)).toBe('ended');
  });

  it('keeps a restore that a restored hub answers not found only briefly, and starts the count over on an open answer', () => {
    const t0 = 1_700_000_000_000;
    const s: Record<string, unknown> = {};
    for (let i = 0; i < 9; i++) expect(restoreAnswer(s, notFound, t0 + i * 60_000)).toBe('gone');
    expect(restoreAnswer(s, open, t0 + 10 * 60_000)).toBe('open');
    expect(s.gone).toBeUndefined();
    expect(restoreAnswer(s, { status: 503, json: {} }, t0)).toBe('absent');
    expect(restoreAnswer(s, null, t0)).toBe('absent');
    expect(s.gone).toBeUndefined();
  });

  it('has the worker end the restore on that answer', () => {
    const worker = source('worker.mjs');
    expect(worker).toContain("const answer = restoreAnswer(s, permit, Date.now(), { answers: RESTORE_GONE_ANSWERS, ms: RESTORE_GONE_MS });");
    expect(worker).toMatch(/if \(answer === 'ended'\) \{\n.*\n\s+finishRestore\(home, s, 'ended'\);/);
  });
});

describe('a result the hub refuses unexpectedly (finding 23)', () => {
  const fixture = (status: number, error = 'unprocessable') => {
    const h = home(), lines: string[] = [];
    let calls = 0;
    const ctx = {
      home: h, hubKey: 'hub-a', hub: {}, auth: {}, log: (line: string) => lines.push(line),
      request: async () => { calls++; return { status, json: { error } }; },
    };
    return { h, ctx, lines, calls: () => calls };
  };

  it('gives the result up after a set number of tries, counted across restarts, and logs it', async () => {
    const f = fixture(422);
    expect(await sendResult(f.ctx, 'pca_refused', 'done', null)).toBe(false);
    expect(pendingResults(f.h, 'hub-a')).toEqual([{ id: 'pca_refused', state: 'done', result: null, refusals: 1 }]);
    // Each check-in after a restart sends what is left on disk.
    for (let i = 2; i < MAX_REFUSALS; i++) await flushOutbox(f.ctx);
    expect(pendingResults(f.h, 'hub-a')[0].refusals).toBe(MAX_REFUSALS - 1);
    await flushOutbox(f.ctx);
    expect(pendingResults(f.h, 'hub-a')).toEqual([]);
    expect(f.calls()).toBe(MAX_REFUSALS);
    expect(f.lines.at(-1)).toBe(`order pca_refused: the hub refused the result ${MAX_REFUSALS} times (HTTP 422 unprocessable); it is given up and the order needs review on the hub`);
    await flushOutbox(f.ctx);
    expect(f.calls()).toBe(MAX_REFUSALS);
  });

  it('keeps retrying, uncounted, while the hub is away, busy or this PC is held', async () => {
    for (const status of [0, 401, 423, 429, 503]) {
      const f = fixture(status, 'later');
      await sendResult(f.ctx, 'pca_later', 'done', null);
      for (let i = 0; i < MAX_REFUSALS + 2; i++) await flushOutbox(f.ctx);
      expect(pendingResults(f.h, 'hub-a')).toEqual([{ id: 'pca_later', state: 'done', result: null }]);
    }
  });

  it('starts the count over for a newer result of the same order', async () => {
    const f = fixture(422);
    await sendResult(f.ctx, 'pca_refused', 'done', null);
    await flushOutbox(f.ctx);
    expect(pendingResults(f.h, 'hub-a')[0].refusals).toBe(2);
    await sendResult(f.ctx, 'pca_refused', 'failed', { reason: 'Newer.' });
    expect(pendingResults(f.h, 'hub-a')[0].refusals).toBe(1);
  });

  it('reports a replayed result that was given up as unknown, so the order goes to review', async () => {
    const f = fixture(422);
    await sendResult(f.ctx, 'pca_replayed', 'done', null);
    for (let i = 2; i < MAX_REFUSALS; i++) await flushOutbox(f.ctx);
    expect(await replayOrderReceipt(f.ctx, 'pca_replayed')).toBe(false);
    expect(pendingResults(f.h, 'hub-a')).toEqual([]);
    expect(readdirSync(join(f.h, 'orders')).length).toBeGreaterThan(0);
  });
});
