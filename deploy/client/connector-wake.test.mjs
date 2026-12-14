// The wake (docs/connector.md, "The wake"): a delivery order starts a headless turn for the agent, one fresh session per task,
// resumed for later items on that task, never two turns at once, stopped at the first approval, paused by a usage limit, taken up
// again after a restart only when the same process still runs. A fake program stands in for claude, and a fake hub for the routes;
// temporary homes, no keys, nothing installed.
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { bindFolder } from './connector/registry.mjs';
import { processesPath, procStartMs } from './connector/processes.mjs';
import { RETRY_MAX_MS, createWake, setRunEnv, setProfileOf, setWake, setAgentMessages, promptFor, readRun, codexLimitAt, runEnvironment, WAKE_CAP_MS } from './connector/wake.mjs';
import { clientProgram, programFor } from './connector/entries.mjs';
import { setPathSetting } from './connector/settings.mjs';
import { clientFor } from './connector/clients/index.mjs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { addProfile, bindAgent } from './connector/profiles.mjs';
import { folderApproved, approveFolderByConnector, approveFolder, pendingList } from './connector/approvals.mjs';
import { recordReset, setWakeOwnsSession, wakeOwnsSession, onResetOrder } from './connector/reset.mjs';
import { waiting } from './connector/deliveries.mjs';
import { ORDER_REASONS, validateOrder } from './connector/orders.mjs';
import { pathKey, canonicalFolder, folderIdentity } from './connector/paths.mjs';
import { collectUsage } from './connector/usage.mjs';
import { turnUsage, usageOf } from './connector/wake.mjs';
import { addWorkFolder, setStandingTeamCommands } from './connector/workaccess.mjs';

const SHA = 'b'.repeat(64);
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-wake-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

// The fake program: argv[2] is a JSON file with its instructions; it writes JSON lines like `claude -p --output-format stream-json`.
const fakeDir = mk();
const FAKE = join(fakeDir, 'fake-claude.mjs');
writeFileSync(FAKE, `
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
const [, , mode, sid, argsLog, how] = process.argv;
if (mode === 'noresume' && how === 'resume') { appendFileSync(argsLog, JSON.stringify({ argv: process.argv.slice(2), env: {} }) + '\\n'); await new Promise((r) => setTimeout(r, 150)); process.exit(1); }
appendFileSync(argsLog, JSON.stringify({ argv: process.argv.slice(2), env: { PROFILE: process.env.WAKE_PROFILE ?? null, hasKey: Object.keys(process.env).some((k) => /^ah_(app|ses)_/.test(String(process.env[k]))), paid: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY'].filter((k) => process.env[k]), config: process.env.CLAUDE_CONFIG_DIR ?? null, hasPath: !!(process.env.PATH ?? process.env.Path) } }) + '\\n');
const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
line({ type: 'system', subtype: 'init', session_id: sid });
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'limit') { line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Number(process.env.WAKE_RESETS) } }); line({ type: 'result', is_error: true, session_id: sid, permission_denials: [] }); }
else if (mode === 'codexlimit') { line({ type: 'turn.failed', error: { message: process.env.WAKE_MSG || 'x' } }); }
else if (mode === 'usage') line({ type: 'result', is_error: false, session_id: sid, permission_denials: [], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }, modelUsage: { 'claude-sonnet-5-5': {} } });
else if (mode === 'denial') line({ type: 'result', is_error: false, session_id: sid, permission_denials: [{ tool_name: 'Write', tool_input: { file_path: 'work/todo.js', content: 'excluded-value' } }, { tool_name: 'Bash', tool_input: { command: 'excluded-command' } }] });
else line({ type: 'result', is_error: false, session_id: sid, permission_denials: [] });
`);

/** A world: a home, an agent folder bound as label "dev", a fake hub that records calls, and a wake whose program is the fake. */
function world({ mode = 'quick', hub = {}, start = 1_800_000_000_000, log = () => {}, provider, otherProvider } = {}) {
  const home = mk();
  const folder = join(home, 'work', 'dev'); mkdirSync(folder, { recursive: true });
  bindFolder(home, folder, { hubId: 'hub-w', caSha256: SHA, agent: 'dev', ...(provider ? { provider } : {}) });
  const other = join(home, 'work', 'dev2'); mkdirSync(other, { recursive: true });
  bindFolder(home, other, { hubId: 'hub-w', caSha256: SHA, agent: 'dev2', ...(otherProvider ? { provider: otherProvider } : {}) });
  setWake(home, 'dev', true); setWake(home, 'dev2', true);
  const calls = [], argsLog = join(home, 'args.log');
  const state = { mode, t: start, checks: [], open: true, held: [], paused: false };
  const ids = { 'agent-dev': 'dev', 'agent-dev2': 'dev2' };
  const req = async (_hub, method, path, o = {}) => {
    calls.push({ path, body: o.body });
    if (path === '/connector/v1/turn-tokens') { const label = o.body.session_key === 'k-dev' ? 'dev' : 'dev2'; return { status: 200, json: { token: 'ah_turn_x', agent_id: `agent-${label}` } }; }
    if (path === '/connector/v1/wake/check') return { status: 200, json: { held: state.held, pending: state.pending ?? 0,
      pending_requests: state.pendingRequests, task_open: state.open, paused: state.paused } };
    if (path === '/connector/v1/wake/admit') {
      state.onAdmit?.(o.body);
      return { status: 200, json: (o.body.answer_only ? state.answerBudget : state.budget) ?? { state: 'unmetered' } };
    }
    if (path === '/connector/v1/wake/answer-plan') return { status: 200, json: { plan: state.answerPlan ?? null } };
    if (path === '/connector/v1/wake/answer-result') return state.answerResult ?? { status: 200, json: { ok: true } };
    if (path.endsWith('/wake/validate')) return state.validation ?? { status: 200, json: { state: 'ready', turn: 'turn_fixture' } };
    return { status: 200, json: { ok: true } };
  };
  const launcherRuns = new Set();
  const restart = () => createWake({ home, log, broker: { launcherRuns }, deps: {
    now: () => state.t, request: req, bin: () => process.execPath,
    args: (_p, { prompt, session, resume }) => [FAKE, state.mode, session ?? 'sid-new', argsLog, resume ? 'resume' : 'fresh', prompt],
    startTime: (pid) => (pid === process.pid ? 1234 : Date.now()), ...hub } });
  const wake = restart();
  const section = { hub_id: 'hub-w', ca_sha256: SHA, app_key: 'x', agents: { dev: { session_key: 'k-dev' }, dev2: { session_key: 'k-dev2' } } };
  const ctx = { hubKey: 'hk', section, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
  const order = (n, agent, items, extra = {}) => ({ id: `pca_${n}`, kind: 'deliver', payload: { agent_id: agent, items, ...extra } });
  const sent = (suffix) => calls.filter((c) => c.path.endsWith(suffix));
  const started = () => (existsSync(argsLog) ? readFileSync(argsLog, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };
  const idle = async (agent = 'agent-dev') => { await until(() => !wake.state('hk').agents[agent]?.run); await wake.finishAll(); };
  return { home, folder, other, wake, restart, ctx, state, calls, order, sent, started, until, idle, launcherRuns, ids };
}
const TASK_A = 'task_aaaa1111', TASK_B = 'task_bbbb2222';
const item = (task, notice = 'task_assigned') => ({ notice, ...(task ? { task } : {}) });

describe('a turn starts for the agent', () => {
  test('recovers a task-question receipt after the local outbox failed and the connector restarted', async () => {
    const w = world();
    const outbox = join(w.home, 'orders', createHash('sha256').update('hk').digest('hex').slice(0, 24) + '.outbox.json');
    mkdirSync(dirname(outbox), { recursive: true });
    writeFileSync(outbox, 'invalid journal');
    const order = w.order('task-question', 'agent-dev', [item(null, 'task_question')]);
    await assert.rejects(w.wake.onDeliver(w.ctx, order, ORDER_REASONS), { reason: 'outbox_unavailable' });
    await w.idle();
    assert.equal(w.started().length, 1);
    assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 0);
    assert.equal(w.sent(`/orders/${order.id}/result`).length, 0);
    writeFileSync(outbox, JSON.stringify({ results: [] }));
    const restarted = w.restart();
    await restarted.adopt(w.ctx);
    await restarted.tick(w.ctx);
    assert.deepEqual(w.sent(`/orders/${order.id}/result`).map(c => c.body), [{ state: 'done', result: { code: 'new_session' } }]);
    assert.equal(restarted.state('hk').deliveryResults?.[order.id], undefined);
    assert.equal(w.started().length, 1, 'replaying the receipt does not start another turn');
  });

  test('reopens an expired folder approval on a later wake and still waits for the PC user', async () => {
    const w = world({ provider: 'claude', start: Date.now() });
    const folder = canonicalFolder(w.folder), key = pathKey(folder);
    approveFolderByConnector(w.home, folder, { agent: 'dev', hub_id: 'hub-w', identity: folderIdentity(folder) });
    writeFileSync(join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: 'fixture-server' } } }));
    const deliver = (id) => w.wake.onDeliver(w.ctx, w.order(id, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await deliver('approval-first');
    assert.equal(pendingList(w.home, w.state.t).folders.length, 1);
    assert.equal(w.started().length, 0);

    w.state.t += 25 * 3600_000;
    assert.equal(pendingList(w.home, w.state.t).folders.length, 0);
    await deliver('approval-retry');
    assert.equal(pendingList(w.home, w.state.t).folders[0]?.key, key);
    assert.equal(w.started().length, 0);
    assert.equal(approveFolder(w.home, key), true);
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.ok(w.started().length > 0);
  });
  for (const [notice, provider] of [['task_assigned', 'codex'], ['review_requested', 'claude']]) {
    test(`passes the exact operator brief to a ${notice} wake`, async () => {
      const w = world({ provider });
      const brief = 'Use `at` and `amount`.\r\n\r\n  Keep spacing and \"quotes\".';
      w.state.validation = { status: 200, json: { state: 'ready', turn: 'turn_fixture', operator_brief: brief } };
      await w.wake.onDeliver(w.ctx, w.order('original-brief', 'agent-dev', [item(TASK_A, notice)]), ORDER_REASONS);
      await w.idle();
      const prompt = w.started()[0]?.argv.at(-1);
      assert.match(prompt, /the operator’s original brief/i);
      assert.ok(prompt.endsWith(brief));
    });
  }

  test('subtracts the previous Codex thread totals and refuses an unknown resume baseline', () => {
    const prev = { input: 22090, cache_read: 242944, cache_write: 0, output: 1600 };
    const next = { input: 43871, cache_read: 494944, cache_write: 0, output: 4000 };
    assert.deepEqual(turnUsage(next, prev, true), { input: 21781, cache_read: 252000, cache_write: 0, output: 2400, reasoning: null });
    assert.equal(turnUsage(next, null, true), null);
  });

  test('stops a running Codex wake on its live counter and settles the observed usage', async () => {
    const session = '12345678-1234-1234-1234-123456789abc';
    const counters = { input: 25, output: 1, cache_read: 0, cache_write: 0, reasoning: null };
    const w = world({ provider: 'codex', mode: 'hang', hub: {
      budgetPollMs: 20,
      codexCheckpoint: async () => counters,
      args: (_p, opts) => [FAKE, w.state.mode, opts.session ?? session, join(w.home, 'args.log'), opts.resume ? 'resume' : 'fresh'],
    } });
    w.ctx.wakeBudget = true;
    w.state.validation = { status: 200, json: { state: 'ready', turn: 'turn_reassigned', route_epoch: 2 } };
    w.state.budget = { state: 'admitted', input_cap: 20, deadline: w.state.t + 5000 };
    try {
      await w.wake.onDeliver(w.ctx, w.order('budget-stop', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      await w.until(() => w.sent('/wake/settle').length > 0);
      assert.deepEqual(w.sent('/wake/settle')[0].body.counters, counters);
      assert.equal(w.sent('/wake/settle')[0].body.budget_stop, true);
      const stopped = w.sent('/wake/report').find(r => r.body.state === 'stopped').body;
      assert.equal(stopped.turn, 'turn_reassigned');
      assert.equal(stopped.route_epoch, 2);
      const restarted = w.restart();
      const recovered = restarted.state('hk').agents['agent-dev'];
      assert.equal(recovered.run, null);
      assert.equal(recovered.sessions[TASK_A].id, session);
      assert.equal(recovered.sessions[TASK_A].route_epoch, 2);
      w.state.mode = 'quick';
      w.state.budget = { state: 'admitted', input_cap: null, deadline: null };
      await restarted.onDeliver(w.ctx, w.order('resume-budget', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      await w.until(() => w.started().length === 2 && !restarted.state('hk').agents['agent-dev'].run);
      await restarted.finishAll();
      assert.deepEqual(w.started().map(({ argv }) => [argv[1], argv[3]]), [[session, 'fresh'], [session, 'resume']]);
    } finally { await w.wake.stop(w.ctx, 'agent-dev'); }
  });

  test('retries the same answer after a lost response without launching a second model', async () => {
    let runs = 0;
    const w = world({ provider: 'codex', hub: { answerOnly: async ({ observe }) => {
      runs++;
      observe(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 15, cached_input_tokens: 10, output_tokens: 2 } }));
      return '42';
    } } });
    w.state.answerPlan = { id: 'req_example', attempt: 0, text: 'Which total is greater, 42 or 0?' };
    w.state.answerBudget = { state: 'admitted', input_cap: null, deadline: null };
    w.state.answerResult = { status: 503, json: {} };
    const order = w.order('typed-ask', 'agent-dev', [item(null, 'request')]);
    await w.wake.onDeliver(w.ctx, order, ORDER_REASONS);
    expectOnce();
    w.state.answerResult = { status: 200, json: { ok: true, replayed: true } };
    await w.wake.tick(w.ctx);
    expectOnce();
    assert.equal(w.sent('/wake/answer-result').length, 2);
    assert.deepEqual(w.sent('/wake/answer-result')[0].body, w.sent('/wake/answer-result')[1].body);
    assert.equal(w.sent('/wake/admit').length, 1);
    assert.equal(w.sent('/wake/settle').length, 1);
    assert.deepEqual(w.sent('/wake/settle')[0].body.counters, { input: 5, cache_read: 10, cache_write: 0, output: 2, reasoning: null });
    function expectOnce() { assert.equal(runs, 1); assert.equal(w.started().length, 0); }
  });

  test('an answer-only request on a budgeted team must pass ordinary wake admission', async () => {
    let runs = 0;
    const w = world({ provider: 'codex', hub: { answerOnly: async () => { runs++; return '42'; } } });
    w.ctx.wakeBudget = true;
    w.state.answerPlan = { id: 'req_example', attempt: 0, text: 'Which total is greater, 42 or 0?' };
    w.state.answerBudget = { state: 'standard_wake' };
    w.state.budget = { state: 'held', reason: 'input_budget' };
    await w.wake.onDeliver(w.ctx, w.order('budgeted-ask', 'agent-dev', [item(null, 'request')]), ORDER_REASONS);
    assert.deepEqual(w.sent('/wake/admit').map(call => call.body.answer_only), [true, undefined]);
    assert.equal(runs, 0);
    assert.equal(w.started().length, 0);
    assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 1);
  });

  test('a stale assignment is reported without launching a model', async () => {
    const w = world();
    w.state.validation = { status: 200, json: { state: 'stale' } };
    const order = w.order('stale-turn', 'agent-dev', [item(TASK_A)]);
    await w.wake.onDeliver(w.ctx, order, ORDER_REASONS);
    assert.deepEqual(w.started(), []);
    assert.deepEqual(w.wake.state('hk').agents['agent-dev'].queue, []);
    assert.deepEqual(w.sent('/wake/validate')[0].body, { agent_id: 'agent-dev', task: TASK_A, order: order.id });
    assert.equal(w.sent(`/orders/${order.id}/result`)[0].body.result.code, 'stale_work');
  });

  test('keeps the task binding epoch on a receipt-free follow-up', async () => {
    const w = world();
    w.ctx.wakeBudget = true;
    w.state.held = [{ task: TASK_A, phase: 'queued' }];
    w.state.validation = { status: 200, json: { state: 'ready', turn: 'turn_route', route_epoch: 7 } };
    const order = w.order('task-route', 'agent-dev', [item(TASK_A)]);
    await w.wake.onDeliver(w.ctx, order, ORDER_REASONS);
    await w.until(() => w.sent('/wake/admit').length === 2);
    await w.idle();
    assert.deepEqual(w.sent('/wake/validate').map(({ body }) => body), [
      { agent_id: 'agent-dev', task: TASK_A, order: order.id },
      { agent_id: 'agent-dev', task: TASK_A, turn: 'turn_route', route_epoch: 7 },
    ]);
    assert.deepEqual(w.sent('/wake/admit').map(({ body }) => [body.order, body.turn, body.route_epoch]),
      [[order.id, 'turn_route', 7], [undefined, 'turn_route', 7]]);
    assert.ok(w.sent('/wake/check').every(({ body }) => body.route_epoch === 7));
    assert.equal(w.started().length, 2);
  });

  test('an old Stop cannot end a newer attempt on the same task', async () => {
    const w = world({ mode: 'hang' });
    try {
      await w.wake.onDeliver(w.ctx, w.order('first-stop-attempt', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      const first = w.wake.state('hk').agents['agent-dev'].run.id;
      assert.equal(await w.wake.stop(w.ctx, 'agent-dev', first), true);
      await w.wake.onDeliver(w.ctx, w.order('second-stop-attempt', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      const current = w.wake.state('hk').agents['agent-dev'].run.id;
      assert.notEqual(current, first);
      assert.equal(await w.wake.stop(w.ctx, 'agent-dev', first), false);
      assert.equal(w.wake.state('hk').agents['agent-dev'].run.id, current);
      assert.equal(await w.wake.stop(w.ctx, 'agent-dev', current), true);
    } finally { await w.wake.stop(w.ctx, 'agent-dev'); }
  });

  test('a check-in and more deliveries during spawn keep one launch and preserve both agents’ work', async () => {
    let firstSpawn;
    const entered = new Promise((resolve) => { firstSpawn = resolve; });
    const children = [];
    const w = world({ hub: {
      spawn() {
        const child = new EventEmitter();
        child.pid = 20_000 + children.length;
        children.push(child);
        if (children.length === 1) firstSpawn(child);
        else queueMicrotask(() => child.emit('spawn'));
        return child;
      },
      isAlive: () => true,
    } });
    const first = w.order(1, 'agent-dev', [item(TASK_A)]);
    const launch = w.wake.onDeliver(w.ctx, first, ORDER_REASONS);
    const child = await entered;
    try {
      assert.equal((await w.wake.onDeliver(w.ctx, first, ORDER_REASONS)).state, 'open');
      assert.equal((await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [], { reason: 'resume' }), ORDER_REASONS)).state, 'open');
      await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev2', [item(TASK_B)]), ORDER_REASONS);
      await w.wake.tick(w.ctx);
      assert.equal(children.length, 2, 'one child per agent, including the pending launch');
      assert.equal(w.sent('/orders/pca_1/result').length, 0, 'not delivered before spawn');
    } finally { child.emit('spawn'); await launch; }
    const { agents } = w.wake.state('hk');
    assert.equal(agents['agent-dev'].run.pid, child.pid);
    assert.deepEqual(agents['agent-dev'].queue.map((work) => work.order), ['pca_2']);
    assert.equal(agents['agent-dev2'].run.pid, children[1].pid);
    assert.equal(w.sent('/orders/pca_1/result').length, 1);
    assert.equal(w.sent('/orders/pca_2/result').length, 0, 'the resume waits until the current turn ends');
  });

  test('one runner per seat: a repeat delivery and a team resume that come together while the launch is in flight start no second runner', async () => {
    let firstSpawn;
    const entered = new Promise((resolve) => { firstSpawn = resolve; });
    const children = [];
    const w = world({ hub: {
      spawn() {
        const child = new EventEmitter();
        child.pid = 30_000 + children.length;
        children.push(child);
        firstSpawn(child);
        return child;
      },
      isAlive: () => true,
    } });
    const first = w.order(1, 'agent-dev', [item(TASK_A)]);
    const launch = w.wake.onDeliver(w.ctx, first, ORDER_REASONS);
    const child = await entered;
    let answers;
    try {
      // The hub sends the same order again (its delivery is repeated) and Resume team sends its own order, all at once, with a check-in.
      answers = await Promise.all([w.wake.onDeliver(w.ctx, first, ORDER_REASONS), w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [], { reason: 'resume' }), ORDER_REASONS),
        w.wake.onDeliver(w.ctx, first, ORDER_REASONS), w.wake.tick(w.ctx)]);
      assert.equal(children.length, 1, 'exactly one runner for the seat while its launch is in flight');
    } finally { child.emit('spawn'); await launch; }
    assert.deepEqual(answers.slice(0, 3).map((r) => r.state), ['open', 'open', 'open']);
    await w.wake.tick(w.ctx);
    assert.equal(children.length, 1, 'still one runner once it started: the resume waits for the turn to end');
    const a = w.wake.state('hk').agents['agent-dev'];
    assert.equal(a.run.pid, child.pid);
    assert.deepEqual(a.queue.map((work) => work.order), ['pca_2'], 'the repeated order is queued once, the resume once');
  });

  test('a new task starts a fresh session, and the later item on that task resumes it', async () => {
    const w = world();
    const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.equal(r.state, 'reported');
    await w.idle();
    const first = w.started()[0];
    assert.equal(first.argv[3], 'fresh');
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'running' && c.body.task === TASK_A && c.body.session_id === first.argv[1]), 'the run and its session go to the hub against the task');
    assert.ok(w.sent('/orders/pca_1/result').some((c) => c.body.state === 'done'), 'delivered_at is set when the turn starts');
    // changes requested on the same task, seconds later: the same session, resumed
    const t0 = Date.now();
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS);
    await w.idle();
    const second = w.started()[1];
    assert.equal(second.argv[3], 'resume');
    assert.equal(second.argv[1], first.argv[1], 'the task\'s own session');
    assert.ok(Date.now() - t0 < 10_000, 'within 10 s');
    // another task: a fresh session
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    await w.idle();
    assert.equal(w.started()[2].argv[3], 'fresh');
    assert.notEqual(w.started()[2].argv[1], first.argv[1]);
  });

  test('an item with no task resumes the agent\'s inbox session instead of paying for a fresh one each time', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(null, 'decision')]), ORDER_REASONS); await w.idle();
    const s = w.started();
    assert.deepEqual(s.map((x) => x.argv[3]), ['fresh', 'resume']);
    assert.equal(s[1].argv[1], s[0].argv[1], 'the same session');
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, s[0].argv[1]);
    // a task item keeps its own session and never touches the inbox
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    assert.equal(w.started()[2].argv[3], 'fresh');
    assert.notEqual(w.started()[2].argv[1], s[0].argv[1]);
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, s[0].argv[1]);
  });

  test('a delayed challenge wake resumes the nominated lead inbox once', async () => {
    const w = world();
    const wake = id => w.order(id, 'agent-dev', [item(null, 'plan_request')]);
    await w.wake.onDeliver(w.ctx, wake(1), ORDER_REASONS); await w.idle();
    w.state.t += 60 * 60_000;
    await w.wake.onDeliver(w.ctx, wake(2), ORDER_REASONS); await w.idle();
    const [opening, recommendation] = w.started();
    assert.equal(w.started().length, 2);
    assert.deepEqual([opening.argv[3], recommendation.argv[3]], ['fresh', 'resume']);
    assert.equal(recommendation.argv[1], opening.argv[1]);
  });

  test('an inbox session older than 12 hours starts fresh and the new session is remembered', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    w.state.t += 12 * 3600_000 + 1000;
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    const s = w.started();
    assert.deepEqual(s.map((x) => x.argv[3]), ['fresh', 'fresh']);
    assert.notEqual(s[1].argv[1], s[0].argv[1]);
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, s[1].argv[1]);
    w.state.t += 3600_000; // one hour on: young enough again
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    assert.equal(w.started()[2].argv[3], 'resume');
  });

  test('a resume the client cannot do falls back to a fresh session with the same items, once, and the inbox moves on', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    w.state.mode = 'noresume';
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(null, 'decision')]), ORDER_REASONS);
    await w.until(() => w.started().length >= 3); await w.idle();
    const s = w.started();
    assert.deepEqual(s.map((x) => x.argv[3]), ['fresh', 'resume', 'fresh']);
    assert.ok(s[2].argv[4].startsWith(promptFor([item(null, 'decision')], null)), 'the fresh run carries the items the resume was for');
    assert.match(s[2].argv[4], /Shell commands \(Bash\) are disabled/);
    assert.notEqual(s[2].argv[1], s[0].argv[1]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.started().length, 3, 'no loop');
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, s[2].argv[1]);
  });

  test('a reason order starts fresh and leaves the inbox alone, and a reset forgets the inbox', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    const inbox = w.wake.state('hk').agents['agent-dev'].inbox.id;
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [], { reason: 'team_start' }), ORDER_REASONS); await w.idle();
    assert.equal(w.started()[1].argv[3], 'fresh');
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, inbox);
    recordReset(w.home, 'hk', 'agent-dev', 'pca_reset9');
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle(); // resumes, and the reset is applied when it ends
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox, undefined, 'the reset dropped it');
    await w.wake.onDeliver(w.ctx, w.order(4, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    assert.equal(w.started().at(-1).argv[3], 'fresh');
  });

  test('the prompt names only what waits and asks for the session_ack; a retry never says a message arrived', () => {
    const p = (items, task) => promptFor(items, task);
    assert.match(p([item(TASK_A)], TASK_A), /Call task_list \{task_id: "task_aaaa1111"\} for the details/);
    assert.doesNotMatch(p([item(TASK_A)], TASK_A), /message_read/);
    assert.match(p([item(null, 'message')], null), /Call message_read for the details/);
    assert.doesNotMatch(p([item(null, 'message')], null), /task_list/);
    assert.match(p([item(null, 'decision')], null), /Call team_decisions for the details/);
    assert.match(p([item(null, 'message'), item(null, 'decision')], null), /Call message_read and team_decisions/);
    for (const x of [p([item(TASK_A)], TASK_A), p([item(null, 'message')], null), p([{ notice: 'retry' }], TASK_A)]) assert.match(x, /confirm the notices you handled with session_ack/);
    assert.doesNotMatch(p([{ notice: 'retry' }], TASK_A), /message arrived/);
    assert.doesNotMatch(p([{ notice: 'limit' }], null), /message arrived/);
    assert.match(p([{ notice: 'retry' }], TASK_A), /still waits on you/);
    // A request from the operator (1.0.11): named as such, and read with request_list, not in general words.
    assert.match(p([item(null, 'request')], null), /Conclave woke you: the operator sent you a request\. Call request_list for the details/);
    assert.doesNotMatch(p([item(null, 'request')], null), /other work waits|session_whoami/);
    // Falling back to broad reads keeps the order's own task by id, and the request's hint.
    assert.match(p([item(null, 'task_question')], TASK_A), /Call task_list \{task_id: "task_aaaa1111"\} and task_question_read/);
    assert.match(p([{ notice: 'task_assigned' }], TASK_A), /Call task_list \{task_id: "task_aaaa1111"\} for the details/);
    assert.match(p([item(TASK_A), item(null, 'request'), item(null, 'decision')], null), /request_list \(each request says what the operator asked and how to answer\) and team_decisions/);
  });


  test('the prompt is fixed words and ids only, and the run holds no key and needs no click', async () => {
    const w = world();
    assert.equal(folderApproved(w.home, w.folder, { agent: 'dev', hub_id: 'hub-w', identity: folderIdentity(canonicalFolder(w.folder)) }), false);
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A, 'review_requested')]), ORDER_REASONS); await w.idle();
    const s = w.started()[0];
    assert.ok(s.argv[4].startsWith(promptFor([item(TASK_A, 'review_requested')], TASK_A)));
    assert.match(s.argv[4], /Shell commands \(Bash\) are disabled/);
    assert.match(s.argv[4], /a review was requested \(task task_aaaa1111\)/);
    assert.equal(s.env.hasKey, false, 'no long-lived key in the run\'s environment');
    assert.equal(folderApproved(w.home, w.folder, { agent: 'dev', hub_id: 'hub-w', identity: folderIdentity(canonicalFolder(w.folder)) }), false, 'nothing is written to the approvals');
  });

  test('the launcher mark lasts only while the run lives: after it ends, is stopped or fails to start, a hand-opened chat needs its click again', async () => {
    const key = (w) => pathKey(canonicalFolder(w.folder));
    const bound = (w) => ({ agent: 'dev', hub_id: 'hub-w', identity: folderIdentity(canonicalFolder(w.folder)) });
    // while it runs, the broker knows it; when it ends, it does not
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    assert.ok(w.launcherRuns.has(key(w)), 'the broker knows it is a launcher run');
    w.state.mode = 'quick';
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    assert.equal(w.launcherRuns.has(key(w)), false, 'stopped');
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS);
    await w.idle();
    assert.equal(w.launcherRuns.has(key(w)), false, 'ended');
    assert.equal(folderApproved(w.home, w.folder, bound(w)), false, 'a chat opened by hand now waits for the click');
    // a spawn that fails leaves no mark
    const f = world({ hub: { spawn() { throw new Error('no such program'); } } });
    const r = await f.wake.onDeliver(f.ctx, f.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.equal(r.state, 'open');
    assert.equal(f.launcherRuns.has(key(f)), false, 'failed to start');
  });

  test('the account profile\'s environment reaches the run (the runEnv seam)', async () => {
    const w = world();
    setRunEnv((_h, folder) => (folder === canonicalFolder(w.folder) ? { WAKE_PROFILE: 'work' } : {}));
    try { await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle(); } finally { setRunEnv(null); }
    assert.equal(w.started()[0].env.PROFILE, 'work');
  });
});

describe('a woken Hermes agent', () => {
  test('its .env is derived again from the user\'s own before the start, and carries no chat binding', async () => {
    const root = mk(), conf = join(root, 'conf'), user = join(root, 'user');
    const saved = { c: process.env.CONCLAVE_HOME, h: process.env.HERMES_HOME };
    process.env.CONCLAVE_HOME = conf; process.env.HERMES_HOME = user;
    try {
      mkdirSync(conf, { recursive: true }); mkdirSync(user, { recursive: true });
      writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: openrouter\n  default: some/model\n');
      writeFileSync(join(user, '.env'), 'OPENROUTER_API_KEY=old-key\n');
      const seen = join(root, 'seen.json');
      const probe = join(root, 'probe.mjs');
      writeFileSync(probe, "import { readFileSync, writeFileSync, existsSync } from 'node:fs'; import { join } from 'node:path'; const h = process.env.HERMES_HOME; const e = join(h, '.env'); writeFileSync(process.argv[2], JSON.stringify({ env: existsSync(e) ? readFileSync(e, 'utf8') : null, cfg: readFileSync(join(h, 'config.yaml'), 'utf8') })); console.log(JSON.stringify({ type: 'result', session_id: 'local-x', exit_code: 0, text: 'ok' }));");
      const w = world({ hub: { args: () => [probe, seen] } });
      bindFolder(w.home, w.folder, { hubId: 'hub-w', caSha256: SHA, agent: 'dev', provider: 'hermes' });
      clientFor('hermes').writeEntry(conf, w.folder, { node: process.execPath, connector: join(root, 'conclave.mjs') }, { claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(w.folder)] });
      // after setup, the user rotates the key and adds chat bindings
      writeFileSync(join(user, '.env'), 'OPENROUTER_API_KEY=new-key\nNTFY_TOPIC=owner-chat\nTELEGRAM_BOT_TOKEN=tg\nGATEWAY_ALLOW_ALL=1\n');
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      await w.idle();
      const got = JSON.parse(readFileSync(seen, 'utf8'));
      assert.equal(got.env, 'OPENROUTER_API_KEY=new-key\n', 'the rotated key, and no chat or gateway variable');
      assert.match(got.cfg, /gateway:\n  enabled: false/);
    } finally {
      for (const [k, v] of [['CONCLAVE_HOME', saved.c], ['HERMES_HOME', saved.h]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('one turn at a time per agent', () => {
  test('an unread Ask retries with the original team order', async () => {
    const w = world();
    w.ctx.wakeBudget = true;
    w.state.pendingRequests = 1;
    await w.wake.onDeliver(w.ctx, w.order('team-ask', 'agent-dev', [item(null, 'request')]), ORDER_REASONS);
    await w.until(() => w.sent('/wake/admit').length === 2);
    await w.idle();
    assert.deepEqual(w.sent('/wake/admit').map(({ body }) => body.order), ['pca_team-ask', 'pca_team-ask']);
    assert.equal(w.started().length, 2);
  });

  test('an Ask behind another team inbox turn gets its own admission', async () => {
    const w = world({ mode: 'hang' });
    w.ctx.wakeBudget = true;
    try {
      await w.wake.onDeliver(w.ctx, w.order('first-ask', 'agent-dev', [item(null, 'request')]), ORDER_REASONS);
      await w.until(() => w.started().length === 1);
      const later = await w.wake.onDeliver(w.ctx, w.order('other-ask', 'agent-dev', [item(null, 'request')]), ORDER_REASONS);
      assert.equal(later.state, 'open');
      assert.equal(w.wake.state('hk').agents['agent-dev'].queue[0].order, 'pca_other-ask');
      w.state.mode = 'quick';
      await w.wake.stop(w.ctx, 'agent-dev');
      await w.wake.tick(w.ctx);
      await w.idle();
      assert.deepEqual(w.sent('/wake/admit').map(({ body }) => body.order), ['pca_first-ask', 'pca_other-ask']);
    } finally { await w.wake.stop(w.ctx, 'agent-dev'); }
  });

  test('a team status request waits for admission with its own order while another turn runs', async () => {
    const w = world({ mode: 'hang' });
    w.ctx.wakeBudget = true;
    await w.wake.onDeliver(w.ctx, w.order('current', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const status = await w.wake.onDeliver(w.ctx, w.order('team-status', 'agent-dev', [item(null, 'status_request')]), ORDER_REASONS);
    assert.equal(status.state, 'open');
    assert.equal(w.wake.state('hk').agents['agent-dev'].queue[0].order, 'pca_team-status');
    w.state.mode = 'quick';
    await w.wake.stop(w.ctx, 'agent-dev');
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.ok(w.sent('/wake/admit').some(({ body }) => body.order === 'pca_team-status' && !body.task));
  });

  test('an item for another task waits, one for the running task is a notice, and the waiting one starts when the turn ends', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const b = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    assert.equal(b.state, 'open', 'its order stays open');
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'waiting' && c.body.waiting_on === TASK_A), 'the console can say "Waiting behind task A"');
    const a = await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS);
    assert.equal(a.state, 'done', 'the running turn gets it as an inline notice');
    assert.equal(w.started().length, 1, 'no second turn');
    // the running turn ends (the operator stops it); the waiting task starts, fresh
    w.state.mode = 'quick';
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.equal(w.started().length, 2);
    assert.equal(w.started()[1].argv[3], 'fresh');
    assert.ok(w.sent('/orders/pca_2/result').some((c) => c.body.state === 'done'), 'the waiting order is reported when its turn starts');
  });

  test('two agents: one ending during a check-in leaves the other\'s run, queue and sessions alone, and starts no second turn', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev2', [item(TASK_B)]), ORDER_REASONS);
    await w.until(() => w.started().length === 2);
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item('task_cccc3333')]), ORDER_REASONS); // waits behind task A
    const before = w.wake.state('hk').agents;
    const dev2 = before['agent-dev2'].run.pid, dev = before['agent-dev'].run.pid;
    process.kill(dev); // dev's turn ends; dev2's goes on
    await w.until(() => { const r = w.wake.state('hk').agents['agent-dev'].run; return r && r.pid !== dev; });
    await w.wake.tick(w.ctx); await w.wake.finishAll();
    await w.wake.tick(w.ctx); await w.wake.finishAll();
    const after = w.wake.state('hk').agents;
    assert.equal(after['agent-dev2'].run.pid, dev2, 'the other agent\'s run is still recorded');
    assert.ok(after['agent-dev'].run && after['agent-dev'].run.pid !== dev, 'the waiting task started in the finished run\'s place');
    assert.equal(after['agent-dev'].queue.length, 0, 'what waited was started, not put back');
    assert.ok(after['agent-dev'].sessions[TASK_A], 'the finished run\'s session is kept');
    await w.until(() => w.started().length >= 3); await new Promise((r) => setTimeout(r, 400));
    const count = w.started().length;
    await w.wake.stop(w.ctx, 'agent-dev'); await w.wake.stop(w.ctx, 'agent-dev2');
    assert.equal(count, 3, 'exactly one new turn, not two at once');
  });

  test('when the OS refuses termination, the connector keeps the run and its process record', async () => {
    let refuse = true;
    const w = world({ mode: 'hang', hub: { kill(pid) { if (refuse) return false; process.kill(pid); return true; } } });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    const run = w.wake.state('hk').agents['agent-dev'].run;
    try {
      await assert.rejects(w.wake.stop(w.ctx, 'agent-dev', run.id), /could not stop/);
      assert.equal(w.wake.state('hk').agents['agent-dev'].run.id, run.id);
      assert.ok(JSON.parse(readFileSync(processesPath(w.home), 'utf8')).processes.some(p => p.pid === run.pid));
      assert.ok(!w.sent('/wake/report').some(c => c.body.state === 'stopped'));
    } finally { refuse = false; await w.wake.stop(w.ctx, 'agent-dev', run.id); }
  });
  test('a stop ends the run, is reported as stopped, and keeps the task\'s session', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const pid = w.wake.state('hk').agents['agent-dev'].run.pid;
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'stopped'));
    assert.ok(!JSON.parse(readFileSync(processesPath(w.home), 'utf8')).processes.some(p => p.pid === pid), 'Disconnect cannot act on this finished PID later');
    assert.equal(w.wake.state('hk').agents['agent-dev'].run, null);
    await w.until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), false, 'nothing left to stop');
    assert.ok(w.wake.state('hk').agents['agent-dev'].sessions[TASK_A], 'the session stays for the next item');
  });
});

describe('a stopped Codex turn', () => {
  // Stands in for codex: it names its thread as it starts (unless told to stay silent), then notes the command line it was given
  // after the connector's, and ends or hangs.
  const FAKE_CODEX = join(fakeDir, 'fake-codex.mjs');
  writeFileSync(FAKE_CODEX, `
import { appendFileSync } from 'node:fs';
const [, , log, mode, ...args] = process.argv;
if (mode !== 'silent') process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_1' }) + '\\n');
appendFileSync(log, JSON.stringify(args) + '\\n');
if (mode === 'quick') process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
else if (mode === 'startup-crash') process.exitCode = 1;
else if (mode === 'mid-turn-crash') {
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
  process.exitCode = 1;
}
else setInterval(() => {}, 1000);
`);
  /** A world whose agent is a Codex one, with Codex's own command lines; \`lines()\` are those of the turns so far, without the prompt. */
  function codexWorld(mode, inbox = false) {
    const log = join(mk(), 'codex.log');
    const w = world({ mode, provider: 'codex', hub: { args: (_p, o) => [FAKE_CODEX, log, w.state.mode, ...clientFor('codex').wakeArgs(o)] } });
    const lines = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).slice(0, -1));
    const send = (n) => w.wake.onDeliver(w.ctx, w.order(n, 'agent-dev', inbox ? [{ notice: 'request' }] : [item(TASK_A)]), ORDER_REASONS);
    const kept = () => {
      const state = w.wake.state('hk').agents['agent-dev'];
      return inbox ? state.inbox : state.sessions[TASK_A];
    };
    return { ...w, lines, send, kept };
  }
  const next = async (w, n) => { w.state.mode = 'quick'; await w.send(n); await w.idle(); return w.lines().at(-1); };

  test('stopped before Codex named its session: nothing is kept, and the next turn starts fresh', async () => {
    const w = codexWorld('silent');
    await w.send(1);
    await w.until(() => w.lines().length === 1);
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    assert.equal(w.kept(), undefined);
    assert.deepEqual(await next(w, 2), ['exec', '--json']);
    assert.equal(w.kept().id, 'thr_1');
  });

  test('stopped after Codex named its session: the next turn resumes that one', async () => {
    const w = codexWorld('hang');
    await w.send(1);
    await w.until(() => w.lines().length === 1);
    await w.wake.stop(w.ctx, 'agent-dev');
    assert.equal(w.kept().id, 'thr_1');
    assert.deepEqual(await next(w, 2), ['exec', 'resume', 'thr_1', '--json']);
  });

  test('stopped after Codex named an inbox thread: the next inbox turn resumes that one', async () => {
    const w = codexWorld('hang', true);
    await w.send(1);
    await w.until(() => w.lines().length === 1);
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    assert.equal(w.kept()?.id, 'thr_1');
    assert.deepEqual(await next(w, 2), ['exec', 'resume', 'thr_1', '--json']);
  });

  test('a record with no id, as an older connector kept it, is not resumed', async () => {
    const w = codexWorld('quick');
    await w.send(1); await w.idle();
    const dir = join(w.home, 'wake'), file = join(dir, readdirSync(dir).find((f) => /^[0-9a-f]{24}\.json$/.test(f)));
    const d = JSON.parse(readFileSync(file, 'utf8'));
    d.agents['agent-dev'].sessions[TASK_A] = { id: null, at: w.state.t, provider: 'codex' };
    writeFileSync(file, JSON.stringify(d));
    assert.deepEqual(await next(w, 2), ['exec', '--json']);
  });

  for (const inbox of [false, true]) {
    test(`a Codex startup crash before the first turn leaves no ${inbox ? 'inbox' : 'task'} session to resume`, async () => {
      const w = codexWorld('startup-crash', inbox);
      await w.send(1);
      await w.idle();
      assert.equal(w.kept(), undefined);
      assert.deepEqual(await next(w, 2), ['exec', '--json']);
    });
  }

  test('a Codex task that exits after starting its turn can still resume', async () => {
    const w = codexWorld('mid-turn-crash');
    await w.send(1);
    await w.idle();
    assert.equal(w.kept().id, 'thr_1');
    assert.deepEqual(await next(w, 2), ['exec', 'resume', 'thr_1', '--json']);
  });
});

describe('when a turn ends', () => {
  test('completion is the hub\'s word: a task still waiting on the agent is continued once, then left to the hub\'s deadline', async () => {
    const w = world();
    w.state.held = [{ task: TASK_A, phase: 'queued' }];
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length >= 2);
    await w.idle();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.started().length, 2, 'one continuation, not a loop');
    assert.equal(w.started()[1].argv[3], 'resume');
  });

  test('a task that ended closes its session: it is never resumed', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    assert.ok(w.wake.state('hk').agents['agent-dev'].sessions[TASK_A]);
    w.state.open = false;
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS); await w.idle();
    assert.equal(w.wake.state('hk').agents['agent-dev'].sessions[TASK_A], undefined, 'closed when the hub says the task is over');
  });

  test('work access checks the registered folder and wake switch without spawning', async () => {
    const w = world();
    const { createHash } = await import('node:crypto');
    const { canonicalFolder, pathKey } = await import('./connector/paths.mjs');
    const digest = createHash('sha256').update(pathKey(canonicalFolder(w.folder))).digest('hex');
    const check = (folder_digest) => w.wake.checkWorkAccess(w.ctx, { agent_id: 'agent-dev', folder_digest });
    // The agent's own folder: one small write proves it, and nothing is left behind.
    assert.equal(await check(digest), 'files_allowed');
    assert.deepEqual(readdirSync(w.folder).filter((n) => n.startsWith('.conclave-check-')), []);
    assert.equal(await check('0'.repeat(64)), 'folder_mismatch');
    // A work folder is known only once the PC user approved it, and Files and commands says so.
    const { addWorkFolder, setCommands, folderDigest } = await import('./connector/workaccess.mjs');
    const project = mkdtempSync(join(tmpdir(), 'cn-project-'));
    assert.equal(await check(folderDigest(canonicalFolder(project))), 'folder_mismatch');
    const bind = { hub_id: w.ctx.section.hub_id, agent: 'dev' };
    assert.equal(addWorkFolder(w.home, bind, project).ok, true);
    assert.equal(await check(folderDigest(canonicalFolder(project))), 'files_allowed');
    setCommands(w.home, bind, true);
    assert.equal(await check(folderDigest(canonicalFolder(project))), 'files_and_commands_allowed');
    rmSync(project, { recursive: true, force: true });
    setWake(w.home, 'dev', false);
    assert.equal(await check(digest), 'wake_disabled');
    assert.equal(w.started().length, 0);
  });

  test('a team command approval applies only to its authenticated task wake', async () => {
    const launches = [];
    const w = world({ provider: 'claude', hub: { args: (_provider, access) => {
      launches.push(access.commands);
      return ['-e', 'console.log(JSON.stringify({type:"result",is_error:false}))'];
    } } });
    const team = { id: 'team_fixture', name: 'Fixture team' };
    const binding = bindFolder(w.home, w.folder, { hubId: w.ctx.section.hub_id, caSha256: SHA, agent: 'dev', provider: 'claude', team });
    setStandingTeamCommands(w.home, binding, true);
    for (const [n, team_id] of [[1, team.id], [2, 'team_other'], [3, undefined]]) {
      w.state.validation = { status: 200, json: { state: 'ready', turn: 'turn_fixture', team_id } };
      await w.wake.onDeliver(w.ctx, w.order(n, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      await w.idle();
    }
    assert.deepEqual(launches, [true, false, false]);
  });

  test('a standard-level run that met an approval ends, says so, and is not started again', async () => {
    const w = world({ mode: 'denial' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    const denied = w.sent('/wake/report').find((c) => c.body.state === 'needs_approval');
    assert.equal(denied.body.task, TASK_A);
    assert.ok(denied.body.session_id);
    assert.deepEqual(denied.body.denial, { tool: 'Write', path: 'work/todo.js' });
    assert.doesNotMatch(JSON.stringify(denied.body), /excluded/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(w.started().length, 1);
  });

  function permissionWorld(tool, file) {
    const launches = [];
    const w = world({ provider: 'claude', hub: { args: (_provider, access) => {
      launches.push(access);
      const search = tool === 'Glob' || tool === 'Grep';
      const denial = { tool_name: tool, tool_input: { command: 'excluded-command', pattern: 'excluded-pattern',
        ...(file ? { [search ? 'path' : 'file_path']: file(w) } : {}) } };
      return ['-e', `console.log(JSON.stringify(${JSON.stringify({ type: 'result', is_error: false, session_id: 'sid-permission',
        permission_denials: w.state.mode === 'permission-allowed' ? [] : [denial] })}))`];
    } } });
    const team = { id: 'team_fixture', name: 'Fixture team' };
    const binding = bindFolder(w.home, w.folder, { hubId: w.ctx.section.hub_id, caSha256: SHA, agent: 'dev', provider: 'claude', team });
    w.state.validation = { status: 200, json: { state: 'ready', turn: 'turn-permission', route_epoch: 2, team_id: team.id } };
    return { ...w, launches, binding };
  }

  test('a command grant retries the same task session once after a connector restart and route validation', async () => {
    const w = permissionWorld('Bash');
    await w.wake.onDeliver(w.ctx, w.order('permission', 'agent-dev', [item(TASK_A, 'review_requested')]), ORDER_REASONS);
    await w.idle();
    const logged = w.sent('/wake/report').find(c => c.body.state === 'needs_approval').body;
    assert.deepEqual(logged.denial, { tool: 'Bash' });
    assert.equal(logged.task, TASK_A);
    assert.equal(logged.route_epoch, 2);
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 1);
    setStandingTeamCommands(w.home, w.binding, true);
    const restarted = w.restart();
    await restarted.tick(w.ctx);
    await w.until(() => !restarted.state('hk').agents['agent-dev']?.run);
    await restarted.finishAll();
    const recheck = w.sent('/wake/validate').at(-1).body;
    assert.deepEqual(recheck, { agent_id: 'agent-dev', task: TASK_A, turn: 'turn-permission', route_epoch: 2 });
    assert.deepEqual(w.launches.map(a => [a.resume, a.commands]), [[false, false], [true, true]]);
    assert.equal(w.launches[1].session, 'sid-permission');
    await restarted.tick(w.ctx);
    assert.equal(w.launches.length, 2);
  });

  test('CAD Flex resumes the denied session and writes main.tex after its coordinator approves the requested folder', async () => {
    const paper = join(mk(), 'paper', 'latex');
    mkdirSync(paper, { recursive: true });
    const target = join(paper, 'main.tex'), provider = join(fakeDir, 'cad-flex.mjs'), launches = [];
    // The local provider fixture consumes the real Claude flags and emits the same denial/result events.
    writeFileSync(provider, [
      "import { writeFileSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      "const [target, ...args] = process.argv.slice(2);",
      "const dirs = args.slice(args.indexOf('--add-dir') + 1);",
      "const allowed = dirs.slice(0, dirs.findIndex(a => a.startsWith('--'))).includes(dirname(target));",
      "if (allowed) writeFileSync(target, '% CAD Flex manuscript\\n', { flag: 'wx' });",
      "const session = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];",
      "console.log(JSON.stringify({ type: 'result', is_error: false, session_id: session,",
      "  permission_denials: allowed ? [] : [{ tool_name: 'Write', tool_input: { file_path: target } }] }));",
    ].join('\n'));
    const w = world({ provider: 'claude', hub: { args: (kind, access) => {
      const flags = clientFor(kind).wakeArgs(access);
      launches.push(flags);
      return [provider, target, ...flags];
    } } });
    const agent_id = 'agent-dev', team_id = 'team_lab';
    bindFolder(w.home, w.folder, {
      hubId: w.ctx.section.hub_id, caSha256: SHA, agent: 'dev', agentId: agent_id, provider: 'claude', team: { id: team_id, name: 'LAB' },
    });
    w.state.validation = { status: 200, json: { state: 'ready', turn: 'cad-flex-turn', route_epoch: 2, team_id } };
    const grant = async (payload) => {
      const checked = validateOrder({ id: 'pca_cad', kind: 'check', payload: {
        operation: 'work_grant', agent_id, team_id, expires_at: w.state.t + 60000, ...payload,
      } });
      assert.equal(checked.ok, true);
      return w.wake.grantWorkFolder(w.ctx, checked.order.payload);
    };
    await w.wake.onDeliver(w.ctx, w.order('cad', agent_id, [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    const denied = w.sent('/wake/report').find(c => c.body.state === 'needs_approval');
    assert.equal(denied?.body.task, TASK_A);
    assert.deepEqual(denied.body.denial, { tool: 'Write', path: target });
    assert.equal(existsSync(target), false);
    const request = { mode: 'requested_path', folder: target, coordinator: true };
    assert.equal(await grant(request), 'operator_required');
    assert.equal(await grant({ mode: 'on_demand', approver: 'coordinator' }), 'granted');
    assert.equal(await grant(request), 'granted');
    const restarted = w.restart();
    await restarted.tick(w.ctx);
    await w.until(() => !restarted.state('hk').agents[agent_id]?.run);
    await restarted.finishAll();
    assert.equal(readFileSync(target, 'utf8'), '% CAD Flex manuscript\n');
    assert.equal(launches.length, 2);
    assert.ok(launches[0].includes('--session-id') && launches[1].includes('--resume'));
    assert.equal(launches[1][launches[1].indexOf('--resume') + 1], denied.body.session_id);
    assert.equal(launches[0][launches[0].indexOf('--session-id') + 1], denied.body.session_id);
    assert.ok(launches[1].includes(canonicalFolder(paper)));
    assert.ok(launches[1].includes('acceptEdits'));
    assert.ok(launches[1].includes('Bash') && launches[1].indexOf('Bash') < launches[1].indexOf('--allowedTools'));
  });

  test('a folder denial waits for the matching approved folder and does not stop another task', async () => {
    const external = mk();
    const project = join(external, 'project-with-a-long-local-directory-identifier');
    const w = permissionWorld('Write', () => join(project, 'new', 'report.md'));
    mkdirSync(project);
    const unrelated = join(external, 'project-other');
    mkdirSync(unrelated);
    await w.wake.onDeliver(w.ctx, w.order('permission', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    assert.match(w.sent('/wake/report').find(c => c.body.state === 'needs_approval').body.denial.path, /\[redacted\]/);
    addWorkFolder(w.home, w.binding, unrelated);
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 1);
    w.state.mode = 'permission-allowed';
    await w.wake.onDeliver(w.ctx, w.order('unrelated', 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    await w.idle();
    assert.equal(w.launches.length, 2);
    addWorkFolder(w.home, w.binding, project);
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.equal(w.launches.length, 3);
    assert.equal(w.launches[2].resume, true);
    assert.ok(w.launches[2].dirs.includes(canonicalFolder(project)));
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 3);
  });

  test('a local grant does not wake work the hub can no longer verify on this PC', async () => {
    const w = permissionWorld('Bash');
    await w.wake.onDeliver(w.ctx, w.order('permission', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    setStandingTeamCommands(w.home, w.binding, true);
    w.state.validation = { status: 200, json: { state: 'stale' } };
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 1);
    const rechecks = w.sent('/wake/validate').length;
    await w.wake.tick(w.ctx);
    assert.equal(w.sent('/wake/validate').length, rechecks);
  });

  test('a denied folder search reports its location and retries only after that folder is approved', async () => {
    const external = mk();
    const project = join(external, 'search-folder');
    const other = join(external, 'other');
    mkdirSync(project);
    mkdirSync(other);
    const w = permissionWorld('Glob', () => project);
    await w.wake.onDeliver(w.ctx, w.order('glob', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    const receipt = w.sent('/wake/report').find(c => c.body.state === 'needs_approval').body;
    assert.equal(receipt.denial.tool, 'Glob');
    assert.ok(receipt.denial.path);
    assert.doesNotMatch(JSON.stringify(receipt), /excluded-pattern|excluded-command/);
    w.state.mode = 'permission-allowed';
    addWorkFolder(w.home, w.binding, other);
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 1);
    addWorkFolder(w.home, w.binding, project);
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.equal(w.launches.length, 2);
    assert.equal(w.launches[1].resume, true);
    assert.equal(w.launches[1].commands, false);
    assert.ok(w.launches[1].prompt.includes(JSON.stringify([canonicalFolder(other), canonicalFolder(project)])));
    assert.match(w.launches[1].prompt, /Start in the relevant work folder/);
  });

  test('revocation while the hub admits a retry prevents the wake', async () => {
    const w = permissionWorld('Bash');
    await w.wake.onDeliver(w.ctx, w.order('permission', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    setStandingTeamCommands(w.home, w.binding, true);
    w.ctx.wakeBudget = true;
    w.state.onAdmit = () => setStandingTeamCommands(w.home, w.binding, false);
    await w.wake.tick(w.ctx);
    assert.equal(w.sent('/wake/admit').length, 1);
    assert.equal(w.launches.length, 1);
    await w.wake.tick(w.ctx);
    assert.equal(w.sent('/wake/admit').length, 1);
  });

  test('a folder grant does not retry an edit to protected settings in that folder', async () => {
    const project = mk();
    const w = permissionWorld('Edit', () => join(project, '.claude', 'settings.json'));
    await w.wake.onDeliver(w.ctx, w.order('permission', 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.idle();
    addWorkFolder(w.home, w.binding, project);
    await w.wake.tick(w.ctx);
    assert.equal(w.launches.length, 1);
  });

  test('a reset waits for the turn to end, then the next item starts a fresh session', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    recordReset(w.home, 'hk', 'agent-dev', 'pca_reset1');
    w.state.mode = 'quick';
    await w.wake.stop(w.ctx, 'agent-dev'); // the turn ends (stopped keeps the session) ...
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS); await w.idle();
    // ... the reset is applied when the next turn finishes: its session is dropped, so the one after starts fresh
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(TASK_A, 'changes_requested')]), ORDER_REASONS); await w.idle();
    assert.ok(w.sent('/orders/pca_reset1/result').some((c) => c.body.state === 'done'), 'the reset order is reported done');
    assert.equal(w.started().at(-1).argv[3], 'fresh');
  });
});

describe('an agent whose key the hub refuses', () => {
  test('is reported as a refused key, not as a missing folder', async () => {
    const w = world({ hub: { request: async (_h, _m, path) => (path === '/connector/v1/turn-tokens' ? { status: 401, json: { error: 'key_inactive' } } : { status: 200, json: {} }) } });
    const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.deepEqual([r.state, r.code], ['failed', 'agent_unknown']);
    assert.equal(r.reason, ORDER_REASONS.agent_key_refused);
    assert.match(r.reason, /no longer accepts the key/);
  });
});

describe('what keeps a turn from starting', () => {
  test('a chat in use, a wake that is off, and an agent with no folder each say why, and keep the item for the prompt hook', async () => {
    const w = world();
    setWake(w.home, 'dev', false);
    const off = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.deepEqual([off.state, off.code], ['failed', 'wake_held']);
    assert.ok(waiting(w.home, 'hk')['agent-dev'], 'kept for the prompt hook');
    setWake(w.home, 'dev', true);
    const none = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-nobody', [item(TASK_A)]), ORDER_REASONS);
    assert.deepEqual([none.state, none.code], ['failed', 'agent_unknown']);
    assert.ok(waiting(w.home, 'hk')['agent-nobody'], 'kept for the prompt hook');
    assert.equal(w.started().length === 0 || !existsSync(join(w.home, 'args.log')), true, 'no turn started');
  });

  test('a chat a person has open is never taken over', async () => {
    const w = world();
    const { markRunning } = await import('./connector/run.mjs');
    const un = markRunning(w.home, 'hk', 'dev', 'agent-dev');
    try {
      const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      assert.deepEqual([r.state, r.code], ['failed', 'chat_in_use']);
      assert.ok(waiting(w.home, 'hk')['agent-dev']);
      assert.equal(existsSync(join(w.home, 'args.log')), false);
    } finally { un(); }
  });

  for (const quick of [false, true]) test(`a chat that connects during ${quick ? 'quick-answer' : 'regular'} budget admission keeps its turn`, async () => {
    const { markRunning } = await import('./connector/run.mjs');
    let quickRuns = 0, unmark;
    const w = world({ hub: { answerOnly: async () => { quickRuns++; return 'answer'; } } });
    w.ctx.wakeBudget = true;
    w.state.budget = w.state.answerBudget = { state: 'admitted', input_cap: 10, deadline: null };
    if (quick) w.state.answerPlan = { id: 'req_example', attempt: 0, text: 'Which total is greater?' };
    w.state.onAdmit = () => { unmark = markRunning(w.home, 'hk', 'dev', 'agent-dev'); };
    const order = w.order('chat-on-admission', 'agent-dev', [quick ? item(null, 'request') : item(TASK_A)]);
    try {
      await w.wake.onDeliver(w.ctx, order, ORDER_REASONS);
      await w.wake.tick(w.ctx);
      assert.equal(quickRuns, 0);
      assert.equal(w.started().length, 0);
      assert.equal(w.wake.state('hk').agents['agent-dev'].run, null);
      assert.ok(w.sent('/wake/settle').some(c => c.body.cancelled === true));
      assert.equal(w.sent('/orders/pca_chat-on-admission/result').at(-1)?.body.result.code, 'chat_in_use');
    } finally { unmark?.(); }
  });
  test('a chat that connects during the model lookup keeps its turn', async () => {
    const { markRunning } = await import('./connector/run.mjs');
    let unmark;
    const w = world({ hub: { request: async (_hub, _method, path) => {
      if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_fixture', agent_id: 'agent-dev' } };
      if (path === '/connector/v1/agent-model') unmark = markRunning(w.home, 'hk', 'dev', 'agent-dev');
      return { status: 200, json: {} };
    } } });
    try {
      const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      assert.equal(r.state, 'open');
      assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 1);
      assert.deepEqual(w.started(), []);
    } finally { unmark?.(); }
  });

  test('an item that waited behind a turn is held when a person opened the chat meanwhile: no run, the order fails as chat_in_use, the item is kept', async () => {
    const w = world({ mode: 'hang' });
    const { markRunning } = await import('./connector/run.mjs');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    assert.equal((await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS)).state, 'open', 'queued behind task A');
    const un = markRunning(w.home, 'hk', 'dev', 'agent-dev'); // a person opens the chat while it waits
    try {
      w.state.mode = 'quick';
      assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
      await w.wake.tick(w.ctx); await w.wake.finishAll();
      assert.equal(w.started().length, 1, 'no second run was started');
      assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 0, 'the queue is emptied, not retried');
      const res = w.sent('/orders/pca_2/result').find((c) => c.body.state === 'failed');
      assert.equal(res?.body.result.code, 'chat_in_use', 'the order says why');
      assert.ok(waiting(w.home, 'hk')['agent-dev'], 'kept for the prompt hook');
    } finally { un(); }
  });

  test('the wake\'s own run is not a chat in use once it ended: its marker (the broker writes it under the run\'s pid) is gone, so the waiting item starts', async () => {
    const w = world({ mode: 'hang' });
    const { markRunning } = await import('./connector/run.mjs');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    assert.equal((await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS)).state, 'open');
    const pid = w.wake.state('hk').agents['agent-dev'].run.pid;
    markRunning(w.home, 'hk', 'dev', 'agent-dev', pid); // as the broker does when the run asks for its turn token; never unmarked here
    w.state.mode = 'quick';
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    await w.wake.tick(w.ctx); await w.wake.finishAll();
    await w.until(() => w.started().length === 2);
    assert.equal(w.sent('/orders/pca_2/result').some((c) => c.body.state === 'failed'), false, 'not held as chat_in_use');
  });

  test('with no setting at all, an agent wakes however it was added, and is held once its user turns it off', async () => {
    const w = world();
    rmSync(join(w.home, 'wake.json'), { force: true });
    bindFolder(w.home, w.folder, { hubId: 'hub-w', caSha256: SHA, agent: 'dev', agentId: 'agent-dev', pickup: true });
    const hand = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev2', [item(TASK_A)]), ORDER_REASONS);
    assert.equal(hand.state, 'reported', 'registered by hand: wakes with no setting'); await w.idle('agent-dev2'); // its own run, not agent-dev's (none yet)
    const woke = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    assert.equal(woke.state, 'reported'); await w.idle();
    assert.equal(w.started().length, 2);
    setWake(w.home, 'dev', false);
    assert.equal((await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [item(TASK_B)]), ORDER_REASONS)).code, 'wake_held', 'turned off by its user');
  });

  test('agent messages wake by default (addressed ones, one per agent per 10 minutes), and not when turned off', async () => {
    const w = world();
    const msg = (n) => w.order(n, 'agent-dev', [item(null, 'message')], { agent_msg: true });
    setAgentMessages(w.home, false);
    assert.equal((await w.wake.onDeliver(w.ctx, msg(1), ORDER_REASONS)).code, 'wake_held', 'turned off');
    setAgentMessages(w.home, true);
    assert.equal((await w.wake.onDeliver(w.ctx, msg(2), ORDER_REASONS)).state, 'reported'); await w.idle();
    assert.equal((await w.wake.onDeliver(w.ctx, msg(3), ORDER_REASONS)).code, 'wake_held', 'inside the 10 minute cap');
    w.state.t += WAKE_CAP_MS + 1000;
    assert.equal((await w.wake.onDeliver(w.ctx, msg(4), ORDER_REASONS)).state, 'reported'); await w.idle();
  });
});

describe('no wake is lost', () => {
  test('an item refused because a chat was in use is offered again once the chat is gone, and starts a turn', async () => {
    const w = world();
    const { markRunning } = await import('./connector/run.mjs');
    const un = markRunning(w.home, 'hk', 'dev', 'agent-dev');
    const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.deepEqual([r.state, r.code], ['failed', 'chat_in_use'], 'the order still says why, so the hub shows it');
    await w.wake.tick(w.ctx);
    assert.equal(w.started().length, 0, 'while the chat is open nothing starts');
    assert.equal(w.wake.state('hk').agents['agent-dev'].retry.length, 1, 'the item is kept');
    un();
    await w.wake.tick(w.ctx); await w.idle();
    assert.equal(w.started().length, 1, 'the chat is free: the item gets its turn');
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'running' && c.body.task === TASK_A), 'the hub hears the run, which ends its "chat in use"');
    assert.equal(w.wake.state('hk').agents['agent-dev'].retry, undefined, 'and is not offered a second time');
  });

  test('an item refused as chat_in_use is dropped from the retry after 30 minutes (the hub still shows why)', async () => {
    const w = world();
    const { markRunning } = await import('./connector/run.mjs');
    const un = markRunning(w.home, 'hk', 'dev', 'agent-dev');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    un();
    w.state.t += RETRY_MAX_MS + 1000;
    await w.wake.tick(w.ctx);
    assert.equal(w.started().length, 0, 'too old to start a turn now');
    assert.equal(w.wake.state('hk').agents['agent-dev'].retry, undefined);
  });

  test('an item that waited behind a turn and met a chat is kept for retry too', async () => {
    const w = world({ mode: 'hang' });
    const { markRunning } = await import('./connector/run.mjs');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    const un = markRunning(w.home, 'hk', 'dev', 'agent-dev');
    w.state.mode = 'quick';
    await w.wake.stop(w.ctx, 'agent-dev'); await w.wake.tick(w.ctx); await w.wake.finishAll();
    assert.equal(w.wake.state('hk').agents['agent-dev'].retry.length, 1);
    un(); await w.wake.tick(w.ctx); await w.idle();
    assert.equal(w.started().length, 2, 'task B starts once the chat is gone');
  });

  test('two messages 5 seconds apart both arrive: the one that came as the turn ended gets a turn of its own', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    w.state.t += 5000;
    const second = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(null, 'decision')]), ORDER_REASONS);
    assert.equal(second.state, 'done', 'the running turn is told to take it inline');
    assert.equal(w.wake.state('hk').agents['agent-dev'].run.late.length, 1, 'and it is remembered');
    w.state.pending = 1; // the hub still holds work the agent did not confirm when the turn ended
    w.state.mode = 'quick';
    process.kill(w.wake.state('hk').agents['agent-dev'].run.pid); // the turn ends by itself
    await new Promise((r) => setTimeout(r, 400));
    await w.wake.tick(w.ctx);
    await w.until(() => w.started().length === 2); await w.idle();
    assert.equal(w.started().length, 2, 'one more turn carries it');
  });

  test('a message the running turn did read starts no second turn', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(null, 'message')]), ORDER_REASONS);
    w.state.pending = 0; // confirmed
    w.state.mode = 'quick';
    process.kill(w.wake.state('hk').agents['agent-dev'].run.pid);
    await new Promise((r) => setTimeout(r, 400));
    await w.wake.tick(w.ctx); await w.wake.finishAll();
    assert.equal(w.started().length, 1);
  });
});

describe('a wake for knowledge jobs', () => {
  const JOBS = { notice: 'knowledge_jobs' };

  test('says to work the jobs until idle, in a fresh session each time, and leaves the inbox session alone', async () => {
    const w = world();
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(null, 'message')]), ORDER_REASONS); await w.idle();
    const inbox = w.wake.state('hk').agents['agent-dev'].inbox.id;
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [JOBS]), ORDER_REASONS); await w.idle();
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [JOBS]), ORDER_REASONS); await w.idle();
    const s = w.started();
    assert.deepEqual(s.map((x) => x.argv[3]), ['fresh', 'fresh', 'fresh']);
    assert.equal(new Set(s.map((x) => x.argv[1])).size, 3, 'three sessions');
    assert.match(s[1].argv[4], /knowledge jobs wait for you\. Call team_info for your playbook, then call work_next .* until it says idle/);
    assert.doesNotMatch(s[1].argv[4], /task_list|session_ack/);
    assert.equal(w.wake.state('hk').agents['agent-dev'].inbox.id, inbox);
  });

  test('beside another item it reads both, in the inbox session', async () => {
    const prompt = promptFor([{ notice: 'message' }, JOBS], null);
    assert.match(prompt, /knowledge jobs wait for you/);
    assert.match(prompt, /message_read and work_next \(until it says idle\)/);
  });

  test('a usage limit takes the same wake up again after the reset', async () => {
    const resets = Math.floor((1_800_000_000_000 + 3600_000) / 1000);
    const w = world({ mode: 'limit', hub: { env: { WAKE_RESETS: String(resets) } } });
    setProfileOf(() => 'work');
    try {
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [JOBS]), ORDER_REASONS); await w.idle();
      const paused = w.sent('/wake/report').find((c) => c.body.state === 'paused_usage');
      w.state.mode = 'quick'; w.state.t = paused.body.resumes_at + 1000;
      await w.wake.tick(w.ctx); await w.idle();
      const s = w.started();
      assert.equal(s.length, 2);
      assert.equal(s[1].argv[4], promptFor([JOBS], null));
    } finally { setProfileOf(null); }
  });
});

describe('a plan usage limit', () => {
  test('pauses every run on that profile until the reset, then resumes the same session, never with paid usage', async () => {
    const resets = Math.floor((1_800_000_000_000 + 3600_000) / 1000);
    const w = world({ mode: 'limit', hub: { env: { WAKE_RESETS: String(resets) } } }); // a run's environment is an allowlist: the fake gets this one from the test
    setProfileOf(() => 'work');
    try {
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
      const paused = w.sent('/wake/report').find((c) => c.body.state === 'paused_usage');
      assert.ok(paused && paused.body.resumes_at >= resets * 1000 && paused.body.resumes_at <= resets * 1000 + 4 * 60_000, 'resumes at the reset, spread over a few minutes');
      // another agent on the same profile waits too
      const o = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev2', [item(TASK_B)]), ORDER_REASONS);
      assert.equal(o.state, 'open');
      assert.equal(w.started().length, 1);
      // before the reset nothing starts; after it the same session resumes
      await w.wake.tick(w.ctx);
      assert.equal(w.started().length, 1);
      w.state.mode = 'quick'; w.state.t = paused.body.resumes_at + 1000;
      await w.wake.tick(w.ctx); await w.idle(); await w.idle('agent-dev2');
      const again = w.started().filter((s) => s.argv[3] === 'resume');
      assert.equal(again.length, 1);
      assert.equal(again[0].argv[1], w.started()[0].argv[1], 'the same session');
      assert.ok(w.started().every((s) => !s.argv.some((a) => /extra|overage|paid/i.test(a))), 'paid extra usage is never turned on');
    } finally { setProfileOf(null); }
  });

  test('the limit is read from the run\'s structured events, never from its words', () => {
    const f = join(mk(), 'o.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'result', is_error: true, result: 'Claude usage limit reached, resets at 3pm' }) + '\n');
    assert.equal(readRun(f).limit, null, 'words alone are not a limit');
    writeFileSync(f, JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1900000000 } }) + '\n');
    assert.equal(readRun(f, 1899999000_000).limit, 1900000000_000);
    writeFileSync(f, JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1900000000 } }) + '\n');
    assert.equal(readRun(f).limit, null);
  });
});

describe('a Codex usage limit', () => {
  const T0 = 1_800_000_000_000;
  test('a Claude limit leaves a Codex seat with the same profile name runnable', async () => {
    const w = world({ mode: 'limit', otherProvider: 'codex', hub: { env: { WAKE_RESETS: String(T0 / 1000 + 3600) } } });
    setProfileOf(() => 'both named work');
    try {
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
      await w.idle();
      assert.equal(w.sent('/wake/report').some((call) => call.body.state === 'paused_usage' && call.body.agent_id === 'agent-dev'), true);
      w.state.mode = 'quick';
      await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev2', [item(TASK_B)]), ORDER_REASONS);
      await w.idle('agent-dev2');
      assert.equal(w.started().length, 2);
      assert.equal(w.sent('/wake/report').some((call) => call.body.state === 'paused_usage' && call.body.agent_id === 'agent-dev2'), false);
    } finally { setProfileOf(null); }
  });
  test('is read from the run error events: its own reset time, else the try-again delay, else an hour; never from agent text', () => {
    const f = join(mk(), 'o.jsonl'), at = (o) => { writeFileSync(f, JSON.stringify(o) + '\n'); return readRun(f, T0).limit; };
    assert.equal(at({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 2 hours 5 minutes." } }), T0 + (2 * 3600 + 5 * 60) * 1000);
    assert.equal(at({ type: 'error', message: 'You have hit your usage limit', resets_in_seconds: 90 }), T0 + 90_000);
    assert.equal(at({ type: 'error', message: 'usage limit reached', resets_at: (T0 + 7200_000) / 1000 }), T0 + 7200_000);
    assert.equal(at({ type: 'turn.failed', error: { message: 'You hit your usage limit.' } }), T0 + 3600_000, 'no reset given: one hour');
    assert.equal(at({ type: 'turn.failed', error: { message: 'network down' } }), null, 'another failure is not a limit');
    assert.equal(at({ type: 'item.completed', item: { type: 'agent_message', text: 'I hit my usage limit, try again in 5 hours' } }), null, 'agent text is not a limit');
    assert.equal(codexLimitAt({ type: 'result' }, T0), null);
    // A reset in the wrong unit or absurdly far away is cut to 8 days, for Codex and for Claude alike.
    assert.equal(at({ type: 'error', message: 'usage limit', resets_at: T0 }), T0 + 8 * 86400_000, 'milliseconds read as seconds');
    assert.equal(at({ type: 'turn.failed', error: { message: 'usage limit, try again in 400 days' } }), T0 + 8 * 86400_000);
    writeFileSync(f, JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 9e12 } }) + '\n');
    assert.equal(readRun(f, T0).limit, T0 + 8 * 86400_000);
  });
  test('pauses the profile like the Claude limit: held wakes wait for the reset, then the same session resumes', async () => {
    const w = world({ mode: 'codexlimit', hub: { env: { WAKE_MSG: "You've hit your usage limit. Try again in 2 hours." } } });
    setProfileOf(() => 'codex-work');
    try {
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
      const paused = w.sent('/wake/report').find((c) => c.body.state === 'paused_usage');
      assert.ok(paused && paused.body.resumes_at >= w.state.t + 7200_000 && paused.body.resumes_at <= w.state.t + 7200_000 + 4 * 60_000, 'resumes at the reset, spread over a few minutes');
      const o = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev2', [item(TASK_B)]), ORDER_REASONS);
      assert.equal(o.state, 'open', 'another agent on the profile waits, its order stays open');
      assert.equal(w.started().length, 1);
      w.state.mode = 'quick'; w.state.t = paused.body.resumes_at + 1000;
      await w.wake.tick(w.ctx); await w.idle(); await w.idle('agent-dev2');
      assert.equal(w.started().filter((s) => s.argv[3] === 'resume').length, 1, 'the same session resumes');
    } finally { setProfileOf(null); }
  });
});

describe('a connector restart', () => {
  test('takes up a live run again only when its process id and start time both match', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const run = w.wake.state('hk').agents['agent-dev'].run;
    // a new worker (same home): the process is alive and its start time is the recorded one -> adopted, still running
    const broker = { launcherRuns: new Set(), launchAccess: new Map() };
    const same = createWake({ home: w.home, broker, log: () => {}, deps: { request: async () => ({ status: 200, json: {} }), startTime: () => run.started } });
    await same.adopt(w.ctx);
    assert.deepEqual(broker.launchAccess.get(pathKey(w.folder)), { shell: false, folders: false }, 'the resumed broker reports the original capabilities of this running client');
    await same.tick(w.ctx);
    assert.ok(same.state('hk').agents['agent-dev'].run, 'still its run');
    // a reused pid: alive, but a different start time -> not adopted; the run is closed out
    const killed = [];
    const reused = createWake({ home: w.home, log: () => {}, deps: { request: async () => ({ status: 200, json: { held: [], task_open: false } }), startTime: () => run.started + 500, kill: (pid) => killed.push(pid) } });
    await reused.adopt(w.ctx);
    assert.equal(await reused.stop(w.ctx, 'agent-dev', run.id), false);
    assert.deepEqual(killed, [], 'a Stop between adoption and the first tick must leave a reused PID alone');
    await reused.tick(w.ctx);
    await reused.finishAll();
    assert.equal(reused.state('hk').agents['agent-dev'].run, null, 'a reused process id is never adopted');
    await w.wake.stop(w.ctx, 'agent-dev').catch(() => {});
    process.kill(run.pid);
    await w.until(() => { try { process.kill(run.pid, 0); return false; } catch { return true; } });
    await w.wake.finishAll();
  });

  test('takes up a live run whose start time was only guessed at launch, so no second turn starts beside it', async () => {
    // The launch could not read the process's start time: it kept the launch clock, marked as a guess.
    const w = world({ mode: 'hang', hub: { startTime: () => null } });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const run = w.wake.state('hk').agents['agent-dev'].run;
    assert.equal(run.started_guess, true);
    // After a restart the system reports the real start, a few seconds before the guess: the same process, still running.
    const later = createWake({ home: w.home, log: () => {}, deps: { request: async () => ({ status: 200, json: {} }), startTime: () => run.started - 3000 } });
    await later.adopt(w.ctx);
    await later.tick(w.ctx);
    assert.equal(later.state('hk').agents['agent-dev'].run?.id, run.id, 'a guessed start within the tolerance is the same run');
    // A start time that cannot be read now counts as still running too.
    const unread = createWake({ home: w.home, log: () => {}, deps: { request: async () => ({ status: 200, json: {} }), startTime: () => null } });
    await unread.tick(w.ctx);
    assert.equal(unread.state('hk').agents['agent-dev'].run?.id, run.id, 'an unreadable start time keeps the run');
    assert.equal(w.started().length, 1, 'no second turn started');
    await w.wake.stop(w.ctx, 'agent-dev').catch(() => {});
    try { process.kill(run.pid); } catch { /* already stopped */ }
    await w.until(() => { try { process.kill(run.pid, 0); return false; } catch { return true; } });
    await w.wake.finishAll();
  });
});

describe('the start time on Linux', () => {
  test('is read from real /proc text: boot time plus the process\'s ticks, with a command name that holds spaces and brackets', () => {
    // /proc/<pid>/stat as the kernel writes it (field 22 is the start time in ticks after boot), and the start of /proc/stat
    const stat = '4242 (my (odd) cmd) S 1 4242 4242 0 -1 4194560 1000 0 0 0 5 3 0 0 20 0 1 0 123456 12345678 900 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0';
    const procStat = 'cpu  100 0 50 1000 0 0 0 0 0 0\ncpu0 100 0 50 1000 0 0 0 0 0 0\nintr 12345\nctxt 98765\nbtime 1795000000\nprocesses 5000\n';
    assert.equal(procStartMs(stat, procStat), 1795000000 * 1000 + 123456 * 10);
    assert.equal(procStartMs(stat, 'cpu 1\n'), null, 'no boot time: unknown, never a guess');
    assert.equal(procStartMs('garbage', procStat), null);
  });
});

describe('reason orders: Start team, the handout and the resume (docs/connector.md, "Reason orders")', () => {
  const deliver = (payload) => validateOrder({ id: 'pca_r1', kind: 'deliver', payload });
  test('a reason order carries no items and its reason comes from the fixed list; an item order still needs an item', () => {
    for (const reason of ['team_start', 'write_handout', 'resume']) {
      const v = deliver({ agent_id: 'agent-dev', items: [], reason });
      assert.equal(v.ok, true, reason);
      assert.deepEqual(v.order.payload, { agent_id: 'agent-dev', items: [], reason });
      assert.equal(deliver({ agent_id: 'agent-dev', items: [item(TASK_A)], reason }).ok, false, `${reason} with an item is refused`);
    }
    assert.equal(deliver({ agent_id: 'agent-dev', items: [] }).ok, false, 'an item order with no item');
    assert.equal(deliver({ agent_id: 'agent-dev', items: [], reason: 'item' }).ok, false, 'reason item with no item');
    assert.equal(deliver({ agent_id: 'agent-dev', items: [], reason: 'check in please' }).ok, false, 'free text is never a reason');
  });

  test('each reason has its own fixed prompt that names the tools to call', () => {
    assert.match(promptFor([], null, 'team_start'), /directives_read \{unread: true, ack: true\} and task_list.*end your turn/);
    assert.match(promptFor([], null, 'write_handout'), /checkout_status.*checkout_handout.*end your turn/);
    assert.match(promptFor([], null, 'resume'), /checkout_resume first, then task_list/);
    assert.equal(promptFor([item(TASK_A)], TASK_A, undefined), promptFor([item(TASK_A)], TASK_A), 'an item order keeps its prompt');
  });

  test('Start team runs exactly one check-in turn, in a fresh session, even when a task still waits on the agent', async () => {
    const w = world();
    w.state.held = [{ task: TASK_A, phase: 'queued' }];
    const r = await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [], { reason: 'team_start' }), ORDER_REASONS);
    assert.equal(r.state, 'reported');
    await w.idle();
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(w.started().length, 1, 'one turn, never continued');
    assert.equal(w.started()[0].argv[3], 'fresh');
    assert.equal(w.started()[0].argv[4], promptFor([], null, 'team_start'));
    assert.ok(w.sent('/orders/pca_1/result').some((c) => c.body.state === 'done'), 'the order is done when the turn starts');
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'ended'), 'the console sees the turn end');
  });

  test('a reason order that comes while a turn runs waits for it, then gets its own turn', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const r = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [], { reason: 'write_handout' }), ORDER_REASONS);
    assert.equal(r.state, 'open', 'not taken as a notice by the running turn');
    w.state.mode = 'quick';
    await w.wake.stop(w.ctx, 'agent-dev');
    await w.wake.tick(w.ctx);
    await w.idle();
    assert.equal(w.started().length, 2);
    assert.equal(w.started()[1].argv[4], promptFor([], null, 'write_handout'));
    assert.ok(w.sent('/orders/pca_2/result').some((c) => c.body.state === 'done'));
  });

  test('Stop team: once the hub says the team is paused, the running turn ends as it is and the waiting work is dropped with the fixed reason', async () => {
    const w = world({ mode: 'hang' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS);
    await w.wake.onDeliver(w.ctx, w.order(3, 'agent-dev', [], { reason: 'team_start' }), ORDER_REASONS);
    w.state.paused = true;
    const pid = w.wake.state('hk').agents['agent-dev'].run.pid;
    process.kill(pid); // the turn ends on its own (here: its process exits)
    await w.until(() => w.sent('/orders/pca_3/result').length > 0);
    await w.idle();
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(w.started().length, 1, 'nothing more starts');
    for (const o of ['pca_2', 'pca_3']) {
      const res = w.sent(`/orders/${o}/result`).at(-1).body;
      assert.equal(res.state, 'failed');
      assert.equal(res.result.code, 'team_paused');
      assert.equal(res.result.reason, ORDER_REASONS.team_paused);
    }
    assert.deepEqual(w.wake.state('hk').agents['agent-dev'].queue, []);
    assert.ok(ORDER_REASONS.team_paused.length <= 200);
  });
});

describe('the reset seam', () => {
  test('once the wake has run an agent, a reset order for it waits for the wake instead of answering "by hand"', async () => {
    const w = world();
    assert.equal(wakeOwnsSession(w.home, 'hk', 'agent-dev'), false, 'nothing run yet');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    assert.equal(wakeOwnsSession(w.home, 'hk', 'agent-dev'), true);
    assert.deepEqual(onResetOrder(w.home, 'hk', { id: 'pca_r', payload: { agent_id: 'agent-dev' } }), { state: 'waiting' });
    setWake(w.home, 'dev', false);
    assert.equal(onResetOrder(w.home, 'hk', { id: 'pca_r2', payload: { agent_id: 'agent-dev' } }).code, 'reset_by_hand', 'a wake that is off holds nothing');
    setWakeOwnsSession(null);
  });
});

describe('a woken run starts safely (wake-safety)', () => {
  test('the program is found by absolute path and never from the agent folder; an npm shim becomes Node and its script', () => {
    const root = mk(), clone = join(root, 'clone'), bin = join(root, 'bin');
    mkdirSync(clone); mkdirSync(bin);
    const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
    writeFileSync(join(clone, exe), ''); writeFileSync(join(bin, exe), '');
    const win = process.platform === 'win32';
    const env = { PATH: [clone, '.', 'relative', bin].join(win ? ';' : ':') };
    // the planted program in the clone, a bare '.' and a relative entry are all skipped
    assert.deepEqual(clientProgram('claude', { env, folder: clone, home: root, win }), { file: join(bin, exe), prefix: [] });
    assert.equal(clientProgram('codex', { env, folder: clone, home: root, win }), null, 'not on this PC');
    const inner = join(clone, 'tools'); mkdirSync(inner); writeFileSync(join(inner, exe), '');
    assert.equal(clientProgram('claude', { env: { PATH: inner }, folder: clone, home: root, win }), null, 'a folder inside the clone is the clone too');
    // npm's Windows shim cannot start without a shell: Node runs the package's script beside it
    const npm = join(root, 'npm'); mkdirSync(join(npm, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    writeFileSync(join(npm, 'codex.cmd'), ''); writeFileSync(join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
    assert.deepEqual(clientProgram('codex', { env: { PATH: npm }, win: true, home: root }), { file: process.execPath, prefix: [join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] });
  });

  test('a run gets an allowlisted environment: no API key reaches it, the profile variable does', async () => {
    const env = runEnvironment({ PATH: '/bin', HOME: '/h', CLAUDE_CODE_GIT_BASH_PATH: '/g', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', CODEX_API_KEY: 'c', ANTHROPIC_AUTH_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 's', MY_SECRET: 'x' }, { CLAUDE_CONFIG_DIR: '/p', ANTHROPIC_API_KEY: 'no' });
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', CLAUDE_CODE_GIT_BASH_PATH: '/g', CLAUDE_CONFIG_DIR: '/p' });
    const saved = { A: process.env.ANTHROPIC_API_KEY, O: process.env.OPENAI_API_KEY, C: process.env.CODEX_API_KEY };
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-ant-x', OPENAI_API_KEY: 'sk-x', CODEX_API_KEY: 'sk-y' });
    try {
      const w = world();
      await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
      const run = w.started()[0];
      assert.deepEqual(run.env.paid, [], 'the paid-usage keys are not inherited');
      assert.equal(run.env.hasPath, true, 'but the program can still start');
    } finally { for (const [k, v] of [['ANTHROPIC_API_KEY', saved.A], ['OPENAI_API_KEY', saved.O], ['CODEX_API_KEY', saved.C]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });

  test('the account profile is wired in: its variable reaches the run', async () => {
    const w = world();
    const dir = join(mk(), 'profile-work');
    const added = addProfile(w.home, 'work', { kind: 'claude', dir }); assert.equal(added.ok, true, JSON.stringify(added));
    const bound = bindAgent(w.home, w.folder, 'work'); assert.equal(bound.ok, true, JSON.stringify(bound));
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    assert.equal(canonicalFolder(w.started()[0].env.config), canonicalFolder(dir));
  });

  test('a program that cannot start (the spawn event never comes) is not reported as delivered', async () => {
    const child = new EventEmitter(); child.pid = undefined; child.unref = () => {};
    const f = world({ hub: { spawn() { queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }))); return child; } } });
    const r = await f.wake.onDeliver(f.ctx, f.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.equal(r.state, 'open', 'the order stays open');
    assert.equal(f.sent('/orders/pca_1/result').length, 0, 'never reported delivered');
    assert.equal(f.sent('/wake/report').some((c) => c.body.state === 'running'), false);
    assert.equal(f.launcherRuns.size, 0);
    assert.equal(f.wake.state('hk').agents['agent-dev'].run, null);
  });

  test('a missing client program leaves the order open and starts nothing', async () => {
    const f = world({ hub: { bin: () => null, program: () => null } });
    const r = await f.wake.onDeliver(f.ctx, f.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    assert.equal(r.state, 'open');
    assert.equal(f.started().length, 0);
  });

  test('work that waited behind a turn stays queued and its order open while the program cannot start, and starts once it can', async () => {
    let broken = false;
    const w = world({ mode: 'hang', hub: { bin: () => (broken ? null : process.execPath), program: () => (broken ? null : process.execPath) } });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    const r = await w.wake.onDeliver(w.ctx, w.order(2, 'agent-dev', [item(TASK_B)]), ORDER_REASONS); // waits behind task A
    assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 1);
    broken = true;
    const pid = w.wake.state('hk').agents['agent-dev'].run.pid;
    process.kill(pid); // the running turn ends; the waiting one is next, but the program cannot start
    await w.until(() => !w.wake.state('hk').agents['agent-dev'].run);
    await w.wake.tick(w.ctx); await w.wake.finishAll();
    const a = w.wake.state('hk').agents['agent-dev'];
    assert.equal(a.run, null, 'nothing runs');
    assert.equal(a.queue.length, 1, 'the work stays queued');
    assert.equal(w.sent('/orders/pca_2/result').length, 0, 'its order is not answered: it stays open');
    assert.equal(w.started().length, 1, 'no second turn started');
    broken = false; w.state.mode = 'quick';
    await w.wake.tick(w.ctx); await w.idle();
    assert.equal(w.started().length, 2, 'it started once the program could');
    assert.ok(w.sent('/orders/pca_2/result').some((c) => c.body.state === 'done'));
    assert.equal(w.wake.state('hk').agents['agent-dev'].queue.length, 0);
    void r;
  });

  test('stopFolder ends the wake run in that folder only, and says whether there was one', async () => {
    const w = world({ mode: 'hang' });
    assert.equal(await w.wake.stopFolder(w.folder, 'hk'), false, 'nothing runs yet');
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS);
    await w.until(() => w.started().length === 1);
    assert.equal(await w.wake.stopFolder(w.other, 'hk'), false, 'another agent folder');
    assert.equal(await w.wake.stopFolder(w.folder, 'hk'), true);
    assert.equal(w.wake.state('hk').agents['agent-dev'].run, null);
    assert.ok(w.sent('/wake/report').some((c) => c.body.state === 'stopped'));
  });
});

describe('the tokens of a woken turn reach the usage report', () => {
  test('a finished turn is recorded for its agent under its own client, and the report names no session or path', async () => {
    const w = world({ mode: 'usage' });
    await w.wake.onDeliver(w.ctx, w.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await w.idle();
    const u = await collectUsage(w.home, { env: { CLAUDE_CONFIG_DIR: join(w.home, 'none'), CODEX_HOME: join(w.home, 'none') } });
    assert.equal(u.hubs.length, 1);
    assert.deepEqual(u.hubs[0].days[0].rows, [{ agent_id: 'agent-dev', client: 'claude_code', model: 'claude-sonnet-5-5', input_tokens: 10, output_tokens: 20, cache_read_tokens: 100, cache_write_tokens: 5, sessions: 1, turns: 1 }]);
  });
  test('a turn that left no numbers, or a PC that turned usage reports off, records nothing', async () => {
    const quiet = world({ mode: 'quick' });
    await quiet.wake.onDeliver(quiet.ctx, quiet.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await quiet.idle();
    assert.deepEqual((await collectUsage(quiet.home)).hubs, []);
    const off = world({ mode: 'usage' });
    writeFileSync(join(off.home, 'preferences.json'), JSON.stringify({ usage_opt_in: false }));
    await off.wake.onDeliver(off.ctx, off.order(1, 'agent-dev', [item(TASK_A)]), ORDER_REASONS); await off.idle();
    assert.equal(existsSync(join(off.home, 'usage-events.jsonl')), false);
  });
  test('the result line of each client is read: Claude Code, Codex (its input includes the cached part) and an OpenAI-style Hermes line; anything else gives none', () => {
    assert.deepEqual(usageOf({ type: 'result', usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 }, modelUsage: { 'm-1': {} } }), { model: 'm-1', input: 3, output: 4, cache_read: 5, cache_write: 6 });
    assert.deepEqual(usageOf({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } }), { model: 'unknown', input: 20, output: 7, cache_read: 80, cache_write: 0 });
    assert.deepEqual(usageOf({ type: 'result', exit_code: 0, model: 'vm003/qwen3.8-27b', usage: { prompt_tokens: 91000, completion_tokens: 700 } }), { model: 'vm003/qwen3.8-27b', input: 91000, output: 700, cache_read: 0, cache_write: 0 });
    assert.equal(usageOf({ type: 'result' }), null);
    assert.equal(usageOf({ type: 'result', is_error: true, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {} }), null);
    assert.equal(usageOf({ type: 'result', usage: { input_tokens: 'x', output_tokens: 1 } }), null);
  });
});

describe('every notice the hub makes an order for is one the connector accepts', () => {
  test('a task the operator opened is a valid item with a prompt of its own', () => {
    const r = validateOrder({ id: 'pca_n2', kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice: 'task_opened', task: 'task_x2' }] } });
    assert.equal(r.ok, true);
    assert.match(promptFor([{ notice: 'task_opened', task: 'task_x2' }], 'task_x2'), /administrator opened a task.*task_list {task_id: "task_x2"}/);
  });
  test('an unblocked task and an idea note are valid items with a prompt of their own', () => {
    const v = (notice, task) => validateOrder({ id: 'pca_n1', kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice, ...(task ? { task } : {}) }] } });
    for (const n of ['task_unblocked', 'idea_comment', 'idea_promoted']) assert.equal(v(n, n === 'task_unblocked' ? 'task_x1' : undefined).ok, true, n);
    assert.match(promptFor([{ notice: 'task_unblocked', task: 'task_x1' }], 'task_x1'), /a task was unblocked.*task_list \{task_id: "task_x1"\}/);
  });
});

describe('finding Claude Code', () => {
  const win = process.platform === 'win32';
  const exe = win ? 'claude.exe' : 'claude';
  const remote = (name) => ['.claude', 'remote', 'ccd-cli', name];
  /** A user's home with nothing installed yet: `put` writes a program below it, `look` searches it with an empty PATH. */
  function pc() {
    const home = mk();
    const put = (parts, text = 'x') => { const f = join(home, ...parts); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); chmodSync(f, 0o755); return f; };
    const look = (o = {}) => clientProgram('claude', { env: { PATH: '' }, home, win, ...o });
    return { home, put, look };
  }

  test('on PATH first, then as the npm package, then the newest build a remote session keeps', () => {
    const p = pc();
    assert.equal(p.look(), null, 'nothing installed');
    for (const v of ['2.9.0', '2.10.0', '2.10.1-linux-x64']) p.put(remote(v));
    const newest = p.put(remote('2.10.2'));
    p.put(remote('3.0.0'), ''); // still empty
    for (const name of ['3.1.0-tmp', '3.2.0.part', '3.3.0-download.exe', 'notes.txt']) p.put(remote(name));
    mkdirSync(join(p.home, ...remote('3.4.0')));
    assert.deepEqual(p.look(), { file: newest, prefix: [] }, '2.10 is newer than 2.9; half-written files and folders are no builds');
    if (!win) { chmodSync(p.put(remote('4.0.0')), 0o644); assert.deepEqual(p.look(), { file: newest, prefix: [] }, 'a file that cannot be started is passed over'); }
    const windowsBuild = p.put(remote('5.0.0.exe'));
    assert.deepEqual(p.look(), { file: windowsBuild, prefix: [] }, 'the Windows form of the name');
    assert.equal(p.look({ folder: p.home }), null, 'never a program inside the agent folder');
    // npm's Windows shim: Node runs the package's script beside it
    p.put(['npm', 'claude.cmd']); const script = p.put(['npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js']);
    assert.deepEqual(p.look({ env: { PATH: join(p.home, 'npm') }, win: true }), { file: process.execPath, prefix: [script] });
    const onPath = p.put(['bin', exe]);
    assert.deepEqual(p.look({ env: { PATH: join(p.home, 'bin') } }), { file: onPath, prefix: [] });
  });

  test('finds the newest complete Store build if Windows has no standalone Claude Code and follows updates', () => {
    const p = pc();
    const desktop = ['AppData', 'Local', 'Claude-Data', 'anthropicpbc.claude_fnn82j28hfe8t', 'claude-code'];
    const installed = (version, hash, text = 'x') => p.put([...desktop, version, hash, 'claude.exe'], text);
    const old = installed('2.1.99', 'aaaabbbb0000');
    installed('2.1.105', 'aaaabbbb0000', '');
    installed('9.9.9', 'partial-download');
    assert.deepEqual(p.look({ win: true }), { file: realpathSync.native(old), prefix: [] });
    const newest = installed('2.1.103', 'ccccdddd0000');
    assert.deepEqual(p.look({ win: true }), { file: realpathSync.native(newest), prefix: [] });
    assert.equal(p.look({ win: false }), null);
    assert.equal(p.look({ win: true, folder: join(p.home, 'AppData') }), null);
    const standalone = p.put(['.local', 'bin', 'claude.exe']);
    assert.deepEqual(p.look({ win: true }), { file: standalone, prefix: [] });
    assert.deepEqual(p.look({ win: true, override: old }), { file: old, prefix: [] });
  });

  test("the PC user's setting is the only one used, and a wrong one reads as not found", () => {
    const p = pc(), connector = mk();
    const onPath = p.put(['bin', exe]), mine = p.put(['opt', 'my claude']), script = p.put(['opt', 'cli.js']);
    const find = (provider = 'claude') => programFor(connector, provider, null, { env: { PATH: join(p.home, 'bin') }, home: p.home, win });
    assert.deepEqual(find(), { file: onPath, prefix: [] }, 'nothing set: the search');
    setPathSetting(connector, 'claude-path', mine);
    assert.deepEqual(find(), { file: mine, prefix: [] });
    assert.equal(find('codex'), null, 'the setting is for Claude Code alone');
    assert.equal(clientProgram('claude', { override: mine, folder: join(p.home, 'opt'), win }), null, 'never a program inside the agent folder');
    setPathSetting(connector, 'claude-path', script);
    assert.deepEqual(find(), { file: process.execPath, prefix: [script] });
    setPathSetting(connector, 'claude-path', join(p.home, 'gone'));
    assert.equal(find(), null, 'not another program in its place');
    setPathSetting(connector, 'claude-path', null);
    assert.deepEqual(find(), { file: onPath, prefix: [] });
  });
});

describe('a turn that cannot start', () => {
  test('is said once, again only when the reason changes or after a turn has started, and leaves no run file', async () => {
    let found = null;
    const lines = [];
    const w = world({ log: (l) => lines.push(l), hub: { bin: () => found, program: () => null } });
    const said = () => lines.filter((l) => l.includes('could not start'));
    const files = () => readdirSync(w.home, { recursive: true }).filter((f) => /run-[^/\\]*\.jsonl$/.test(String(f))).length;
    const deliver = (n, task) => w.wake.onDeliver(w.ctx, w.order(n, 'agent-dev', [item(task)]), ORDER_REASONS);
    const checkIns = async (n) => { for (let i = 0; i < n; i++) await w.wake.tick(w.ctx); };
    await deliver(1, TASK_A);
    await checkIns(3);
    const quiet = lines.length;
    await checkIns(3);
    assert.equal(lines.length, quiet, 'later check-ins add nothing to the log');
    assert.equal(said().length, 1, said().join('\n'));
    assert.match(said()[0], /dev could not start \(Claude Code was not found on this PC\); it stays waiting/);
    assert.equal(files(), 0);
    found = join(w.home, 'gone-program'); // there is a program now, and it will not start: another reason
    await checkIns(3);
    assert.equal(said().length, 2, said().join('\n'));
    assert.match(said()[1], /ENOENT/);
    assert.equal(files(), 0, 'a start that failed leaves no empty file');
    found = process.execPath;
    await checkIns(1); await w.idle();
    assert.equal(w.started().length, 1, 'the waiting work starts once the program can');
    found = null;
    await deliver(2, TASK_B);
    await checkIns(3);
    assert.equal(said().length, 3, 'said again after a turn has started');
  });
});
