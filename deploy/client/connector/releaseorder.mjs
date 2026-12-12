/**
 * The `release` order (docs/connector.md, PC actions; docs/checkout.md §8): a team moved to another PC leaves this PC, its old one.
 *
 * Each entry names an agent and the key it had here, `{agent_id, credential_id, key_id}`. The connector acts only on an entry
 * whose agent is still bound here to that same key, so a team moved back here before this PC came online keeps its new folders.
 * For each such agent it stops its runs, then takes out the Conclave entries of its folders (uninstall.mjs, folder scope), its
 * registration and its key. It removes a folder itself only when every one of these holds, and otherwise keeps it with a reason:
 *   - the PC's user has remote cleanup on (`cleanup_off`);
 *   - the connector made the folder (manifest `agent_folder`), and it is still the same folder (`not_created_here`);
 *   - no other registered folder of any hub is inside it or holds it, as a shared clone would (`in_use`);
 *   - git has nothing that is not on a remote: no change or untracked file, no stash, no commit on a local branch or tag that no
 *     remote has, HEAD included (`unmerged_work`); a folder without git holds only the connector's and the client's own files
 *     (its entries, the client's config files, `.claude/` and `.codex/`) and build output, and is read to the end (a folder
 *     past 5,000 files is kept);
 *   - its ignored files are build output (inside a folder named node_modules, dist, build, out, coverage, .cache or target)
 *     or the connector's and the client's own files only, so an ignored `.env` keeps it (`ignored_files`).
 * Its git state is read before any entry is removed. Nothing here is a path or a command from the hub: the order carries ids only.
 */
import { join, relative, sep, isAbsolute } from 'node:path';
import { existsSync, readdirSync, rmSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readKeyFile, labelHoldingKey, removeAgentKey } from './keyfile.mjs';
import { allBindings, unbindFolder, CONFIG_FILES } from './registry.mjs';
import { entries as manifestEntries, forget } from './manifest.mjs';
import { runRemoval, readJournal, preferences } from './uninstall.mjs';
import { canonicalFolder, pathKey, folderIdentity, isLink } from './paths.mjs';
import { gitPath } from './entries.mjs';

/** The fixed reasons a release keeps something (the hub accepts only these). */
export const RELEASE_KEPT = ['cleanup_off', 'not_created_here', 'unmerged_work', 'ignored_files', 'in_use', 'not_bound'];
/** The manifest kinds that live in an agent folder (or name one): what the release takes out of it. */
export const FOLDER_KINDS = ['mcp_entry', 'mcp_approval', 'codex_entry', 'hook', 'git_exclude', 'instructions', 'codex_instructions', 'codex_role', 'hermes_role', 'claude_skill', 'hermes_skill', 'hermes_home', 'trust_flag', 'registry_entry'];
/** Directory names that hold build output: ignored files under one of them never keep a folder. */
export const BUILD_DIRS = ['node_modules', 'dist', 'build', 'out', 'coverage', '.cache', 'target'];
/** Files the client keeps in a folder of its own (settings, role files): never someone's work. */
const CLIENT_FILES = new Set([...CONFIG_FILES, '.hermes.md', '.agent-hub.json'].map((f) => f.toLowerCase()));
const CLIENT_DIRS = ['.claude/', '.codex/'];

const inside = (child, parent) => { const r = relative(parent, child); return !!r && !r.startsWith('..') && !isAbsolute(r); };

/** True when a path inside the folder is the connector's, the client's, or build output. */
function ownOrBuild(rel, own) {
  const q = rel.replace(/\\/g, '/').replace(/\/$/, '');
  const low = q.toLowerCase();
  if (own.has(low) || CLIENT_FILES.has(low) || CLIENT_DIRS.some((d) => low.startsWith(d) || low === d.slice(0, -1))) return true;
  // Build output is a folder by one of those names: a file called `build` is someone's file.
  const parts = q.split('/'), dirs = rel.replace(/\\/g, '/').endsWith('/') ? parts : parts.slice(0, -1);
  return dirs.some((part) => BUILD_DIRS.includes(part));
}

/** Git with the folder's hooks and fsmonitor off, GIT_* from the environment kept out, no prompts. `{status, out}`. */
function gitIn(gitBin, dir, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const r = spawnSync(gitBin, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
  return { status: r.status ?? 1, out: String(r.stdout ?? '') };
}

/** Every file below `dir` (relative, / separated), not following links: `{files, truncated}`; it stops after `max` files. */
export function filesBelow(dir, max = 5000) {
  const out = [];
  let truncated = false;
  const walk = (d, rel) => {
    for (const n of readdirSync(d)) {
      if (out.length >= max) { truncated = true; return; }
      const p = join(d, n), r = rel ? `${rel}/${n}` : n;
      let st; try { st = lstatSync(p); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) { if (n === '.git' && !rel) continue; walk(p, r); } else out.push(r);
    }
  };
  walk(dir, '');
  return { files: out, truncated };
}

/**
 * Whether a folder may be removed: null, or the reason it is kept. `binding` is its registry record (read before anything
 * was removed); `made` the manifest's agent_folder targets; `others` every other registered folder of any hub.
 */
export function folderVerdict(folder, { binding, made, others, own, gitBin }) {
  const canon = canonicalFolder(folder);
  if (!canon || isLink(folder)) return 'not_created_here';
  if (!made.has(pathKey(canon))) return 'not_created_here';
  if (binding?.identity && folderIdentity(canon) !== binding.identity) return 'not_created_here';
  if (others.some((o) => pathKey(o) === pathKey(canon) || inside(o, canon) || inside(canon, o))) return 'in_use';
  // A folder too big to read through is kept: a file past the cut-off was never looked at.
  if (!existsSync(join(canon, '.git'))) { const fb = filesBelow(canon); return !fb.truncated && fb.files.every((f) => ownOrBuild(f, own)) ? null : 'unmerged_work'; }
  const st = gitIn(gitBin, canon, ['status', '--porcelain', '--untracked-files=all']);
  if (st.status !== 0 || st.out.trim()) return 'unmerged_work';
  const stash = gitIn(gitBin, canon, ['stash', 'list']);
  if (stash.status !== 0 || stash.out.trim()) return 'unmerged_work';
  // A repo with no commit yet has no branch: nothing there to lose. With commits, every one must be on a remote.
  // HEAD counts too: commits made on a detached HEAD are on no branch.
  const anyRef = gitIn(gitBin, canon, ['for-each-ref', '--count=1', 'refs/heads', 'refs/tags']);
  const head = gitIn(gitBin, canon, ['rev-parse', '--verify', '-q', 'HEAD']).status === 0;
  if (anyRef.out.trim() || head) {
    const local = gitIn(gitBin, canon, ['rev-list', ...(head ? ['HEAD'] : []), '--branches', '--tags', '--not', '--remotes']);
    if (local.status !== 0 || local.out.trim()) return 'unmerged_work';
  }
  const ign = gitIn(gitBin, canon, ['status', '--porcelain', '--ignored', '--untracked-files=all']);
  if (ign.status !== 0) return 'unmerged_work';
  const ignored = ign.out.split('\n').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3).replace(/^"|"$/g, ''));
  return ignored.every((f) => ownOrBuild(f, own)) ? null : 'ignored_files';
}

/**
 * Runs one release order for a hub. `deps`: `stopAgent(agentId)` (a failed stop keeps the agent on this PC), `gitBin`,
 * `claudeJson`, `win`, and `removal` (options passed to uninstall.mjs). Returns `{removed: [agent_id], kept: [{agent_id, reason}]}`:
 * `removed` lists the agents whose folders are gone too; an agent whose entries went but whose folder stays is in `kept`.
 */
export async function runRelease(home, hubKey, payload, deps = {}) {
  const kf = readKeyFile(home);
  const section = kf.ok ? kf.data.hubs[hubKey] : null;
  const removed = [], kept = [];
  const keep = (agent_id, reason) => { if (!kept.some((k) => k.agent_id === agent_id)) kept.push({ agent_id, reason }); };
  if (!section) { for (const e of payload.entries) keep(e.agent_id, 'not_bound'); return { removed, kept }; }
  const cleanup = preferences(home).remote_cleanup;
  const gitBin = deps.gitBin ?? gitPath(home) ?? 'git';
  for (const e of payload.entries) {
    const label = labelHoldingKey(home, hubKey, e.key_id);
    const bindings = allBindings(home);
    const mine = label ? bindings.filter((b) => b.hub_id === section.hub_id && b.ca_sha256 === section.ca_sha256 && b.agent === label) : [];
    // Only the agent the hub named, still holding that key: a later key (a move back here) is someone else's to keep.
    if (!label || mine.some((b) => b.agent_id && b.agent_id !== e.agent_id)) { keep(e.agent_id, 'not_bound'); continue; }
    if (readJournal(home)) { keep(e.agent_id, 'in_use'); continue; } // another removal is under way: it finishes first
    try { await deps.stopAgent?.(e.agent_id); } catch { keep(e.agent_id, 'in_use'); continue; }
    const madeSet = new Set(manifestEntries(home).filter((m) => m.kind === 'agent_folder').map((m) => pathKey(m.target)));
    const verdicts = mine.map((b) => {
      const own = new Set(manifestEntries(home).filter((m) => m.folder && pathKey(m.folder) === pathKey(b.path) && m.kind !== 'agent_folder')
        .map((m) => relative(b.path, m.target).split(sep).join('/').toLowerCase()).filter((r) => r && !r.startsWith('..')));
      const others = bindings.filter((o) => pathKey(o.path) !== pathKey(b.path)).map((o) => o.path);
      return { b, why: cleanup ? folderVerdict(b.path, { binding: b, made: madeSet, others, own, gitBin }) : 'cleanup_off' };
    });
    // The Conclave entries go from every folder of the agent, whatever happens to the folder itself.
    for (const { b } of verdicts) {
      runRemoval(home, { kind: 'folder', folder: b.path, kinds: FOLDER_KINDS }, { claudeJson: deps.claudeJson, win: deps.win, ...(deps.removal ?? {}) });
      unbindFolder(home, b.path);
    }
    removeAgentKey(home, hubKey, label);
    let why = null;
    for (const v of verdicts) {
      if (v.why) { why ??= v.why; continue; }
      rmSync(v.b.path, { recursive: true, force: true, maxRetries: 2 });
      if (existsSync(v.b.path)) { why ??= 'in_use'; continue; }
      forget(home, 'agent_folder', v.b.path);
    }
    if (why) keep(e.agent_id, why); else removed.push(e.agent_id);
  }
  return { removed, kept };
}
