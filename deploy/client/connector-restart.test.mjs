/**
 * The connector comes back by itself after any stop it did not ask for, and stays stopped after `conclave stop` or a
 * removal (docs/connector.md, "Restarts"). Plain node:test, run with `npm run test:helper` in server/. Nothing touches
 * the real ~/.config/conclave, the user's scheduled tasks, LaunchAgents or systemd units: system commands go to a
 * recording fake, files to temporary folders.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { serviceSpec, servicePlace, installService, removeService, stopService, startService, refreshService, serviceStatus, isStopped, stopMarkerPath, servicePidPath, workerLockPath, STOPPED, UNASKED, STOP_GRACE_MS, REFRESH_RETRY_MS, REVIVE_INTERVAL_MIN, REVIVE_OFFSETS_S } from './connector/service.mjs';
import { runSupervisor } from './connector/worker.mjs';
import { processesPath } from './connector/processes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = [];
const mk = (p = 'conclave-restart-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (get, ms = 10_000) => { const t0 = Date.now(); let v; while (!(v = get()) && Date.now() - t0 < ms) await sleep(25); return v; };

/** A recording fake of the system commands: `answer(line)` may return the result of one, anything else succeeds. */
function fake(answer = () => null) {
  const calls = [];
  const exec = (cmd, args) => {
    const line = cmd.endsWith('powershell.exe') ? Buffer.from(args.at(-1), 'base64').toString('utf16le') : [cmd, ...args].join(' ');
    calls.push(line);
    return { status: 0, stdout: 'Ready', stderr: '', ...(answer(line) ?? {}) };
  };
  return { calls, exec };
}
const linux = (userHome, exec) => ({ platform: 'linux', userHome, systemd: true, uid: 501, node: '/usr/bin/node', exec, noStart: true, spawnDetached: () => {} });
/** A connector folder with a worker that only waits. */
const connectorHome = () => { const h = mk(); writeFileSync(join(h, 'conclave.mjs'), 'setInterval(() => {}, 1000);\n'); return h; };
const worker = (home) => { try { return JSON.parse(readFileSync(processesPath(home), 'utf8')).processes.find((x) => x.what === 'service worker')?.pid ?? null; } catch { return null; } };

describe('what starts a stopped service again', () => {
  test('Linux: systemd restarts after any end but the one that says stay stopped, well within 30 seconds', () => {
    const unit = serviceSpec('/home/dev/.config/conclave', { platform: 'linux', node: '/usr/bin/node', userHome: mk(), systemd: true }).file;
    assert.match(unit, /^Restart=always$/m);
    const wait = Number(/^RestartSec=(\d+)$/m.exec(unit)[1]), stop = Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)[1]);
    assert.ok(wait + stop < 30, `${wait} + ${stop} s`);
    assert.match(unit, new RegExp(`^RestartPreventExitStatus=${STOPPED}$`, 'm'));
    assert.match(unit, new RegExp(`^SuccessExitStatus=${STOPPED} ${UNASKED}$`, 'm'));
  });

  test('macOS: launchd starts it again after any end but exit code 0; stop disables and unloads it, start brings it back', () => {
    const s = serviceSpec('/Users/dev/.config/conclave', { platform: 'darwin', node: '/usr/local/bin/node', userHome: mk(), uid: 501 });
    assert.match(s.file, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
    assert.deepEqual(s.stop.map((c) => c[1][0]), ['disable', 'bootout']);
    assert.deepEqual(s.start.map((c) => c[1][0]), ['enable', 'bootstrap', 'kickstart']);
    assert.equal(s.install[1][1][0], 'enable', 'an install after a stop enables the agent again');
  });

  test('Windows: time triggers 20 seconds apart, so a start comes at least that often; stop disables the task, start enables it', () => {
    const s = serviceSpec(mk(), { platform: 'win32', node: 'C:\\node.exe' });
    const script = s.install[0][2];
    const offsets = [0, ...REVIVE_OFFSETS_S], every = REVIVE_INTERVAL_MIN * 60;
    assert.ok(offsets.every((o, i) => (offsets[i + 1] ?? every) - o <= 20), offsets.join(', '));
    for (const [i, o] of REVIVE_OFFSETS_S.entries()) assert.ok(script.includes(`$r${i + 2} = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(${o}) -RepetitionInterval`), `trigger ${i + 2}`);
    const [off, on] = [s.stop[0][2], s.start[0][2]];
    assert.ok(off.indexOf('Disable-ScheduledTask') < off.indexOf('Stop-ScheduledTask'), 'disabled first, so no trigger starts it again');
    assert.ok(on.indexOf('Enable-ScheduledTask') < on.indexOf('Start-ScheduledTask'));
    assert.doesNotMatch(off + on, /Unregister-ScheduledTask/);
  });
});

describe('conclave stop, start and removal', () => {
  test('stop marks the connector as meant to stay stopped and tells systemd; start takes the mark away', () => {
    const home = mk(), userHome = mk(), f = fake(), o = linux(userHome, f.exec);
    const { place } = installService(home, o);
    f.calls.length = 0;
    assert.deepEqual(stopService(home, o), { ok: true, installed: true });
    assert.equal(isStopped(home), true);
    assert.equal(serviceStatus(home, o).stopped, true);
    assert.ok(f.calls.includes(`systemctl --user stop ${place.name}`), f.calls.join('\n'));
    assert.ok(existsSync(place.target), 'the entry stays');
    f.calls.length = 0;
    assert.deepEqual(startService(home, o), { ok: true });
    assert.equal(isStopped(home), false);
    assert.ok(f.calls.includes(`systemctl --user start ${place.name}`));
  });

  test('stop holds even when the service manager refuses, and says what it answered; a failed start is reported', () => {
    const home = mk(), userHome = mk();
    installService(home, linux(userHome, fake().exec));
    const refuse = (verb) => linux(userHome, fake((l) => (l.startsWith(`systemctl --user ${verb} `) ? { status: 1, stderr: 'Failed to connect to bus\n' } : null)).exec);
    assert.deepEqual(stopService(home, refuse('stop')), { ok: true, installed: true, detail: 'Failed to connect to bus' });
    assert.equal(isStopped(home), true);
    assert.deepEqual(startService(home, refuse('start')), { ok: false, reason: 'service_start_failed', detail: 'Failed to connect to bus' });
  });

  test('with nothing installed and nothing running, stop and start say so; an install clears a stop', () => {
    const home = mk(), userHome = mk(), o = linux(userHome, fake().exec);
    assert.deepEqual(stopService(home, o), { ok: false, reason: 'not_installed' });
    assert.deepEqual(startService(home, o), { ok: false, reason: 'not_installed' });
    installService(home, o);
    stopService(home, o);
    installService(home, o);
    assert.equal(isStopped(home), false);
  });

  test('stop ends a supervisor and worker that were started by hand', () => {
    const home = mk(), ended = [];
    mkdirSync(join(home, 'run'), { recursive: true });
    for (const [p, pid] of [[servicePidPath(home), 4241], [workerLockPath(home), 4242]]) writeFileSync(p, JSON.stringify({ pid, started_ms: 5000, what: 'x' }));
    const r = stopService(home, { ...linux(mk(), fake().exec), kill: (pid) => ended.push(pid), lockDeps: { alive: () => true, startTime: () => 5000 } });
    assert.deepEqual(r, { ok: true, installed: false });
    assert.deepEqual(ended, [4241, 4242]);
    assert.equal(isStopped(home), true);
  });

  test('a removal marks the connector stopped before it takes the entry away', () => {
    const home = mk(), userHome = mk();
    mkdirSync(join(home, 'run'), { recursive: true });
    installService(home, linux(userHome, fake().exec));
    let marked = null;
    const f = fake((l) => { if (l.startsWith('systemctl --user disable')) marked = isStopped(home); return null; });
    removeService(home, { ...linux(userHome, f.exec), noKill: true });
    assert.equal(marked, true);
    assert.equal(isStopped(home), true);
  });
});

describe('an update brings an old systemd unit up to date', () => {
  const OLD = (node) => `[Service]\nExecStart="${node}" "/home/dev/.config/conclave/conclave.mjs" service run\nRestart=on-failure\n`;
  const setUp = () => {
    const home = mk(), userHome = mk();
    const target = servicePlace(home, { platform: 'linux', userHome, systemd: true }).target;
    mkdirSync(dirname(target), { recursive: true });
    return { home, userHome, target };
  };

  test('the unit is rewritten and systemd reloaded, once; the Node it starts is kept', () => {
    const { home, userHome, target } = setUp();
    writeFileSync(target, OLD('/opt/node22/bin/node'));
    const f = fake(), o = { ...linux(userHome, f.exec), node: undefined, exists: () => true };
    assert.deepEqual(refreshService(home, o), { changed: true });
    const unit = readFileSync(target, 'utf8');
    assert.match(unit, /^Restart=always$/m);
    assert.match(unit, /^ExecStart="\/opt\/node22\/bin\/node" /m);
    assert.deepEqual(f.calls, ['systemctl --user daemon-reload'], 'nothing is started or stopped');
    assert.deepEqual(refreshService(home, o), { changed: false });
    assert.equal(f.calls.length, 1);
  });

  test('a reload that fails is reported and tried again after an hour; the new unit stays on disk', () => {
    const { home, userHome, target } = setUp();
    writeFileSync(target, OLD('/usr/bin/node'));
    let t = 1_000_000, up = false;
    const f = fake(() => (up ? null : { status: 1, stderr: 'Connection refused\n' }));
    const o = { ...linux(userHome, f.exec), now: () => t, exists: () => true };
    assert.deepEqual(refreshService(home, o), { changed: false, error: 'Connection refused' });
    assert.match(readFileSync(target, 'utf8'), /^Restart=always$/m);
    t += REFRESH_RETRY_MS - 1;
    assert.deepEqual(refreshService(home, o), { changed: false });
    assert.equal(f.calls.length, 1);
    t += 2; up = true;
    assert.deepEqual(refreshService(home, o), { changed: true });
  });

  test('a stopped connector and a PC with no unit are left alone; stop updates an old unit before it marks', () => {
    const { home, userHome, target } = setUp();
    const f = fake(), o = { ...linux(userHome, f.exec), exists: () => true };
    assert.deepEqual(refreshService(home, o), { changed: false });
    assert.equal(existsSync(target), false);
    writeFileSync(target, OLD('/usr/bin/node'));
    stopService(home, o);
    assert.match(readFileSync(target, 'utf8'), new RegExp(`^RestartPreventExitStatus=${STOPPED}$`, 'm'));
    assert.ok(f.calls.indexOf('systemctl --user daemon-reload') < f.calls.findIndex((c) => c.startsWith('systemctl --user stop ')));
    writeFileSync(target, OLD('/usr/bin/node'));
    assert.deepEqual(refreshService(home, o), { changed: false });
    assert.equal(readFileSync(target, 'utf8'), OLD('/usr/bin/node'));
  });
});

describe('the supervisor', () => {
  test('marked as stopped, it starts nothing and writes nothing', async () => {
    const home = connectorHome(), lines = [];
    mkdirSync(dirname(stopMarkerPath(home)), { recursive: true });
    writeFileSync(stopMarkerPath(home), '{}\n');
    assert.deepEqual(await runSupervisor({ home, log: (l) => lines.push(l) }), { locked: null, stopped: true });
    assert.deepEqual(lines, []);
    assert.equal(existsSync(servicePidPath(home)), false);
    const r = spawnSync(process.execPath, [join(HERE, 'conclave.mjs'), 'service', 'run'], { encoding: 'utf8', env: { ...process.env, CONCLAVE_HOME: home }, timeout: 20_000 });
    assert.equal(r.status, process.platform === 'darwin' ? 0 : STOPPED, r.stderr + r.stdout);
    assert.match(r.stderr, /conclave start starts it again/);
  });

  test('a stop mark made while it runs ends it once its worker is gone, with no new worker', async () => {
    const home = connectorHome(), ac = new AbortController();
    const done = runSupervisor({ home, log: () => {}, signal: ac.signal, deps: { backoffMs: 20 } });
    try {
      const first = await waitFor(() => worker(home));
      assert.ok(first);
      mkdirSync(dirname(stopMarkerPath(home)), { recursive: true });
      writeFileSync(stopMarkerPath(home), '{}\n');
      process.kill(first);
      const r = await Promise.race([done, sleep(10_000).then(() => 'still running')]);
      assert.deepEqual(r, { locked: null });
      assert.equal(worker(home), null);
    } finally { ac.abort(); await done; }
  });

  /** The real supervisor in its own process, signalled as a kill would; resolves its result. */
  const signalled = async (marked) => {
    const home = connectorHome();
    const src = `import { runSupervisor } from ${JSON.stringify(pathToFileURL(resolve(HERE, 'connector', 'worker.mjs')).href)};
const r = await runSupervisor({ home: process.argv[1], log: () => {} });
console.log(JSON.stringify(r)); process.exit(0);`;
    const c = spawn(process.execPath, ['--input-type=module', '-e', src, home], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    const ended = new Promise((res) => c.on('exit', res));
    const w = await waitFor(() => worker(home));
    assert.ok(w, 'a worker runs');
    if (marked) { mkdirSync(dirname(stopMarkerPath(home)), { recursive: true }); writeFileSync(stopMarkerPath(home), '{}\n'); }
    c.kill('SIGTERM');
    await ended;
    return JSON.parse(out);
  };
  const noSignals = process.platform === 'win32' ? 'Windows has no signals to catch: a kill ends the process, and the task\'s triggers start it again' : false;
  test('a SIGTERM that did not come through conclave stop is reported as not asked for', { skip: noSignals }, async () => {
    assert.deepEqual(await signalled(false), { locked: null, unasked: 'SIGTERM' });
  });
  test('the same signal with the stop mark is a stop as asked', { skip: noSignals }, async () => {
    assert.deepEqual(await signalled(true), { locked: null });
  });

  test('conclave service run ends with the code that has it started again when a SIGTERM ends it, and 0 never', { skip: noSignals }, async () => {
    const home = connectorHome();
    const c = spawn(process.execPath, [join(HERE, 'conclave.mjs'), 'service', 'run'], { stdio: 'ignore', env: { ...process.env, CONCLAVE_HOME: home, HOME: mk() } });
    const ended = new Promise((res) => c.on('exit', res));
    try {
      assert.ok(await waitFor(() => worker(home)), 'a worker runs');
      c.kill('SIGTERM');
      assert.equal(await ended, UNASKED);
    } finally { c.kill('SIGKILL'); }
  });

  test('a worker that does not stop when asked is ended after the grace time', { skip: noSignals }, async () => {
    const home = mk(), ac = new AbortController();
    writeFileSync(join(home, 'conclave.mjs'), "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);\n");
    const lines = [];
    const done = runSupervisor({ home, log: (l) => lines.push(l), signal: ac.signal, deps: { stopMs: 200 } });
    assert.ok(await waitFor(() => lines.includes('ready')));
    ac.abort();
    assert.notEqual(await Promise.race([done, sleep(STOP_GRACE_MS).then(() => 'still running')]), 'still running');
  });
});
