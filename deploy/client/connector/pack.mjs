/**
 * Soul and data (docs/checkout.md §2.2): one agent's data, packed on its old PC and sealed for the target connector.
 *
 * The pack holds what lives only on the old PC: from the clone the member works in (the team's shared clone for a Claude Code
 * member, its own folder for a Codex one), a git bundle of the local branches and tags `origin` lacks plus one
 * work-in-progress commit of the uncommitted and untracked files (made on a temporary index with `git commit-tree`, so no
 * hook runs and the folder's index, working tree and branches never change; its ref is deleted once the bundle is written);
 * the member's notes, the files of its own folder when that is not the clone (a folder the connector set up ignores `*` in
 * git); and its memory files. Never packed, by one rule for git and plain folders: the client's and the connector's own
 * files (`.claude/`, `.codex/`, `.mcp.json`, `.agent-hub.json`, the role and settings files, the manifest's entries),
 * credential files, dependency and build folders, and anything git ignores. The credential files and role-file edits left
 * behind are named in the pack's facts.
 *
 * Sealing: X25519 with the target's per-transfer key, HKDF-SHA-256, then AES-256-GCM in 4 MiB chunks. A chunk's nonce is its
 * counter, and its additional data binds the checkout id, the agent id, the chunk index and a last-chunk flag, so chunks can't
 * be reordered, cut short or swapped between members. Node's built-in crypto only.
 */
import { createPublicKey, createPrivateKey, generateKeyPairSync, diffieHellman, hkdfSync, randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, relative, dirname, isAbsolute, basename, resolve } from 'node:path';
import { pathKey as pathKeyOf } from './paths.mjs';
const pathKey = (p) => pathKeyOf(resolve(p));
import { existsSync, readdirSync, readFileSync, lstatSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

export const CHUNK = 4 * 1024 * 1024;
export const TAG = 16;
/** At most this much plaintext per member (docs/checkout.md §2.2). */
export const PACK_MAX = 200 * 1024 * 1024;
export const MAX_CHUNKS = Math.ceil(PACK_MAX / CHUNK) + 1;
const MAGIC = Buffer.from('CNVPACK1');
const INFO = 'conclave-transfer-v1';
const B64URL = /^[A-Za-z0-9_-]{43}$/;
/** Ids the hub makes: letters, digits, _ and -. */
const ID = /^[A-Za-z0-9_-]{1,100}$/;

/** The fixed words a pack fails with (the hub accepts only these). */
export const PACK_ERRORS = ['not_bound', 'no_folder', 'too_big', 'denied', 'git_failed', 'upload_failed'];
export class PackError extends Error { constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); } }

/** The client's and the connector's own files and folders: never packed (lower case, / separated, relative to the folder). */
const NEVER_DIRS = ['.claude', '.codex', '.git', '.conclave'];
const NEVER_FILES = ['.mcp.json', '.agent-hub.json', 'claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', '.hermes.md'];
const BUILD_DIRS = ['node_modules', 'dist', 'build', 'out', 'coverage', '.cache', 'target', '.venv', 'venv', '__pycache__', '.next', '.gradle'];
/**
 * Credential files by name: `.env*`, keys, certificates and key stores, the usual credential stores, and `credentials` or
 * `secret(s)` files of a config kind. One rule for git and plain folders; an ordinary source file such as `secretStore.ts` is packed.
 */
const CREDENTIAL = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|credentials(?:\.(?:json|ya?ml|toml|ini|txt|csv|xml|env))?|secrets?(?:\.(?:json|ya?ml|toml|ini|txt|csv|xml|env))?)$/i;
/**
 * Credential content, whatever the file's name: a Conclave key (session, app, bridge, receipt, settings or vault key) or a
 * PEM private key block. A file that holds one stays behind and is named, like a credential file.
 */
const KEY_CONTENT = [/\bah_(?:ses|app|brg|dsc|set|key|tok)_[a-z2-7]{12}_[a-z2-7]{16,}/, /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/];
export const holdsKey = (bytes) => { const t = Buffer.isBuffer(bytes) ? bytes.toString('latin1') : String(bytes); return KEY_CONTENT.some((r) => r.test(t)); };
const holdsKeyFile = (path) => { try { return holdsKey(readFileSync(path)); } catch { return false; } };
/** At most this many left-behind paths are named (the count is always given). */
export const LEFT_MAX = 50;

/** Why a folder-relative path is never packed, or null. `own` holds the connector's manifest entries for this folder. */
export function neverPacked(rel, own = new Set()) {
  const q = rel.replace(/\\/g, '/').replace(/^\.\/+/, ''), low = q.toLowerCase(), parts = low.split('/');
  if (own.has(low)) return 'connector';
  // At any depth: a clone inside the member's notes never sends its .git (its config can hold a token in a remote URL).
  if (parts.slice(0, -1).some((p) => NEVER_DIRS.includes(p)) || (parts.length === 1 && NEVER_DIRS.includes(low))) return 'client';
  if (parts.length === 1 && NEVER_FILES.includes(low)) return 'client';
  if (parts.slice(0, -1).some((p) => BUILD_DIRS.includes(p))) return 'build';
  if (CREDENTIAL.test(parts[parts.length - 1])) return 'credential';
  return null;
}

/** Git with the folder's hooks and fsmonitor off, GIT_* from the environment kept out, no prompts; `env` adds variables. */
function git(gitBin, dir, args, env = {}, input) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const r = spawnSync(gitBin, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '-C', dir, ...args],
    { encoding: 'buffer', timeout: 300_000, maxBuffer: 64 * 1024 * 1024, env: { ...base, GIT_TERMINAL_PROMPT: '0', ...env }, windowsHide: true, ...(input !== undefined ? { input: Buffer.from(input) } : {}) });
  return { status: r.status ?? 1, out: String(r.stdout ?? '').trim(), raw: String(r.stdout ?? ''), err: String(r.stderr ?? '').trim() };
}
const gitOk = (gitBin, dir, args, env, input) => {
  const r = git(gitBin, dir, args, env, input);
  if (r.status !== 0) throw new PackError('git_failed', `git ${args[0]} failed: ${r.err.split('\n')[0].slice(0, 200)}`);
  return r.out;
};

/** The folder slug Claude Code keys a project's files by: every character that is not a letter or digit becomes `-`. */
export const claudeSlug = (folder) => String(folder).replace(/[^A-Za-z0-9]/g, '-');
/** A Claude Code profile's memory folder for an agent folder. */
export const claudeMemoryDir = (configDir, folder) => join(configDir, 'projects', claudeSlug(folder), 'memory');

/** Every regular file below `dir`, relative and / separated, not following links, skipping what `skip(rel, isDir)` names. */
function filesUnder(dir, skip = () => false, max = 20_000) {
  const out = [];
  const go = (abs, rel) => {
    for (const d of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (d.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { if (!skip(r + '/', true)) go(join(abs, d.name), r); continue; }
      if (!d.isFile() || skip(r, false)) continue;
      out.push(r);
      if (out.length > max) throw new PackError('too_big', `More than ${max} files to pack.`);
    }
  };
  if (existsSync(dir)) go(dir, '');
  return out;
}

/** Pathspecs that keep the client's folders and build output out of `git add` (fast); every other rule is neverPacked's, after. */
const dirExcludes = () => [...NEVER_DIRS.filter((d) => d !== '.git').map((d) => `:(exclude,icase,top)${d}`), ...BUILD_DIRS.map((d) => `:(exclude,glob,icase)**/${d}/**`)];

/**
 * A git clone of its own: `.git` is a folder (not a worktree's file) and git answers for it. A folder the connector set up
 * from scratch (`*` in .git/info/exclude, so git sees none of its files) is not one: its files are its notes.
 */
export function ownClone(gitBin, dir) {
  if (!dir || !existsSync(join(dir, '.git')) || !lstatSync(join(dir, '.git')).isDirectory()) return false;
  if (git(gitBin, dir, ['rev-parse', '--is-inside-work-tree']).out !== 'true') return false;
  const ex = join(dir, '.git', 'info', 'exclude');
  return !(existsSync(ex) && readFileSync(ex, 'utf8').split(/\r?\n/).some((l) => l.trim() === '*'));
}

/**
 * The git part of a pack from `dir`: a bundle of the local branches and tags `origin` does not have (all of them with `full`
 * or no `origin`), and a work-in-progress commit of the uncommitted and untracked files (a temporary index and
 * `git commit-tree`, so no hook runs and the folder is unchanged; its ref is deleted once the bundle is written). A path
 * neverPacked names keeps what HEAD holds; a change to one worth naming is listed in `left`. No work in progress (the tree
 * HEAD has) makes no commit, and nothing to send makes no bundle.
 */
function gitPart(gitBin, dir, { own, full, checkoutId, tmp }) {
  const env = { GIT_INDEX_FILE: join(tmp, 'index'), GIT_AUTHOR_NAME: 'Conclave transfer', GIT_AUTHOR_EMAIL: 'transfer@conclave.invalid',
    GIT_COMMITTER_NAME: 'Conclave transfer', GIT_COMMITTER_EMAIL: 'transfer@conclave.invalid' };
  const head = git(gitBin, dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).out || null;
  const sym = git(gitBin, dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const branch = sym.status === 0 ? sym.out : null;
  if (head) gitOk(gitBin, dir, ['read-tree', head], env); else gitOk(gitBin, dir, ['read-tree', '--empty'], env);
  gitOk(gitBin, dir, ['add', '-A', '--', '.', ...dirExcludes()], env);
  // One rule for both kinds of folder: what the WIP would change, checked path by path with neverPacked.
  // Status and path pairs (A added, M changed, D deleted); with no commit yet, every file is new.
  const st = head ? git(gitBin, dir, ['diff', '--cached', '--name-status', '--no-renames', '-z', head], env).raw.split('\0') : git(gitBin, dir, ['ls-files', '-z'], env).raw.split('\0').flatMap((p) => ['A', p]);
  const pairs = [];
  for (let i = 0; i + 1 < st.length; i += 2) if (st[i + 1]) pairs.push([st[i], st[i + 1]]);
  const changed = pairs.map(([, p]) => p);
  // A file the WIP adds or changes that holds a key stays behind too (its content, checked on disk).
  const skip = pairs.map(([s, p]) => [p, neverPacked(p, own) ?? (s !== 'D' && holdsKeyFile(join(dir, ...p.split('/'))) ? 'credential' : null), s]).filter(([, why]) => why);
  if (skip.length) gitOk(gitBin, dir, head ? ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', head] : ['rm', '-q', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], env, skip.map(([p]) => `:(literal)${p}`).join('\0'));
  // Named: a credential file, and the member's own edit to a role file the repo tracks (client files it never had are not news).
  const left = skip.filter(([, why, s]) => why === 'credential' || (why === 'client' && s !== 'A')).map(([p]) => p);
  const tree = gitOk(gitBin, dir, ['write-tree'], env);
  const same = head ? gitOk(gitBin, dir, ['rev-parse', `${head}^{tree}`]) === tree : !changed.length || skip.length === changed.length;
  const ref = `refs/transfer/${checkoutId}/wip`;
  const wip = same ? null : gitOk(gitBin, dir, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `Work in progress, transfer ${checkoutId}`], env);
  if (wip) gitOk(gitBin, dir, ['update-ref', ref, wip]);
  // Other worktrees of this clone (task worktrees): their commits are on its branches and travel; their uncommitted work
  // does not, so each one with some is named as left behind.
  const wts = git(gitBin, dir, ['worktree', 'list', '--porcelain']).out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9).trim());
  for (const w of wts) {
    if (pathKey(w) === pathKey(dir) || !existsSync(w)) continue;
    if (git(gitBin, w, ['status', '--porcelain', '--untracked-files=normal']).out) left.push(`worktree ${basename(w).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'unnamed'} (uncommitted work)`);
  }
  try {
    const local = git(gitBin, dir, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']).out.split('\n').filter(Boolean);
    // Only `origin`, the repo the target clones: a commit another remote has is still sent.
    const onOrigin = !full && !!git(gitBin, dir, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/origin']).out;
    const ahead = local.filter((r) => !onOrigin || git(gitBin, dir, ['rev-list', '-n1', r, '--not', '--remotes=origin']).out);
    const branches = ahead.filter((r) => r.startsWith('refs/heads/')).length;
    const refs = [...ahead, ...(wip ? [ref] : [])];
    let bundle = null;
    if (refs.length) {
      const file = join(tmp, 'pack.bundle');
      gitOk(gitBin, dir, ['bundle', 'create', '-q', file, ...refs, ...(onOrigin ? ['--not', '--remotes=origin'] : [])]);
      bundle = readFileSync(file);
    }
    return { head, branch, wip, bundle, branches, left };
  } finally { if (wip) git(gitBin, dir, ['update-ref', '-d', ref]); }
}

/**
 * Build one agent's pack (plaintext). `folder` is its registered folder; `work` the shared clone it works in, when that is
 * another folder (a Claude Code member works in the team's clone, a Codex member in its own folder). `memoryDir` is its
 * profile's memory folder for it (or null), `full` true when the bundle must hold the whole history, `own` the manifest's
 * entries in the folder (relative). The git work comes from `work` when it is a clone of its own, else from `folder` when that
 * is one; a folder the connector set up (git ignores `*` there) and a folder without git send their files instead, so the
 * member's notes always come. From a shared clone the work in progress is sent as a branch of its own, never put in the
 * clone's working tree (other members work there). Answers `{plain, facts: {branch, memory_files, branches, files, shared,
 * left, left_count}}`. The folders' index, working tree and refs are unchanged.
 */
export function buildPack({ folder, work = null, memoryDir = null, checkoutId, agentId, full = false, own = new Set(), workOwn = new Set(), gitBin = 'git', max = PACK_MAX }) {
  if (!ID.test(checkoutId) || !ID.test(agentId)) throw new PackError('no_folder', 'Bad ids.');
  if (!folder || !existsSync(folder) || !lstatSync(folder).isDirectory()) throw new PackError('no_folder', "The agent's folder is not on this PC.");
  const entries = [], blobs = [];
  const add = (e, bytes) => { entries.push({ ...e, size: bytes.length }); blobs.push(bytes); };
  const shared = !!work && work !== folder && ownClone(gitBin, work);
  const gitDir = shared ? work : ownClone(gitBin, folder) ? folder : null;
  let g = null, files = 0;
  const left = [];
  if (gitDir) {
    const tmp = mkdtempSync(join(tmpdir(), 'cnvpack-'));
    try { g = gitPart(gitBin, gitDir, { own: shared ? workOwn : own, full, checkoutId, tmp }); } finally { rmSync(tmp, { recursive: true, force: true }); }
    if (g.bundle) add({ kind: 'bundle', path: 'repo.bundle', ...(g.wip ? { wip: g.wip } : {}) }, g.bundle);
    left.push(...g.left);
  }
  if (gitDir !== folder) {
    for (const rel of filesUnder(folder, (r, isDir) => {
      const why = neverPacked(isDir ? r + 'x' : r, own);
      if (why === 'credential' && !isDir) left.push(r);
      return !!why;
    })) { const bytes = readFileSync(join(folder, ...rel.split('/'))); if (holdsKey(bytes)) { left.push(rel); continue; } add({ kind: 'file', path: rel }, bytes); files++; }
  }
  let memory = 0;
  const memoryNames = [];
  if (memoryDir) for (const rel of filesUnder(memoryDir)) { const bytes = readFileSync(join(memoryDir, ...rel.split('/'))); if (holdsKey(bytes)) { left.push(`memory/${rel}`); continue; } add({ kind: 'memory', path: rel }, bytes); memory++; if (memoryNames.length < LEFT_MAX) memoryNames.push(rel); }
  const header = Buffer.from(JSON.stringify({ v: 1, checkout_id: checkoutId, agent_id: agentId, branch: g?.branch ?? null, head: g?.head ?? null, shared, entries }));
  const len = Buffer.alloc(4); len.writeUInt32BE(header.length);
  const plain = Buffer.concat([MAGIC, len, header, ...blobs]);
  if (plain.length > max) throw new PackError('too_big', `The data is ${mb(plain.length)} (limit ${mb(max)}).`, { size: plain.length });
  return { plain, facts: { branch: g?.branch ?? null, memory_files: memory, memory_names: memoryNames, branches: g?.branches ?? 0, files, shared, no_git: !gitDir, wip: !!g?.wip, left: left.slice(0, LEFT_MAX), left_count: left.length } };
}
const mb = (n) => `${Math.ceil(n / 1024 / 1024)} MB`;

/** A safe relative path inside a pack: / separated, no empty, `.` or `..` part, no drive or absolute start, no control character. */
export function safeRel(p) {
  if (typeof p !== 'string' || !p || p.length > 500 || /[\u0000-\u001f\\:]/.test(p) || p.startsWith('/')) return false;
  return p.split('/').every((s) => s && s !== '.' && s !== '..');
}

/** Read a pack's plaintext back: `{header, items: [{kind, path, bytes, wip?}]}`. Refuses anything malformed. */
export function readPack(plain, { checkoutId, agentId }) {
  if (plain.length < 12 || !plain.subarray(0, 8).equals(MAGIC)) throw new PackError('bad_pack', 'Not a pack.');
  const n = plain.readUInt32BE(8);
  if (n > 4 * 1024 * 1024 || 12 + n > plain.length) throw new PackError('bad_pack', 'Bad pack header.');
  let header;
  try { header = JSON.parse(plain.subarray(12, 12 + n).toString('utf8')); } catch { throw new PackError('bad_pack', 'Bad pack header.'); }
  if (header?.v !== 1 || header.checkout_id !== checkoutId || header.agent_id !== agentId || !Array.isArray(header.entries)) throw new PackError('bad_pack', 'The pack is for another transfer or agent.');
  if (header.branch !== null && (typeof header.branch !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(header.branch) || header.branch.includes('..'))) throw new PackError('bad_pack', 'Bad branch name.');
  if ((header.head ?? null) !== null && !/^[0-9a-f]{40,64}$/.test(String(header.head))) throw new PackError('bad_pack', 'Bad head.');
  if (header.shared !== undefined && typeof header.shared !== 'boolean') throw new PackError('bad_pack', 'Bad pack header.');
  let at = 12 + n;
  const items = header.entries.map((e) => {
    if (!['bundle', 'memory', 'file'].includes(e?.kind) || !safeRel(e.path) || !Number.isInteger(e.size) || e.size < 0 || at + e.size > plain.length) throw new PackError('bad_pack', 'Bad pack entry.');
    if (e.kind === 'file' && neverPacked(e.path)) throw new PackError('bad_pack', 'The pack holds a file that is never packed.');
    if (e.kind === 'bundle' && e.wip !== undefined && !/^[0-9a-f]{40,64}$/.test(e.wip)) throw new PackError('bad_pack', 'Bad bundle entry.');
    const bytes = plain.subarray(at, at + e.size); at += e.size;
    return { kind: e.kind, path: e.path, bytes, ...(e.wip ? { wip: e.wip } : {}) };
  });
  if (at !== plain.length || items.filter((i) => i.kind === 'bundle').length > 1) throw new PackError('bad_pack', 'Bad pack length.');
  return { header, items };
}

// ---- Keys and sealing ----

/** One X25519 key pair for a transfer: the public half as base64url (43 characters), the private half as PKCS#8 PEM. */
export function makeTransferKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { public_key: publicKey.export({ format: 'jwk' }).x, private_pem: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
}
const pubOf = (b64) => { if (!B64URL.test(String(b64))) throw new PackError('bad_pack', 'Bad public key.'); return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64 }, format: 'jwk' }); };
const derive = (priv, pub, salt, checkoutId, agentId) => Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: priv, publicKey: pub }), salt, `${INFO}\n${checkoutId}\n${agentId}`, 32));
const nonceOf = (i) => { const n = Buffer.alloc(12); n.writeBigUInt64BE(BigInt(i), 4); return n; };
const aadOf = (checkoutId, agentId, i, last) => Buffer.from(`conclave-pack-v1\n${checkoutId}\n${agentId}\n${i}\n${last ? 1 : 0}`);

/** Seal a pack for `recipient` (base64url): `{chunks: Buffer[], ephemeral, salt, size, sha256}` (size and hash of the ciphertext). */
export function seal(plain, recipient, { checkoutId, agentId }) {
  const pub = pubOf(recipient);
  const eph = generateKeyPairSync('x25519'), salt = randomBytes(32);
  const key = derive(eph.privateKey, pub, salt, checkoutId, agentId);
  const n = Math.max(1, Math.ceil(plain.length / CHUNK)), chunks = [], h = createHash('sha256');
  for (let i = 0; i < n; i++) {
    const c = createCipheriv('aes-256-gcm', key, nonceOf(i));
    c.setAAD(aadOf(checkoutId, agentId, i, i === n - 1));
    const out = Buffer.concat([c.update(plain.subarray(i * CHUNK, (i + 1) * CHUNK)), c.final(), c.getAuthTag()]);
    chunks.push(out); h.update(out);
  }
  key.fill(0);
  return { chunks, ephemeral: eph.publicKey.export({ format: 'jwk' }).x, salt: salt.toString('base64url'), size: chunks.reduce((s, c) => s + c.length, 0), sha256: h.digest('hex') };
}

/**
 * Open sealed chunks with the transfer's private key. The ciphertext's size and SHA-256 are checked first, before any chunk is
 * opened; then every chunk, in order, with its index and the last-chunk flag bound. Any failure refuses the whole pack.
 */
export function open(chunks, { private_pem, ephemeral, salt, size, sha256, checkoutId, agentId }) {
  const h = createHash('sha256'); let total = 0;
  for (const c of chunks) { h.update(c); total += c.length; }
  if (total !== size || h.digest('hex') !== sha256) throw new PackError('bad_pack', 'The data does not match what the old PC sent (size or SHA-256).');
  if (!chunks.length || chunks.length > MAX_CHUNKS) throw new PackError('bad_pack', 'Bad chunk count.');
  const key = derive(createPrivateKey(private_pem), pubOf(ephemeral), Buffer.from(String(salt), 'base64url'), checkoutId, agentId);
  try {
    return Buffer.concat(chunks.map((c, i) => {
      if (c.length < TAG || c.length > CHUNK + TAG) throw new PackError('bad_pack', 'Bad chunk size.');
      const d = createDecipheriv('aes-256-gcm', key, nonceOf(i));
      d.setAAD(aadOf(checkoutId, agentId, i, i === chunks.length - 1));
      d.setAuthTag(c.subarray(c.length - TAG));
      try { return Buffer.concat([d.update(c.subarray(0, c.length - TAG)), d.final()]); } catch { throw new PackError('bad_pack', `Chunk ${i + 1} of ${chunks.length} could not be opened: it was changed, moved or cut off.`); }
    }));
  } finally { key.fill(0); }
}

// ---- Unpack on the target ----

/** The branch a shared clone's work in progress arrives on (never checked out: other members work in that clone). */
export const wipBranch = (checkoutId, agentId) => `transfer/${checkoutId}/${agentId}`;

/**
 * Put a pack's git work into `folder` (a clone of the repo URL, or empty). `item` is the bundle (null when the member had
 * nothing `origin` lacks). The bundle's commits are fetched aside first, then each branch and tag is placed:
 * - one the folder lacks is created;
 * - a branch the folder has at an older commit of the same line (a fresh clone's default branch with the member's unpushed
 *   commits on top) is fast-forwarded; a branch checked out in a shared clone or in any other worktree of it only through
 *   that worktree, when it is clean;
 * - a branch that differs otherwise arrives beside it as `<wipBranch>-<commit>` (named in `renamed`), never over it; a tag
 *   that differs is left as it is (named in `kept`).
 * The member's own clone (`header.shared` false) checks out its branch at the commit it was on and gets the work in progress
 * back in the working tree, uncommitted; a shared clone gets it as the branch wipBranch() names, and its working tree is left
 * alone. No temporary ref is kept. Answers `{branch, wip_branch, kept, renamed: [{branch, as}]}`.
 */
export function unpackGit(item, header, folder, { gitBin = 'git', checkoutId, agentId = header.agent_id }) {
  const tmp = mkdtempSync(join(tmpdir(), 'cnvunpack-'));
  const kept = [], renamed = [];
  let wipBr = null;
  const IN = 'refs/cnv-in';
  try {
    if (!existsSync(join(folder, '.git'))) gitOk(gitBin, folder, ['init', '-q']);
    const ref = `refs/transfer/${checkoutId}/wip`;
    try {
      if (item) {
        const file = join(tmp, 'pack.bundle');
        writeFileSync(file, item.bytes);
        gitOk(gitBin, folder, ['bundle', 'verify', '-q', file]);
        const heads = gitOk(gitBin, folder, ['bundle', 'list-heads', file]).split('\n').map((l) => l.trim().split(/\s+/)).filter((x) => x.length === 2);
        for (const [sha, name] of heads) if (!/^[0-9a-f]{40,64}$/.test(sha) || !/^refs\/(heads|tags|transfer)\/[A-Za-z0-9._/-]{1,200}$/.test(name) || name.includes('..')) throw new PackError('bad_pack', 'Bad ref in the bundle.');
        const want = heads.filter(([, n]) => !n.startsWith('refs/transfer/') || n === ref);
        // Every commit first, under refs of our own; nothing the folder has is touched by the fetch.
        if (want.length) gitOk(gitBin, folder, ['fetch', '-q', '--no-tags', file, ...want.map(([, n]) => `+${n}:${IN}/${n.slice(5)}`)]);
        // Where each branch is checked out: this folder or another worktree of its clone. Such a branch moves only through that
        // worktree, when it is clean; moving the ref under it would show the arrived work there as staged removals.
        const out = new Map();
        const cur = git(gitBin, folder, ['symbolic-ref', '-q', 'HEAD']).out;
        if (cur) out.set(cur, folder);
        let wt = null;
        for (const l of git(gitBin, folder, ['worktree', 'list', '--porcelain']).out.split('\n')) {
          if (l.startsWith('worktree ')) wt = l.slice(9).trim();
          else if (l.startsWith('branch ') && wt && !out.has(l.slice(7).trim())) out.set(l.slice(7).trim(), wt);
        }
        const clean = (w) => !git(gitBin, w, ['status', '--porcelain', '--untracked-files=no']).out;
        for (const [sha, name] of want) {
          if (name === ref) { gitOk(gitBin, folder, ['update-ref', ref, sha]); continue; }
          const have = git(gitBin, folder, ['rev-parse', '--verify', '-q', `${name}^{commit}`]).out;
          if (have === sha) continue;
          const short = name.replace(/^refs\/(heads|tags)\//, '');
          const isHead = name.startsWith('refs/heads/');
          // The member's own branch in its own clone: checked out at its commit below, whatever the clone had.
          if (!header.shared && isHead && short === header.branch) continue;
          if (!have) { gitOk(gitBin, folder, ['update-ref', name, sha]); continue; }
          const ff = isHead && git(gitBin, folder, ['merge-base', '--is-ancestor', have, sha]).status === 0;
          const at = out.get(name);
          if (ff && !at) { gitOk(gitBin, folder, ['update-ref', name, sha, have]); continue; }
          if (ff && !header.shared && at === folder) { gitOk(gitBin, folder, ['update-ref', name, sha, have]); continue; } // checked out below
          if (ff && existsSync(at) && clean(at) && git(gitBin, at, ['merge', '-q', '--ff-only', '--no-verify', sha]).status === 0) continue;
          if (!isHead) { kept.push(short); continue; }
          // Named by the arrived commit: short, so the restore's note always has room for it.
          const as = `${wipBranch(checkoutId, agentId)}-${sha.slice(0, 10)}`;
          gitOk(gitBin, folder, ['update-ref', `refs/heads/${as}`, sha]);
          renamed.push({ branch: short, as });
        }
      }
      const wip = item?.wip ?? null;
      const at = (wip ? git(gitBin, folder, ['rev-parse', '--verify', '-q', `${wip}^`]).out : null) || header.head || null;
      if (header.shared) {
        if (wip) { wipBr = wipBranch(checkoutId, agentId); gitOk(gitBin, folder, ['update-ref', `refs/heads/${wipBr}`, wip]); }
      } else {
        const ok = at && git(gitBin, folder, ['rev-parse', '--verify', '-q', `${at}^{commit}`]).status === 0;
        if (header.branch && ok) gitOk(gitBin, folder, ['checkout', '-q', '-B', header.branch, at]);
        else if (ok) gitOk(gitBin, folder, ['checkout', '-q', '--detach', at]);
        // The working tree becomes the work in progress, the index stays at the commit: the edits are uncommitted, as they were.
        if (wip) { gitOk(gitBin, folder, ['read-tree', '-u', '--reset', wip]); gitOk(gitBin, folder, ['reset', '-q']); }
      }
    } finally {
      git(gitBin, folder, ['update-ref', '-d', ref]);
      const ours = git(gitBin, folder, ['for-each-ref', '--format=%(refname)', IN]).out.split('\n').filter(Boolean);
      if (ours.length) git(gitBin, folder, ['update-ref', '--stdin'], {}, ours.map((r) => `delete ${r}\n`).join(''));
    }
    return { branch: header.branch, wip_branch: wipBr, kept, renamed };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** Write a non-git pack's files into `folder`, never over an existing file and never a file that is never packed. */
export function unpackFiles(items, folder) {
  let n = 0;
  for (const i of items.filter((x) => x.kind === 'file')) {
    const dest = join(folder, ...i.path.split('/'));
    if (relative(folder, dest).startsWith('..') || isAbsolute(relative(folder, dest)) || existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, i.bytes, { flag: 'wx' });
    n++;
  }
  return n;
}

/**
 * Write memory files into `memoryDir` only when it is empty or missing: existing memory is never merged into or overwritten.
 * Answers `{written, kept}`: `kept` true when the folder already had memory (nothing written).
 */
export function unpackMemory(items, memoryDir) {
  const mem = items.filter((x) => x.kind === 'memory');
  if (!mem.length) return { written: 0, kept: false };
  if (existsSync(memoryDir) && readdirSync(memoryDir).length) return { written: 0, kept: true };
  for (const i of mem) {
    const dest = join(memoryDir, ...i.path.split('/'));
    if (relative(memoryDir, dest).startsWith('..')) continue;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, i.bytes, { flag: 'wx' });
  }
  return { written: mem.length, kept: false };
}
