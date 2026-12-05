// A woken Hermes turn works with the settings a chat from the agent's home would use, and a failed one ends (docs/connector.md,
// "A failed wake" and "Hermes folders"): Hermes keeps the settings a session was created with, so the wake resumes a session only
// while the home's config is what it ran with and gives every new session a title of its own; work held as "in use" keeps what it
// used up. A stopped turn's session is resumed. A fake program stands in for Hermes (it behaves like it about titles and stored settings) and a fake hub answers the
// routes. Temporary homes only; the one real process ended is a stand-in the test starts itself.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = mkdtempSync(join(tmpdir(), 'cn-session-'));
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.HERMES_HOME = join(base, 'hermes-user');
mkdirSync(process.env.HERMES_HOME, { recursive: true });
const PLAIN = 'model:\n  provider: litellm\n  default: some/model\n';
const PROVIDERS = 'providers:\n  litellm:\n    api: http://gateway.test/v1\n    key_env: LITELLM_API_KEY\n';
writeFileSync(join(process.env.HERMES_HOME, 'config.yaml'), PLAIN);
writeFileSync(join(process.env.HERMES_HOME, '.env'), 'LITELLM_API_KEY=test-value\n');

const { createWake, setWake, readRun, RETRY_MAX_MS } = await import('./connector/wake.mjs');
const { bindFolder } = await import('./connector/registry.mjs');
const { clientFor } = await import('./connector/clients/index.mjs');
const { agentHome, sessionStamp, failureOf, withSection } = await import('./connector/clients/hermes.mjs');
const { canonicalFolder } = await import('./connector/paths.mjs');
const { markRunning } = await import('./connector/run.mjs');
const { ORDER_REASONS } = await import('./connector/orders.mjs');
const spawned = [];
after(() => { for (const c of spawned) c.kill('SIGKILL'); rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });

// The fake Hermes: a session is created with the providers the home has at that moment and keeps them; `-c <title>` resumes the
// session of that title when there is one; a session without the provider fails as Hermes 0.23.3 does. `mode.json` can force a failure.
const PROGRAM = `
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [dir, ...args] = process.argv.slice(2);
const read = (f, fallback) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : fallback);
const mode = read(join(dir, 'mode.json'), {});
const at = (flag) => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
const sessions = read(join(dir, 'sessions.json'), []);
const title = at('-c'), resumed = at('-r');
let s = resumed ? sessions.find((x) => x.id === resumed) : sessions.find((x) => x.title === title);
if (!s) { s = { id: 'sess_' + (sessions.length + 1), title, providers: readFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'utf8').includes('\\nproviders:') }; sessions.push(s); writeFileSync(join(dir, 'sessions.json'), JSON.stringify(sessions)); }
appendFileSync(join(dir, 'runs.log'), JSON.stringify({ title, resumed, session: s.id }) + '\\n');
await new Promise((r) => setTimeout(r, mode.takes ?? 0));
const failure = mode.fails ?? (s.providers ? null : "Unknown provider 'litellm'. Check 'hermes model' for available providers.");
console.log(JSON.stringify({ type: 'result', exit_code: failure ? 1 : 0, text: failure ?? 'done', session_id: s.id }));
process.exitCode = failure ? 1 : 0;
`;

let n = 0;
function world({ relayExitMs = 300 } = {}) {
  const root = join(base, `w${++n}`), conf = join(root, 'conf'), dir = join(root, 'fake'), home = join(root, 'home'), folder = join(root, 'work', 'dev');
  for (const d of [conf, dir, home, folder]) mkdirSync(d, { recursive: true });
  process.env.CONCLAVE_HOME = conf;
  bindFolder(home, folder, { hubId: 'hub-w', caSha256: 'c'.repeat(64), agent: 'dev', provider: 'hermes' });
  setWake(home, 'dev', true);
  clientFor('hermes').writeEntry(conf, folder, { node: process.execPath, connector: join(root, 'conclave.mjs') }, { claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(folder)] });
  const prog = join(dir, 'hermes.mjs'); writeFileSync(prog, PROGRAM);
  const logs = [], reports = [], clock = { t: 1_800_000_000_000 }, check = { held: [], task_open: true, paused: false, pending: 0 }, chosen = { model: null };
  const real = clientFor('hermes').wakeArgs;
  const wake = createWake({ home, log: (m) => logs.push(m), broker: { launcherRuns: new Set() }, deps: {
    now: () => clock.t, relayExitMs,
    // The stand-in gateway is told apart by this, not by `ps`, which a bare test container has not got.
    gateway: { info: () => ({ startMs: 0, command: join(agentHome(folder), 'hermes-gateway.mjs') }) },
    request: async (_h, _m, path, o = {}) => {
      if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-dev' } };
      if (path.endsWith('/wake/check')) return { status: 200, json: check };
      if (path.endsWith('/wake/validate')) return { status: 200, json: { state: 'ready' } };
      if (path.endsWith('/wake/report')) reports.push(o.body);
      if (path === '/connector/v1/agent-model' && chosen.model) return { status: 200, json: { chosen: true, model: chosen.model } };
      return { status: 200, json: {} };
    },
    bin: () => process.execPath, args: (_p, o) => [prog, dir, ...real(o)], startTime: () => Date.now() } });
  const ctx = { hubKey: 'hk', section: { hub_id: 'hub-w', ca_sha256: 'c'.repeat(64), app_key: 'x', agents: { dev: { session_key: 'k-dev' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
  const agent = () => wake.state('hk').agents['agent-dev'];
  const idle = async () => {
    const quiet = () => { const a = agent(); return !!a && !a.run && !a.queue.length; };
    for (let i = 0; i < 2; i++) { // twice, a moment apart, so a turn about to be queued again is seen
      const t0 = Date.now();
      while (!quiet()) { if (Date.now() - t0 > 20000) throw new Error(`timed out\n${logs.join('\n')}`); await new Promise((r) => setTimeout(r, 25)); }
      await new Promise((r) => setTimeout(r, 300));
      await wake.finishAll();
    }
  };
  let o = 0;
  const send = (task, extra = {}) => wake.onDeliver(ctx, { id: `pca_${++o}`, kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice: task ? 'task_assigned' : 'message', ...(task ? { task } : {}) }], ...extra } }, ORDER_REASONS);
  const runs = () => (existsSync(join(dir, 'runs.log')) ? readFileSync(join(dir, 'runs.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const mode = (m) => writeFileSync(join(dir, 'mode.json'), JSON.stringify(m));
  const config = join(agentHome(folder), 'config.yaml');
  const provide = () => writeFileSync(config, withSection(readFileSync(config, 'utf8'), 'providers', PROVIDERS.trimEnd()));
  return { home, conf, folder, dir, wake, ctx, logs, reports, clock, check, chosen, agent, idle, send, runs, mode, config, provide, run: async (task, extra) => { await send(task, extra); await idle(); return runs().at(-1); } };
}
const ended = (w) => w.reports.filter((r) => r.state === 'ended').at(-1);
const TASK = 'task_aaaa1111';
const until = async (what, w) => { const t0 = Date.now(); while (!what()) { if (Date.now() - t0 > 20000) throw new Error(`timed out\n${w.logs.join('\n')}`); await new Promise((r) => setTimeout(r, 20)); } };
/** A stand-in gateway of the agent home (its command line says hermes) and a relay under it, marked as the agent in use, that exits `lingerMs` after it. */
function gatewayWithRelay(w, lingerMs) {
  const dir = agentHome(w.folder), gw = join(dir, 'hermes-gateway.mjs'), relay = join(w.dir, 'relay.mjs');
  writeFileSync(gw, 'setInterval(() => {}, 1000);\n');
  writeFileSync(relay, `const gw = Number(process.argv[2]); setInterval(() => { try { process.kill(gw, 0); } catch { setTimeout(() => process.exit(0), ${lingerMs}); } }, 50);\n`);
  const start = (args) => { const c = spawn(process.execPath, args, { env: { ...process.env, HERMES_HOME: dir }, stdio: 'ignore' }); spawned.push(c); return c; };
  const g = start([gw]), r = start([relay, String(g.pid)]);
  writeFileSync(join(dir, 'gateway.pid'), String(g.pid));
  markRunning(w.home, 'hk', 'dev', 'agent-dev', r.pid, process.env, process.execPath, relay);
}

describe('a woken Hermes turn uses the settings the agent home holds now', () => {
  test('every new session has a title of its own, so Hermes begins it with the current config', async () => {
    const w = world();
    // A session of the title earlier builds used, begun before the provider was in the config.
    writeFileSync(join(w.dir, 'sessions.json'), JSON.stringify([{ id: 'local-old', title: 'conclave-dev', providers: false }]));
    w.provide();
    const first = await w.run(TASK);
    assert.match(first.title, /^conclave-dev-[0-9a-f]{8}$/);
    assert.notEqual(first.session, 'local-old');
    assert.equal(ended(w).problem, undefined, w.logs.join('\n'));
    const other = await w.run('task_bbbb2222');
    assert.notEqual(other.title, first.title);
    assert.notEqual(other.session, first.session);
    assert.equal(w.runs().length, 2, 'each ran once');
  });

  test('a session is resumed while the settings stay, and a new one starts when the provider changed (said in the log)', async () => {
    const w = world();
    w.provide();
    const first = await w.run(TASK);
    assert.deepEqual(await w.run(TASK), { title: null, resumed: first.session, session: first.session });
    writeFileSync(w.config, readFileSync(w.config, 'utf8').replace('gateway.test', 'other.test'));
    const changed = await w.run(TASK);
    assert.equal(changed.resumed, null);
    assert.notEqual(changed.session, first.session);
    assert.ok(w.logs.some((l) => /new because the agent's settings are not the ones the earlier session ran with/.test(l)), w.logs.join('\n'));
    assert.equal((await w.run(TASK)).resumed, changed.session, 'the new session is the one that resumes next');
  });

  test('a session recorded without its settings (an older connector) is not resumed, a task\'s or the inbox\'s', async () => {
    const w = world();
    w.provide();
    await w.run(TASK); await w.run(null);
    const file = join(w.home, 'wake', `${createHash('sha256').update('hk').digest('hex').slice(0, 24)}.json`);
    const d = JSON.parse(readFileSync(file, 'utf8')), a = d.agents['agent-dev'];
    delete a.sessions[TASK].stamp; delete a.inbox.stamp;
    writeFileSync(file, JSON.stringify(d));
    assert.equal((await w.run(TASK)).resumed, null);
    assert.equal((await w.run(null)).resumed, null);
  });

  test('the stamp covers what a session keeps, and not what may change under it', async () => {
    const w = world();
    const read = () => sessionStamp(w.folder);
    const first = read();
    writeFileSync(w.config, withSection(readFileSync(w.config, 'utf8'), 'gateway', 'gateway:\n  enabled: false'));
    assert.equal(read(), first, 'the gateway section is the connector\'s own');
    w.provide();
    const withProvider = read();
    assert.notEqual(withProvider, first);
    writeFileSync(w.config, withSection(readFileSync(w.config, 'utf8'), 'approvals', 'approvals:\n  mode: off'));
    assert.notEqual(read(), withProvider);
    assert.equal(sessionStamp(join(base, 'no-such-folder')), null);
  });
});

describe('a stopped Hermes turn keeps its session', () => {
  test('stopped before it gave an id, the session is resumed by its title and the settings are not blamed', async () => {
    const w = world();
    w.provide(); w.chosen.model = 'other/model'; w.mode({ takes: 20000 });
    await w.send(TASK);
    await until(() => w.runs().length === 1, w);
    const first = w.runs()[0];
    assert.equal(await w.wake.stop(w.ctx, 'agent-dev'), true);
    const kept = w.agent().sessions[TASK];
    assert.deepEqual([kept.id, kept.title, kept.model, kept.stamp], [null, first.title, 'other/model', sessionStamp(w.folder)]);
    w.mode({});
    assert.deepEqual(await w.run(TASK), { title: first.title, resumed: null, session: first.session });
    assert.ok(w.logs.some((l) => /on task task_aaaa1111 \(resumed hermes session\)$/.test(l)), w.logs.join('\n'));
    assert.ok(!w.logs.some((l) => /new because/.test(l)), w.logs.join('\n'));
    assert.equal((await w.run(TASK)).resumed, first.session, 'from then on by its id');
  });

  test('stopping a resumed turn leaves the session as it was recorded', async () => {
    const w = world();
    w.provide();
    const first = await w.run(TASK);
    w.mode({ takes: 20000 });
    await w.send(TASK);
    await until(() => w.runs().length === 2, w);
    await w.wake.stop(w.ctx, 'agent-dev');
    w.mode({});
    assert.equal((await w.run(TASK)).resumed, first.session);
  });
});

describe('a failed Hermes turn ends', () => {
  test('a provider Hermes cannot use is not tried again, and the hub and the log say so', async () => {
    const w = world(); // the agent home has no providers section
    await w.run(TASK);
    assert.equal(w.runs().length, 1, w.logs.join('\n'));
    assert.ok(w.logs.some((l) => /the turn ended with an error \(exit code 1\): Unknown provider 'litellm'/.test(l)), w.logs.join('\n'));
    assert.ok(w.logs.some((l) => /cannot use the model's provider, so the turn is not tried again/.test(l)));
    assert.equal(ended(w).problem, 'model_credentials');
    for (let i = 0; i < 3; i++) { w.clock.t += 60_000; await w.wake.tick(w.ctx); await w.idle(); }
    assert.equal(w.runs().length, 1, 'no later check-in starts it again');
  });

  test('an item that arrived during a run that failed on the provider gets no turn of its own', async () => {
    const w = world();
    w.mode({ takes: 700 }); w.check.pending = 1;
    await w.send(TASK); await w.send(TASK); await w.idle();
    assert.equal(w.runs().length, 1, w.logs.join('\n'));
  });

  test('failureOf names a provider failure in Hermes\' words, and leaves the others as they were', () => {
    for (const t of ["Unknown provider 'litellm'. Check 'hermes model' for available providers.", 'Hermes is not connected to any AI provider yet. Run `hermes model` to pick one.', "Provider 'x' is not an API-key provider.", 'No inference provider configured']) assert.equal(failureOf(t), 'provider', t);
    assert.equal(failureOf("No usable credentials found for provider 'litellm'."), 'credentials');
    assert.equal(failureOf('the tool failed'), 'failed');
    for (const t of ["The search provider 'x' is not responding", "provider 'litellm' is not reachable"]) assert.equal(failureOf(t), 'failed', t);
  });

  test('a retry held because the agent looked in use is still the one retry: no new turn every minute', async () => {
    const w = world();
    w.provide(); w.mode({ fails: 'the tool crashed', takes: 700 });
    let unmark = () => {};
    // Each time a turn starts, the agent looks in use until after the turn ended (as the relay of its gateway did on a real PC).
    for (let i = 0; i < 6; i++) {
      const before = w.runs().length;
      unmark();
      if (i === 0) await w.send(TASK); else { w.clock.t += 60_000; await w.wake.tick(w.ctx); }
      if (w.agent().run) unmark = markRunning(w.home, 'hk', 'dev', 'agent-dev');
      await w.idle();
      assert.ok(w.runs().length <= before + 1);
    }
    unmark();
    assert.equal(w.runs().length, 2, `the turn and its one retry\n${w.logs.join('\n')}`);
    assert.equal(w.logs.filter((l) => /run once more/.test(l)).length, 1);
  });

  test('held work keeps the time it was first held, so holding it again does not give it another 30 minutes', async () => {
    const w = world();
    w.provide(); w.mode({ fails: 'the tool crashed', takes: 700 });
    await w.send(TASK);
    const unmark = markRunning(w.home, 'hk', 'dev', 'agent-dev');
    await w.idle();
    const first = w.agent().retry[0];
    assert.equal(first.again, true);
    w.clock.t += RETRY_MAX_MS + 1000; unmark();
    await w.wake.tick(w.ctx); await w.idle();
    assert.equal(w.runs().length, 1);
    assert.equal(w.agent().retry, undefined);
  });

  test('the next turn waits for the relay of the gateway the connector just ended', async () => {
    const w = world({ relayExitMs: 15000 });
    w.provide(); w.mode({ fails: 'the tool crashed', takes: 1500 });
    await w.send(TASK);
    gatewayWithRelay(w, 900);
    await w.idle();
    assert.ok(w.logs.some((l) => /the run's gateway was ended/.test(l)), w.logs.join('\n'));
    assert.ok(!w.logs.some((l) => /a chat is open/.test(l)), w.logs.join('\n'));
    assert.equal(w.runs().length, 2, 'the retry ran at once');
  });

  test('a check-in or an order that falls in the wait for the relay neither starts work nor holds it as in use', async () => {
    const w = world({ relayExitMs: 15000 });
    w.provide(); w.mode({ fails: 'the tool crashed', takes: 1500 });
    await w.send(TASK);
    gatewayWithRelay(w, 2500);
    await until(() => w.logs.some((l) => /the run's gateway was ended/.test(l)), w);
    w.mode({});
    await w.wake.tick(w.ctx);
    assert.deepEqual(await w.send('task_bbbb2222'), { state: 'open' });
    await w.wake.tick(w.ctx);
    assert.equal(w.runs().length, 1, 'nothing started under the relay');
    assert.equal(w.agent().queue.length, 2, 'the retry and the new order wait');
    await w.idle();
    assert.ok(!w.logs.some((l) => /a chat is open/.test(l)), w.logs.join('\n'));
    assert.equal(w.agent().retry, undefined);
    assert.equal(w.runs().length, 3, w.logs.join('\n'));
  });
});

describe('the log carries the failure text of a turn', () => {
  const file = join(base, 'out.jsonl');
  const read = (...lines) => { writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'); return readRun(file).errorLine; };
  test('Claude Code\'s failed result, its errors, or the kind of failure', () => {
    assert.equal(read({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }), 'Not logged in · Please run /login');
    assert.equal(read({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['the server closed the connection'] }), 'the server closed the connection');
    assert.equal(read({ type: 'result', subtype: 'error_max_turns', is_error: true }), 'error_max_turns');
    assert.equal(read({ type: 'result', subtype: 'success', is_error: false, result: 'a normal answer' }), undefined, 'the text of a good turn is never kept');
  });
  test('Codex\'s error event, and the last line of a program that stopped with no result', () => {
    assert.equal(read({ type: 'turn.failed', error: { message: 'stream disconnected\nmore' } }), 'stream disconnected');
    assert.equal(read('starting', 'the sandbox could not be set up', ''), 'the sandbox could not be set up');
    assert.equal(read('refused ah_ses_FAKEkeyForThisTest'), 'refused [redacted]');
  });
});
