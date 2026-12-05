// A woken Claude Code turn that cannot sign in: the log says why and what to run, the hub is told it is the PC's problem, and the
// work waits instead of being tried again. Temporary folders only; node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = mkdtempSync(join(tmpdir(), 'cn-signin-'));
process.env.CONCLAVE_KEY_STORE = 'file';
const { createWake, readRun, setWake } = await import('./connector/wake.mjs');
const { bindFolder } = await import('./connector/registry.mjs');
const { clientFor } = await import('./connector/clients/index.mjs');
const { ORDER_REASONS } = await import('./connector/orders.mjs');
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

// What Claude Code 2.1 prints in stream-json when nobody is signed in (it exits with code 1).
const SAID = 'Not logged in · Please run /login';
const SIGNED_OUT = [
  { type: 'system', subtype: 'init', session_id: 'sess_out', apiKeySource: 'none' },
  { type: 'assistant', session_id: 'sess_out', error: 'authentication_failed', parent_tool_use_id: null, message: { model: '<synthetic>', content: [{ type: 'text', text: SAID }] } },
  { type: 'result', subtype: 'success', is_error: true, session_id: 'sess_out', result: SAID, usage: { input_tokens: 0, output_tokens: 0 }, permission_denials: [] },
];
const WORKED = [{ type: 'result', subtype: 'success', is_error: false, session_id: 'sess_ok', result: 'done', permission_denials: [] }];
const read = (lines) => { const f = join(base, `run${++n}.jsonl`); writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n'); return readRun(f); };

describe('reading a Claude Code run', () => {
  test('a turn that is not signed in says so, in Claude Code\'s own words', () => {
    const r = read(SIGNED_OUT);
    assert.equal(r.failure, 'signed_out');
    assert.equal(r.error, true);
    assert.equal(r.errorLine, SAID);
  });

  test('either sign is enough: the event\'s mark, or the failed result\'s words', () => {
    assert.equal(read([SIGNED_OUT[1], { type: 'result', is_error: true, result: 'API Error: 401' }]).failure, 'signed_out');
    assert.equal(read([SIGNED_OUT[2]]).failure, 'signed_out');
    assert.equal(read([SIGNED_OUT[1]]).errorLine, 'authentication failed', 'a run cut off before its result');
  });

  test('another failure keeps its reason for the log, with keys taken out, and is not a sign-in problem', () => {
    const r = read([{ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500 for sk-FAKE000000\nmore' }]);
    assert.equal(r.errorLine, 'API Error: 500 for [redacted]');
    assert.equal(r.failure, undefined);
    assert.equal(read([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['the tool server stopped'] }]).errorLine, 'the tool server stopped');
    assert.equal(read([{ type: 'result', subtype: 'error_max_turns', is_error: true }]).errorLine, 'error_max_turns');
  });

  test('a turn that worked is not read, whatever its words or a subagent\'s trouble', () => {
    const r = read([{ ...SIGNED_OUT[1], parent_tool_use_id: 'toolu_1' }, { type: 'result', is_error: false, result: 'The log said: Not logged in · Please run /login' }]);
    assert.equal(r.failure, undefined);
    assert.equal(r.errorLine, undefined);
    assert.equal(read([SIGNED_OUT[1], ...WORKED]).failure, undefined, 'signed in again before the end');
  });
});

describe('the sign-in command', () => {
  const claude = clientFor('claude');
  const prog = { file: '/home/u/.claude/remote/ccd-cli/2.1.331', prefix: [] };
  test('names the program the wake starts', () => {
    assert.equal(claude.signInLine(prog, undefined, { win: false }), "'/home/u/.claude/remote/ccd-cli/2.1.331' auth login");
    assert.equal(claude.signInLine({ file: 'C:\\node.exe', prefix: ['C:\\cli.js'] }, undefined, { win: true }), '& "C:\\node.exe" "C:\\cli.js" auth login');
    assert.equal(claude.signInLine(null, undefined, { win: false }), 'claude auth login');
  });
  test('sets the account profile\'s folder first', () => {
    assert.equal(claude.signInLine(prog, '/p/work', { win: false }), "CLAUDE_CONFIG_DIR='/p/work' '/home/u/.claude/remote/ccd-cli/2.1.331' auth login");
    assert.equal(claude.signInLine(null, 'C:\\p\\work', { win: true }), '$env:CLAUDE_CONFIG_DIR="C:\\p\\work"; claude auth login');
  });
});

describe('a signed-out PC holds the work', () => {
  const task = 'task_aaaa1111';
  const waits = { held: [{ task, phase: 'queued' }], task_open: true, paused: false, pending: 1 };

  /** Two Claude agents on one PC. The program fails as signed out until `signIn()`; `runs()` lists who it started for. */
  function pc({ olderHub = false, check = waits } = {}) {
    const root = join(base, `pc${++n}`), home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    for (const label of ['dev', 'rev']) {
      const folder = join(root, 'work', label);
      mkdirSync(folder, { recursive: true });
      bindFolder(home, folder, { hubId: 'hub-s', caSha256: 'c'.repeat(64), agent: label, provider: 'claude' });
      setWake(home, label, true);
    }
    const count = join(root, 'count.txt'), flag = join(root, 'signed-in'), prog = join(root, 'prog.mjs');
    writeFileSync(prog, `import { appendFileSync, existsSync } from 'node:fs'; import { basename } from 'node:path';
appendFileSync(${JSON.stringify(count)}, basename(process.cwd()) + '\\n');
const ok = existsSync(${JSON.stringify(flag)});
for (const l of ok ? ${JSON.stringify(WORKED)} : ${JSON.stringify(SIGNED_OUT)}) console.log(JSON.stringify(l));
process.exitCode = ok ? 0 : 1;`);
    const logs = [], reports = [], answered = [];
    let missing = false; // while true, Claude Code is not found, so no turn can start
    const make = () => createWake({ home, log: (m) => logs.push(m), broker: { launcherRuns: new Set() }, deps: {
      request: async (_h, _m, path, o) => {
        const order = /pca_\d+/.exec(path)?.[0];
        if (order) answered.push([order, o.body.state]);
        if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: `agent-${o.body.session_key.slice(2)}` } };
        if (path.endsWith('/wake/check')) return { status: 200, json: existsSync(flag) ? { held: [], task_open: true, paused: false, pending: 0 } : check };
        if (path.endsWith('/wake/validate')) return { status: 200, json: { state: 'ready' } };
        if (path.endsWith('/wake/report')) { reports.push(o.body); return { status: olderHub && o.body.problem === 'claude_signed_out' ? 400 : 200, json: {} }; }
        return { status: 200, json: {} };
      },
      bin: () => (missing ? null : process.execPath), program: () => null, args: () => [prog], startTime: () => Date.now() } });
    const ctx = { hubKey: 'hk', section: { hub_id: 'hub-s', ca_sha256: 'c'.repeat(64), app_key: 'x', agents: { dev: { session_key: 'k-dev' }, rev: { session_key: 'k-rev' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
    const runs = () => (existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n') : []);
    let wake = make(), order = 0;
    /** Waits until `total` runs have started and ended, then a moment more so a run that should not start is seen. */
    const settle = async (total) => {
      const idle = () => runs().length >= total && Object.values(wake.state('hk').agents).every((a) => !a.run);
      const t0 = Date.now();
      for (let i = 0; i < 2; i++) {
        while (!idle()) { if (Date.now() - t0 > 20000) throw new Error(`timed out\n${logs.join('\n')}`); await new Promise((r) => setTimeout(r, 25)); }
        await new Promise((r) => setTimeout(r, 400)); await wake.finishAll();
      }
    };
    return {
      logs, reports, answered, runs, settle, ctx,
      lose: (v) => { missing = v; },
      get wake() { return wake; },
      restart: () => { wake = make(); return wake.adopt(ctx); },
      signIn: () => writeFileSync(flag, ''),
      deliver: (label, items = [{ notice: 'task_assigned', task }]) => wake.onDeliver(ctx, { id: `pca_${++order}`, kind: 'deliver', payload: { agent_id: `agent-${label}`, items } }, ORDER_REASONS),
      agent: (label) => wake.state('hk').agents[`agent-${label}`],
    };
  }
  const saved = process.env.CONCLAVE_HOME;
  const inHome = async (fn) => { process.env.CONCLAVE_HOME = join(base, `conf${++n}`); mkdirSync(process.env.CONCLAVE_HOME, { recursive: true }); try { await fn(); } finally { if (saved === undefined) delete process.env.CONCLAVE_HOME; else process.env.CONCLAVE_HOME = saved; } };

  test('one run: the log says why and what to run, the hub hears claude_signed_out, and nothing tries again by itself', () => inHome(async () => {
    const p = pc();
    await p.deliver('dev'); await p.settle(1);
    await p.wake.tick(p.ctx); await p.wake.tick(p.ctx); await p.settle(1);
    assert.deepEqual(p.runs(), ['dev'], p.logs.join('\n'));
    assert.ok(p.logs.some((l) => l === `wake: dev: the turn ended with an error (exit code 1): ${SAID}`), p.logs.join('\n'));
    assert.ok(p.logs.some((l) => /Claude Code is not signed in on this PC.*auth login/.test(l)), p.logs.join('\n'));
    assert.ok(!p.logs.some((l) => /still waits on it/.test(l)), 'not counted against the task');
    const first = p.reports.find((report) => report.state === 'running');
    assert.ok(first?.run);
    assert.deepEqual(p.reports.at(-1), { agent_id: 'agent-dev', state: 'ended', run: first.run, problem: 'claude_signed_out' });
    const a = p.agent('dev');
    assert.equal(a.queue.length, 1);
    assert.equal(a.queue[0].task, task);
    assert.equal(a.queue[0].tries, 0);
    assert.deepEqual(a.sessions, {}, 'the session nothing happened in is not kept');
  }));

  test('new work is one more try, and joins the work that waits', () => inHome(async () => {
    const p = pc();
    await p.deliver('dev'); await p.settle(1);
    await p.deliver('dev', [{ notice: 'changes_requested', task }]); await p.settle(2);
    assert.equal(p.runs().length, 2, p.logs.join('\n'));
    assert.equal(p.agent('dev').queue.length, 1);
    assert.deepEqual(p.agent('dev').queue[0].items.map((i) => i.notice), ['task_assigned', 'changes_requested']);
  }));

  test('orders that arrive while the turn cannot start are each answered', () => inHome(async () => {
    const p = pc();
    await p.deliver('dev'); await p.settle(1);
    p.lose(true);
    await p.deliver('dev'); await p.deliver('dev', [{ notice: 'changes_requested', task }]);
    await p.wake.tick(p.ctx);
    assert.deepEqual(p.agent('dev').queue.map((w) => w.order), ['pca_2', 'pca_3'], p.logs.join('\n'));
    p.lose(false); p.signIn();
    await p.wake.tick(p.ctx); await p.settle(2);
    await p.wake.tick(p.ctx); await p.settle(3);
    assert.deepEqual(p.answered.map(([id, state]) => `${id} ${state}`), ['pca_1 done', 'pca_2 done', 'pca_3 done'], p.logs.join('\n'));
  }));

  test('a paused team: the hub still hears why the turn ended, and the log promises no new try', () => inHome(async () => {
    const p = pc({ check: { ...waits, paused: true } });
    await p.deliver('dev'); await p.settle(1);
    assert.equal(p.reports.at(-1).problem, 'claude_signed_out');
    assert.deepEqual(p.agent('dev').queue, []);
    assert.ok(p.logs.some((l) => /auth login \(the team is paused, so nothing waits\)$/.test(l)), p.logs.join('\n'));
  }));

  test('a restart clears the hub\'s "not signed in" for an agent with nothing left to try', () => inHome(async () => {
    const p = pc({ check: { held: [], task_open: false, paused: false, pending: 0 } });
    await p.deliver('dev'); await p.settle(1);
    assert.deepEqual(p.agent('dev').queue, []);
    assert.equal(p.reports.at(-1).problem, 'claude_signed_out');
    await p.restart();
    assert.deepEqual(p.reports.at(-1), { agent_id: 'agent-dev', state: 'ended' });
    assert.equal(p.runs().length, 1);
  }));

  test('a restart is one more try', () => inHome(async () => {
    const p = pc();
    await p.deliver('dev'); await p.settle(1);
    await p.restart();
    await p.wake.tick(p.ctx); await p.settle(2);
    await p.wake.tick(p.ctx); await p.settle(2);
    assert.equal(p.runs().length, 2, p.logs.join('\n'));
  }));

  test('once signed in, the next turn runs the held work, and the other agents held with it carry on', () => inHome(async () => {
    const p = pc();
    await p.deliver('dev'); await p.settle(1);
    await p.deliver('rev'); await p.settle(2);
    p.signIn();
    await p.deliver('dev'); await p.settle(4);
    assert.deepEqual(p.runs(), ['dev', 'rev', 'dev', 'rev'], p.logs.join('\n'));
    for (const label of ['dev', 'rev']) {
      assert.equal(p.agent(label).signed_out, undefined);
      assert.deepEqual(p.agent(label).queue, []);
      assert.equal(p.reports.filter((r) => r.agent_id === `agent-${label}`).at(-1).problem, undefined);
    }
  }));

  test('a hub that does not know the problem still hears that the run ended', () => inHome(async () => {
    const p = pc({ olderHub: true });
    await p.deliver('dev'); await p.settle(1);
    const first = p.reports.find((report) => report.state === 'running');
    assert.ok(first?.run);
    assert.deepEqual(p.reports.slice(-2), [{ agent_id: 'agent-dev', state: 'ended', run: first.run, problem: 'claude_signed_out' },
      { agent_id: 'agent-dev', state: 'ended', run: first.run }]);
  }));
});
