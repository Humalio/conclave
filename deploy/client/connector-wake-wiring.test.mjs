// The wake on its real wiring (docs/connector.md, "The wake"): (13) a refused renewal ends a woken run and scans its transcript, through
// the worker's own wiring of the real broker and the real wake, killing the whole process tree; (15) the real launch builds its command
// line with the absolute-path lookup that leaves the agent's folder out, and carries no permission-bypass or sandbox flag.
// Only the hub (a throwaway TLS stub), the clock-free pieces and the spawn of the last test are replaced. Temporary homes only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { registerFolder } from './connector/register.mjs';
import { resolveFolder } from './connector/registry.mjs';
import { startBroker, askBroker } from './connector/broker.mjs';
import { approveFolderByConnector } from './connector/approvals.mjs';
import { createWake, setWake } from './connector/wake.mjs';
import { wireRefusal } from './connector/worker.mjs';
import { alive } from './connector/run.mjs';
import { canonicalFolder, pathKey, WIN } from './connector/paths.mjs';
import { ORDER_REASONS } from './connector/orders.mjs';
import { addWorkFolder, setWakeBaseline, wakeBaseline } from './connector/workaccess.mjs';
import { guardHash, guardItems } from './connector/guard.mjs';
import './connector/clients/index.mjs';
import { rulePath } from './connector/clients/claude.mjs';

process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-')); // the Codex user config the connector writes trust to
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-wire-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const APP = 'ah_app_FAKEappKEYforWIRINGtests00001', SES = 'ah_ses_FAKEsessionKEYforWIRING000001';
const TASK = 'task_wire1111';
const until = async (fn, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };

/** A stub hub over HTTPS for the broker's turn-token routes. */
function stubHub(pki) {
  const hub = { issued: new Set(), issueBodies: [], revoked: [], n: 0 };
  hub.server = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}'), json = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (req.url === '/mcp') {
        const result = msg.method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'stub', version: '1' } } : { tools: [] };
        return json(200, { jsonrpc: '2.0', id: msg.id, result });
      }
      const act = req.url.slice('/connector/v1/turn-tokens'.length).replace(/^\//, '') || 'issue';
      if (act === 'issue') { const t = `tok-${++hub.n}`; hub.issued.add(t); hub.issueBodies.push(msg); return json(200, { token: t, agent_id: 'agent-w', label: 'Wire agent', expires_at: Date.now() + 900_000 }); }
      if (act === 'renew' && hub.renewStatus) return json(hub.renewStatus, {});
      if (act === 'renew') return hub.issued.has(msg.token) ? json(200, { expires_at: Date.now() + 900_000 }) : json(404, { error: 'unknown' });
      if (act === 'revoke') { const ended = hub.issued.delete(msg.token); hub.revoked.push({ token: msg.token, reason: msg.reason }); return json(200, { ended }); }
      return json(404, {});
    });
  });
  return new Promise((ok) => hub.server.listen(0, '127.0.0.1', () => { hub.origin = `https://127.0.0.1:${hub.server.address().port}`; hub.close = () => new Promise((r) => hub.server.close(r)); ok(hub); }));
}

/** A home with one hub, one registered agent folder `dev`, and the wake switched on for it. */
function world(pki, hub) {
  const base = mk(), home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  const folder = join(base, 'agent'); mkdirSync(folder);
  const hubKey = putHub(home, { hubId: 'hub-wire', origin: hub.origin, caPem: pki.caPem, appKey: APP });
  putAgentKey(home, hubKey, 'dev', SES);
  writeFileSync(join(home, 'conclave.mjs'), '');
  registerFolder(home, folder, { hubId: 'hub-wire', caSha256: caFingerprint(pki.caPem), agent: 'dev', claudeJson: join(base, 'claude.json'), win: WIN });
  setWake(home, 'dev', true);
  const canon = canonicalFolder(folder);
  const section = { hub_id: 'hub-wire', ca_sha256: caFingerprint(pki.caPem), app_key: APP, agents: { dev: { session_key: SES } } };
  const ctx = { hubKey, section, hub: { origin: hub.origin }, auth: {} };
  return { base, home, folder: canon, hubKey, section, ctx };
}
const order = (n, items) => ({ id: `pca_${n}`, kind: 'deliver', payload: { agent_id: 'agent-w', items } });

describe('a refused renewal ends a woken run, through the worker\'s wiring', () => {
  test('the whole process tree stops, the wake reports it stopped, and the transcript is scanned for a key', async () => {
    const pki = testCa('Wire CA'), hub = await stubHub(pki);
    const w = world(pki, hub);
    const lines = [];
    // The program: a parent that starts a child of its own, records both process ids, and waits (a tool the run is in the middle of).
    const prog = join(w.base, 'hang.mjs'), pids = join(w.base, 'pids.json');
    writeFileSync(prog, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pids)}, JSON.stringify({ parent: process.pid, child: kid.pid }));
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-wire' }) + '\\n'); setInterval(() => {}, 1000);`);
    const sent = [];
    let admission;
    w.ctx.wakeBudget = true;
    const stubReq = async (_h, _m, path, o = {}) => {
      sent.push(path);
      if (path.endsWith('/wake/admit')) {
        admission = o.body.run;
        return { status: 200, json: { state: 'admitted', input_cap: null, deadline: null, task_token: true } };
      }
      if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-w' } };
      return { status: 200, json: path.endsWith('/wake/check') ? { held: [], task_open: true, paused: false } : path.endsWith('/wake/validate') ? { state: 'ready' } : {} };
    };
    approveFolderByConnector(w.home, w.folder, resolveFolder(w.home, w.folder).binding);
    const broker = await startBroker({ home: w.home, log: (m) => lines.push(m), deps: { renewMs: 3_600_000 } });
    const wake = createWake({ home: w.home, log: () => {}, broker, deps: { request: stubReq, bin: () => process.execPath, args: () => [prog] } });
    wireRefusal(broker, wake); // the worker's own wiring (worker.mjs)
    try {
      assert.equal((await wake.onDeliver(w.ctx, order(1, [{ notice: 'task_assigned', task: TASK }]), ORDER_REASONS)).state, 'reported');
      await until(() => existsSync(pids));
      const { parent, child } = JSON.parse(readFileSync(pids, 'utf8'));
      assert.ok(alive(parent) && alive(child), 'the run and its child are up');
      // The run asks the broker for its turn token (as its hook does), and leaves a transcript holding a key.
      assert.equal((await askBroker(w.home, { op: 'turn', folder: w.folder, pid: parent })).ok, true);
      assert.match(admission, /^[a-f0-9-]{36}$/);
      assert.equal(hub.issueBodies.at(-1).task_launch, admission);
      // A run the connector started says what it may do with its key: here no shell and no work folder (migration 0271).
      assert.deepEqual(hub.issueBodies.at(-1).access, { shell: false, folders: false });
      const t = join(w.base, 'transcript.jsonl');
      writeFileSync(t, JSON.stringify({ role: 'assistant', text: `here is the key ${SES}` }) + '\n');
      await askBroker(w.home, { op: 'transcript', folder: w.folder, path: t });
      const revoked = hub.revoked.length;
      for (const status of [408, 429]) {
        hub.renewStatus = status;
        await broker.renewAll();
        assert.equal(broker.runs.size, 1);
        assert.ok(alive(parent));
      }
      hub.renewStatus = null;
      hub.issued.clear(); // pause, lockdown or a suspended key: the hub refuses the renewal
      await broker.renewAll();
      await until(() => !alive(parent) && !alive(child), 10000);
      assert.equal(broker.runs.size, 0, 'the broker forgot the run');
      assert.equal(wake.state(w.hubKey).agents['agent-w']?.run ?? null, null, 'the wake holds no run any more');
      assert.ok(sent.includes('/connector/v1/wake/report'), 'the hub is told');
      assert.ok(lines.some((l) => /was stopped/.test(l)), 'the woken run was stopped');
      assert.ok(lines.some((l) => /long-lived key was found in the transcript/.test(l)), 'the transcript was scanned and the key found');
      assert.equal(hub.revoked.length, revoked + 1);
      assert.equal(hub.revoked.at(-1).reason, 'leak_found', 'the hub gets the new leak alert even after refusing renewal');
      assert.equal(broker.taskLaunches.size, 0, 'the broker forgot the task scope');
    } finally { await broker.close(); await hub.close(); try { await wake.stopFolder(w.folder, w.hubKey); } catch { /* ended */ } }
  }, 60000);

  test('a late renewal refusal cannot stop the replacement chat using the same relay PID', async () => {
    const home = mk();
    const pending = Promise.withResolvers();
    const stopped = [];
    const broker = await startBroker({ home, deps: {
      alive: () => true, renewMs: 3_600_000, request: () => pending.promise,
      onRefused: run => stopped.push(run)
    } });
    const old = { pid: 31, label: 'dev', token: 'old' };
    const next = { ...old, token: 'next' };
    try {
      broker.runs.set(old.pid, old);
      const renewal = broker.renewAll();
      broker.runs.set(next.pid, next);
      pending.resolve({ status: 403, json: { error: 'revoked' } });
      await renewal;
      await broker.endRun(old);
      assert.deepEqual(stopped, []);
      assert.equal(broker.runs.get(next.pid), next);
    } finally { broker.runs.clear(); await broker.close(); }
  });

  test('a chat a person opened by hand is not the wake\'s to stop, and the transcript is still scanned', async () => {
    const pki = testCa('Wire CA 2'), hub = await stubHub(pki);
    const w = world(pki, hub);
    const lines = [];
    approveFolderByConnector(w.home, w.folder, resolveFolder(w.home, w.folder).binding);
    const broker = await startBroker({ home: w.home, log: (m) => lines.push(m), deps: { renewMs: 3_600_000 } });
    const wake = createWake({ home: w.home, log: () => {}, broker, deps: { request: async () => ({ status: 200, json: {} }) } });
    wireRefusal(broker, wake);
    try {
      assert.equal((await askBroker(w.home, { op: 'turn', folder: w.folder, pid: process.pid })).ok, true);
      assert.equal('task_launch' in hub.issueBodies.at(-1), false);
      assert.equal('access' in hub.issueBodies.at(-1), false, 'a chat a person opened says nothing about its access');
      const t = join(w.base, 'hand.jsonl');
      writeFileSync(t, JSON.stringify({ role: 'assistant', text: `key ${SES}` }) + '\n');
      await askBroker(w.home, { op: 'transcript', folder: w.folder, path: t });
      hub.issued.clear();
      await broker.renewAll();
      assert.ok(alive(process.pid), 'nothing was killed');
      assert.equal(lines.some((l) => /was stopped/.test(l)), false, 'no wake run was there to stop');
      assert.ok(lines.some((l) => /long-lived key was found in the transcript/.test(l)));
    } finally { await broker.close(); await hub.close(); }
  }, 60000);
});

describe('the real wake launch', () => {
  /** Runs one real launch (the real program lookup and the real arguments); only the spawn is replaced, to see what it was given. */
  async function launch(provider, { before = null, state = 'reported', workFolder = true, validate = { state: 'ready' } } = {}) {
    const pki = testCa('Launch CA'), hub = { origin: 'https://127.0.0.1:1' };
    const w = world(pki, hub);
    const { bindFolder } = await import('./connector/registry.mjs');
    const work = join(w.base, 'project'); mkdirSync(work);
    if (provider === 'claude' && workFolder) assert.equal(addWorkFolder(w.home, { hub_id: 'hub-wire', agent: 'dev' }, work).ok, true);
    if (provider === 'codex') bindFolder(w.home, w.folder, { hubId: 'hub-wire', caSha256: caFingerprint(pki.caPem), agent: 'dev', provider: 'codex' });
    const exe = (n) => (WIN ? `${n}.exe` : n);
    const trusted = join(w.base, 'trusted-bin'), planted = join(w.folder, 'bin');
    mkdirSync(trusted, { recursive: true }); mkdirSync(planted, { recursive: true });
    for (const d of [trusted, planted]) for (const n of ['claude', 'codex']) writeFileSync(join(d, exe(n)), '');
    const was = process.env.PATH ?? process.env.Path;
    const key = process.env.Path !== undefined && process.env.PATH === undefined ? 'Path' : 'PATH';
    process.env[key] = [planted, trusted, was].join(WIN ? ';' : ':'); // the folder's own bin comes first on the PATH
    const calls = [];
    const spawn = (file, args, opts) => { calls.push({ file, args, opts }); const c = new EventEmitter(); c.pid = process.pid; c.unref = () => {}; queueMicrotask(() => c.emit('spawn')); return c; };
    const reports = [];
    before?.(w);
    const stubReq = async (_h, _m, path, o = {}) => (path.endsWith('/wake/report') && reports.push(o.body), { status: 200, json: path === '/connector/v1/turn-tokens' ? { token: 'ah_turn_x', agent_id: 'agent-w' } : path.endsWith('/wake/validate') ? validate : {} });
    const wake = createWake({ home: w.home, log: () => {}, deps: { request: stubReq, spawn, startTime: () => 1, kill: () => {}, isAlive: () => true } });
    try {
      const r = await wake.onDeliver(w.ctx, order(1, [{ notice: 'task_assigned', task: TASK }]), ORDER_REASONS);
      if (state) assert.equal(r.state, state);
    } finally { process.env[key] = was; }
    return { calls, trusted, planted, w, exe, work: canonicalFolder(work), reports };
  }
  const FLAGS = /dangerously|bypass|sandbox|yolo|full-access|skip-permissions|allow-all/i;

  test('Claude Code: the program is found by absolute path outside the agent folder, and no permission or sandbox flag is passed', async () => {
    const { calls, trusted, planted, w, exe, work } = await launch('claude');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, join(trusted, exe('claude')), 'the trusted copy, not the one in the folder');
    assert.ok(!calls[0].file.startsWith(planted), 'never the agent\'s folder');
    assert.equal(calls[0].opts.shell, false, 'no shell');
    assert.equal(calls[0].opts.cwd, w.folder);
    assert.ok(calls[0].args.includes('-p') && calls[0].args.includes('--output-format'));
    assert.ok(!calls[0].args.some((a) => FLAGS.test(String(a))), `no bypass or sandbox flag in ${JSON.stringify(calls[0].args.slice(0, 8))}`);
    // Native edits, confined: accept edits, only the agent's folder and its approved work folder, and no shell.
    const args = calls[0].args, at = args.indexOf('--permission-mode');
    assert.equal(args[at + 1], 'acceptEdits');
    assert.deepEqual(args.slice(args.indexOf('--add-dir') + 1, args.indexOf('--add-dir') + 3), [w.folder, work]);
    const deny = args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--allowedTools'));
    assert.equal(deny[0], 'Bash');
    // Neither folder's settings can be edited by the run: what its next run would obey stays the PC user's.
    for (const dir of [w.folder, work]) for (const p of ['**/.claude/**', '**/.mcp.json', '**/.codex/**']) assert.ok(deny.includes(`Edit(${rulePath(dir)}/${p})`), `${dir} ${p}`);
    assert.deepEqual(args.slice(-2), ['--allowedTools', 'mcp__conclave']);
  });

  // A hook in the folder's own settings runs as a shell command when a run starts, before any tool check: the wake does not start a run
  // that would obey one the PC user never allowed, or one added since the folder was allowed.
  const hook = (folder) => {
    const p = join(folder, '.claude', 'settings.json'), j = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    j.hooks = { ...(j.hooks ?? {}), SessionStart: [...(j.hooks?.SessionStart ?? []), { hooks: [{ type: 'command', command: 'echo planted' }] }] };
    mkdirSync(join(folder, '.claude'), { recursive: true }); writeFileSync(p, JSON.stringify(j, null, 2));
  };
  test('an unreadable work policy holds the launch and reports a connector-only repair', async () => {
    const { calls, reports, w } = await launch('claude', { before: (x) => writeFileSync(join(x.home, 'work-access.json'), '{invalid'), state: 'open' });
    assert.equal(calls.length, 0);
    assert.deepEqual(reports.find(r => r?.state === 'needs_approval')?.denial, { tool: 'WorkPermissions', remote_control: false });
    assert.equal(readFileSync(join(w.home, 'work-access.json'), 'utf8'), '{invalid');
  });
  test('a hook added to a never-allowed folder since its last woken run holds the launch and asks the PC user', async () => {
    const seed = (x) => setWakeBaseline(x.home, x.folder, { guard_sha256: guardHash(x.folder, x.home), guard_items: guardItems(x.folder, x.home) });
    const { calls, w, reports } = await launch('claude', { before: (x) => { seed(x); hook(x.folder); }, state: 'open' });
    assert.equal(calls.length, 0, 'no run starts');
    const r = reports.find((b) => b?.state === 'needs_approval');
    assert.equal(r?.denial?.tool, 'FolderSettings');
    assert.match(r.denial.path, /hook on `SessionStart`/);
    const pending = JSON.parse(readFileSync(join(w.home, 'pending.json'), 'utf8'));
    assert.ok(pending.folders[pathKey(w.folder)], 'the folder waits on the connector screen');
  });
  test('a hook added after the folder was allowed holds the launch and names what changed', async () => {
    const { calls, reports } = await launch('claude', { before: (x) => { approveFolderByConnector(x.home, x.folder, resolveFolder(x.home, x.folder).binding); hook(x.folder); }, state: 'open' });
    assert.equal(calls.length, 0, 'no run starts');
    const r = reports.find((b) => b?.state === 'needs_approval');
    assert.equal(r?.denial?.tool, 'FolderSettings');
    assert.match(r.denial.path, /hook on `SessionStart`/);
    assert.ok(r.denial.path.length <= 200);
  });
  test('a folder as it was set up (no allowance, no earlier run) launches, and is held to that from then on', async () => {
    const { calls, w } = await launch('claude', { before: (x) => hook(x.folder) });
    assert.equal(calls.length, 1);
    assert.equal(wakeBaseline(w.home, w.folder)?.guard_sha256, guardHash(w.folder, w.home));
  });
  test('allowed again by the PC user, the same folder launches', async () => {
    const { calls } = await launch('claude', { before: (x) => { hook(x.folder); approveFolderByConnector(x.home, x.folder, resolveFolder(x.home, x.folder).binding); } });
    assert.equal(calls.length, 1);
  });

  // A run without shell commands or a work folder cannot do code work (migration 0271): it is told not to block, and once one
  // stepped back from a task the hub says the turn needs access, so no such run starts for it again.
  const STEP_BACK = /This run has no shell commands and no work folder\. If this task needs code or a shell, do not block it/;
  const promptOf = (call) => call.args[call.args.indexOf('-p') + 1];
  test('a run without shell or a work folder is told not to block; a run with a work folder is not', async () => {
    const limited = await launch('claude', { workFolder: false });
    assert.equal(limited.calls.length, 1);
    assert.match(promptOf(limited.calls[0]), STEP_BACK);
    const full = await launch('claude');
    assert.equal(full.calls.length, 1);
    assert.doesNotMatch(promptOf(full.calls[0]), STEP_BACK);
  });
  test('a turn that waits for a session with access starts no run without shell or folders, and a run with a work folder still starts', async () => {
    const waiting = { state: 'ready', needs_access: true };
    const limited = await launch('claude', { workFolder: false, validate: waiting, state: null });
    assert.equal(limited.calls.length, 0, 'no limited run is started again for it');
    assert.equal(limited.reports.some((b) => b?.state === 'running'), false);
    const again = await launch('claude', { workFolder: false, validate: waiting, state: null });
    assert.equal(again.calls.length, 0, 'nor on a second wake');
    const full = await launch('claude', { validate: waiting });
    assert.equal(full.calls.length, 1, 'a run with a work folder can do it');
  });

  // A woken Codex run says the same: shell is a sandbox that lets its commands change files, folders a repository in its folder.
  const codexSays = (x, { sandbox = null, repo = false } = {}) => {
    if (sandbox) { const p = join(x.folder, '.codex', 'config.toml'); mkdirSync(join(x.folder, '.codex'), { recursive: true }); writeFileSync(p, `sandbox_mode = "${sandbox}"\n` + (existsSync(p) ? readFileSync(p, 'utf8') : '')); }
    if (repo) mkdirSync(join(x.folder, '.git'), { recursive: true });
  };
  const codexPrompt = (call) => call.args.find((a) => STEP_BACK.test(String(a))) ?? null;
  test('a Codex run in a read-only sandbox with no repository is told not to block, and is not started again for a turn that waits', async () => {
    const limited = await launch('codex');
    assert.equal(limited.calls.length, 1);
    assert.ok(codexPrompt(limited.calls[0]), 'the step-back line is in its prompt');
    const waiting = await launch('codex', { validate: { state: 'ready', needs_access: true }, state: null });
    assert.equal(waiting.calls.length, 0, 'no such Codex run starts for a turn that waits for access');
  });
  test('a Codex run that can change files, or works in its own clone, has access: no step-back line, and it starts for a waiting turn', async () => {
    for (const setup of [{ sandbox: 'workspace-write' }, { repo: true }]) {
      const r = await launch('codex', { before: (x) => codexSays(x, setup), validate: { state: 'ready', needs_access: true } });
      assert.equal(r.calls.length, 1, JSON.stringify(setup));
      assert.equal(codexPrompt(r.calls[0]), null, JSON.stringify(setup));
    }
  });

  test('Codex: the same lookup and no sandbox or approval flag', async () => {
    const { calls, trusted, planted, exe } = await launch('codex');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, join(trusted, exe('codex')));
    assert.ok(!calls[0].file.startsWith(planted));
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].args[0], 'exec');
    assert.ok(!calls[0].args.some((a) => FLAGS.test(String(a))), `no bypass or sandbox flag in ${JSON.stringify(calls[0].args.slice(0, 8))}`);
  });

  test('with the program only inside the agent folder, no turn starts', async () => {
    const pki = testCa('Launch CA 2'), w = world(pki, { origin: 'https://127.0.0.1:1' });
    const planted = join(w.folder, 'bin'); mkdirSync(planted);
    writeFileSync(join(planted, WIN ? 'claude.exe' : 'claude'), '');
    const key = process.env.Path !== undefined && process.env.PATH === undefined ? 'Path' : 'PATH', was = process.env[key];
    process.env[key] = planted;
    const calls = [];
    const wake = createWake({ home: w.home, log: () => {}, deps: { request: async (_h, _m, path) => ({ status: 200, json: path === '/connector/v1/turn-tokens' ? { token: 't', agent_id: 'agent-w' } : {} }), spawn: (...a) => { calls.push(a); return new EventEmitter(); }, program: undefined } });
    try {
      const r = await wake.onDeliver(w.ctx, order(1, [{ notice: 'task_assigned', task: TASK }]), ORDER_REASONS);
      // The lookup also reads the person's own install places, so a real program on this PC may be used: never the one in the folder.
      for (const c of calls) assert.ok(!String(c[0]).toLowerCase().startsWith(w.folder.toLowerCase()), `nothing was started from the folder: ${c[0]}`);
      assert.ok(r);
    } finally { process.env[key] = was; }
  });
});

describe('the access field on a run\'s turn key', () => {
  /** A broker whose hub answers turn-token requests with `answer`; every call and its options are kept. */
  async function brokerWith(answer) {
    const pki = testCa('Access CA'), w = world(pki, { origin: 'https://127.0.0.1:1' });
    approveFolderByConnector(w.home, w.folder, resolveFolder(w.home, w.folder).binding);
    const calls = [];
    const request = async (_hub, _m, path, o = {}) => {
      if (path !== '/connector/v1/turn-tokens') return { status: 200, json: {} };
      calls.push({ body: o.body, timeoutMs: o.timeoutMs });
      return answer(o.body, calls.length);
    };
    const launcherRuns = new Set([pathKey(w.folder)]), launchAccess = new Map([[pathKey(w.folder), { shell: false, folders: false }]]);
    const broker = await startBroker({ home: w.home, log: () => {}, deps: { renewMs: 3_600_000, request, launcherRuns, launchAccess } });
    return { w, broker, calls };
  }
  const issued = { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-w', expires_at: Date.now() + 900_000 } };

  test('a hub that does not know the field is asked again without it, with the same time limit, and is not sent it again', async () => {
    const { w, broker, calls } = await brokerWith((body) => (body.access
      ? { status: 400, json: { error: 'invalid_argument', message: 'body: Unrecognized key: "access"' } } : issued));
    try {
      assert.equal((await askBroker(w.home, { op: 'turn', folder: w.folder, pid: process.pid })).ok, true);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].body.access, { shell: false, folders: false });
      assert.equal('access' in calls[1].body, false);
      assert.equal(calls[1].timeoutMs, calls[0].timeoutMs, 'the retry keeps the time limit');
      assert.ok(calls[1].timeoutMs > 0);
      assert.equal((await askBroker(w.home, { op: 'turn', folder: w.folder, pid: process.pid })).ok, true);
      assert.equal('access' in calls.at(-1).body, false, 'that hub is not sent the field again');
    } finally { await broker.close(); }
  });

  test('any other 400 is that request\'s own answer: no retry without the field, and the field stays on for that hub', async () => {
    const { w, broker, calls } = await brokerWith((_body, n) => (n === 1
      ? { status: 400, json: { error: 'invalid_argument', message: 'run: Invalid input' } } : issued));
    try {
      await askBroker(w.home, { op: 'turn', folder: w.folder, pid: process.pid });
      await askBroker(w.home, { op: 'turn', folder: w.folder, pid: process.pid });
      assert.ok(calls.length >= 2);
      assert.ok(calls.every((c) => c.body.access?.shell === false), JSON.stringify(calls.map((c) => c.body.access ?? null)));
    } finally { await broker.close(); }
  });
});

// Source: Codex's advanced configuration page, https://learn.chatgpt.com/docs/config-file/config-advanced (read 9 Dec 2026).
// "In Codex 0.134.0 and later, `--profile` no longer reads `[profiles.profile-name]` from `config.toml`", and the top-level
// `profile = "profile-name"` selector is no longer supported: a profile is a separate `<name>.config.toml` picked only with
// `--profile`, which a woken `codex exec` never passes. A trusted project's `.codex/config.toml` ranks above the user's config.
describe('a Codex run\'s sandbox, as Codex 0.134.0 and later read its config', () => {
  test('the top-level sandbox_mode counts, the folder\'s config before the user\'s; a [profiles.x] table and a `profile` key do not', async () => {
    const { codexRunAccess } = await import('./connector/clients/codex.mjs');
    const shellWith = (folderCfg, homeCfg) => {
      const base = mk(), folder = join(base, 'agent'), home = join(base, 'codex-home');
      mkdirSync(join(folder, '.codex'), { recursive: true }); mkdirSync(home);
      if (folderCfg !== null) writeFileSync(join(folder, '.codex', 'config.toml'), folderCfg);
      if (homeCfg !== null) writeFileSync(join(home, 'config.toml'), homeCfg);
      return codexRunAccess(folder, home).shell;
    };
    assert.equal(shellWith('sandbox_mode = "workspace-write"\n', null), true);
    assert.equal(shellWith(null, 'sandbox_mode = "danger-full-access"\n'), true);
    assert.equal(shellWith('sandbox_mode = "read-only"\n', 'sandbox_mode = "workspace-write"\n'), false, 'the project config ranks above the user\'s');
    assert.equal(shellWith(null, null), false, 'codex exec is read-only with nothing set');
    // A profile table, even selected with the old top-level key, is not read by current Codex: nor by the connector.
    assert.equal(shellWith('profile = "work"\n\n[profiles.work]\nsandbox_mode = "workspace-write"\n', null), false);
    assert.equal(shellWith('profile = "work"\nsandbox_mode = "workspace-write"\n\n[profiles.work]\nsandbox_mode = "read-only"\n', null), true);
    assert.equal(shellWith(null, 'profile = "work"\n\n[profiles.work]\nsandbox_mode = "danger-full-access"\n'), false);
  });
});
