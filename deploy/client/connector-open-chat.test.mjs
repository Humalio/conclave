/**
 * Into the open chat (docs/connector.md, "Into the open chat"): the chat's own relay posts one fixed line into its own session,
 * the broker hands it the nudge, and the wake answers the order with where the work went. Invented names only.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inboxBytes, postToOwnSession, listenForNudges, hasInbox, SOCKET_VAR, TOKEN_VAR } from './connector/openchat.mjs';
import { startBroker, askBroker } from './connector/broker.mjs';
import { createWake, setAllWake, setWake, setOpenChat, wakeSettings } from './connector/wake.mjs';
import { bindFolder } from './connector/registry.mjs';
import { markRunning } from './connector/run.mjs';
import { waiting } from './connector/deliveries.mjs';
import { ORDER_REASONS } from './connector/orders.mjs';
import { sendResult } from './connector/outbox.mjs';
import { WIN } from './connector/paths.mjs';

const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-open-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const SHA = 'c'.repeat(64);
const pipeAt = (name) => (WIN ? `\\\\.\\pipe\\conclave-test-${name}-${process.pid}` : join(mk(), `${name}.sock`));
const FAKE_TOKEN = 'inbox-token-for-tests';
const LINE = 'Conclave: waiting for you: 1 request from the operator. Check `request_list`.';

/** A stand-in inbox: keeps what each connection wrote, then closes. */
async function fakeInbox() {
  const at = pipeAt('inbox'), got = [];
  const server = net.createServer((c) => { let buf = ''; c.on('error', () => {}); c.setEncoding('utf8'); c.on('data', (d) => { buf += d; }); c.on('end', () => { got.push(buf); c.end(); }); });
  await new Promise((r) => server.listen(at, r));
  return { at, got, close: () => new Promise((r) => server.close(r)) };
}

describe('the bytes the relay writes into its own session (an undocumented format: a change here must be on purpose)', () => {
  test('the auth line, then one user message line, each ending in a newline, in one write', () => {
    // If Claude Code changes the message line, this is the one place to change, with the docs (docs/connector.md, "Into the open chat").
    assert.equal(inboxBytes('t0k', 'hello'),
      '{"type":"auth","token":"t0k"}\n{"type":"user","message":{"role":"user","content":"hello"}}\n');
  });
  test('a line with quotes or new lines stays one JSON line', () => {
    const [auth, msg, rest] = inboxBytes('t', 'a "b"\nc').split('\n');
    assert.deepEqual(JSON.parse(auth), { type: 'auth', token: 't' });
    assert.deepEqual(JSON.parse(msg), { type: 'user', message: { role: 'user', content: 'a "b"\nc' } });
    assert.equal(rest, '');
  });
});

describe('posting into the own session', () => {
  test('the inbox gets exactly the pinned bytes, and the post counts as posted', async () => {
    const box = await fakeInbox();
    try {
      const env = { [SOCKET_VAR]: box.at, [TOKEN_VAR]: FAKE_TOKEN };
      assert.equal(await postToOwnSession(LINE, { env }), 'posted');
      assert.deepEqual(box.got, [inboxBytes(FAKE_TOKEN, LINE)]);
    } finally { await box.close(); }
  });
  test('no inbox in the environment (an older Claude Code, another client): nothing is tried', async () => {
    assert.equal(hasInbox({}), false);
    assert.equal(hasInbox({ [SOCKET_VAR]: 'x' }), false, 'an address without a token is no inbox');
    assert.equal(await postToOwnSession(LINE, { env: {} }), 'no_inbox');
  });
  test('an inbox that is gone: failed, never thrown (one that takes the bytes and drops them is what the chat check catches)', async () => {
    assert.equal(await postToOwnSession(LINE, { env: { [SOCKET_VAR]: pipeAt('gone'), [TOKEN_VAR]: FAKE_TOKEN } }), 'failed');
  });
  test('only fixed words of a bounded length are posted', async () => {
    assert.equal(await postToOwnSession('x'.repeat(2000), { env: { [SOCKET_VAR]: 'x', [TOKEN_VAR]: 'y' } }), 'failed');
  });
});

describe('the relay answers a nudge with what happened in the chat', () => {
  const env = { [SOCKET_VAR]: 'addr', [TOKEN_VAR]: FAKE_TOKEN };
  /** A stand-in broker: one nudge, then nothing (until stopped). */
  const brokerWith = (nudge) => {
    const answers = []; let given = false;
    const ask = async (_home, q) => {
      if (q.op === 'nudged') { answers.push(q); return { ok: true }; }
      if (!given) { given = true; return { ok: true, nudge }; }
      await new Promise((r) => setTimeout(r, 50)); return { ok: true };
    };
    return { ask, answers };
  };
  // called: 'after' (the chat calls a Conclave tool only after the post), 'busy' (it was calling them before and goes on), or none.
  const run = async ({ posted = 'posted', called = null, nudge = { id: 'n1', line: LINE } } = {}) => {
    const b = brokerWith(nudge), posts = [], logs = [];
    let lastCallAt = called === 'busy' ? Date.now() : 0;
    const stop = listenForNudges({ home: 'h', env, ready: () => true, calledSince: (t) => lastCallAt > t, log: (w) => logs.push(w), ask: b.ask,
      post: async (l, o) => { posts.push([l, o.env === env]); if (called) setTimeout(() => { lastCallAt = Date.now() + 1; }, 20); return posted; }, confirmMs: 300 });
    const t0 = Date.now(); while (!b.answers.length && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
    stop();
    return { answers: b.answers, posts, logs };
  };
  test('the chat called a Conclave tool after the post: turn_started', async () => {
    const { answers, posts } = await run({ called: 'after' });
    assert.deepEqual(posts, [[LINE, true]]);
    assert.deepEqual(answers.map((a) => [a.id, a.outcome]), [['n1', 'turn_started']]);
  });
  test('posted, but no call in time (a changed format is dropped silently): not_confirmed', async () => {
    assert.deepEqual((await run({})).answers.map((a) => a.outcome), ['not_confirmed']);
  });
  test('a busy chat (a Conclave call just before the post) is not counted as started, so the reminder stays: not_confirmed', async () => {
    const { answers, posts, logs } = await run({ called: 'busy' });
    assert.deepEqual(posts, [[LINE, true]]);
    assert.deepEqual(answers.map((a) => a.outcome), ['not_confirmed']);
    assert.match(logs.join(' | '), /busy/);
  });
  test('the post failed: failed', async () => {
    assert.deepEqual((await run({ posted: 'failed', called: 'after' })).answers.map((a) => a.outcome), ['failed']);
  });
  test('an inbox relay registers again when the replacement broker has no signed-in run', async () => {
    let calls = 0, reconnects = 0, listened;
    const resumed = new Promise((ok) => { listened = ok; });
    const stop = listenForNudges({ home: 'h', env: { [SOCKET_VAR]: 'own-socket', [TOKEN_VAR]: 'own-token' },
      ready: () => true, calledSince: () => false, reconnect: async () => { reconnects++; return { ok: true }; },
      ask: async () => {
        if (++calls === 1) return { ok: false, reason: 'not_signed_in' };
        listened(); return { ok: false, reason: 'connector_not_running' };
      }, idleMs: 20,
    });
    try { await resumed; assert.equal(reconnects, 1); } finally { stop(); }
  });
  test('a relay with no inbox never listens', async () => {
    let asked = 0;
    const stop = listenForNudges({ home: 'h', env: {}, ready: () => true, calledSince: () => true, ask: async () => { asked++; return { ok: true }; } });
    await new Promise((r) => setTimeout(r, 100)); stop();
    assert.equal(asked, 0);
  });
});

describe('the broker hands a nudge to the listening relay of that agent only', () => {
  test('listen, nudge, answer; a relay that is not signed in cannot listen; another agent gets no_listener', async () => {
    const home = mk();
    const b = await startBroker({ home, deps: { alive: () => true, renewMs: 3_600_000, listenMs: 5000, nudgeMs: 5000 } });
    // A signed-in relay, as the broker records it after a turn token (only the fields the nudge reads).
    b.runs.set(4242, { pid: 4242, hubKey: 'hk', agentId: 'agent-northwind', label: 'northwind' });
    try {
      assert.equal(b.hasOpenChat('hk', 'agent-northwind'), true);
      assert.equal(b.hasOpenChat('other-hub', 'agent-northwind'), false);
      assert.deepEqual(await askBroker(home, { op: 'listen', pid: 999 }), { ok: false, reason: 'not_signed_in' });
      assert.equal(await b.nudge('hk', 'agent-northwind', LINE), 'no_listener', 'not listening yet');
      const listening = askBroker(home, { op: 'listen', pid: 4242 }, { timeoutMs: 10_000 });
      const t0 = Date.now(); while (!b.hasListener('hk', 'agent-northwind') && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
      assert.equal(b.hasListener('hk', 'agent-acme'), false);
      assert.equal(await b.nudge('hk', 'agent-acme', LINE), 'no_listener');
      b.runs.set(4244, { pid: 4244, hubKey: 'hk', agentId: 'agent-northwind' });
      assert.equal(await b.nudge('hk', 'agent-northwind', LINE), 'multiple_chats');
      b.runs.delete(4244);
      const reconnecting = markRunning(home, 'hk', 'northwind', 'agent-northwind');
      try { assert.equal(await b.nudge('hk', 'agent-northwind', LINE), 'multiple_chats', 'a second relay is still reconnecting'); }
      finally { reconnecting(); }
      const outcome = b.nudge('hk', 'agent-northwind', LINE);
      const got = await listening;
      assert.equal(got.ok, true);
      assert.deepEqual(Object.keys(got.nudge).sort(), ['id', 'line'], 'the relay gets an id and the fixed line, nothing else');
      assert.equal(got.nudge.line, LINE);
      await askBroker(home, { op: 'nudged', pid: 7, id: got.nudge.id, outcome: 'turn_started' }); // another process cannot settle it
      await askBroker(home, { op: 'nudged', pid: 4242, id: got.nudge.id, outcome: 'turn_started' });
      assert.equal(await outcome, 'turn_started');
    } finally { b.runs.delete(4242); await b.close(); }
  }, 30000);
  test('a relay that never answers: no_answer', async () => {
    const home = mk();
    const b = await startBroker({ home, deps: { renewMs: 3_600_000, listenMs: 5000, nudgeMs: 300 } });
    b.runs.set(4243, { pid: 4243, hubKey: 'hk', agentId: 'agent-northwind', label: 'northwind' });
    try {
      const listening = askBroker(home, { op: 'listen', pid: 4243 }, { timeoutMs: 10_000 });
      const t0 = Date.now(); while (!b.hasListener('hk', 'agent-northwind') && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
      assert.equal(await b.nudge('hk', 'agent-northwind', LINE), 'no_answer');
      await listening;
    } finally { b.runs.delete(4243); await b.close(); }
  }, 30000);
});

describe('the wake asks the open chat first, and says where the work went', () => {
  function world(nudgeOutcome, { listening = true } = {}) {
    const home = mk(), folder = join(home, 'work', 'northwind'); mkdirSync(folder, { recursive: true });
    bindFolder(home, folder, { hubId: 'hub-o', caSha256: SHA, agent: 'northwind', provider: 'claude' });
    const calls = [], nudges = [];
    const req = async (_hub, _method, path, o = {}) => {
      calls.push({ path, body: o.body });
      if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-northwind' } };
      return { status: 200, json: { ok: true } };
    };
    const broker = { launcherRuns: new Set(), hasListener: () => listening, nudge: async (hubKey, agentId, line) => { nudges.push({ hubKey, agentId, line }); return typeof nudgeOutcome === 'function' ? nudgeOutcome() : nudgeOutcome; } };
    const wake = createWake({ home, broker, deps: { request: req, bin: () => process.execPath, args: () => ['-e', 'process.exit(0)'] } });
    const section = { hub_id: 'hub-o', ca_sha256: SHA, app_key: 'x', agents: { northwind: { session_key: 'k-northwind' } } };
    const ctx = { hubKey: 'hk', section, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
    const order = { id: 'pca_1', kind: 'deliver', payload: { agent_id: 'agent-northwind', items: [{ notice: 'request' }] } };
    const result = () => calls.find((c) => c.path === '/connector/v1/orders/pca_1/result')?.body;
    const settled = async () => { const t0 = Date.now(); while (!result() && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20)); return result(); };
    return { home, wake, ctx, order, calls, nudges, settled };
  }
  const withChat = async (w, fn) => { const un = markRunning(w.home, 'hk', 'northwind', 'agent-northwind'); try { return await fn(); } finally { un(); } };

  test('a live broker listener receives the order when automatic runs are off, even before a disk marker is visible', async () => {
    const w = world('turn_started');
    setWake(w.home, 'northwind', false);
    assert.equal((await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS)).state, 'reported');
    assert.deepEqual(await w.settled(), { state: 'done', result: { code: 'open_session' } });
    assert.equal(w.wake.state('hk').agents['agent-northwind'].run, null);
    setAllWake(w.home, false);
    assert.equal((await w.wake.onDeliver(w.ctx, { ...w.order, id: 'pca_2' }, ORDER_REASONS)).code, 'wake_held');
    assert.equal(w.nudges.length, 1, 'Pause all holds the next notice');
  });
  test('queued notices go to the connected chat once even when the first delivery is replayed during acknowledgement', async () => {
    let acknowledge, entered;
    const firstNudge = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { acknowledge = resolve; });
    const w = world(() => { entered(); return pending; });
    const first = w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
    await firstNudge;
    try {
      assert.equal((await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS)).state, 'open');
      assert.equal((await w.wake.onDeliver(w.ctx, { ...w.order, id: 'pca_2' }, ORDER_REASONS)).state, 'open');
      assert.equal(w.nudges.length, 1);
    } finally { acknowledge('turn_started'); await first; }
    await w.wake.tick(w.ctx);
    assert.equal(w.nudges.length, 2);
    assert.equal(w.calls.find(c => c.path.endsWith('/pca_2/result'))?.body.result.code, 'open_session');
    assert.equal(w.wake.state('hk').agents['agent-northwind'].run, null);
  });
  test('the open chat started a turn: done, open_session, nothing held, no run started', async () => {
    const w = world('turn_started');
    await withChat(w, async () => {
      assert.equal((await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS)).state, 'reported');
      assert.deepEqual(await w.settled(), { state: 'done', result: { code: 'open_session' } });
      assert.deepEqual(w.nudges, [{ hubKey: 'hk', agentId: 'agent-northwind', line: LINE }], 'a request only checks requests');
      assert.equal(waiting(w.home, 'hk')['agent-northwind'], undefined, 'nothing waits for the next prompt');
      assert.equal(w.wake.state('hk').agents['agent-northwind']?.retry, undefined, 'and nothing is offered again later');
    });
  });
  for (const [label, items, calls] of [
    ['one task', [{ notice: 'task_assigned', task: 'task_fixture1' }], '`task_list {task_id: "task_fixture1"}`'],
    ['messages', [{ notice: 'message' }, { notice: 'message' }], '`message_read`'],
    ['a review', [{ notice: 'review_requested', task: 'task_fixture2' }], '`task_list {task_id: "task_fixture2"}`'],
    ['mixed work', [{ notice: 'request' }, { notice: 'message' }, { notice: 'request' }, { notice: 'task_assigned', task: 'task_fixture1' }], '`task_list {task_id: "task_fixture1"}` and `message_read` and `request_list`'],
    ['a task with no id', [{ notice: 'task_assigned' }], '`task_list` and `message_read`'],
  ]) {
    test(`an open chat reads the right tools for ${label}`, async () => {
      const w = world('turn_started');
      w.order.payload.items = items;
      await withChat(w, async () => {
        await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
        assert.deepEqual(await w.settled(), { state: 'done', result: { code: 'open_session' } });
        assert.equal(w.nudges[0].line.split('. Check ')[1], calls + '.');
      });
    });
  }
  for (const outcome of ['not_confirmed', 'failed', 'no_answer', 'no_listener']) {
    test(`the open chat did not start a turn (${outcome}): held for its next message, as chat_in_use`, async () => {
      const w = world(outcome);
      await withChat(w, async () => {
        await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
        const r = await w.settled();
        assert.equal(r.state, 'failed'); assert.equal(r.result.code, 'chat_in_use');
        assert.ok(waiting(w.home, 'hk')['agent-northwind'], 'kept for the prompt hook');
        assert.equal(w.wake.state('hk').agents['agent-northwind'].retry.length, 1, 'offered again once the chat closes');
      });
    });
  }
  test('turned off on this PC: the chat is not asked, the item is held at once', async () => {
    const w = world('turn_started');
    setOpenChat(w.home, false);
    assert.equal(wakeSettings(w.home).open_chat, false);
    await withChat(w, async () => {
      const r = await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
      assert.deepEqual([r.state, r.code], ['failed', 'chat_in_use']);
      assert.deepEqual(w.nudges, []);
    });
    setOpenChat(w.home, true);
    assert.equal(wakeSettings(w.home).open_chat, true, 'on by default and back on');
  });
  test('a connector restart revokes the token but keeps a live chat as owner during reconnect', async () => {
    const w = world('no_listener', { listening: false });
    const revoke = [];
    const broker = await startBroker({ home: w.home, deps: {
      request: async (_hub, _method, path) => { revoke.push(path); return { status: 200, json: { ended: true } }; },
    } });
    const unmark = markRunning(w.home, 'hk', 'northwind', 'agent-northwind');
    broker.runs.set(process.pid, { pid: process.pid, hubKey: 'hk', agentId: 'agent-northwind', label: 'northwind', token: 'test-turn', unmark });
    try {
      await broker.close();
      assert.ok(revoke.includes('/connector/v1/turn-tokens/revoke'));
      const r = await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
      assert.deepEqual([r.state, r.code], ['failed', 'chat_in_use']);
      assert.equal(w.wake.state('hk').agents['agent-northwind']?.run ?? null, null);
    } finally { unmark(); }
  });
  test('no relay listening (an older Claude Code or connector): held at once, as before', async () => {
    const w = world('turn_started', { listening: false });
    await withChat(w, async () => {
      const r = await w.wake.onDeliver(w.ctx, w.order, ORDER_REASONS);
      assert.deepEqual([r.state, r.code], ['failed', 'chat_in_use']);
      assert.deepEqual(w.nudges, []);
    });
  });
});

describe('a hub older than the new codes still hears that the item was delivered', () => {
  test('a 400 for open_session is sent again as a plain done', async () => {
    const home = mk(), bodies = [];
    const request = async (_h, _m, _p, o) => { bodies.push(o.body); return o.body.result?.code ? { status: 400, json: { error: 'invalid_argument' } } : { status: 200, json: { ok: true } }; };
    assert.equal(await sendResult({ home, hubKey: 'hk', hub: {}, auth: {}, request }, 'pca_9', 'done', { code: 'open_session' }), true);
    assert.deepEqual(bodies, [{ state: 'done', result: { code: 'open_session' } }, { state: 'done', result: null }]);
  });
  test('a failed result is never rewritten', async () => {
    const home = mk(), bodies = [];
    const request = async (_h, _m, _p, o) => { bodies.push(o.body); return { status: 400 }; };
    await sendResult({ home, hubKey: 'hk', hub: {}, auth: {}, request }, 'pca_8', 'failed', { code: 'chat_in_use' });
    assert.equal(bodies.length, 1);
  });
});
