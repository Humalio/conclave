// The connector asks the Claude Code (or Codex) that wakes start whether it is signed in, at start and every few minutes, with no
// model call: setup and the connector's screen say what to run, the hub hears the result, and it clears by itself
// once the PC user signs in. Temporary folders only; node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = mkdtempSync(join(tmpdir(), 'cn-signin-check-'));
process.env.CONCLAVE_KEY_STORE = 'file';
const { checkSignIn, readStatus, runStatus, programSource, checkFolders, signInProblems, saveSignIn, SIGNIN_CHECK_MS } = await import('./connector/signin.mjs');
const { createWake, setWake } = await import('./connector/wake.mjs');
const { bindFolder, allBindings } = await import('./connector/registry.mjs');
const { ORDER_REASONS } = await import('./connector/orders.mjs');
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

// What `claude auth status` prints (Claude Code 2.1.328): JSON, exit code 1 when nobody is signed in.
const OUT = { status: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }) };
const IN = { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }) };
const PATH_CLI = { file: '/home/u/.local/bin/claude', prefix: [] };
const DESKTOP = { file: 'C:\\Users\\u\\AppData\\Local\\Packages\\Claude-Data\\anthropicpbc.claude_fnn82j28hfe8t\\claude-code\\2.1.3\\b1\\claude.exe', prefix: [] };
const asked = [];
const answer = (r) => async (file, args, env) => { asked.push({ file, args, env }); return r; };

describe('one check', () => {
  test('signed in: nothing to say', async () => {
    const r = await checkSignIn('claude', PATH_CLI, {}, { run: answer(IN), user: 'ana' });
    assert.deepEqual([r.state, r.source, r.line], ['signed_in', 'path', null]);
    assert.deepEqual(asked.at(-1).args, ['auth', 'status'], 'the status command, never a model call');
  });

  test('signed out: one line with the command to run, as whom, and which Claude Code wakes use', async () => {
    const r = await checkSignIn('claude', PATH_CLI, { CLAUDE_CONFIG_DIR: '/p/work' }, { run: answer(OUT), user: 'ana', win: false });
    assert.equal(r.state, 'signed_out');
    assert.equal(r.command, "CLAUDE_CONFIG_DIR='/p/work' '/home/u/.local/bin/claude' auth login", 'the account profile is part of the command');
    assert.equal(asked.at(-1).env.CLAUDE_CONFIG_DIR, '/p/work', 'asked with the run\'s own profile');
    assert.match(r.line, /^Claude isn't signed in on this PC: run `.*auth login` as ana, then wakes work\. Wakes use the Claude Code CLI on PATH, which has its own sign-in\.$/);
  });

  test('the copy bundled with Claude Desktop, or the one named in the settings, is said by name', async () => {
    assert.equal(programSource(DESKTOP.file), 'desktop');
    assert.equal(programSource('/home/u/.claude/remote/ccd-cli/2.1.331'), 'desktop');
    assert.equal(programSource(PATH_CLI.file), 'path');
    assert.equal(programSource(PATH_CLI.file, { setting: true }), 'setting');
    assert.match((await checkSignIn('claude', DESKTOP, {}, { run: answer(OUT), user: 'ana' })).line, /Wakes use the copy of Claude Code bundled with Claude Desktop, which has its own sign-in\.$/);
    assert.match((await checkSignIn('claude', PATH_CLI, {}, { run: answer(OUT), user: 'ana', setting: true })).line, /Wakes use the Claude Code named in conclave settings claude-path/);
  });

  test('no Claude Code where the connector looks, or a program that is gone: missing, with what to do', async () => {
    const none = await checkSignIn('claude', null, {}, { run: answer(IN) });
    assert.equal(none.state, 'missing');
    assert.match(none.line, /Claude Code is not installed where the connector looks.*conclave settings claude-path/);
    const gone = await checkSignIn('claude', PATH_CLI, {}, { run: async () => ({ status: null, stdout: '', missing: true }) });
    assert.equal(gone.state, 'missing');
  });

  test('an answer it cannot read (an older CLI, a timeout) is unknown, never "signed out"', async () => {
    assert.equal(readStatus('claude', { status: 1, stdout: 'error: unknown command auth' }), 'unknown');
    assert.equal(readStatus('claude', { status: null, stdout: '' }), 'unknown');
    assert.equal(readStatus('claude', { status: 1, stdout: 'Login: Expired — log in again' }), 'signed_out');
    assert.equal((await checkSignIn('claude', PATH_CLI, {}, { run: answer({ status: null, stdout: '' }) })).line, null);
  });

  test('Codex: `codex login status`, and its own line', async () => {
    const r = await checkSignIn('codex', { file: '/usr/bin/codex', prefix: [] }, {}, { run: answer({ status: 1, stderr: 'Not logged in\n' }), user: 'ana', win: false });
    assert.deepEqual(asked.at(-1).args, ['login', 'status']);
    assert.match(r.line, /^Codex isn't signed in on this PC: run `\/usr\/bin\/codex login` as ana, then wakes work\.$/);
    assert.equal(readStatus('codex', { status: 0, stderr: 'Logged in using ChatGPT\n' }), 'signed_in');
  });

  test('the real run reads what the program prints and its exit code', async () => {
    const prog = join(base, 'status.mjs');
    writeFileSync(prog, `console.log(JSON.stringify({ loggedIn: process.argv.slice(2).join(' ') === 'auth status' && !!process.env.SIGNED }));`);
    assert.equal((await checkSignIn('claude', { file: process.execPath, prefix: [prog] }, { ...process.env, SIGNED: '1' })).state, 'signed_in');
    assert.equal((await checkSignIn('claude', { file: process.execPath, prefix: [prog] }, { PATH: process.env.PATH ?? '' })).state, 'signed_out');
    const codex = join(base, 'codex-status.mjs');
    writeFileSync(codex, "console.error('Not logged in'); process.exitCode = 1;");
    const codexResult = await checkSignIn('codex', { file: process.execPath, prefix: [codex] }, process.env);
    assert.equal(codexResult.state, 'signed_out');
    assert.match(codexResult.line, /Codex isn't signed in/);
    assert.equal((await runStatus(join(base, 'no-such-program'), [], {})).missing, true);
  });
});

describe('setup and the screen', () => {
  test('setup checks each program and profile once, for the folders whose wake is on', async () => {
    const home = join(base, `setup${++n}`);
    mkdirSync(home, { recursive: true });
    for (const [label, provider] of [['dev', 'claude'], ['rev', 'claude'], ['cx', 'codex'], ['off', 'claude']]) {
      const folder = join(home, 'work', label);
      mkdirSync(folder, { recursive: true });
      bindFolder(home, folder, { hubId: 'hub-s', caSha256: 'c'.repeat(64), agent: label, provider });
    }
    const progs = { claude: PATH_CLI, codex: { file: '/usr/bin/codex', prefix: [] } };
    const checks = await checkFolders(home, allBindings(home), { programOf: (p) => progs[p], envOf: () => ({}), enabled: (b) => b.agent !== 'off',
      run: async (file) => (file === PATH_CLI.file ? OUT : { status: 0, stdout: 'Logged in using ChatGPT' }) });
    assert.deepEqual(checks.map((c) => [c.provider, c.state]), [['claude', 'signed_out'], ['codex', 'signed_in']]);
  });

  test('the screen lists each problem of the last check once, and nothing once it clears', () => {
    const home = join(base, `screen${++n}`);
    mkdirSync(home, { recursive: true });
    const line = "Claude isn't signed in on this PC: run `claude auth login` as ana, then wakes work.";
    saveSignIn(home, 'hk1', 1, [{ provider: 'claude', state: 'signed_out', command: 'claude auth login', line }]);
    saveSignIn(home, 'hk2', 1, [{ provider: 'claude', state: 'signed_out', command: 'claude auth login', line }, { provider: 'codex', state: 'signed_in', line: null }]);
    assert.deepEqual(signInProblems(home).map((c) => c.line), [line]);
    saveSignIn(home, 'hk1', 2, []); saveSignIn(home, 'hk2', 2, []);
    assert.deepEqual(signInProblems(home), []);
  });
});

describe('the wake checks at start and every few minutes', () => {
  /** Two Claude agents and one Codex agent on one PC; `signedIn` is what the check answers, `clock` the wake's time. */
  function pc({ beforeAuth } = {}) {
    const root = join(base, `pc${++n}`), home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    for (const [label, provider] of [['dev', 'claude'], ['rev', 'claude'], ['cx', 'codex']]) {
      const folder = join(root, 'work', label);
      mkdirSync(folder, { recursive: true });
      bindFolder(home, folder, { hubId: 'hub-s', caSha256: 'c'.repeat(64), agent: label, provider });
      setWake(home, label, true);
    }
    // The turn a wake starts: it works once signed in, and says "not logged in" before that.
    const count = join(root, 'count.txt'), prog = join(root, 'prog.mjs'), flag = join(root, 'signed-in');
    writeFileSync(prog, `import { appendFileSync, existsSync } from 'node:fs'; import { basename } from 'node:path';
appendFileSync(${JSON.stringify(count)}, basename(process.cwd()) + '\\n');
const ok = existsSync(${JSON.stringify(flag)});
console.log(JSON.stringify(ok ? { type: 'result', is_error: false, result: 'done', permission_denials: [] } : { type: 'result', is_error: true, result: 'Not logged in · Please run /login' }));
process.exitCode = ok ? 0 : 1;`);
    const s = { logs: [], reports: [], checks: [], clock: 1_000_000, signedIn: false, codexIn: false };
    const wake = createWake({ home, log: (m) => s.logs.push(m), broker: { launcherRuns: new Set() }, deps: {
      now: () => s.clock,
      request: async (_h, _m, path, o) => {
        if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: `agent-${o.body.session_key.slice(2)}` } };
        if (path.endsWith('/wake/check')) return { status: 200, json: { held: [], task_open: true, paused: false, pending: 0 } };
        if (path.endsWith('/wake/validate')) return { status: 200, json: { state: 'ready' } };
        if (path.endsWith('/wake/report')) { s.reports.push(o.body); return { status: 200, json: {} }; }
        return { status: 200, json: {} };
      },
      bin: () => process.execPath, args: () => [prog], startTime: () => Date.now(),
      signIn: async (provider) => { s.checks.push(provider); await beforeAuth?.(); const ok = provider === 'codex' ? s.codexIn : s.signedIn;
        return ok ? { provider, source: 'path', state: 'signed_in', command: 'claude auth login', line: null }
          : { provider, source: 'path', state: 'signed_out', command: `${provider} login`, line: `${provider === 'codex' ? 'Codex' : 'Claude'} isn't signed in on this PC` }; },
    } });
    const ctx = { hubKey: 'hk', section: { hub_id: 'hub-s', ca_sha256: 'c'.repeat(64), app_key: 'x', agents: { dev: { session_key: 'k-dev' }, rev: { session_key: 'k-rev' }, cx: { session_key: 'k-cx' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
    const runs = () => (existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n') : []);
    const settle = async (total) => {
      const t0 = Date.now();
      while (runs().length < total || Object.values(wake.state('hk').agents).some((a) => a.run)) { if (Date.now() - t0 > 20000) throw new Error(`timed out\n${s.logs.join('\n')}`); await new Promise((r) => setTimeout(r, 25)); }
      await new Promise((r) => setTimeout(r, 300)); await wake.finishAll();
    };
    const checked = async () => {
      const file = join(home, 'signin.json');
      const deadline = Date.now() + 2_000;
      while (!existsSync(file) || JSON.parse(readFileSync(file, 'utf8')).hubs.hk.at !== s.clock) {
        assert.ok(Date.now() < deadline, 'sign-in check finished');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    return { s, wake, ctx, home, runs, settle, checked, agent: (l) => wake.state('hk').agents[`agent-${l}`], last: (l) => s.reports.filter((r) => r.agent_id === `agent-${l}`).at(-1),
      signIn: () => { s.signedIn = true; writeFileSync(flag, ''); },
      deliver: (label, id) => wake.onDeliver(ctx, { id, kind: 'deliver', payload: { agent_id: `agent-${label}`, items: [{ notice: 'task_assigned', task: 'task_aaaa1111' }] } }, ORDER_REASONS) };
  }

  test('the startup check reports signed-out Claude Code to the hub and keeps the Codex warning local', async () => {
    const p = pc();
    await p.wake.adopt(p.ctx);
    await p.checked();
    for (const l of ['dev', 'rev']) {
      assert.deepEqual(p.last(l), { agent_id: `agent-${l}`, state: 'ended', problem: 'claude_signed_out' });
      assert.equal(p.agent(l).signed_out.checked, true);
    }
    assert.equal(p.last('cx'), undefined, 'the hub has no Codex sign-in problem to hear');
    assert.deepEqual(p.s.checks.sort(), ['claude', 'codex'], 'one check per program and profile, not per agent');
    assert.deepEqual(signInProblems(p.home).map((c) => c.provider).sort(), ['claude', 'codex']);
    assert.deepEqual(p.runs(), []);
    assert.ok(p.s.logs.some((l) => l === "wake: dev: Claude isn't signed in on this PC"), p.s.logs.join('\n'));
  });

  test('it asks again only every few minutes, and a sign-in clears the warning by itself, with no restart', async () => {
    const p = pc();
    await p.wake.adopt(p.ctx);
    await p.checked();
    const reports = p.s.reports.length;
    p.s.clock += SIGNIN_CHECK_MS - 1;
    await p.wake.tick(p.ctx);
    assert.equal(p.s.checks.length, 2, 'not asked again yet');
    assert.equal(p.s.reports.length, reports, 'and nothing said again');
    p.s.signedIn = true;
    p.s.clock += 1;
    await p.wake.tick(p.ctx);
    await p.checked();
    for (const l of ['dev', 'rev']) {
      assert.deepEqual(p.last(l), { agent_id: `agent-${l}`, state: 'ended' }, 'the hub\'s warning clears');
      assert.equal(p.agent(l).signed_out, undefined);
    }
    assert.deepEqual(signInProblems(p.home).map((c) => c.provider), ['codex']);
  });

  test('work held while signed out starts once the check sees the sign-in', async () => {
    const p = pc();
    await p.wake.adopt(p.ctx);
    await p.checked();
    await p.deliver('dev', 'pca_1');   // new work is one more try: it fails signed out and is held
    await p.settle(1);
    assert.equal(p.agent('dev').queue.length, 1, p.s.logs.join('\n'));
    assert.equal(p.last('dev').problem, 'claude_signed_out');
    p.signIn();
    p.s.clock += SIGNIN_CHECK_MS;
    await p.wake.tick(p.ctx);
    await p.settle(2);
    assert.deepEqual(p.runs(), ['dev', 'dev'], p.s.logs.join('\n'));
    assert.deepEqual(p.agent('dev').queue, []);
  });

  test('slow probes run together while startup and tick remain responsive', { timeout: 2_000 }, async () => {
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const p = pc({ beforeAuth: () => blocked });
    try {
      await p.wake.adopt(p.ctx);
      await p.wake.tick(p.ctx);
      const deadline = Date.now() + 1_000;
      while (p.s.checks.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(p.s.checks.sort(), ['claude', 'codex'], 'both probes can start before either completes');
      assert.deepEqual(p.s.reports, []);
      p.s.clock += SIGNIN_CHECK_MS;
      await p.wake.tick(p.ctx);
      assert.equal(p.s.checks.length, 2, 'at most one check per hub can be in flight');
    } finally { release(); }
    p.s.clock -= SIGNIN_CHECK_MS;
    await p.checked();
  });
});
