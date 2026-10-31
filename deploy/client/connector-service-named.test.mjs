// Windows: the logon task is plainly named "Conclave connector" (an older build named it with an id; that one is removed when the new one
// is registered), and the service starts a copy of Node named conclave-connector.exe so Task Manager shows the connector's name.
// System commands go to a recording fake, files to temporary folders; nothing touches the real scheduled tasks.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceSpec, servicePlace, serviceTargets, installService, refreshService, serviceId } from './connector/service.mjs';
import { namedNode, NAMED_EXE, namedDir } from './connector/named.mjs';

const base = mkdtempSync(join(tmpdir(), 'cn-named-'));
after(() => { delete process.env.CONCLAVE_HOME; rmSync(base, { recursive: true, force: true }); });
const decode = (spec) => spec.register[2];
let n = 0;
// The account's default connector folder is <account home>/.config/conclave; a CONCLAVE_HOME override never makes another folder the default one.
const dhome = () => { const u = join(base, `u${++n}`); const h = join(u, '.config', 'conclave'); mkdirSync(h, { recursive: true }); return { u, h }; };
const home = () => { const h = join(base, `h${++n}`); mkdirSync(h, { recursive: true }); return h; };

describe('the scheduled task name', () => {
  test('the default connector folder gets the plain name, the old id name is the legacy one', () => {
    const { u, h } = dhome(); delete process.env.CONCLAVE_HOME;
    const p = servicePlace(h, { platform: 'win32', userHome: u });
    assert.equal(p.name, 'Conclave connector');
    assert.equal(p.target, 'task:\\Conclave connector');
    assert.equal(p.legacy, `Conclave connector ${serviceId(h)}`);
  });
  test('another folder keeps the id in its name and has no legacy task', () => {
    const h = home(); process.env.CONCLAVE_HOME = home();
    const p = servicePlace(h, { platform: 'win32' });
    assert.equal(p.name, `Conclave connector ${serviceId(h)}`);
    assert.equal(p.legacy, null);
  });
  test('a folder named by CONCLAVE_HOME is not the default folder: it never takes the plain task of the installation that is', () => {
    const h = home(); process.env.CONCLAVE_HOME = h;
    const p = servicePlace(h, { platform: 'win32', userHome: join(base, 'someone') });
    assert.equal(p.name, `Conclave connector ${serviceId(h)}`);
    assert.equal(p.legacy, null);
    assert.ok(!decode(serviceSpec(h, { platform: 'win32', node: 'C:\n\node.exe', userHome: join(base, 'someone') })).includes("-TaskName 'Conclave connector' "), 'its registration never names the plain task');
  });
  test('the manifest may still record the old target (uninstall of an older build\'s entry), and the new one', () => {
    const { u, h } = dhome(); delete process.env.CONCLAVE_HOME;
    const t = serviceTargets(h, { platform: 'win32', userHome: u });
    assert.ok(t.includes('task:\\Conclave connector'));
    assert.ok(t.includes(`task:\\Conclave connector ${serviceId(h)}`));
  });
  test('registering the plain task removes the legacy one afterwards, without stopping it (it may be the service running this)', () => {
    const { u, h } = dhome(); delete process.env.CONCLAVE_HOME;
    const s = serviceSpec(h, { platform: 'win32', node: 'C:\\n\\node.exe', userHome: u });
    const reg = decode(s);
    const regAt = reg.indexOf("Register-ScheduledTask -TaskName 'Conclave connector'");
    const dropAt = reg.indexOf(`Unregister-ScheduledTask -TaskName 'Conclave connector ${serviceId(h)}'`);
    assert.ok(regAt >= 0 && dropAt > regAt, 'the new task first, the old one after');
    assert.doesNotMatch(reg.slice(dropAt - 200, dropAt), /Stop-ScheduledTask/);
  });
  test('removal and status cover both names', () => {
    const { u, h } = dhome(); delete process.env.CONCLAVE_HOME;
    const s = serviceSpec(h, { platform: 'win32', node: 'C:\\n\\node.exe', userHome: u });
    assert.match(s.remove[0][2], /'Conclave connector'/);
    assert.match(s.remove[0][2], new RegExp(`'Conclave connector ${serviceId(h)}'`));
    assert.match(s.status[2], new RegExp(`if \\(-not \\$t\\) \\{ \\$t = Get-ScheduledTask -TaskName 'Conclave connector ${serviceId(h)}'`));
  });
  test('an update re-registers the task (its definition changed), once', () => {
    const h = home(); process.env.CONCLAVE_HOME = h;
    mkdirSync(join(h, 'run'), { recursive: true });
    writeFileSync(join(h, 'run', 'service-task.json'), JSON.stringify({ sha256: 'an-older-definition' }));
    const calls = [];
    const exec = (cmd, args) => { calls.push(args.join(' ')); return { status: 0, stdout: 'Ready', stderr: '' }; };
    const r = refreshService(h, { platform: 'win32', node: 'C:\\n\\node.exe', exec });
    assert.equal(r.changed, true);
    assert.equal(refreshService(h, { platform: 'win32', node: 'C:\\n\\node.exe', exec }).changed, false, 'and not again');
  });
});

describe('the named copy of Node', () => {
  const fakeNode = (dir, body = 'node-program-bytes') => { const p = join(dir, 'node.exe'); writeFileSync(p, body); return p; };
  test('outside Windows the program is used as it is', () => {
    const h = home(); const node = fakeNode(h);
    assert.equal(namedNode(h, node, { platform: 'linux' }), node);
    assert.equal(existsSync(namedDir(h)), false);
  });
  test('on Windows a copy named conclave-connector.exe is made, with the same bytes, and reused', () => {
    const h = home(); const node = fakeNode(h);
    const p = namedNode(h, node, { platform: 'win32' });
    assert.equal(p, join(namedDir(h), NAMED_EXE));
    assert.equal(readFileSync(p, 'utf8'), 'node-program-bytes');
    const ino = statSync(p).ino;
    assert.equal(namedNode(h, node, { platform: 'win32' }), p);
    assert.equal(statSync(p).ino, ino, 'not made again');
  });
  test('a new Node replaces the copy; one that cannot be removed is renamed aside and swept later', () => {
    const h = home(); const node = fakeNode(h);
    const p = namedNode(h, node, { platform: 'win32' });
    writeFileSync(node, 'a-newer-node-program-with-other-size');
    assert.equal(namedNode(h, node, { platform: 'win32' }), p);
    assert.equal(readFileSync(p, 'utf8'), 'a-newer-node-program-with-other-size');
    assert.deepEqual(readdirSync(namedDir(h)).filter((f) => f.includes('.old-')), [], 'nothing left behind');
  });
  test('when no copy can be made the plain program is used, so the service still starts', () => {
    const h = home(); const node = fakeNode(h);
    writeFileSync(join(h, 'bin'), 'a file where the folder should be');
    assert.equal(namedNode(h, node, { platform: 'win32' }), node);
  });
  test('the installed task starts the named copy when the caller picks no program', () => {
    const h = home(); process.env.CONCLAVE_HOME = h;
    const sent = [];
    const exec = (cmd, args) => { sent.push(Buffer.from(args[args.length - 1], 'base64').toString('utf16le')); return { status: 0, stdout: '', stderr: '' }; };
    const r = installService(h, { platform: 'win32', exec, noStart: true });
    assert.equal(r.ok, true);
    assert.ok(sent.some((s) => s.includes('conclave-connector.exe')), 'the task action names the copy');
    assert.ok(existsSync(join(namedDir(h), NAMED_EXE)));
  });
});
