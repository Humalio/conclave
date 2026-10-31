// Checking machines from this PC (connector/reach.mjs): the order's typed targets,
// the SSH config read as text (never ssh), local addresses only, the system ping by argument list, TCP open-and-close,
// 8 at a time, and the switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateOrder, validHost } from './connector/orders.mjs';
import { sshAlias, isLocal, resolveTarget, pingCommand, ping, tcp, checkOne, runReach, readSshConfig, logReach, readReachLog } from './connector/reach.mjs';
import { checksOff, setChecksOff, readSettings } from './connector/settings.mjs';

const order = (targets, extra = {}) => validateOrder({ id: 'pca_r1', kind: 'reach', payload: { targets, ...extra } });

test('a reach order holds 1 to 50 typed targets, and one bad host refuses the whole order', () => {
  assert.deepEqual(order([{ machine_id: 'pc-a', host: 'lab-1' }]), { ok: true, order: { id: 'pca_r1', kind: 'reach', payload: { targets: [{ machine_id: 'pc-a', host: 'lab-1' }] } } });
  assert.equal(order(Array.from({ length: 50 }, (_, i) => ({ machine_id: `pc-${i}`, host: `10.0.0.${i}` }))).ok, true);
  for (const bad of [[], Array.from({ length: 51 }, () => ({ machine_id: 'pc-a', host: 'a' })), [{ machine_id: 'pc-a', host: 'lab-1', port: 22 }], [{ machine_id: 'pc/a', host: 'lab-1' }]]) assert.equal(order(bad).ok, false);
  for (const h of ['-oProxyCommand=calc', 'a b', 'a/b', 'a;b', 'me@lab', 'lab:22', '$(id)', 'fe80::1%eth0', '']) assert.equal(order([{ machine_id: 'pc-a', host: 'lab-1' }, { machine_id: 'pc-b', host: h }]).ok, false, h);
  assert.equal(order([{ machine_id: 'pc-a', host: 'lab-1' }], { ports: [80] }).ok, false);
  for (const h of ['lab-1', 'gpu_box', '192.168.1.2', 'fe80::1', 'fd00::2']) assert.equal(validHost(h), true, h);
});

test('an SSH alias is read from the file: HostName, Port, first value wins, Match skipped, jump hosts noted', () => {
  const cfg = [
    'Host lab-1', '  HostName 192.168.1.20', '  Port 2222',
    'Host lab-2 lab-3', '  HostName=%h.lan',
    'Host behind', '  HostName 10.0.0.9', '  ProxyJump bastion',
    'Host cmd', '  ProxyCommand nc %h %p',
    'Host none-jump', '  HostName 10.0.0.8', '  ProxyJump none',
    'Host odd', '  HostName %r.lan',
    'Match exec "calc.exe"', '  HostName 8.8.8.8',
    'Host lab-*', '  HostName 10.9.9.9', '  Port 9',
    'Host *', '  Port 2200',
  ].join('\n');
  assert.deepEqual(sshAlias(cfg, 'lab-1'), { jump: false, hostName: '192.168.1.20', port: 2222 });
  assert.deepEqual(sshAlias(cfg, 'lab-3'), { jump: false, hostName: 'lab-3.lan', port: 9 });
  assert.equal(sshAlias(cfg, 'behind').jump, true);
  assert.equal(sshAlias(cfg, 'cmd').jump, true);
  assert.equal(sshAlias(cfg, 'none-jump').jump, false);
  assert.equal(sshAlias(cfg, 'odd').hostName, null);
  assert.equal(sshAlias(cfg, 'lab-9'), null); // only a wildcard matches it: not an alias
  assert.equal(sshAlias('', 'lab-1'), null);
});

test('Match exec in the SSH config is never run: the file is only read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'conclave-reach-')), marker = join(dir, 'ran');
  const cfg = join(dir, 'config');
  writeFileSync(cfg, `Match exec "node -e \\"require('fs').writeFileSync('${marker.replace(/\\/g, '/')}','x')\\""\n  HostName 8.8.8.8\nHost lab-1\n  HostName 192.168.7.7\n`);
  const r = await resolveTarget('lab-1', { sshConfig: readSshConfig(cfg) });
  assert.deepEqual(r, { ip: '192.168.7.7', sshPort: 22 });
  assert.equal(existsSync(marker), false);
});

test('only private, link-local and Tailscale addresses are local', () => {
  for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', 'fd00::1', 'fc00::1', 'fe80::1', 'febf::1', '::ffff:192.168.1.1']) assert.equal(isLocal(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '127.0.0.1', '1.1.1.1', '2001:db8::1', '::1', 'fec0::1', '::ffff:8.8.8.8', 'lab']) assert.equal(isLocal(ip), false, ip);
});

test('a public address, or a name that resolves to one, is Not a local address; an unknown name is Name not found', async () => {
  const resolve = async (n) => ({ 'nas.lan': [{ address: '192.168.1.5' }], 'mixed.lan': [{ address: '192.168.1.5' }, { address: '8.8.8.8' }], 'v6.lan': [{ address: 'fd00::5' }] })[n] ?? Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' }));
  assert.deepEqual(await resolveTarget('8.8.8.8', { resolve }), { state: 'not_local' });
  assert.deepEqual(await resolveTarget('mixed.lan', { resolve }), { state: 'not_local' });
  assert.deepEqual(await resolveTarget('nas.lan', { resolve }), { ip: '192.168.1.5', sshPort: 22 });
  assert.deepEqual(await resolveTarget('v6.lan', { resolve }), { ip: 'fd00::5', sshPort: 22 });
  assert.deepEqual(await resolveTarget('nowhere.lan', { resolve }), { state: 'not_found' });
  assert.deepEqual(await resolveTarget('behind', { resolve, sshConfig: 'Host behind\n  HostName 10.0.0.9\n  ProxyJump b' }), { state: 'jump_host' });
});

test('ping is the system ping by its full path, an argument list with one echo and a 3-second wait', () => {
  const win = pingCommand('192.168.1.2', 'win32');
  assert.match(win.file, /System32[\\/]PING\.EXE$/);
  assert.deepEqual(win.args, ['-n', '1', '-w', '3000', '192.168.1.2']);
  assert.deepEqual(pingCommand('192.168.1.2', 'linux', (f) => f === '/usr/bin/ping'), { file: '/usr/bin/ping', args: ['-n', '-c', '1', '-W', '3', '--', '192.168.1.2'] });
  assert.deepEqual(pingCommand('192.168.1.2', 'darwin'), { file: '/sbin/ping', args: ['-n', '-c', '1', '-W', '3000', '--', '192.168.1.2'] });
  assert.equal(pingCommand('fe80::1', 'darwin').file, '/sbin/ping6');
  assert.equal(pingCommand('192.168.1.2', 'linux', () => false), null);
});

const fakeRun = (code, out) => (file, args, opts) => {
  assert.equal(opts.shell, false);
  const p = new EventEmitter(); p.stdout = new EventEmitter(); p.kill = () => {};
  setImmediate(() => { p.stdout.emit('data', out); p.emit('close', code); });
  return p;
};
test('a ping answers only with exit 0 and a reply line; its time is read', async () => {
  assert.deepEqual(await ping('192.168.1.2', { platform: 'win32', run: fakeRun(0, 'Reply from 192.168.1.2: bytes=32 time=4ms TTL=64') }), { ok: true, rtt_ms: 4 });
  assert.deepEqual(await ping('192.168.1.2', { platform: 'win32', run: fakeRun(0, 'Reply from 192.168.1.2: bytes=32 time<1ms TTL=64') }), { ok: true, rtt_ms: 1 });
  assert.deepEqual(await ping('192.168.1.2', { platform: 'win32', run: fakeRun(0, 'Reply from 192.168.1.1: Destination host unreachable.') }), { ok: false, rtt_ms: null });
  assert.deepEqual(await ping('192.168.1.2', { platform: 'linux', exists: () => true, run: fakeRun(1, '') }), { ok: false, rtt_ms: null });
  assert.deepEqual(await ping('192.168.1.2', { platform: 'win32', run: fakeRun(0, 'Reply from 10.0.0.1: TTL expired in transit.') }), { ok: false, rtt_ms: null });
  // Any language, and IPv6 replies without TTL (Windows) or with hlim (macOS).
  assert.deepEqual(await ping('192.168.1.2', { platform: 'win32', run: fakeRun(0, 'Respuesta desde 192.168.1.2: bytes=32 tiempo=4ms TTL=64') }), { ok: true, rtt_ms: 4 });
  assert.deepEqual(await ping('fe80::1', { platform: 'win32', run: fakeRun(0, 'Reply from fe80::1: time<1ms') }), { ok: true, rtt_ms: 1 });
  assert.deepEqual(await ping('fd00::5', { platform: 'darwin', run: fakeRun(0, '16 bytes from fd00::5, icmp_seq=0 hlim=64 time=2.4 ms') }), { ok: true, rtt_ms: 2 });
});

test('TCP only opens and closes: an open port is open, a refused one is refused, a silent one does not answer', async () => {
  let got = 0;
  const srv = createServer((s) => { s.on('data', () => { got++; }); s.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  assert.equal(await tcp('127.0.0.1', port), 'open');
  await new Promise((r) => srv.close(r));
  assert.equal(await tcp('127.0.0.1', port), 'refused'); // the host is there, the port is closed
  assert.equal(got, 0);
  const silent = () => { const e = new EventEmitter(); e.destroy = () => {}; setImmediate(() => e.emit('timeout')); return e; };
  assert.equal(await tcp('192.168.1.2', 22, { open: silent }), null);
});

test('one machine: reachable by ping or any port, the SSH port reported as 22, no address in the result', async () => {
  const asked = [];
  const deps = { sshConfig: 'Host lab-1\n  HostName 192.168.1.20\n  Port 2222', ping: async () => ({ ok: false, rtt_ms: null }), tcp: async (ip, port) => { asked.push([ip, port]); return port === 2222 ? 'open' : null; } };
  const r = await checkOne({ machine_id: 'pc-a', host: 'lab-1' }, deps);
  assert.equal(r.state, 'reachable');
  assert.deepEqual(r.ports, [22]);
  assert.equal(r.ping, false);
  assert.deepEqual(Object.keys(r).sort(), ['machine_id', 'ping', 'ports', 'rtt_ms', 'state']);
  assert.deepEqual(asked.map((x) => x[1]).sort(), [2222, 3389, 445].sort());
  const none = await checkOne({ machine_id: 'pc-b', host: '192.168.1.21' }, { ...deps, tcp: async () => null });
  assert.deepEqual(none, { machine_id: 'pc-b', state: 'no_answer', ports: [], ping: false, rtt_ms: null });
  assert.equal(JSON.stringify(r).includes('192.168'), false);
});

test('only ports that accepted are listed: SSH open and the other two refused reads open: 22, and refused alone is still reachable', async () => {
  const base = { sshConfig: '', ping: async () => ({ ok: false, rtt_ms: null }) };
  const one = await checkOne({ machine_id: 'pc-c', host: '192.168.1.30' }, { ...base, tcp: async (_ip, port) => (port === 22 ? 'open' : 'refused') });
  assert.deepEqual([one.state, one.ports], ['reachable', [22]]);
  assert.equal(typeof one.rtt_ms, 'number', 'the first port that answered gives the time when the ping gave none');
  const closed = await checkOne({ machine_id: 'pc-d', host: '192.168.1.31' }, { ...base, tcp: async () => 'refused' });
  assert.deepEqual([closed.state, closed.ports], ['reachable', []]);
  const noTime = await checkOne({ machine_id: 'pc-e', host: '192.168.1.32' }, { ...base, ping: async () => ({ ok: true, rtt_ms: null }), tcp: async () => 'open' });
  assert.equal(typeof noTime.rtt_ms, 'number', 'a ping with no time falls back to the port time');
});

test('14 machines run 8 at a time and come back in the order given', async () => {
  let now = 0, most = 0;
  const deps = { sshConfig: '', ping: async () => { now++; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 20)); now--; return { ok: true, rtt_ms: 1 }; }, tcp: async () => null };
  const targets = Array.from({ length: 14 }, (_, i) => ({ machine_id: `pc-${i}`, host: `192.168.1.${i + 1}` }));
  const out = await runReach(targets, deps);
  assert.deepEqual(out.map((r) => r.machine_id), targets.map((t) => t.machine_id));
  assert.equal(most, 8);
  assert.ok(out.every((r) => r.state === 'reachable'));
});

test("Don't check machines from this PC sticks, is not a reported switch, and the screen's list keeps the last 20 checks", () => {
  const home = mkdtempSync(join(tmpdir(), 'conclave-reach-home-'));
  assert.equal(checksOff(home), false);
  setChecksOff(home, true);
  assert.equal(checksOff(home), true);
  assert.equal('machine_checks_off' in readSettings(home), false);
  setChecksOff(home, false);
  assert.equal(checksOff(home), false);
  for (let i = 0; i < 25; i++) logReach(home, { at: i, hub: 'hub-x', machines: 14, answered: i });
  const log = readReachLog(home);
  assert.equal(log.length, 20);
  assert.equal(log[0].answered, 24);
});
