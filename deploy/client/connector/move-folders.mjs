/** Local, offline move of an existing tree of Claude Code agent folders. */
import { lstatSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { approvalsPath, pendingPath } from './approvals.mjs';
import { listDestinations } from './destinations.mjs';
import { SERVER_NAME } from './entries.mjs';
import { decrypt, encrypt } from './keystore.mjs';
import { manifestPath, noRedirect } from './manifest.mjs';
import { atomicWrite, bakPath, canonicalFolder, folderIdentity, pathKey, sha256, withLock } from './paths.mjs';
import { lockHolder, takeProcessLock } from './processes.mjs';
import { CONFIG_FILES, configHash, registryPath } from './registry.mjs';
import { servicePidPath, workerLockPath } from './service.mjs';
import { skillsStatePath } from './skills.mjs';

const journalPath = (home) => join(home, 'folder-move.json');
const samePath = (a, b) => pathKey(a) === pathKey(b);
const within = (root, path) => {
  const suffix = relative(pathKey(root), pathKey(path));
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
};
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function stat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function snapshot(path) {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error(`Expected a regular file at ${path}`);
  return readFileSync(path).toString('base64');
}

function parse(bytes, path, fallback) {
  if (bytes === null && fallback !== undefined) return fallback;
  const value = bytes === null ? null : JSON.parse(Buffer.from(bytes, 'base64').toString('utf8'));
  if (!object(value)) throw new Error(`Cannot read ${path} as a JSON object`);
  return value;
}

function change(path, before, value, folder = null) {
  return { path, before, after: Buffer.from(json(value)).toString('base64'), folder };
}

function nextConfigHash(folder, mcp) {
  return sha256(CONFIG_FILES.flatMap((name) => {
    if (name === '.mcp.json') return [`${name}\0${sha256(Buffer.from(mcp, 'base64'))}`];
    const path = join(folder, name);
    if (!noRedirect(folder, path)) throw new Error(`Agent settings path is redirected: ${path}`);
    const bytes = snapshot(path);
    return bytes === null ? [] : [`${name}\0${sha256(Buffer.from(bytes, 'base64'))}`];
  }).join('\n'));
}

export function planFolderMove(home, source, destination) {
  const from = resolve(source);
  const parent = canonicalFolder(dirname(from));
  const to = resolve(destination);
  const identity = folderIdentity(from);
  if (!parent || !identity || !stat(from)?.isDirectory() || !samePath(canonicalFolder(from) ?? '', from)) {
    throw new Error('The source must be an existing directory reached without redirects.');
  }
  if (!samePath(dirname(to), parent) || stat(to)) throw new Error('The destination must be an unused sibling path.');
  if (within(from, home) || within(to, home)) throw new Error('The connector installation must be outside the moving tree.');
  const mapped = (path) => join(to, relative(from, path));

  const registry = registryPath(home);
  const registryBefore = snapshot(registry);
  const state = parse(registryBefore, registry);
  if (state.version !== 1 || !object(state.folders)) throw new Error('The connector registry format is unsupported.');
  const manifest = manifestPath(home);
  const manifestBefore = snapshot(manifest);
  const history = parse(manifestBefore, manifest);
  if (history.version !== 1 || !Array.isArray(history.entries)) throw new Error('The connector manifest format is unsupported.');

  const moves = new Map(), files = [];
  const checkedGit = new Set();
  for (const [key, binding] of Object.entries(state.folders)) {
    if (!isAbsolute(binding?.path ?? '') || key !== pathKey(binding.path)) throw new Error('Invalid folder in the connector registry.');
    if (!within(from, binding.path)) continue;
    const old = binding.path, next = mapped(old);
    if (!binding.agent_id || (binding.provider && binding.provider !== 'claude') || binding.config_sha256 === 'held') {
      throw new Error(`A ready Claude Code registration with an agent ID is required: ${old}`);
    }
    if (!samePath(canonicalFolder(old) ?? '', old) || !binding.identity || folderIdentity(old) !== binding.identity) {
      throw new Error(`The registered folder cannot be verified: ${old}`);
    }
    if (Object.hasOwn(state.folders, pathKey(next))) throw new Error(`A registration already exists at ${next}`);
    for (let folder = old; !checkedGit.has(folder) && within(from, folder); folder = dirname(folder)) {
      checkedGit.add(folder);
      const git = stat(join(folder, '.git'));
      if (git && (!git.isDirectory() || stat(join(folder, '.git', 'worktrees')))) {
        throw new Error(`Git worktree metadata requires a separate move at ${folder}`);
      }
    }
    const path = join(old, '.mcp.json');
    const before = snapshot(path);
    const settings = parse(before, path);
    const entry = settings.mcpServers?.[SERVER_NAME];
    const recorded = history.entries.find((item) => item.kind === 'mcp_entry' && samePath(item.target, path));
    if (!recorded || !isDeepStrictEqual(recorded.installed, entry) || !Array.isArray(entry?.args)
      || entry.args.length !== 3 || entry.args[1] !== 'mcp' || !samePath(entry.args[2], old)) {
      throw new Error(`The connector entry differs from its manifest at ${old}`);
    }
    settings.mcpServers[SERVER_NAME] = { ...entry, args: [entry.args[0], 'mcp', next] };
    const file = change(path, before, settings, old);
    const hash = nextConfigHash(old, file.after);
    if (configHash(old) !== binding.config_sha256) throw new Error(`Agent settings changed since registration: ${old}`);
    moves.set(key, { from: old, to: next, agent: binding.agent, identity: binding.identity, entry: settings.mcpServers[SERVER_NAME] });
    files.push(file);
    const nextBinding = { ...binding, path: next, config_sha256: hash };
    delete state.folders[key];
    state.folders[pathKey(next)] = nextBinding;
  }
  if (!moves.size) throw new Error('No registered agent folders were found under the source.');

  for (const approvalFile of [approvalsPath(home), pendingPath(home)]) {
    const approvals = parse(snapshot(approvalFile), approvalFile, {});
    for (const move of moves.values()) {
      const key = pathKey(move.to);
      if (Object.hasOwn(approvals.folders ?? {}, key) || Object.hasOwn(approvals.denied ?? {}, `f|${key}`)) {
        throw new Error(`The destination has an existing connector approval or request: ${move.to}`);
      }
    }
  }
  if (listDestinations(home).some((item) => within(from, item.path))) {
    throw new Error('The tree includes an approved restore destination. Resolve that destination before moving the tree.');
  }
  const skills = parse(snapshot(skillsStatePath(home)), skillsStatePath(home), {});
  if (Object.values(skills.quarantined ?? {}).some((item) => item.folder && within(from, item.folder))
    || Object.keys(skills.restored ?? {}).some((key) => [...moves.keys()].some((folder) => key.endsWith(`|${folder}`)))) {
    throw new Error('The tree includes saved skill recovery records. Resolve those before moving the tree.');
  }

  for (const item of history.entries) {
    // Claude's trust decision lives in its own project settings. The old flag still belongs to the old path.
    if (item.kind === 'trust_flag') continue;
    const move = item.folder && moves.get(pathKey(item.folder));
    if (!move) continue;
    item.folder = move.to;
    if (isAbsolute(item.target ?? '') && within(from, item.target)) item.target = mapped(item.target);
    if (item.kind === 'registry_entry') item.pointer = `folders.${move.to}`;
    if (item.kind === 'mcp_entry') item.installed = move.entry;
  }
  files.push(change(manifest, manifestBefore, history));
  files.push(change(bakPath(registry), snapshot(bakPath(registry)), state), change(registry, registryBefore, state));
  return { version: 1, from, to, identity, moves: [...moves.values()], files };
}

function offline(home, fn) {
  const stopped = () => {
    throw new Error('Close the affected Claude Desktop sessions and stop the connector with conclave stop first.');
  };
  if (lockHolder(servicePidPath(home)) || lockHolder(workerLockPath(home))) stopped();
  const lock = takeProcessLock(workerLockPath(home), 'folder move');
  if (!lock.ok) stopped();
  try { return fn(); } finally { lock.release(); }
}

function at(file, plan, root) {
  if (!file.folder) return file.path;
  const folder = join(root, relative(plan.from, file.folder));
  const move = plan.moves.find((item) => samePath(item.from, file.folder));
  if (!move || !samePath(canonicalFolder(folder) ?? '', folder) || folderIdentity(folder) !== move.identity) {
    throw new Error(`The original agent folder cannot be verified at ${folder}`);
  }
  return join(folder, '.mcp.json');
}

function write(path, bytes) {
  if (bytes === null) unlinkSync(path);
  else atomicWrite(path, Buffer.from(bytes, 'base64'), true);
}

function currentRoot(plan) {
  const original = stat(plan.from), moved = stat(plan.to);
  const root = original ? plan.from : plan.to;
  if (Boolean(original) === Boolean(moved) || !samePath(canonicalFolder(root) ?? '', root) || folderIdentity(root) !== plan.identity) {
    throw new Error('Cannot identify the original directory safely. Both paths and the recovery record need inspection.');
  }
  return root;
}

function rollback(plan) {
  const root = currentRoot(plan);
  const changes = plan.files.map((file) => {
    const path = at(file, plan, root), have = snapshot(path);
    if (have !== file.before && have !== file.after) throw new Error(`Changed since the move began: ${path}`);
    return { file, path, have };
  });
  for (const { file, path, have } of changes.reverse()) {
    if (have !== file.before) write(path, file.before);
  }
  if (root === plan.to) renameSync(plan.to, plan.from);
}

export function runFolderMove(home, { action, from, to }) {
  const journal = journalPath(home);
  if (action === 'preview') return planFolderMove(home, from, to).moves;
  return withLock(journal, () => {
    const saved = snapshot(journal);
    if (action === 'finish' || action === 'rollback') {
      if (saved === null) throw new Error('There is no folder move to finish or roll back.');
      const plan = decrypt(home, parse(saved, journal));
      if (plan.version !== 1) throw new Error('The folder move recovery record format is unsupported.');
      if (action === 'rollback') {
        offline(home, () => { rollback(plan); unlinkSync(journal); });
        return plan.moves;
      } else if (currentRoot(plan) !== plan.to) {
        throw new Error('The move is incomplete. Roll it back before trying again.');
      } else {
        for (const file of plan.files) {
          if (snapshot(at(file, plan, plan.to)) !== file.after) throw new Error('The moved registration changed. Keep the recovery record for inspection.');
        }
      }
      unlinkSync(journal);
      return plan.moves;
    }
    if (action !== 'apply') throw new Error('Unknown folder move action.');
    if (saved !== null) throw new Error('A folder move already has a recovery record. Finish it or roll it back first.');
    return offline(home, () => {
      const plan = planFolderMove(home, from, to);
      atomicWrite(journal, json(encrypt(home, plan)), true);
      try {
        renameSync(plan.from, plan.to);
        for (const file of plan.files) {
          const path = at(file, plan, plan.to);
          if (snapshot(path) !== file.before) throw new Error(`Changed during the move: ${path}`);
          write(path, file.after);
        }
      } catch (error) {
        try { rollback(plan); unlinkSync(journal); }
        catch (recovery) { throw new Error(`${error.message}. Recovery record retained. Rollback stopped: ${recovery.message}`); }
        throw error;
      }
      return plan.moves;
    });
  });
}
