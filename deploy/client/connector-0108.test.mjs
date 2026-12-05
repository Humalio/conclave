// The fixes first made for 0.10.8: an allowance that lapsed only because of the connector's own entries is signed again on start; a Hermes
// wake never runs inside a gateway it did not start and is tried once more when it fails; a failed turn leaves a log line; the `conclave`
// command is put back at start and found by woken turns.
// Temporary folders only (CODEX_HOME, HERMES_HOME and CONCLAVE_HOME point into one); node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter, dirname } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';

const base = mkdtempSync(join(tmpdir(), 'cn-108-'));
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = join(base, 'codex-home');
process.env.HERMES_HOME = join(base, 'hermes-user');
mkdirSync(process.env.CODEX_HOME, { recursive: true });
mkdirSync(process.env.HERMES_HOME, { recursive: true });
writeFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'model:\n  provider: openrouter\n  default: some/model\n');
writeFileSync(join(process.env.HERMES_HOME, '.env'), 'OPENROUTER_API_KEY=test-value\n');

const { putHub, putAgentKey } = await import('./connector/keyfile.mjs');
const { buildAgent } = await import('./connector/onboard.mjs');
const { folderApproved, allowanceChanged, resignLapsed } = await import('./connector/approvals.mjs');
const { resolveFolder } = await import('./connector/registry.mjs');
const { stopStaleGateway, stopGateway } = await import('./connector/clients/hermes.mjs');
const { createWake, readRun, withShimOnPath, setWake } = await import('./connector/wake.mjs');
const { shimText, shimTarget, restoreShim, isOurShim, SHIM_MARK } = await import('./connector/shim.mjs');
const { bindFolder } = await import('./connector/registry.mjs');
const { clientFor } = await import('./connector/clients/index.mjs');
const { canonicalFolder } = await import('./connector/paths.mjs');
const { ORDER_REASONS } = await import('./connector/orders.mjs');
after(() => rmSync(base, { recursive: true, force: true }));
const pki = testCa('Release CA');

let n = 0;
function setup(client) {
  const dir = join(base, `case${++n}`);
  const home = join(dir, 'home'), root = join(dir, 'root');
  mkdirSync(home, { recursive: true }); mkdirSync(root, { recursive: true });
  writeFileSync(join(home, 'conclave.mjs'), '');
  process.env.CONCLAVE_HOME = home;
  const hubKey = putHub(home, { hubId: 'hub-r', origin: 'https://127.0.0.1:1', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforRELEASEtest0001' });
  putAgentKey(home, hubKey, 'worker-a', 'ah_ses_FAKEsessionKEYforRELEASEtest');
  const s = { hub_key: hubKey, pickup_id: 'pk_1', request: { root, project: 'proj', client } };
  const a = { label: 'worker-a', agent_id: 'agt_a', folder: 'worker-a', instructions: '# worker-a\n', client };
  const folder = buildAgent(home, s, a, { claudeJson: join(dir, 'claude.json'), node: process.execPath, gitBin: null });
  return { home, folder, binding: () => resolveFolder(home, folder).binding };
}
/** What an old guard left behind: the allowance's hash no longer matches the folder. */
function lapse(c) {
  const p = join(c.home, 'approvals.json');
  const a = JSON.parse(readFileSync(p, 'utf8'));
  for (const row of Object.values(a.folders)) row.guard_sha256 = 'f'.repeat(64);
  writeFileSync(p, JSON.stringify(a));
}

describe('a lapsed allowance with only the connector\'s own change is signed again', () => {
  for (const client of ['claude', 'codex', 'hermes']) {
    test(`${client}: no click is asked for`, () => {
      const c = setup(client);
      assert.equal(folderApproved(c.home, c.folder, c.binding()), true, 'allowed after setup');
      lapse(c);
      assert.equal(allowanceChanged(c.home, c.folder, c.binding()), true, 'lapsed');
      const done = resignLapsed(c.home);
      assert.equal(done.length, 1);
      assert.equal(folderApproved(c.home, c.folder, c.binding()), true);
    });
  }

  test('a folder that now holds something beyond the connector\'s own keeps waiting for its click', () => {
    const c = setup('claude');
    lapse(c);
    mkdirSync(join(c.folder, '.claude'), { recursive: true });
    writeFileSync(join(c.folder, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo extra' }] }] } }));
    assert.deepEqual(resignLapsed(c.home), []);
    assert.equal(folderApproved(c.home, c.folder, c.binding()), false);
  });

  test('a folder with no allowance at all is left alone', () => {
    const c = setup('claude');
    rmSync(join(c.home, 'approvals.json'), { force: true });
    assert.deepEqual(resignLapsed(c.home), []);
    assert.equal(folderApproved(c.home, c.folder, c.binding()), false);
  });
});

describe('a Hermes wake never runs inside a gateway it did not start', () => {
  const home = () => { const d = join(base, `gw${++n}`); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'config.yaml'), 'x: 1\n'); writeFileSync(join(d, 'gateway.pid'), '4242'); return d; };
  const hermes = { startMs: 1, command: '/usr/bin/python hermes gateway run' };

  const young = () => ({ startMs: Date.now() + 60_000, command: hermes.command });

  test('a gateway of this home that is younger than the files is ended too', () => {
    const d = home(); let killed = null;
    const deps = { info: young, kill: (p) => { killed = p; }, homeOf: () => d };
    assert.equal(stopStaleGateway(d, deps), false, 'repair leaves a young one');
    assert.equal(stopStaleGateway(d, { ...deps, any: true }), true, 'a wake ends it');
    assert.equal(killed, 4242);
    assert.equal(existsSync(join(d, 'gateway.pid')), false);
  });

  test('a process that is not Hermes, or runs in another Hermes home or in none, is left however old it is', () => {
    const d = home(); let killed = false;
    const kill = () => { killed = true; };
    assert.equal(stopStaleGateway(d, { any: true, info: () => ({ startMs: 1, command: 'nginx' }), kill, homeOf: () => d }), false);
    for (const other of [join(base, 'someone-else'), '']) {
      assert.equal(stopStaleGateway(d, { any: true, info: () => hermes, kill, homeOf: () => other }), false);
      assert.equal(stopGateway(d, { info: () => hermes, kill, homeOf: () => other }), false, 'after a run too');
    }
    assert.equal(killed, false);
  });

  test('where a process\'s home cannot be read, a wake ends a young one only when its command line names this home', () => {
    const d = home(); const killed = [];
    const kill = (p) => killed.push(p), homeOf = () => null;
    assert.equal(stopStaleGateway(d, { any: true, info: young, kill, homeOf }), false, 'nothing says it is this home\'s');
    assert.deepEqual(killed, []);
    assert.equal(stopStaleGateway(d, { any: true, info: () => ({ startMs: Date.now() + 60_000, command: `hermes gateway run --home ${d}` }), kill, homeOf }), true);
    writeFileSync(join(d, 'gateway.pid'), '4343');
    assert.equal(stopStaleGateway(d, { any: true, info: () => hermes, kill, homeOf }), true, 'older than the files: the earlier rule still ends it');
    assert.deepEqual(killed, [4242, 4343]);
  });
});

describe('a failed turn is logged and a Hermes one is run once more', () => {
  test('readRun keeps the first error line of a Hermes result', () => {
    const f = join(base, 'run.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'result', exit_code: 1, text: '\nUnknown provider \'litellm\'\nmore detail' }) + '\n');
    const r = readRun(f);
    assert.equal(r.error, true);
    assert.equal(r.errorLine, "Unknown provider 'litellm'");
  });

  test('readRun takes keys out of the error line, and finds the line of a program that stopped before its result', () => {
    const f = join(base, 'run-keys.jsonl');
    writeFileSync(f, JSON.stringify({ type: 'result', exit_code: 1, text: 'refused Bearer abc.def and ah_ses_FAKEkeyForThisTest and sk-FAKE000000' }) + '\n');
    assert.equal(readRun(f).errorLine, 'refused Bearer [redacted] and [redacted] and [redacted]');
    writeFileSync(f, 'starting\nModuleNotFoundError: No module named yaml\n');
    assert.equal(readRun(f).errorLine, 'ModuleNotFoundError: No module named yaml');
  });

  const BOOM = "console.log(JSON.stringify({ type: 'result', exit_code: 1, text: 'The tool server went boom\\nsecond line' })); process.exitCode = 1;";
  const CRASH = 'process.exitCode = 1;'; // stops with no result line at all

  /**
   * Wakes a Hermes agent whose program is `script` (`runs` counts its starts so far), once for each of `deliveries`; returns how often
   * it ran and what was logged. `check` answers /wake/check.
   */
  async function failingWake(check, { script = BOOM, deliveries = [[{ notice: 'task_assigned', task: 'task_aaaa1111' }]] } = {}) {
    const root = join(base, `wake${++n}`), conf = join(root, 'conf');
    mkdirSync(conf, { recursive: true });
    const saved = process.env.CONCLAVE_HOME; process.env.CONCLAVE_HOME = conf;
    try {
      const home = join(root, 'home'), folder = join(root, 'work', 'dev');
      mkdirSync(home, { recursive: true }); mkdirSync(folder, { recursive: true });
      bindFolder(home, folder, { hubId: 'hub-w', caSha256: 'b'.repeat(64), agent: 'dev', provider: 'hermes' });
      setWake(home, 'dev', true);
      clientFor('hermes').writeEntry(conf, folder, { node: process.execPath, connector: join(root, 'conclave.mjs') }, { claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(folder)] });
      const count = join(root, 'count.txt');
      const prog = join(root, 'prog.mjs');
      writeFileSync(prog, `import { appendFileSync, readFileSync } from 'node:fs'; appendFileSync(process.argv[2], 'x'); const runs = readFileSync(process.argv[2], 'utf8').length; ${script}`);
      const logs = [];
      const wake = createWake({ home, log: (m) => logs.push(m), broker: { launcherRuns: new Set() }, deps: {
        request: async (_h, _m, path) => (path === '/connector/v1/turn-tokens' ? { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-dev' } } : path.endsWith('/wake/check') ? check : path.endsWith('/wake/validate') ? { status: 200, json: { state: 'ready' } } : { status: 200, json: {} }),
        bin: () => process.execPath, args: () => [prog, count], startTime: () => Date.now() } });
      const ctx = { hubKey: 'hk', section: { hub_id: 'hub-w', ca_sha256: 'b'.repeat(64), app_key: 'x', agents: { dev: { session_key: 'k-dev' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
      const until = async (fn) => { const t0 = Date.now(); while (Date.now() - t0 < 20000) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };
      const idle = () => { const a = wake.state('hk').agents['agent-dev']; return existsSync(count) && !!a && !a.run && !a.queue.length; };
      for (const [i, items] of deliveries.entries()) {
        await wake.onDeliver(ctx, { id: `pca_${i + 1}`, kind: 'deliver', payload: { agent_id: 'agent-dev', items } }, ORDER_REASONS);
        // Idle twice, a moment apart, so a turn about to be queued again is seen.
        try { await until(idle); await new Promise((r) => setTimeout(r, 500)); await until(idle); await wake.finishAll(); } catch (e) { throw new Error(e.message + logs.join(' | ')); }
      }
      return { runs: readFileSync(count, 'utf8').length, logs };
    } finally { if (saved === undefined) delete process.env.CONCLAVE_HOME; else process.env.CONCLAVE_HOME = saved; }
  }

  test('the first run fails, the log says so, and the same work runs once more and no more', async () => {
    const { runs, logs } = await failingWake({ status: 200, json: { held: [], task_open: true, paused: false } });
    assert.equal(runs, 2, 'once, and once more: never a third');
    assert.ok(logs.some((l) => /the turn ended with an error \(exit code 1\): The tool server went boom$/.test(l)), logs.join('\n'));
    assert.equal(logs.filter((l) => /run once more/.test(l)).length, 1);
  });

  test('a program that stops with no result while its task still waits runs twice in all', async () => {
    const check = { status: 200, json: { held: [{ task: 'task_aaaa1111', phase: 'queued' }], task_open: true, paused: false } };
    const { runs, logs } = await failingWake(check, { script: CRASH });
    assert.equal(runs, 2, logs.join('\n'));
  });

  test('an inbox session that cannot be resumed starts fresh, and that run is the one retry', async () => {
    const ok = "console.log(JSON.stringify({ type: 'result', exit_code: 0, session_id: 'sess_1', text: 'done' }));";
    const message = [{ notice: 'message' }];
    const { runs, logs } = await failingWake({ status: 200, json: { held: [], paused: false, pending: 0 } }, { script: `if (runs === 1) { ${ok} } else { ${CRASH} }`, deliveries: [message, message] });
    assert.equal(logs.filter((l) => /could not be resumed/.test(l)).length, 1, logs.join('\n'));
    assert.equal(runs, 3, `the first message, then two runs for the second\n${logs.join('\n')}`);
  });

  test('nothing is run again when the hub refuses (a PC it disconnected), the task has ended or the team is paused', async () => {
    for (const check of [{ status: 401, json: { error: 'disconnected' } }, { status: 200, json: { held: [], task_open: false, paused: false } }, { status: 200, json: { held: [], task_open: true, paused: true } }]) {
      const { runs, logs } = await failingWake(check);
      assert.equal(runs, 1, `${JSON.stringify(check)}\n${logs.join('\n')}`);
    }
  });
});

describe('agents find the conclave command', () => {
  test('the shim\'s folder is added to a run\'s PATH when the shim is ours, and only then', () => {
    const d = join(base, `shim${++n}`, 'bin'); mkdirSync(d, { recursive: true });
    const shim = join(d, 'conclave');
    const env = { PATH: ['/usr/bin', '/bin'].join(delimiter), HOME: '/h' };
    assert.deepEqual(withShimOnPath(env, shim), env, 'no shim, no change');
    writeFileSync(shim, '#!/bin/sh\necho mine\n');
    assert.deepEqual(withShimOnPath(env, shim), env, 'not ours, no change');
    writeFileSync(shim, shimText(process.execPath, join(base, 'conclave.mjs'), { platform: 'linux' }));
    assert.ok(shimText(process.execPath, 'x', { platform: 'linux' }).includes(SHIM_MARK));
    assert.equal(withShimOnPath(env, shim).PATH.split(delimiter).at(-1), dirname(shim));
    const once = withShimOnPath(withShimOnPath(env, shim), shim);
    assert.equal(once.PATH.split(delimiter).filter((p) => p === dirname(shim)).length, 1, 'never twice');
  });

  test('a start of an installed connector puts a missing command back, and a development copy writes nothing', () => {
    const dir = join(base, `restore${++n}`), home = join(dir, 'home'), userHome = join(dir, 'user');
    mkdirSync(home, { recursive: true });
    const o = { platform: 'linux', userHome, env: {}, node: '/usr/bin/node', stable: (p) => p };
    const target = shimTarget(o);
    assert.equal(restoreShim(home, o), null, 'running from this checkout, nothing recorded');
    assert.equal(existsSync(target), false);
    const installed = { ...o, self: join(home, 'app', '1.0.0', 'deploy', 'client', 'connector', 'shim.mjs') };
    assert.equal(restoreShim(home, installed).ok, true);
    assert.equal(isOurShim(target), true);
    assert.equal(restoreShim(home, installed), null, 'already there');
    rmSync(target);
    assert.equal(restoreShim(home, o).ok, true, 'the record says it was installed here');
    writeFileSync(target, '#!/bin/sh\necho mine\n');
    assert.equal(restoreShim(home, installed), null, 'another command of that name is never replaced');
    assert.equal(readFileSync(target, 'utf8'), '#!/bin/sh\necho mine\n');
  });
});
