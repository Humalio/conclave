/**
 * A transfer's Soul and data orders on a connector PC (docs/checkout.md §2.2, docs/connector.md "PC actions").
 *
 * - `transfer_key` (the target): `make` creates one X25519 key pair for the transfer, keeps the private half in this connector's
 *   home only (`transfer-keys/`, owner-only) and answers the public half; `drop` deletes it. A key left behind goes after 72 hours.
 * - `pack` (the member's PC): checks the agent's folder still holds the key the order names, asks the PC user first when another
 *   person owns the target (the Needs you card), stops the agent's run, packs its folder and memory (pack.mjs), seals the pack
 *   to the target's key and uploads the chunks. Answers the facts the target needs, or a fixed word.
 *
 * Nothing here pushes, deletes or changes the folder: the work-in-progress commit is a temporary ref pack.mjs deletes again.
 */
import { join, relative, sep, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { readdirSync, statSync, rmSync, chmodSync, existsSync, mkdirSync, cpSync } from 'node:fs';
import { readJson, atomicWrite, pathKey } from './paths.mjs';
import { readKeyFile, labelHoldingKey } from './keyfile.mjs';
import { allBindings } from './registry.mjs';
import { entries as manifestEntries } from './manifest.mjs';
import { runEnv } from './profiles.mjs';
import { gitPath } from './entries.mjs';
import { requestPickup, pickupApproved, pickupDenied, spendPickup } from './approvals.mjs';
import { buildPack, ownClone, claudeMemoryDir, makeTransferKey, seal, open, readPack, unpackGit, unpackFiles, unpackMemory, PackError, LEFT_MAX } from './pack.mjs';

/** A transfer key the hub never asked to drop goes after this long. */
export const KEY_KEEP_MS = 72 * 3600_000;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const hubHash = (hubKey) => createHash('sha256').update(String(hubKey)).digest('hex').slice(0, 24);
export const transferKeyPath = (home, hubKey, checkoutId) => join(home, 'transfer-keys', `${hubHash(hubKey)}-${checkoutId}.json`);

/** The private half of this PC's key for one transfer, or null. */
export function loadTransferKey(home, hubKey, checkoutId) {
  if (!ID.test(checkoutId)) return null;
  const k = readJson(transferKeyPath(home, hubKey, checkoutId), null);
  return k && typeof k.private_pem === 'string' && typeof k.public_key === 'string' ? k : null;
}

/** A `transfer_key` order: `{state, result}` for the hub. Making twice answers the same key (a restart makes no second one). */
export function onTransferKey(home, hubKey, payload, now = Date.now()) {
  const path = transferKeyPath(home, hubKey, payload.checkout_id);
  if (payload.action === 'drop') { rmSync(path, { force: true }); return { state: 'done', result: { dropped: true } }; }
  const had = loadTransferKey(home, hubKey, payload.checkout_id);
  if (had) return { state: 'done', result: { public_key: had.public_key } };
  const k = makeTransferKey();
  atomicWrite(path, JSON.stringify({ checkout_id: payload.checkout_id, public_key: k.public_key, private_pem: k.private_pem, at: now }) + '\n', true);
  try { chmodSync(path, 0o600); } catch { /* Windows: the home folder is the user's own */ }
  return { state: 'done', result: { public_key: k.public_key } };
}

/** Keys older than 72 hours go (the hub's drop order was lost, or the transfer never finished). */
export function sweepTransferKeys(home, now = Date.now()) {
  const dir = join(home, 'transfer-keys');
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    const p = join(dir, f);
    try { if (now - statSync(p).mtimeMs > KEY_KEEP_MS) { rmSync(p, { force: true }); n++; } } catch { /* gone already */ }
  }
  return n;
}

/** The approval key of one pack on the Needs you card (the same store as a key pickup's). */
export const packApprovalId = (checkoutId, agentId) => `pack-${checkoutId}-${agentId}`;

/**
 * A `pack` order. `deps`: `hub`, `auth` (the PC's headers), `request` (hubclient), `stopAgent(agentId)`, `gitBin`, `configDir`
 * (tests). Answers `{state: 'wait'}` while the PC user has not answered, else `{state: 'done'|'failed', result}`.
 */
export async function runPack(home, hubKey, payload, deps) {
  const kf = readKeyFile(home);
  const section = kf.ok ? kf.data.hubs?.[hubKey] : null;
  const fail = (code, extra = {}) => ({ state: 'failed', result: { code, ...extra } });
  const label = section ? labelHoldingKey(home, hubKey, payload.key_id) : null;
  const mine = label ? allBindings(home).filter((b) => b.hub_id === section.hub_id && b.ca_sha256 === section.ca_sha256 && b.agent === label) : [];
  // Only the agent the hub named, still holding that key, in one folder.
  if (!mine.length || mine.some((b) => b.agent_id && b.agent_id !== payload.agent_id)) return fail('not_bound');
  const b = mine[0];
  const approval = packApprovalId(payload.checkout_id, payload.agent_id);
  const configDir = deps.configDir ?? runEnv(home, b.path).CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const memoryDir = !b.provider || b.provider === 'claude_code' ? claudeMemoryDir(configDir, b.path) : null;
  // A Claude Code member works in the team's clone beside its folder; a Codex member's folder is its clone.
  const work = payload.clone_folder && (!b.provider || b.provider === 'claude_code') ? join(dirname(b.path), payload.clone_folder) : null;
  if (payload.approve === 'yes') {
    if (pickupDenied(home, hubKey, approval)) return fail('denied');
    if (!pickupApproved(home, hubKey, approval)) {
      // Its own card (docs/connector.md "PC actions"): who leaves, for which PC, and what goes with it.
      requestPickup(home, hubKey, approval, `Send ${String(label).slice(0, 60)}'s work to another person's PC`, [], { kind: 'pack', agent: label, target: payload.target_name, shared: !!work && ownClone(deps.gitBin ?? gitPath(home) ?? 'git', work), memory: memoryNames(memoryDir) });
      return { state: 'wait' };
    }
  }
  try { await deps.stopAgent?.(payload.agent_id); } catch { /* its run may already be over */ }
  const ownIn = (dir) => new Set(manifestEntries(home).filter((m) => m.folder && pathKey(m.folder) === pathKey(dir) && m.kind !== 'agent_folder')
    .map((m) => relative(dir, m.target).split(sep).join('/').toLowerCase()).filter((r) => r && !r.startsWith('..')));
  let built;
  try { built = buildPack({ folder: b.path, work, memoryDir, checkoutId: payload.checkout_id, agentId: payload.agent_id, full: payload.full === 'yes', own: ownIn(b.path), workOwn: work ? ownIn(work) : new Set(), gitBin: deps.gitBin ?? gitPath(home) ?? 'git' }); }
  catch (e) { return e instanceof PackError ? fail(e.code, e.size ? { size: e.size } : {}) : fail('git_failed'); }
  const s = seal(built.plain, payload.recipient, { checkoutId: payload.checkout_id, agentId: payload.agent_id });
  for (const [i, c] of s.chunks.entries()) {
    let ok = false;
    for (let t = 0; t < 3 && !ok; t++) {
      const r = await deps.request(deps.hub, 'PUT', `/connector/v1/packs/${payload.checkout_id}/${payload.agent_id}/${i}`, { raw: c, headers: deps.auth, timeoutMs: 120_000 }).catch(() => ({ status: 0 }));
      ok = r.status === 200;
      if (r.status === 404 || r.status === 413) break; // the order closed, or the hub refuses: no retry helps
    }
    if (!ok) return fail('upload_failed');
  }
  if (payload.approve === 'yes') spendPickup(home, hubKey, approval);
  const f = built.facts;
  return { state: 'done', result: { size: s.size, sha256: s.sha256, chunks: s.chunks.length, ephemeral: s.ephemeral, salt: s.salt, branch: f.branch, memory_files: f.memory_files, branches: f.branches,
    files: f.files, wip: f.wip, shared: f.shared, no_git: f.no_git, memory_names: f.memory_names, left: f.left, left_count: f.left_count } };
}
/** The names of the memory files a pack would send (the approval card lists them), at most LEFT_MAX. */
function memoryNames(dir) {
  if (!dir || !existsSync(dir)) return [];
  try { return readdirSync(dir, { recursive: true }).map(String).filter((f) => statSync(join(dir, f)).isFile()).map((f) => f.split(sep).join('/')).sort().slice(0, LEFT_MAX); } catch { return []; }
}

/**
 * The target's half at restore: downloads one member's staged chunks and opens them with this PC's transfer key. `pack` is the
 * restore view's `pack` (size, sha256, chunks, ephemeral, salt). Answers the plaintext; throws a PackError (`bad_pack`, `no_key`).
 */
export async function fetchPack(home, hubKey, checkoutId, agentId, pack, deps) {
  const key = loadTransferKey(home, hubKey, checkoutId);
  if (!key) throw new PackError('no_key', 'This PC has no key for the transfer.');
  const chunks = [];
  for (let i = 0; i < pack.chunks; i++) {
    const r = await deps.download(deps.hub, `/connector/v1/packs/${checkoutId}/${agentId}/${i}`, { headers: deps.auth, maxBytes: 4 * 1024 * 1024 + 64, timeoutMs: 120_000 });
    if (r.status !== 200) throw new PackError('bad_pack', `Chunk ${i} could not be read (${r.status}).`);
    chunks.push(r.body);
  }
  return open(chunks, { private_pem: key.private_pem, ...pack, checkoutId, agentId });
}

const memoryStage = (home, hubKey, checkoutId, agentId) => join(home, 'transfer-memory', `${hubHash(hubKey)}-${checkoutId}-${agentId}`);
/** The memory folder of a Claude Code agent's folder on this PC (its profile's config folder), or null for another app. */
export function memoryDirFor(home, folder, provider) {
  if (provider && provider !== 'claude_code') return null;
  return claudeMemoryDir(runEnv(home, folder).CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), folder);
}

/**
 * Restore's step for one Soul and data member (docs/checkout.md §2.2 step 5): download and open its pack and put its work in
 * place, and keep its memory files aside until the agent's account is known (placeMemory). `dir` is its folder, which must be
 * missing or empty. Its git work goes into its own folder when that was its clone (a Codex member), else into the team's clone
 * `deps.cloneDir` (a Claude Code member), cloned from the repo URL `deps.url` when it is not there yet, so `origin` is the repo.
 * Work from the team's clone is never put into a Codex folder: the hub refuses that move, and a pack that comes anyway stops
 * the restore with nothing unpacked. Its notes (the files of its folder) go into `dir`.
 * Answers `{git, shared, files, wip_branch, kept, renamed, memory: {count, names}}`:
 * `git` true when its own folder is now its clone.
 */
export async function unpackPack(home, hubKey, checkoutId, a, dir, deps) {
  const who = a.label ?? a.folder;
  if (existsSync(dir) && readdirSync(dir).length) throw new PackError('no_folder', `${a.folder} exists in the destination and is not empty, so ${who}'s work was not put there. Move it away, then send Restore again.`);
  const plain = await fetchPack(home, hubKey, checkoutId, a.agent_id, a.pack, deps);
  const { header, items } = readPack(plain, { checkoutId, agentId: a.agent_id });
  const gitBin = deps.gitBin ?? 'git';
  const bundle = items.find((i) => i.kind === 'bundle') ?? null;
  const hasGit = !!bundle || !!header.head;
  let files = 0, g = { wip_branch: null, kept: [], renamed: [] };
  // A Codex member works in its own clone and can't commit outside it, so work from the team's clone has no place there.
  if (header.shared && a.provider === 'codex') throw new PackError('no_folder', `${who}'s work came from the team's clone in Claude Code, and Soul and data can't put it into a Codex folder. Cancel, and move it to Claude Code or Soul only.`);
  if (hasGit) {
    const into = header.shared ? deps.cloneDir : dir;
    if (!into) throw new PackError('no_folder', `${who}'s work came from the team's clone, but the handout names no clone folder, so it was not put anywhere.`);
    if (!existsSync(join(into, '.git'))) {
      if (existsSync(into) && readdirSync(into).length) throw new PackError('no_folder', `${basename(into)} exists in the destination and is not a git clone, so ${who}'s work was not put there. Move it away, then send Restore again.`);
      mkdirSync(dirname(into), { recursive: true });
      if (deps.url) {
        // The team's clone is checked out (the restore's repo step then finds a clean clone); the member's own is checked out below.
        const c = spawnSync(gitBin, ['-c', 'core.hooksPath=', 'clone', '-q', ...(header.shared ? [] : ['--no-checkout']), '--origin', 'origin', '--', deps.url, into], { encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
        if (c.status !== 0) throw new PackError('git_failed', `The repo could not be cloned for ${who}'s work: ${String(c.stderr ?? '').trim().slice(0, 150)}`);
      } else mkdirSync(into, { recursive: true });
    }
    g = unpackGit(bundle, header, into, { gitBin, checkoutId, agentId: a.agent_id });
  }
  if (!hasGit || header.shared) { mkdirSync(dir, { recursive: true }); files = unpackFiles(items, dir); }
  const stage = memoryStage(home, hubKey, checkoutId, a.agent_id);
  rmSync(stage, { recursive: true, force: true });
  const mem = items.filter((i) => i.kind === 'memory');
  if (mem.length) unpackMemory(mem, stage);
  return { git: hasGit && !header.shared, shared: !!header.shared, files, wip_branch: g.wip_branch, kept: g.kept, renamed: g.renamed ?? [], memory: { count: mem.length, names: mem.map((i) => i.path).slice(0, 50) } };
}
/** A cancelled or failed restore: the memory kept aside for its members goes (it is only a copy of what the pack held). */
export function dropStagedMemory(home, hubKey, checkoutId) {
  const dir = join(home, 'transfer-memory');
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  const pre = `${hubHash(hubKey)}-${checkoutId}-`;
  let n = 0;
  for (const f of names) if (f.startsWith(pre)) { rmSync(join(dir, f), { recursive: true, force: true }); n++; }
  return n;
}

/**
 * Moves a member's kept-aside memory into its memory folder, only when that folder is missing or empty (never merged or
 * overwritten). Answers `{written, kept}`; the staged copy goes either way.
 */
export function placeMemory(home, hubKey, checkoutId, agentId, memoryDir) {
  const stage = memoryStage(home, hubKey, checkoutId, agentId);
  try {
    if (!existsSync(stage) || !memoryDir) return { written: 0, kept: false };
    if (existsSync(memoryDir) && readdirSync(memoryDir).length) return { written: 0, kept: true };
    mkdirSync(dirname(memoryDir), { recursive: true });
    cpSync(stage, memoryDir, { recursive: true, errorOnExist: true, force: false });
    return { written: readdirSync(memoryDir, { recursive: true }).filter((f) => statSync(join(memoryDir, String(f))).isFile()).length, kept: false };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
