// A transfer's Soul and data orders on a connector PC (connector/packorder.mjs; docs/checkout.md §2.2): the target's key,
// the member's pack (bound check, the PC user's approval, pack, seal, upload) and the target's unpack. Temporary homes,
// folders and git repos only; the hub is a fake request/download pair that keeps the chunks in memory.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { registerFolder } from './connector/register.mjs';
import { canonicalFolder } from './connector/paths.mjs';
import { validateOrder, DELIVER_REASONS } from './connector/orders.mjs';
import { pendingList, approvePickup, denyPickup } from './connector/approvals.mjs';
import { promptFor } from './connector/wake.mjs';
import { onTransferKey, loadTransferKey, transferKeyPath, sweepTransferKeys, runPack, unpackPack, placeMemory, KEY_KEEP_MS } from './connector/packorder.mjs';

const pki = testCa('Pack CA');
const CA = caFingerprint(pki.caPem);
const tmp = [];
const mk = (p = 'cn-pko-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const KEY = (id) => `ah_ses_${id}_FAKEsessionKEYforPACKtests00001`;
const CO = 'cko_pack1';

function pc() {
  const home = mk();
  writeFileSync(join(home, 'conclave.mjs'), '');
  const hubKey = putHub(home, { hubId: 'hub-pack', origin: 'https://127.0.0.1:9', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforPACKtests00001' });
  return { home, hubKey, claudeJson: join(home, 'claude.json') };
}
/** An agent folder bound to `keyId`: a clone of a bare remote with one pushed commit, a local branch commit and an uncommitted edit. */
function member(p, label, agentId, keyId) {
  const remote = mk('cn-pko-remote-');
  git(remote, 'init', '-q', '--bare');
  const dir = join(p.home, label);
  execFileSync('git', ['clone', '-q', remote, dir], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'hi\n');
  git(dir, 'add', 'README.md'); git(dir, 'commit', '-q', '-m', 'first'); git(dir, 'push', '-q', 'origin', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'feature/x');
  writeFileSync(join(dir, 'work.txt'), 'committed\n'); git(dir, 'add', 'work.txt'); git(dir, 'commit', '-q', '-m', 'local only');
  writeFileSync(join(dir, 'work.txt'), 'committed\nand more, not committed\n');
  const c = canonicalFolder(dir);
  putAgentKey(p.home, p.hubKey, label, KEY(keyId));
  registerFolder(p.home, c, { hubId: 'hub-pack', caSha256: CA, agent: label, agentId, claudeJson: p.claudeJson });
  return { dir: c, remote };
}
/** A fake hub for the chunk routes. */
function fakeHub() {
  const chunks = new Map();
  return {
    chunks,
    request: async (_hub, method, path, { raw }) => { assert.equal(method, 'PUT'); chunks.set(path, Buffer.from(raw)); return { status: 200, json: { ok: true } }; },
    download: async (_hub, path) => (chunks.has(path) ? { status: 200, body: chunks.get(path) } : { status: 404, body: Buffer.alloc(0) }),
  };
}

describe('the order checks', () => {
  test('transfer_key and pack take exactly their typed fields; transfer_stop is a reason with its own fixed prompt', () => {
    const k = { id: 'pca_k1', kind: 'transfer_key', payload: { checkout_id: CO, action: 'make' } };
    assert.deepEqual(validateOrder(k), { ok: true, order: k });
    assert.equal(validateOrder({ ...k, payload: { checkout_id: CO, action: 'keep' } }).ok, false);
    const pk = { id: 'pca_p1', kind: 'pack', payload: { checkout_id: CO, agent_id: 'agent-a', key_id: 'keyaaaabbbb1', recipient: 'A'.repeat(42) + '_', approve: 'no', full: 'yes', clone_folder: '', target_name: 'pc-b' } };
    assert.deepEqual(validateOrder(pk), { ok: true, order: pk });
    const bad = (payload) => validateOrder({ ...pk, payload: { ...pk.payload, ...payload } }).ok;
    assert.equal(bad({ recipient: 'A'.repeat(42) + '/' }), false, 'plain base64 is refused');
    assert.equal(bad({ approve: 'maybe' }), false);
    assert.equal(bad({ agent_id: '../x' }), false);
    assert.equal(validateOrder({ ...pk, payload: { ...pk.payload, folder: 'x' } }).ok, false, 'an extra field');
    assert.ok(DELIVER_REASONS.includes('transfer_stop'));
    assert.equal(validateOrder({ id: 'pca_d1', kind: 'deliver', payload: { agent_id: 'agent-a', items: [], reason: 'transfer_stop' } }).ok, true);
    assert.match(promptFor([], null, 'transfer_stop'), /checkout_progress \{status: "stopped"\}.*do not push|do not push.*checkout_progress/s);
  });
});

describe('the transfer key', () => {
  test('make keeps the private half here and answers the same public half twice; drop deletes it; 72 hours sweep it', () => {
    const p = pc();
    const a = onTransferKey(p.home, p.hubKey, { checkout_id: CO, action: 'make' });
    assert.equal(a.state, 'done');
    assert.match(a.result.public_key, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(onTransferKey(p.home, p.hubKey, { checkout_id: CO, action: 'make' }).result, a.result);
    assert.ok(loadTransferKey(p.home, p.hubKey, CO).private_pem.includes('PRIVATE KEY'));
    assert.ok(!JSON.stringify(a.result).includes('PRIVATE'));
    assert.deepEqual(onTransferKey(p.home, p.hubKey, { checkout_id: CO, action: 'drop' }).result, { dropped: true });
    assert.equal(loadTransferKey(p.home, p.hubKey, CO), null);
    onTransferKey(p.home, p.hubKey, { checkout_id: 'cko_old', action: 'make' });
    const old = (Date.now() - KEY_KEEP_MS - 60_000) / 1000;
    utimesSync(transferKeyPath(p.home, p.hubKey, 'cko_old'), old, old);
    assert.equal(sweepTransferKeys(p.home), 1);
    assert.equal(loadTransferKey(p.home, p.hubKey, 'cko_old'), null);
  });
});

describe('the pack and the unpack', () => {
  test('A packs a bound member, B opens it: the branches and the work in progress arrive, memory goes only into an empty folder, nothing was pushed', async () => {
    const a = pc(), b = pc();
    const m = member(a, 'dev-1', 'agent-a', 'keyaaaabbbb1');
    const cfg = mk('cn-pko-cfg-');
    const memDir = join(cfg, 'projects', m.dir.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'MEMORY.md'), '- notes\n');
    writeFileSync(join(memDir, 'one.md'), 'one\n');
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    const remoteBefore = git(m.remote, 'for-each-ref');
    const stopped = [];
    const payload = { checkout_id: CO, agent_id: 'agent-a', key_id: 'keyaaaabbbb1', recipient: key, approve: 'no', full: 'no', clone_folder: '', target_name: 'pc-b' };
    // Another key than the one the folder holds: not bound, nothing runs.
    assert.deepEqual((await runPack(a.home, a.hubKey, { ...payload, key_id: 'keyzzzzzzzz9' }, { hub: {}, auth: {}, request: hub.request, configDir: cfg })).result, { code: 'not_bound' });
    const refused = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, stopAgent: () => { throw new Error('process still running'); }, configDir: cfg });
    assert.deepEqual(refused, { state: 'failed', result: { code: 'stop_failed' } });
    assert.equal(hub.chunks.size, 0);
    const r = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, stopAgent: (id) => stopped.push(id), configDir: cfg });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.deepEqual(stopped, ['agent-a']);
    assert.equal(r.result.branch, 'feature/x');
    assert.equal(r.result.memory_files, 2);
    assert.equal(hub.chunks.size, r.result.chunks);
    assert.equal(git(m.remote, 'for-each-ref'), remoteBefore, 'nothing was pushed');
    assert.equal(git(m.dir, 'for-each-ref', 'refs/transfer'), '', 'the temporary ref is gone');
    assert.match(readFileSync(join(m.dir, 'work.txt'), 'utf8'), /not committed/);

    // B: the restore view's pack facts, into an empty folder.
    const dest = join(mk('cn-pko-dest-'), 'dev-1');
    const pack = { state: 'staged', size: r.result.size, sha256: r.result.sha256, chunks: r.result.chunks, ephemeral: r.result.ephemeral, salt: r.result.salt };
    const u = await unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-a', folder: 'dev-1', label: 'Dev 1', pack }, dest, { hub: {}, auth: {}, download: hub.download, url: m.remote });
    assert.equal(u.git, true);
    assert.deepEqual(u.memory.names.sort(), ['MEMORY.md', 'one.md']);
    assert.equal(git(dest, 'symbolic-ref', '--short', 'HEAD'), 'feature/x');
    assert.equal(git(dest, 'log', '-1', '--format=%s'), 'local only');
    assert.match(readFileSync(join(dest, 'work.txt'), 'utf8'), /not committed/, 'the work in progress is back, uncommitted');
    assert.equal(git(dest, 'remote', 'get-url', 'origin'), m.remote);
    assert.equal(existsSync(join(dest, '.mcp.json')), false);
    // Memory: an empty memory folder gets the files; one that has memory keeps its own.
    const target = join(mk('cn-pko-mem-'), 'memory');
    assert.deepEqual(placeMemory(b.home, b.hubKey, CO, 'agent-a', target), { written: 2, kept: false });
    assert.equal(readFileSync(join(target, 'one.md'), 'utf8'), 'one\n');
    // A second unpack refuses a folder that is not empty.
    await assert.rejects(unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-a', folder: 'dev-1', label: 'Dev 1', pack }, dest, { hub: {}, auth: {}, download: hub.download }), /not empty/);
    const full = join(mk('cn-pko-mem2-'), 'memory');
    mkdirSync(full); writeFileSync(join(full, 'mine.md'), 'x');
    await unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-a', folder: 'dev-1', label: 'Dev 1', pack }, join(mk('cn-pko-dest-'), 'dev-1'), { hub: {}, auth: {}, download: hub.download, url: m.remote });
    assert.deepEqual(placeMemory(b.home, b.hubKey, CO, 'agent-a', full), { written: 0, kept: true });
    assert.deepEqual(readdirSync(full), ['mine.md']);
    // Without B's key the pack can't be opened.
    onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'drop' });
    await assert.rejects(unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-a', folder: 'dev-1', label: 'Dev 1', pack }, join(mk('cn-pko-dest-'), 'dev-1'), { hub: {}, auth: {}, download: hub.download }), (e) => e.code === 'no_key');
  });

  test('a pack to another person\'s PC waits for the PC user: Allow packs it, Deny answers denied', async () => {
    const a = pc(), b = pc();
    member(a, 'dev-2', 'agent-b', 'keyccccdddd2');
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    const payload = { checkout_id: CO, agent_id: 'agent-b', key_id: 'keyccccdddd2', recipient: key, approve: 'yes', full: 'yes', clone_folder: '', target_name: 'pc-b' };
    const deps = { hub: {}, auth: {}, request: hub.request, configDir: mk('cn-pko-cfg-') };
    assert.deepEqual(await runPack(a.home, a.hubKey, payload, deps), { state: 'wait' });
    const card = pendingList(a.home).pickups;
    assert.equal(card.length, 1);
    assert.match(card[0].what, /Send dev-2's work to another person's PC/);
    assert.deepEqual({ kind: card[0].card.kind, agent: card[0].card.agent, target: card[0].card.target }, { kind: 'pack', agent: 'dev-2', target: 'pc-b' });
    assert.equal(hub.chunks.size, 0, 'nothing was packed before the click');
    approvePickup(a.home, card[0].key);
    assert.equal((await runPack(a.home, a.hubKey, payload, deps)).state, 'done');
    assert.equal(pendingList(a.home).pickups.length, 0);
    // Another pack, denied.
    const p2 = { ...payload, checkout_id: 'cko_pack2' };
    assert.deepEqual(await runPack(a.home, a.hubKey, p2, deps), { state: 'wait' });
    denyPickup(a.home, pendingList(a.home).pickups[0].key);
    assert.deepEqual((await runPack(a.home, a.hubKey, p2, deps)).result, { code: 'denied' });
  });
});

describe('a member set up by the connector', () => {
  /** A Claude Code member as the connector makes it: its folder is a git repo that ignores `*` and holds its notes; its work is in the team's clone `core` beside it. */
  function connectorMember(p, label, agentId, keyId, { wip = true } = {}) {
    const remote = mk('cn-pko-remote-');
    git(remote, 'init', '-q', '--bare');
    const core = join(p.home, 'core');
    execFileSync('git', ['clone', '-q', remote, core], { stdio: 'ignore' });
    writeFileSync(join(core, 'README.md'), 'hi\n');
    writeFileSync(join(core, 'secretStore.ts'), 'export const x = 1;\n');
    writeFileSync(join(core, 'CLAUDE.md'), 'repo rules\n');
    git(core, 'add', '-A'); git(core, 'commit', '-q', '-m', 'first'); git(core, 'push', '-q', 'origin', 'HEAD');
    git(core, 'checkout', '-q', '-b', 'feature/y');
    writeFileSync(join(core, 'work.txt'), 'committed\n'); git(core, 'add', 'work.txt'); git(core, 'commit', '-q', '-m', 'local only');
    if (wip) {
      writeFileSync(join(core, 'work.txt'), 'committed\nand more\n');
      writeFileSync(join(core, '.pgpass'), 'h:5432:db:u:x\n');
      mkdirSync(join(core, 'certs')); writeFileSync(join(core, 'certs', 'store.jks'), 'x');
      writeFileSync(join(core, 'secretStore.ts'), 'export const x = 2;\n');
      writeFileSync(join(core, 'CLAUDE.md'), 'repo rules, edited\n');
    }
    const dir = join(p.home, label);
    mkdirSync(dir);
    git(dir, 'init', '-q');
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '*\n');
    writeFileSync(join(dir, 'NOTES.md'), 'my notes\n');
    mkdirSync(join(dir, 'drafts')); writeFileSync(join(dir, 'drafts', 'plan.md'), 'plan\n');
    writeFileSync(join(dir, 'CLAUDE.md'), 'role\n');
    const c = canonicalFolder(dir);
    putAgentKey(p.home, p.hubKey, label, KEY(keyId));
    registerFolder(p.home, c, { hubId: 'hub-pack', caSha256: CA, agent: label, agentId, claudeJson: p.claudeJson });
    return { dir: c, core, remote };
  }
  const packOf = (r) => ({ state: 'staged', size: r.result.size, sha256: r.result.sha256, chunks: r.result.chunks, ephemeral: r.result.ephemeral, salt: r.result.salt, left_count: r.result.left_count });

  test('its work is packed from the team clone and its notes despite the ignore rule; the work in progress arrives as a branch, the clone stays clean', async () => {
    const a = pc(), b = pc();
    const m = connectorMember(a, 'dev-3', 'agent-c', 'keyeeeeffff3');
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    const statusBefore = git(m.core, 'status', '--porcelain');
    const payload = { checkout_id: CO, agent_id: 'agent-c', key_id: 'keyeeeeffff3', recipient: key, approve: 'no', full: 'no', clone_folder: 'core', target_name: 'pc-b' };
    const r = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, configDir: mk('cn-pko-cfg-') });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.result.shared, true);
    assert.equal(r.result.wip, true);
    assert.equal(r.result.branch, 'feature/y');
    // The never-pack rule, one for both: credential files stay and are named; a file that only starts with "secret" goes.
    assert.ok(r.result.left.includes('.pgpass') && r.result.left.includes('certs/store.jks'), JSON.stringify(r.result.left));
    assert.ok(!r.result.left.includes('secretStore.ts'));
    assert.ok(r.result.left.includes('CLAUDE.md'), 'an edit to a tracked role file is named, not lost silently');
    assert.equal(git(m.core, 'status', '--porcelain'), statusBefore, 'the clone was not changed');

    const proj = mk('cn-pko-dest-');
    const dest = join(proj, 'dev-3');
    const u = await unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-c', folder: 'dev-3', label: 'Dev 3', pack: packOf(r) }, dest, { hub: {}, auth: {}, download: hub.download, url: m.remote, cloneDir: join(proj, 'core') });
    assert.equal(u.shared, true);
    assert.equal(u.git, false);
    assert.equal(readFileSync(join(dest, 'NOTES.md'), 'utf8'), 'my notes\n');
    assert.equal(readFileSync(join(dest, 'drafts', 'plan.md'), 'utf8'), 'plan\n');
    assert.equal(existsSync(join(dest, 'CLAUDE.md')), false, 'role files are the connector\'s to write');
    const core = join(proj, 'core');
    assert.equal(u.wip_branch, `transfer/${CO}/agent-c`);
    assert.equal(git(core, 'log', '-1', '--format=%s', 'feature/y'), 'local only');
    assert.equal(git(core, 'show', `${u.wip_branch}:work.txt`), 'committed\nand more');
    assert.equal(git(core, 'show', `${u.wip_branch}:secretStore.ts`), 'export const x = 2;');
    assert.throws(() => git(core, 'show', `${u.wip_branch}:.pgpass`));
    assert.throws(() => git(core, 'show', `${u.wip_branch}:certs/store.jks`));
    assert.equal(git(core, 'status', '--porcelain'), '', 'the team clone is clean');
    assert.equal(git(core, 'remote', 'get-url', 'origin'), m.remote);
  });

  test('with nothing uncommitted the pack has no work in progress and restores cleanly', async () => {
    const a = pc(), b = pc();
    const m = connectorMember(a, 'dev-4', 'agent-d', 'keygggghhhh4', { wip: false });
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    const payload = { checkout_id: CO, agent_id: 'agent-d', key_id: 'keygggghhhh4', recipient: key, approve: 'no', full: 'no', clone_folder: 'core', target_name: 'pc-b' };
    const r = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, configDir: mk('cn-pko-cfg-') });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.result.wip, false);
    assert.equal(r.result.left_count, 0);
    const proj = mk('cn-pko-dest-');
    const u = await unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-d', folder: 'dev-4', label: 'Dev 4', pack: packOf(r) }, join(proj, 'dev-4'), { hub: {}, auth: {}, download: hub.download, url: m.remote, cloneDir: join(proj, 'core') });
    assert.equal(u.wip_branch, null);
    assert.equal(git(join(proj, 'core'), 'log', '-1', '--format=%s', 'feature/y'), 'local only');
    assert.equal(git(join(proj, 'core'), 'status', '--porcelain'), '');
  });
  test('with no clone found the pack says so plainly: no git work, only its notes and memory', async () => {
    const a = pc(), b = pc();
    connectorMember(a, 'dev-5', 'agent-e', 'keyiiiijjjj5', { wip: false });
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    // A team never checked out sends no clone name: the clone beside the folder is not looked for under a guessed name.
    const payload = { checkout_id: CO, agent_id: 'agent-e', key_id: 'keyiiiijjjj5', recipient: key, approve: 'no', full: 'no', clone_folder: '', target_name: 'pc-b' };
    const r = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, configDir: mk('cn-pko-cfg-') });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.result.no_git, true);
    assert.equal(r.result.shared, false);
    assert.equal(r.result.branches, 0);
    assert.ok(r.result.files >= 2);
  });

  test('a task worktree\'s uncommitted work is named as left behind, and a clone inside the notes never sends its .git', async () => {
    const a = pc(), b = pc();
    const m = connectorMember(a, 'dev-6', 'agent-f', 'keykkkkllll6', { wip: false });
    const wt = join(a.home, 'wt-task');
    git(m.core, 'worktree', 'add', '-q', '-b', 'task/z', wt);
    writeFileSync(join(wt, 'half.txt'), 'half done\n');
    const nested = join(m.dir, 'scratch');
    execFileSync('git', ['clone', '-q', m.remote, nested], { stdio: 'ignore' });
    const key = onTransferKey(b.home, b.hubKey, { checkout_id: CO, action: 'make' }).result.public_key;
    const hub = fakeHub();
    const payload = { checkout_id: CO, agent_id: 'agent-f', key_id: 'keykkkkllll6', recipient: key, approve: 'no', full: 'no', clone_folder: 'core', target_name: 'pc-b' };
    const r = await runPack(a.home, a.hubKey, payload, { hub: {}, auth: {}, request: hub.request, configDir: mk('cn-pko-cfg-') });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.result.no_git, false);
    assert.ok(r.result.left.includes('worktree wt-task (uncommitted work)'), JSON.stringify(r.result.left));
    const proj = mk('cn-pko-dest-');
    const dest = join(proj, 'dev-6');
    await unpackPack(b.home, b.hubKey, CO, { agent_id: 'agent-f', folder: 'dev-6', label: 'Dev 6', pack: packOf(r) }, dest, { hub: {}, auth: {}, download: hub.download, url: m.remote, cloneDir: join(proj, 'core') });
    assert.equal(readFileSync(join(dest, 'scratch', 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'hi\n');
    assert.equal(existsSync(join(dest, 'scratch', '.git')), false);
    // Its committed task branch travels with the clone's branches.
    assert.equal(git(join(proj, 'core'), 'rev-parse', '--verify', '-q', 'task/z').length > 0, true);
  });
});
