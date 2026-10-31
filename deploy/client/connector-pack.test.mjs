// Soul and data packs (connector/pack.mjs; docs/checkout.md §2.2): what a pack holds and leaves out, that the source folder is
// unchanged, that a sealed pack opens only whole and in order for its own transfer and agent, and that the target gets the
// branches, the work in progress and the memory without overwriting memory it has. Temporary folders and git repos only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildPack, readPack, seal, open, makeTransferKey, unpackGit, unpackFiles, unpackMemory, neverPacked, holdsKey, claudeSlug, PackError, CHUNK } from './connector/pack.mjs';

const tmp = [];
const mk = (p = 'cn-pack-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const IDS = { checkoutId: 'cko_abc123', agentId: 'agent-rowan1' };
const lf = (t) => t.replace(/\r\n/g, '\n');
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.message; } return 'ok'; };

/** A bare remote with one pushed commit on main, and a clone of it as the agent's folder. */
function repo() {
  const root = mk(), remote = join(root, 'remote.git'), folder = join(root, 'rowan');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'clone', '-q', remote, folder); git(folder, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(folder, 'README.md'), 'hello\n');
  writeFileSync(join(folder, '.gitignore'), 'ignored.log\n');
  git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'first'); git(folder, 'push', '-q', 'origin', 'HEAD:main');
  return { root, remote, folder };
}

describe('sealing', () => {
  const k = makeTransferKey();
  const plain = Buffer.alloc(CHUNK * 2 + 123, 7);
  const s = seal(plain, k.public_key, IDS);
  const opts = { private_pem: k.private_pem, ephemeral: s.ephemeral, salt: s.salt, size: s.size, sha256: s.sha256, ...IDS };
  test('a sealed pack opens whole, in order, with its own key, transfer and agent', () => {
    assert.equal(s.chunks.length, 3);
    assert.match(k.public_key, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(open(s.chunks, opts), plain);
  });
  test('reordered, cut off, swapped or changed chunks are refused, and size or hash first', () => {
    const swapped = [s.chunks[1], s.chunks[0], s.chunks[2]];
    const re = seal(plain, k.public_key, IDS);
    const sum = (cs) => ({ size: cs.reduce((n, c) => n + c.length, 0), sha256: (/** @type {any} */ (globalThis).h = null, require_sha(cs)) });
    // Size and hash are checked before any chunk is opened.
    assert.match(code(() => open(swapped, opts)), /bad_pack/);
    assert.throws(() => open(swapped, opts), /size or SHA-256/);
    // With size and hash made to match, the chunk order, the last-chunk flag and the agent are still bound.
    assert.throws(() => open(swapped, { ...opts, ...sum(swapped) }), /could not be opened/);
    const cut = s.chunks.slice(0, 2);
    assert.throws(() => open(cut, { ...opts, ...sum(cut) }), /could not be opened/);
    assert.throws(() => open(s.chunks, { ...opts, agentId: 'agent-other' }), /could not be opened/);
    assert.throws(() => open(s.chunks, { ...opts, checkoutId: 'cko_other' }), /could not be opened/);
    const mixed = [s.chunks[0], re.chunks[1], s.chunks[2]];
    assert.throws(() => open(mixed, { ...opts, ...sum(mixed) }), /could not be opened/);
    const flipped = s.chunks.map((c) => Buffer.from(c)); flipped[2][5] ^= 1;
    assert.throws(() => open(flipped, { ...opts, ...sum(flipped) }), /could not be opened/);
    const other = makeTransferKey();
    assert.throws(() => open(s.chunks, { ...opts, private_pem: other.private_pem }), /could not be opened/);
  });
  test('a public key that is not base64url is refused', () => {
    assert.throws(() => seal(plain, k.public_key.replace(/./, '+'), IDS), PackError);
  });
});
import { createHash, randomBytes } from 'node:crypto';
function require_sha(cs) { const h = createHash('sha256'); for (const c of cs) h.update(c); return h.digest('hex'); }

describe('what a pack holds', { skip: !hasGit && 'git is not installed' }, () => {
  test('unpushed branches and tags, the work in progress and untracked files; never client, connector, credential or build files; the source is unchanged', () => {
    const { remote, folder } = repo();
    git(folder, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(folder, 'feature.txt'), 'committed but not pushed\n');
    git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'feature work'); git(folder, 'tag', 'v-local');
    writeFileSync(join(folder, 'README.md'), 'hello, changed\n');          // uncommitted change
    git(folder, 'add', 'README.md');                                     // staged too: the index must not change
    writeFileSync(join(folder, 'notes.md'), 'untracked note\n');           // untracked
    writeFileSync(join(folder, 'ignored.log'), 'ignored\n');               // ignored: stays behind
    for (const [p, t] of [['.env', 'SECRET=1'], ['.mcp.json', '{}'], ['.agent-hub.json', '{}'], ['CLAUDE.local.md', 'x'], ['own.txt', 'connector'], ['id_rsa', 'k'], ['config/credentials.json', '{}']]) { mkdirSync(join(folder, p, '..'), { recursive: true }); writeFileSync(join(folder, p), t); }
    mkdirSync(join(folder, '.claude'), { recursive: true }); writeFileSync(join(folder, '.claude', 'settings.local.json'), '{}');
    mkdirSync(join(folder, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(folder, 'node_modules', 'x', 'i.js'), '1');
    const before = { status: git(folder, 'status', '--porcelain=v1', '-uall'), refs: git(folder, 'for-each-ref'), index: readFileSync(join(folder, '.git', 'index')), head: git(folder, 'rev-parse', 'HEAD') };
    const mem = join(mk(), 'memory'); mkdirSync(mem); writeFileSync(join(mem, 'MEMORY.md'), '- one\n'); writeFileSync(join(mem, 'one.md'), 'fact\n');

    const { plain, facts } = buildPack({ folder, memoryDir: mem, ...IDS, own: new Set(['own.txt']) });
    assert.deepEqual(facts, { branch: 'feature', memory_files: 2, memory_names: ['MEMORY.md', 'one.md'], branches: 1, files: 0, shared: false, no_git: false, wip: true, left: ['.env', 'config/credentials.json', 'id_rsa'], left_count: 3 });
    // The source folder: index, working tree, refs and HEAD unchanged, and the temporary ref gone.
    assert.equal(git(folder, 'status', '--porcelain=v1', '-uall'), before.status);
    assert.equal(git(folder, 'for-each-ref'), before.refs);
    assert.deepEqual(readFileSync(join(folder, '.git', 'index')), before.index);
    assert.equal(git(folder, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(folder, 'for-each-ref', 'refs/transfer'), '');

    const { header, items } = readPack(plain, IDS);
    assert.equal(header.branch, 'feature');
    assert.deepEqual(items.map((i) => i.kind).sort(), ['bundle', 'memory', 'memory']);
    // The work-in-progress commit's tree: the change and the untracked note, none of the never-packed files.
    const probe = join(mk(), 'probe'); git(tmpdir(), 'clone', '-q', remote, probe); writeFileSync(join(probe, 'b.bundle'), items.find((i) => i.kind === 'bundle').bytes);
    const wip = items.find((i) => i.kind === 'bundle').wip;
    git(probe, 'fetch', '-q', join(probe, 'b.bundle'), `refs/transfer/${IDS.checkoutId}/wip:refs/x`);
    const files = git(probe, 'ls-tree', '-r', '--name-only', wip).split('\n');
    assert.ok(files.includes('notes.md') && files.includes('feature.txt') && files.includes('README.md'));
    for (const f of ['.env', '.mcp.json', '.agent-hub.json', 'CLAUDE.local.md', 'own.txt', 'id_rsa', 'config/credentials.json', '.claude/settings.local.json', 'node_modules/x/i.js', 'ignored.log']) assert.ok(!files.includes(f), `${f} must not be packed`);
    assert.equal(git(probe, 'show', `${wip}:README.md`), 'hello, changed');
  });

  // Made-up shapes, built at run time: never a real key.
  const fakeKey = (kind) => `ah_${kind}_${'a'.repeat(12)}_${'b'.repeat(32)}`;
  const PEM = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----'].join(' ') + '\nAAAA\n';
  const CRED_FILES = ['.env', '.env.local', 'server.pem', 'tls.key', 'id_ed25519', '.git-credentials', '.npmrc', '.pgpass', 'credentials.json', 'config/secrets.yaml'];
  const CLIENT_FILES = ['.claude/settings.local.json', '.codex/config.toml', '.mcp.json', '.agent-hub.json'];
  const KEY_FILES = { 'notes/session.txt': `token ${fakeKey('ses')}\n`, 'deploy/app.txt': `${fakeKey('app')}\n`, 'tools/tok.md': `use ${fakeKey('tok')}\n`, 'deploy/deploy-key.txt': PEM };
  const plant = (folder) => {
    for (const p of [...CRED_FILES, ...CLIENT_FILES]) { mkdirSync(join(folder, p, '..'), { recursive: true }); writeFileSync(join(folder, p), 'x=1\n'); }
    for (const [p, t] of Object.entries(KEY_FILES)) { mkdirSync(join(folder, p, '..'), { recursive: true }); writeFileSync(join(folder, p), t); }
    writeFileSync(join(folder, 'secretStore.ts'), 'export const store = new Map();\n'); writeFileSync(join(folder, 'ok.txt'), 'plain\n');
  };
  const keyed = Object.keys(KEY_FILES);
  const noKey = (plain) => { const t = plain.toString('latin1'); return !t.includes(fakeKey('ses')) && !t.includes(fakeKey('app')) && !t.includes(fakeKey('tok')) && !t.includes('PRIVATE KEY'); };

  test('a file is a key by its content: Conclave keys and PEM private keys, never ordinary text', () => {
    for (const k of ['ses', 'app', 'brg', 'dsc', 'set', 'key', 'tok']) assert.equal(holdsKey(Buffer.from(`x ${fakeKey(k)} y`)), true, k);
    assert.equal(holdsKey(Buffer.from(PEM)), true);
    for (const t of ['ah_ses_short', 'the word ah_app_ alone', '-----BEGIN PUBLIC KEY-----', 'const secretStore = 1']) assert.equal(holdsKey(Buffer.from(t)), false, t);
  });

  test('git work: credential files, the client\'s and connector\'s folders and files holding a key never leave; a tracked file given a key keeps its committed text', () => {
    const { remote, folder } = repo();
    plant(folder);
    writeFileSync(join(folder, 'README.md'), `hello ${fakeKey('ses')}\n`);   // a tracked file the member put a key in
    const { plain, facts } = buildPack({ folder, ...IDS });
    for (const p of [...CRED_FILES, ...keyed, 'README.md']) assert.ok(facts.left.includes(p), `${p} is named as left behind`);
    for (const p of CLIENT_FILES) assert.ok(!facts.left.includes(p), `${p} is the client's, not news`);
    const { items } = readPack(plain, IDS);
    const b = items.find((i) => i.kind === 'bundle');
    const probe = join(mk(), 'probe'); git(tmpdir(), 'clone', '-q', remote, probe); writeFileSync(join(probe, 'b.bundle'), b.bytes);
    git(probe, 'fetch', '-q', join(probe, 'b.bundle'), `refs/transfer/${IDS.checkoutId}/wip:refs/x`);
    const files = git(probe, 'ls-tree', '-r', '--name-only', b.wip).split('\n');
    assert.ok(files.includes('ok.txt') && files.includes('secretStore.ts'));
    for (const p of [...CRED_FILES, ...CLIENT_FILES, ...keyed]) assert.ok(!files.includes(p), `${p} must not be packed`);
    assert.ok(!git(probe, 'show', `${b.wip}:README.md`).includes('ah_ses_'));
    assert.ok(noKey(plain));
  });

  test('plain files and memory: the same files stay behind, named, and no key is in the pack', () => {
    const folder = mk(); plant(folder);
    const mem = join(mk(), 'memory'); mkdirSync(mem); writeFileSync(join(mem, 'MEMORY.md'), '- one\n'); writeFileSync(join(mem, 'leak.md'), `key ${fakeKey('ses')}\n`);
    const { plain, facts } = buildPack({ folder, memoryDir: mem, ...IDS });
    for (const p of [...CRED_FILES, ...keyed, 'memory/leak.md']) assert.ok(facts.left.includes(p), `${p} is named as left behind`);
    assert.deepEqual(facts.memory_names, ['MEMORY.md']);
    const { items } = readPack(plain, IDS);
    assert.deepEqual(items.filter((i) => i.kind === 'file').map((i) => i.path).sort(), ['ok.txt', 'secretStore.ts']);
    assert.ok(noKey(plain));
  });

  test('a pack over the limit fails with its size and the limit', () => {
    const { folder } = repo();
    writeFileSync(join(folder, 'big.bin'), randomBytes(2 * 1024 * 1024));
    assert.throws(() => buildPack({ folder, ...IDS, max: 1024 * 1024 }), (e) => e.code === 'too_big' && /The data is \d+ MB \(limit 1 MB\)/.test(e.message));
  });

  test('on the target: the branch, the uncommitted work and the untracked file come back, origin stays the repo URL, the temporary ref goes', () => {
    const { remote, folder } = repo();
    git(folder, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(folder, 'feature.txt'), 'f\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'f');
    writeFileSync(join(folder, 'README.md'), 'wip\n'); writeFileSync(join(folder, 'notes.md'), 'n\n');
    const k = makeTransferKey();
    const { plain } = buildPack({ folder, ...IDS });
    const s = seal(plain, k.public_key, IDS);
    const back = open(s.chunks, { private_pem: k.private_pem, ephemeral: s.ephemeral, salt: s.salt, size: s.size, sha256: s.sha256, ...IDS });
    const { header, items } = readPack(back, IDS);
    const target = join(mk(), 'rowan'); git(tmpdir(), 'clone', '-q', remote, target); git(target, 'config', 'core.autocrlf', 'false');
    assert.deepEqual(unpackGit(items.find((i) => i.kind === 'bundle'), header, target, IDS), { branch: 'feature', wip_branch: null, kept: [], renamed: [] });
    assert.equal(git(target, 'symbolic-ref', '--short', 'HEAD'), 'feature');
    assert.equal(lf(readFileSync(join(target, 'feature.txt'), 'utf8')), 'f\n');
    assert.equal(lf(readFileSync(join(target, 'README.md'), 'utf8')), 'wip\n');
    assert.match(git(target, 'status', '--porcelain=v1'), /^ ?M README.md/m);       // uncommitted, as it was
    assert.match(git(target, 'status', '--porcelain=v1'), /\?\? notes.md/);       // untracked, as it was
    assert.equal(git(target, 'remote', 'get-url', 'origin'), remote);
    assert.equal(git(target, 'for-each-ref', 'refs/transfer'), '');
  });

  test('an unpushed commit on the default branch comes along: a clean own clone checks it out, nothing uncommitted', () => {
    const { remote, folder } = repo();
    writeFileSync(join(folder, 'local.txt'), 'not pushed\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'local');
    const mine = git(folder, 'rev-parse', 'HEAD');
    const { plain, facts } = buildPack({ folder, ...IDS });
    assert.equal(facts.wip, false);
    const { header, items } = readPack(plain, IDS);
    // The target clones the repo URL without checking out (as unpackPack does for a member's own clone): it has main already.
    const target = join(mk(), 'rowan'); git(tmpdir(), 'clone', '-q', '--no-checkout', remote, target); git(target, 'config', 'core.autocrlf', 'false');
    assert.notEqual(git(target, 'rev-parse', 'main'), mine);
    assert.deepEqual(unpackGit(items.find((i) => i.kind === 'bundle'), header, target, IDS), { branch: 'main', wip_branch: null, kept: [], renamed: [] });
    assert.equal(git(target, 'rev-parse', 'HEAD'), mine);
    assert.equal(lf(readFileSync(join(target, 'local.txt'), 'utf8')), 'not pushed\n');
    assert.equal(git(target, 'status', '--porcelain=v1'), '');
    assert.equal(git(target, 'for-each-ref', 'refs/cnv-in'), '');
  });

  test('a shared clone: its checked-out default branch is fast-forwarded when clean; a branch that diverged arrives beside it, never over it', () => {
    const { remote, folder } = repo();
    git(folder, 'checkout', '-q', '-b', 'topic'); writeFileSync(join(folder, 't.txt'), 'old pc\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'topic, old PC');
    git(folder, 'checkout', '-q', 'main'); writeFileSync(join(folder, 'local.txt'), 'not pushed\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'local');
    const mine = git(folder, 'rev-parse', 'main'), topic = git(folder, 'rev-parse', 'topic');
    const notes = mk(); writeFileSync(join(notes, 'NOTES.md'), 'n\n');
    const { plain } = buildPack({ folder: notes, work: folder, ...IDS });
    const { header, items } = readPack(plain, IDS);
    assert.equal(header.shared, true);
    // The team's clone on the target: checked out on main, with its own topic branch.
    const target = join(mk(), 'core'); git(tmpdir(), 'clone', '-q', remote, target); git(target, 'config', 'core.autocrlf', 'false');
    git(target, 'checkout', '-q', '-b', 'topic'); writeFileSync(join(target, 't.txt'), 'new pc\n'); git(target, 'add', '.'); git(target, 'commit', '-q', '-m', 'topic, here'); git(target, 'checkout', '-q', 'main');
    const here = git(target, 'rev-parse', 'topic');
    const r = unpackGit(items.find((i) => i.kind === 'bundle'), header, target, IDS);
    const as = `transfer/${IDS.checkoutId}/${IDS.agentId}-${topic.slice(0, 10)}`;
    assert.deepEqual(r.renamed, [{ branch: 'topic', as }]);
    assert.equal(git(target, 'rev-parse', 'main'), mine);                       // fast-forwarded
    assert.equal(lf(readFileSync(join(target, 'local.txt'), 'utf8')), 'not pushed\n');
    assert.equal(git(target, 'rev-parse', 'topic'), here);                      // never over the branch that was there
    assert.equal(git(target, 'rev-parse', as), topic);
    assert.equal(git(target, 'status', '--porcelain=v1'), '');
    assert.equal(git(target, 'for-each-ref', 'refs/cnv-in'), '');
  });

  test('a branch checked out in another worktree of the clone moves only through that worktree when clean, else arrives beside it', () => {
    const { remote, folder } = repo();
    for (const b of ['task-a', 'task-b']) { git(folder, 'checkout', '-q', '-b', b, 'main'); writeFileSync(join(folder, `${b}.txt`), 'old pc\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', b); }
    git(folder, 'checkout', '-q', 'main');
    const a = git(folder, 'rev-parse', 'task-a'), b = git(folder, 'rev-parse', 'task-b');
    const notes = mk(); writeFileSync(join(notes, 'NOTES.md'), 'n\n');
    const { header, items } = readPack(buildPack({ folder: notes, work: folder, ...IDS }).plain, IDS);
    // The target's clone has both task branches at main, each checked out in a worktree; task-b's worktree has an edit.
    const base = mk(), target = join(base, 'core'); git(tmpdir(), 'clone', '-q', remote, target); git(target, 'config', 'core.autocrlf', 'false');
    const wa = join(base, 'wt-a'), wb = join(base, 'wt-b');
    git(target, 'worktree', 'add', '-q', '-b', 'task-a', wa); git(target, 'worktree', 'add', '-q', '-b', 'task-b', wb);
    for (const w of [wa, wb]) git(w, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(wb, 'README.md'), 'edited here\n');
    const before = git(target, 'rev-parse', 'main');
    const r = unpackGit(items.find((i) => i.kind === 'bundle'), header, target, IDS);
    assert.equal(git(wa, 'rev-parse', 'HEAD'), a);                       // clean worktree: fast-forwarded through it
    assert.equal(git(wa, 'status', '--porcelain=v1'), '');               // and its files match, no staged removals
    assert.equal(git(wb, 'rev-parse', 'HEAD'), before);                  // an edit there: never moved under it
    assert.equal(git(wb, 'status', '--porcelain=v1'), 'M README.md');
    assert.deepEqual(r.renamed, [{ branch: 'task-b', as: `transfer/${IDS.checkoutId}/${IDS.agentId}-${b.slice(0, 10)}` }]);
    assert.equal(git(target, 'rev-parse', r.renamed[0].as), b);
  });

  test('with no remote the bundle holds the whole history', () => {
    const folder = mk();
    git(folder, 'init', '-q'); writeFileSync(join(folder, 'a.txt'), 'a\n'); git(folder, 'add', '.'); git(folder, 'commit', '-q', '-m', 'a');
    const { plain } = buildPack({ folder, ...IDS, full: true });
    const { header, items } = readPack(plain, IDS);
    const target = mk();
    unpackGit(items[0], header, target, IDS);
    assert.equal(lf(readFileSync(join(target, 'a.txt'), 'utf8')), 'a\n');
  });
});

describe('folders without git and memory', () => {
  test('a folder without git sends its files by the same skip rules', () => {
    const folder = mk();
    for (const [p, t] of [['plan.md', 'p'], ['sub/data.csv', '1,2'], ['.env.local', 's'], ['.claude/x.json', '{}'], ['.mcp.json', '{}'], ['CLAUDE.md', 'r'], ['dist/out.js', 'b'], ['server.key', 'k']]) { mkdirSync(join(folder, p, '..'), { recursive: true }); writeFileSync(join(folder, p), t); }
    const { plain, facts } = buildPack({ folder, ...IDS, gitBin: hasGit ? 'git' : 'git-missing' });
    assert.equal(facts.files, 2);
    const { items } = readPack(plain, IDS);
    assert.deepEqual(items.map((i) => i.path).sort(), ['plan.md', 'sub/data.csv']);
    const target = mk(); writeFileSync(join(target, 'plan.md'), 'theirs');
    assert.equal(unpackFiles(items, target), 1);
    assert.equal(lf(readFileSync(join(target, 'plan.md'), 'utf8')), 'theirs');      // never over an existing file
  });
  test('memory goes only into an empty memory folder, and existing memory is kept', () => {
    const items = [{ kind: 'memory', path: 'MEMORY.md', bytes: Buffer.from('- moved\n') }, { kind: 'memory', path: 'sub/a.md', bytes: Buffer.from('a') }];
    const empty = join(mk(), 'memory');
    assert.deepEqual(unpackMemory(items, empty), { written: 2, kept: false });
    assert.equal(lf(readFileSync(join(empty, 'MEMORY.md'), 'utf8')), '- moved\n');
    const full = mk(); writeFileSync(join(full, 'MEMORY.md'), '- mine\n');
    assert.deepEqual(unpackMemory(items, full), { written: 0, kept: true });
    assert.equal(lf(readFileSync(join(full, 'MEMORY.md'), 'utf8')), '- mine\n');
    assert.deepEqual(readdirSync(full), ['MEMORY.md']);
  });
  test('the never-packed rules and the Claude Code slug', () => {
    for (const p of ['.claude/settings.json', '.codex/config.toml', '.mcp.json', '.agent-hub.json', 'CLAUDE.md', '.env', 'a/.env.prod', 'keys/id_ed25519', 'x/node_modules/y.js', 'cert.pem']) assert.ok(neverPacked(p), p);
    for (const p of ['src/main.ts', 'docs/CLAUDE.md', 'notes/env.md']) assert.equal(neverPacked(p), null, p);
    assert.equal(claudeSlug('C:\\Workspace\\Conclave-team\\dev 4'), 'C--Workspace-Conclave-team-dev-4');
  });
  test('a pack for another transfer or agent, or with a bad path, is refused', () => {
    const folder = mk(); writeFileSync(join(folder, 'a.md'), 'a');
    const { plain } = buildPack({ folder, ...IDS, gitBin: 'git-missing' });
    assert.equal(code(() => readPack(plain, { ...IDS, agentId: 'agent-other' })), 'bad_pack');
    const bad = Buffer.from(plain.toString('latin1').replace('"path":"a.md"', '"path":"../a"'), 'latin1');
    assert.equal(code(() => readPack(bad, IDS)), 'bad_pack');
  });
});
