/**
 * The installer enables the service itself, also on a PC with no login session (a container, a server): the user's systemd
 * needs linger, which a user may turn on for themself where polkit allows it, otherwise root runs one command, and the
 * installer hands over cleanly (it waits for the service's own first check-in, then leaves). The programs are fakes: the
 * container run is the manual check in docs/connector.md, "Install on a PC with no login session".
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lingerOf, lingerCommand, prepareUserSystemd, installService } from './connector/service.mjs';
import { waitForCheckIn } from './install.mjs';

const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-isvc-')); tmp.push(d); return d; };

/** A PC's loginctl and systemctl: `linger` yes/no, whether a non-root user may enable it, whether the user's bus is up now. */
function pc({ linger = 'no', mayEnable = true, bus = false } = {}) {
  const w = { linger, bus, calls: [] };
  const exec = (cmd, args) => {
    w.calls.push([cmd, ...args].join(' '));
    if (cmd === 'loginctl' && args[0] === 'show-user') return { status: 0, stdout: `${w.linger}\n`, stderr: '' };
    if (cmd === 'loginctl' && args[0] === 'enable-linger') { if (!mayEnable) return { status: 1, stdout: '', stderr: 'Interactive authentication required.' }; w.linger = 'yes'; w.bus = true; return { status: 0, stdout: '', stderr: '' }; }
    if (cmd === 'systemctl') return w.bus ? { status: 0, stdout: '', stderr: '' } : { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { w, exec, env: {}, exists: (p) => w.bus && p.endsWith('/bus'), sleep: () => {}, uid: 1001, user: 'agent' };
}

describe('linger', () => {
  test('lingerOf reads yes and no, and null when loginctl is not there', () => {
    assert.equal(lingerOf('agent', () => ({ status: 0, stdout: 'yes\n', stderr: '' })), 'yes');
    assert.equal(lingerOf('agent', () => ({ status: 0, stdout: 'no\n', stderr: '' })), 'no');
    assert.equal(lingerOf('agent', () => ({ status: 127, stdout: '', stderr: '' })), null);
    assert.equal(lingerCommand('agent'), 'loginctl enable-linger agent');
  });
  test('no session, linger off, the user may turn it on: it is turned on, the bus is found, systemd is used', () => {
    const p = pc();
    const r = prepareUserSystemd(p);
    assert.deepEqual(r, { systemd: true, linger: 'enabled' });
    assert.ok(p.w.calls.includes('loginctl enable-linger agent'));
    assert.equal(p.env.XDG_RUNTIME_DIR, '/run/user/1001');
    assert.match(p.env.DBUS_SESSION_BUS_ADDRESS, /^unix:path=.*\/bus$/);
  });
  test('no session, linger off, root is needed: the one command for root is named, and nothing else is claimed', () => {
    const r = prepareUserSystemd(pc({ mayEnable: false }));
    assert.deepEqual(r, { systemd: false, linger: 'needs_root', command: 'loginctl enable-linger agent' });
  });
  test('linger already on and a session: nothing is changed', () => {
    const p = pc({ linger: 'yes', bus: true });
    const r = prepareUserSystemd(p);
    assert.deepEqual(r, { systemd: true, linger: 'yes' });
    assert.ok(!p.w.calls.some((c) => c.startsWith('loginctl enable-linger')));
  });
  test('installService enables and starts the unit in the user systemd after turning linger on, and reports it', () => {
    const p = pc();
    const run = [];
    const exec = (c, a) => { run.push([c, ...a].join(' ')); return p.exec(c, a); };
    const r = installService(mk(), { platform: 'linux', userHome: mk(), node: '/usr/bin/node', spawnDetached: () => {}, exec, prepare: { env: p.env, exists: p.exists, sleep: p.sleep, uid: 1001, user: 'agent' } });
    assert.equal(r.ok, true);
    assert.equal(r.place.kind, 'systemd_user');
    assert.equal(r.linger, 'enabled');
    assert.ok(run.some((c) => /^systemctl --user enable --now conclave-connector-[0-9a-f]{8}\.service$/.test(c)));
  });
  test('installService without root rights falls back to the autostart file and names the command for root', () => {
    const p = pc({ mayEnable: false });
    const r = installService(mk(), { platform: 'linux', userHome: mk(), node: '/usr/bin/node', spawnDetached: () => {}, exec: p.exec, prepare: { env: p.env, exists: p.exists, sleep: p.sleep, uid: 1001, user: 'agent' } });
    assert.equal(r.ok, true);
    assert.equal(r.place.kind, 'xdg_autostart');
    assert.equal(r.no_systemd, true);
    assert.equal(r.command, 'loginctl enable-linger agent');
  });
});

describe('the hand-over', () => {
  const clock = () => { let t = 1000; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
  test('it waits for the service\'s own check-in, newer than the start, and returns', async () => {
    const home = mk(); mkdirSync(join(home, 'run'), { recursive: true });
    const c = clock();
    writeFileSync(join(home, 'run', 'checkin.json'), JSON.stringify({ at: 500, hub_id: 'h' }));   // an older one does not count
    let n = 0;
    const sleep = async (ms) => { await c.sleep(ms); if (++n === 3) writeFileSync(join(home, 'run', 'checkin.json'), JSON.stringify({ at: 2500, hub_id: 'h' })); };
    const r = await waitForCheckIn(home, 1000, { waitMs: 60_000, intervalMs: 1000, sleep, now: c.now });
    assert.deepEqual(r, { ok: true, at: 2500 });
    assert.equal(n, 3);
  });
  test('with no check-in in time it gives up and says so, instead of waiting for ever', async () => {
    const home = mk();
    const c = clock();
    const r = await waitForCheckIn(home, 1000, { waitMs: 5000, intervalMs: 1000, sleep: c.sleep, now: c.now });
    assert.deepEqual(r, { ok: false });
  });
});
