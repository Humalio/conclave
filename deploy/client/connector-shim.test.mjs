// The conclave command on the PATH and a stable node path for the service (docs/connector.md, "The conclave command").
// Temporary folders only; nothing is written to the real user folder. Plain node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { stableNode, versioned, shimTarget, shimText, installShim, isOurShim, SHIM_MARK } from './connector/shim.mjs';
import { serviceSpec } from './connector/service.mjs';
import { validateEntry, KINDS } from './connector/manifest.mjs';

const root = mkdtempSync(join(tmpdir(), 'cn-shim-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
let n = 0;
const fresh = () => { const d = join(root, `c${++n}`); mkdirSync(join(d, 'home'), { recursive: true }); mkdirSync(join(d, 'user'), { recursive: true }); return { home: join(d, 'home'), userHome: join(d, 'user') }; };

describe('stable node', () => {
  const V = '/opt/node-v26.13.1-linux-x64/bin/node';
  test('a versioned folder is recognised, a system path is not', () => {
    assert.equal(versioned(V), true);
    assert.equal(versioned('/home/a/.nvm/versions/node/v22.1.0/bin/node'), true);
    assert.equal(versioned('/usr/bin/node'), false);
  });
  test('a versioned node is replaced by the first node on the PATH that is stable and new enough', () => {
    const got = stableNode(V, { platform: 'linux', env: { PATH: '/opt/node-v26.13.1-linux-x64/bin:/usr/local/bin' }, exists: () => true, usable: () => true, major: () => 24 });
    assert.equal(got.replace(/\\/g, '/').replace(/^[A-Za-z]:/, ''), '/usr/local/bin/node');
  });
  test('a node older than the minimum is skipped, and the versioned path stays when nothing else is usable', () => {
    assert.equal(stableNode(V, { platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => true, usable: () => true, major: () => 20 }), V);
  });
  test('a node that is already stable, and Windows, keep their path', () => {
    assert.equal(stableNode('/usr/bin/node', { platform: 'linux', env: {} }), '/usr/bin/node');
    const w = String.raw`C:\x\node-v26.1.1-win\node.exe`;
    assert.equal(stableNode(w, { platform: 'win32', env: {} }), w);
  });
  test('the service unit uses the stable path when none is given', () => {
    const s = serviceSpec('/h/conclave', { platform: 'linux', userHome: '/u', systemd: true, node: '/usr/bin/node' });
    assert.match(s.file, /ExecStart="?\/usr\/bin\/node/);
  });
});

describe('the conclave shim', () => {
  test('the shim runs the launcher with the node, falls back to node on the PATH, and says whose it is', () => {
    const t = shimText('/usr/bin/node', '/h/conclave/conclave.mjs', { platform: 'linux' });
    assert.ok(t.startsWith('#!/bin/sh\n'));
    assert.ok(t.includes(SHIM_MARK));
    assert.match(t, /\[ -x "\$N" \] \|\| N=\$\(command -v node\)/);
    assert.match(t, /exec "\$N" '\/h\/conclave\/conclave\.mjs' "\$@"/);
    const win = shimText(String.raw`C:\n\node.exe`, String.raw`C:\h\conclave.mjs`, { platform: 'win32' });
    assert.ok(win.includes(String.raw`"C:\n\node.exe" "C:\h\conclave.mjs" %*`));
  });
  test('it goes into ~/.local/bin, executable, and is recorded in the manifest', () => {
    const { home, userHome } = fresh();
    const r = installShim(home, { node: '/usr/bin/node', platform: 'linux', userHome, env: { PATH: '' } });
    assert.equal(r.ok, true);
    assert.equal(r.onPath, false);
    assert.equal(r.target.replace(/\\/g, '/'), shimTarget({ platform: 'linux', userHome }));
    assert.ok(existsSync(r.target) && isOurShim(r.target));
    if (process.platform !== 'win32') assert.ok(statSync(r.target).mode & 0o100);
    const m = JSON.parse(readFileSync(join(home, 'manifest.json'), 'utf8'));
    assert.equal(m.entries.filter((e) => e.kind === 'path_shim').length, 1);
    installShim(home, { node: '/usr/bin/node', platform: 'linux', userHome, env: {} });
    assert.equal(JSON.parse(readFileSync(join(home, 'manifest.json'), 'utf8')).entries.filter((e) => e.kind === 'path_shim').length, 1, 'again changes nothing');
  });
  test('onPath is true when the folder is on the PATH', () => {
    const { home, userHome } = fresh();
    const bin = shimTarget({ platform: 'linux', userHome }).replace(/\/conclave$/, '');
    assert.equal(installShim(home, { node: '/usr/bin/node', platform: 'linux', userHome, env: { PATH: bin } }).onPath, true);
  });
  test('a command of that name the connector did not write is never replaced', () => {
    const { home, userHome } = fresh();
    const t = shimTarget({ platform: 'linux', userHome });
    mkdirSync(join(userHome, '.local', 'bin'), { recursive: true });
    writeFileSync(t, '#!/bin/sh\necho mine\n');
    const r = installShim(home, { node: '/usr/bin/node', platform: 'linux', userHome, env: {} });
    assert.deepEqual([r.ok, r.reason], [false, 'foreign']);
    assert.equal(readFileSync(t, 'utf8'), '#!/bin/sh\necho mine\n');
  });
  test('the manifest takes the shim only at its own place', () => {
    const { home } = fresh();
    assert.ok(KINDS.path_shim);
    const e = { kind: 'path_shim', target: '/elsewhere/conclave', folder: null, pointer: null, installed: 'x' };
    assert.deepEqual(validateEntry(e, { home, claudeJson: '/c', folders: [], shimTargets: ['/u/.local/bin/conclave'] }), { ok: false, reason: 'wrong_place' });
    assert.equal(validateEntry({ ...e, target: '/u/.local/bin/conclave' }, { home, claudeJson: '/c', folders: [], shimTargets: ['/u/.local/bin/conclave'] }).ok, true);
  });
});
