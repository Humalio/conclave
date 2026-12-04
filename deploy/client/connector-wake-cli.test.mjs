/**
 * `conclave wake on|off <label | --all>` and `conclave wake status`: the wake's switches on a PC with no screen. Turning wake
 * on needs a typed confirmation (or --yes), turning it off does not, each change is a line in connector.log, and the file it
 * changes is the one the screen reads.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { bindFolder } from './connector/registry.mjs';
import { wakeSettings, wakeEnabled, wakeKey, setWake } from './connector/wake.mjs';
import { wakeCmd } from './connector/wakecli.mjs';
import { programFinder } from './connector/check.mjs';
import { setPathSetting, readPathSetting, readSettings } from './connector/settings.mjs';

const CONCLAVE = fileURLToPath(new URL('./conclave.mjs', import.meta.url));
const SHA = 'b'.repeat(64);
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

function world(...labels) {
  const home = mkdtempSync(join(tmpdir(), 'cn-wakecli-')); tmp.push(home);
  for (const l of labels) { const f = join(home, 'work', l); mkdirSync(f, { recursive: true }); bindFolder(home, f, { hubId: 'hub-w', caSha256: SHA, agent: l }); }
  setPathSetting(home, 'claude-path', process.execPath); // a program that is there, whatever this PC has installed
  return home;
}
const off = (home, ...labels) => { for (const l of labels) setWake(home, l, false); }; // an agent wakes by default: these start turned off
const typed = (s) => { const p = new PassThrough(); p.end(`${s}\n`); return p; };
const cap = () => { const o = { out: [], err: [] }; o.o = (s) => o.out.push(s); o.e = (s) => o.err.push(s); return o; };
const run = (home, args, o = {}) => { const c = cap(); return wakeCmd(args, { home, out: c.o, err: c.e, ...o }).then((code) => ({ code, out: c.out.join('\n'), err: c.err.join('\n') })); };
const logOf = (home) => (existsSync(join(home, 'connector.log')) ? readFileSync(join(home, 'connector.log'), 'utf8') : '');

describe('conclave wake', () => {
  test('status lists each agent and the agent-message switch, and --json says the same', async () => {
    const home = world('dev', 'rev');
    const r = await run(home, ['status']);
    assert.equal(r.code, 0);
    assert.match(r.out, /^dev: wake on$/m, 'on by default, though registered by hand');
    assert.match(r.out, /^rev: wake on$/m);
    assert.match(r.out, /Agent messages wake an agent: on/);
    assert.deepEqual(JSON.parse((await run(home, ['status', '--json'])).out), { agents: [{ label: 'dev', hub_id: 'hub-w', wake: true }, { label: 'rev', hub_id: 'hub-w', wake: true }], agent_messages: true, open_chat: true, paused: false, notice: null });
    off(home, 'dev');
    assert.match((await run(home, ['status'])).out, /^dev: wake off$/m);
  });
  test('on without a terminal and without --yes changes nothing and asks the user to decide (exit 3)', async () => {
    const home = world('dev'); off(home, 'dev');
    const r = await run(home, ['on', 'dev'], { isTTY: false });
    assert.equal(r.code, 3);
    assert.match(r.err, /--yes/);
    assert.equal(wakeEnabled(home, 'dev'), false);
    assert.equal(logOf(home), '');
  });
  test('on at a terminal needs the agent label typed back; anything else changes nothing', async () => {
    const home = world('dev'); off(home, 'dev');
    const no = await run(home, ['on', 'dev'], { isTTY: true, input: typed('yes') });
    assert.equal(no.code, 3);
    assert.equal(wakeEnabled(home, 'dev'), false);
    const ok = await run(home, ['on', 'dev'], { isTTY: true, input: typed('dev') });
    assert.equal(ok.code, 0);
    assert.equal(wakeEnabled(home, 'dev'), true);
  });
  test('--yes turns one agent or all on, the settings file the screen reads shows it, and connector.log has one line per change', async () => {
    const home = world('dev', 'rev'); off(home, 'dev', 'rev');
    assert.equal((await run(home, ['on', 'dev', '--yes'])).code, 0);
    assert.deepEqual(wakeSettings(home).agents, { 'hub-w/dev': true, 'hub-w/rev': false });
    assert.equal((await run(home, ['on', '--all', '--yes'])).code, 0);
    assert.deepEqual(wakeSettings(home).agents, { 'hub-w/dev': true, 'hub-w/rev': true });
    assert.match((await run(home, ['status'])).out, /^rev: wake on$/m);
    const lines = logOf(home).trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^\S+ wake on dev by \S+ at the command line$/);
    assert.match(lines[1], /^\S+ wake on dev,rev by \S+ at the command line$/);
    assert.ok(!/ah_(app|ses)_/.test(logOf(home)));
  });
  test('off needs no confirmation, for one agent or all, and is logged', async () => {
    const home = world('dev', 'rev');
    await run(home, ['on', '--all', '--yes']);
    const one = await run(home, ['off', 'dev'], { isTTY: false });
    assert.equal(one.code, 0);
    assert.deepEqual(wakeSettings(home).agents, { 'hub-w/dev': false, 'hub-w/rev': true });
    assert.equal((await run(home, ['off', '--all'], { isTTY: false })).code, 0);
    assert.deepEqual(wakeSettings(home).agents, { 'hub-w/dev': false, 'hub-w/rev': false });
    assert.equal(wakeSettings(home).paused, true);
    assert.match((await run(home, ['status'])).out, /paused/);
    assert.equal(logOf(home).trim().split('\n').length, 3);
  });
  test('an unknown agent, a missing target and a bad word are refused without changing anything', async () => {
    const home = world('dev');
    assert.equal((await run(home, ['on', 'ghost', '--yes'])).code, 1);
    assert.equal((await run(home, ['on', '--yes'])).code, 2);
    assert.equal((await run(home, ['on', 'dev', '--all', '--yes'])).code, 2);
    assert.equal((await run(home, ['maybe'])).code, 2);
    assert.deepEqual(wakeSettings(home).agents, {});
    assert.equal(logOf(home), '');
  });
  test('--hub limits the command to one hub; turning on a label two hubs share needs it', async () => {
    const home = world('dev');
    const f2 = join(home, 'work', 'dev-b'); mkdirSync(f2, { recursive: true });
    bindFolder(home, f2, { hubId: 'hub-x', caSha256: 'c'.repeat(64), agent: 'dev' });
    const amb = await run(home, ['on', 'dev', '--yes']);
    assert.equal(amb.code, 2);
    assert.match(amb.err, /--hub/);
    assert.deepEqual(wakeSettings(home).agents, {}, 'nothing turned on');
    assert.equal((await run(home, ['on', 'dev', '--hub', 'hub-x', '--yes'])).code, 0);
    assert.deepEqual(wakeSettings(home).agents, { 'hub-x/dev': true }, 'only that hub\'s agent');
    assert.match((await run(home, ['status'])).out, /^dev \(hub hub-w\): wake on$/m, 'on by default');
    assert.match((await run(home, ['status'])).out, /^dev \(hub hub-x\): wake on$/m);
    assert.equal((await run(home, ['off', '--all', '--hub', 'hub-x'])).code, 0);
    assert.equal(wakeSettings(home).paused, false, 'one hub\'s stop is not a pause of the whole PC');
    assert.equal(wakeSettings(home).agents['hub-x/dev'], false);
    assert.equal((await run(home, ['off', 'dev'])).code, 0, 'off may name the label for every hub');
    assert.equal((await run(home, ['on', 'dev', '--hub', 'nope', '--yes'])).code, 1);
    assert.equal((await run(home, ['on', 'dev', '--hub'])).code, 2);
  });
  test('status says the program is missing instead of "wake on", in words and in --json', async () => {
    const home = world('dev', 'rev'); off(home, 'rev');
    await run(home, ['on', 'dev', '--yes']);
    setPathSetting(home, 'claude-path', join(home, 'no-claude'));
    const out = (await run(home, ['status'])).out;
    assert.match(out, /^dev: Claude Code not found, so no turn can start$/m);
    assert.doesNotMatch(out, /wake on/);
    assert.match(out, /^rev: wake off$/m, 'an agent that does not wake needs no program');
    assert.match(out, /conclave settings claude-path <file>/);
    assert.deepEqual(JSON.parse((await run(home, ['status', '--json'])).out).agents, [{ label: 'dev', hub_id: 'hub-w', wake: true, problem: 'Claude Code not found' }, { label: 'rev', hub_id: 'hub-w', wake: false }]);
  });
  test('the answer is the running connector\'s; when it cannot say, this process looks', async () => {
    const home = world('dev'), binding = { path: home };
    assert.equal(await programFinder(home, { ask: async () => ({ ok: true, found: false }), find: () => true })(binding), false);
    assert.equal(await programFinder(home, { ask: async () => ({ ok: false, reason: 'bad_request' }), find: () => ({}) })(binding), true, 'an older connector');
    let asked = 0;
    const found = programFinder(home, { ask: async () => { asked++; return { ok: false, reason: 'connector_not_running' }; }, find: () => null });
    assert.equal(await found(binding), false);
    await found(binding);
    assert.equal(asked, 1, 'a connector that is not running is asked once');
  });
  test('conclave settings claude-path names the file, refuses one that cannot be started, and none removes it', () => {
    const home = world('dev');
    setPathSetting(home, 'claude-path', null);
    const cli = (...args) => spawnSync(process.execPath, [CONCLAVE, 'settings', ...args], { env: { ...process.env, CONCLAVE_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(cli().stdout, /^claude-path: not set \(the connector looks for it\)$/m);
    assert.equal(cli('claude-path', process.execPath).status, 0);
    assert.equal(readPathSetting(home, 'claude-path'), process.execPath);
    const bad = cli('claude-path', join(home, 'no-claude'));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /nothing was changed/);
    assert.equal(readPathSetting(home, 'claude-path'), process.execPath);
    assert.ok(!JSON.stringify(readSettings(home)).includes('claude'), 'the path is not part of what a check-in reports');
    assert.match(cli('claude-path', 'none').stdout, /^claude-path: not set/m);
    assert.equal(readPathSetting(home, 'claude-path'), null);
  });
  test('the real command line works with no terminal: conclave wake on --all --yes, then status', () => {
    const home = world('dev'); off(home, 'dev');
    const env = { ...process.env, CONCLAVE_HOME: home };
    const on = spawnSync(process.execPath, [CONCLAVE, 'wake', 'on', '--all', '--yes'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /Wake is on for dev/);
    const st = spawnSync(process.execPath, [CONCLAVE, 'wake', 'status'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(st.stdout, /^dev: wake on$/m);
    const bare = spawnSync(process.execPath, [CONCLAVE, 'wake', 'on', 'dev'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(bare.status, 3);
  });
});
