/** Local enforcement of work modes, folder grants, and shell access for connector-started Claude Code turns. */
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { constants, closeSync, fsyncSync, lstatSync, openSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { readJson, atomicWrite, canonicalFolder, folderIdentity, pathKey, reparsePointsAsync, WIN, withLock } from './paths.mjs';
import { sameOrInside } from './syncpath.mjs';

export const MAX_WORK_FOLDERS = 20;
export const workAccessPath = (home) => join(home, 'work-access.json');
const keyOf = (b) => `${b.hub_id}/${b.agent}`;
const commandScope = b => JSON.stringify([b.ca_sha256, b.team, b.agent_id, b.path, b.identity]);
export const teamCommandKey = b => b.hub_id && b.ca_sha256 && b.team ? JSON.stringify([b.hub_id, b.ca_sha256, b.team]) : null;

function load(home) {
  const d = readJson(workAccessPath(home));
  if (d === undefined) return { version: 1, agents: {}, guards: {}, commandTeams: [] };
  if (!d || d.version !== 1 || !d.agents || typeof d.agents !== 'object' || Array.isArray(d.agents)) {
    return { unreadable: true, agents: {}, guards: {}, commandTeams: [] };
  }
  if (!d.guards || typeof d.guards !== 'object') d.guards = {};
  if (!Array.isArray(d.commandTeams)) d.commandTeams = [];
  return d;
}
const requireReadable = d => {
  if (d.unreadable) throw new Error('Cannot read work-access.json. Restore the connector work permissions file before changing access or starting a managed run.');
  return d;
};
function save(home, d) {
  requireReadable(d);
  atomicWrite(workAccessPath(home), JSON.stringify({ version: 1, agents: d.agents, guards: d.guards, commandTeams: d.commandTeams }, null, 2) + '\n');
}
const entryOf = (d, b) => {
  if (d.unreadable) return { folders: [], commands: false, control: { unreadable: true, remote: false, mode: 'max_security' } };
  const e = d.agents[keyOf(b)];
  return { folders: Array.isArray(e?.folders) ? e.folders.filter((f) => f && typeof f.path === 'string' && f.path) : [], commands: e?.commands === true, ...(typeof e?.commandScope === 'string' ? { commandScope: e.commandScope } : {}),
    ...(e?.delegation ? { delegation: e.delegation } : {}),
    ...(e?.control ? { control: e.control } : {}),
    ...(typeof e?.denyTeamCommands === 'string' ? { denyTeamCommands: e.denyTeamCommands } : {}) };
};

/**
 * The approved work folders of one agent, as they are now: a folder that is gone, or that was replaced since it was approved (another
 * folder or a link put at the same path), is left out until the PC user approves it again.
 */
export function workFolders(home, binding) {
  return liveWorkFolders(entryOf(load(home), binding), binding);
}
function liveWorkFolders(entry, binding) {
  const control = workControl(entry, binding);
  if (control.mode === 'max_security') return [];
  const delegation = liveDelegation(entry, binding);
  return entry.folders.filter((f) => (!f.delegation || f.delegation === delegation?.id || f.delegation === control.id)
    && canonicalFolder(f.path) === f.path && (!f.identity || folderIdentity(f.path) === f.identity)).map((f) => f.path);
}
/** Every approved folder, live or not, for the screen: `{path, live}`. */
export function listWorkFolders(home, binding) {
  const entry = entryOf(load(home), binding);
  const live = new Set(liveWorkFolders(entry, binding));
  return entry.folders.map((f) => ({ path: f.path, live: live.has(f.path), ...(f.delegation ? { delegated: true } : {}) }));
}
function liveDelegation(entry, binding) {
  const policy = entry.delegation;
  const valid = policy?.id && policy.scope === commandScope(binding) && policy.identity
    && binding.identity && canonicalFolder(binding.path) === binding.path && folderIdentity(binding.path) === binding.identity
    && canonicalFolder(policy.path) === policy.path && folderIdentity(policy.path) === policy.identity;
  return valid ? policy : null;
}
export function workFolderDelegation(home, binding) {
  return liveDelegation(entryOf(load(home), binding), binding)?.path ?? null;
}
export function configuredWorkFolderDelegation(home, binding) {
  const entry = entryOf(load(home), binding);
  return entry.delegation ? { path: entry.delegation.path, live: Boolean(liveDelegation(entry, binding)) } : null;
}

function verifiedWorkBinding(binding) {
  return binding.identity && canonicalFolder(binding.path) === binding.path && folderIdentity(binding.path) === binding.identity;
}
function workControl(entry, binding) {
  const control = entry.control;
  if (control?.unreadable) return control;
  // A folder replacement must never lift a local opt-out, or inherit the earlier folder's access.
  if (control?.scope !== commandScope(binding) || !verifiedWorkBinding(binding)) return { remote: control?.remote !== false, mode: 'on_demand' };
  return control;
}
export const workPermissionControl = (home, binding) => workControl(entryOf(load(home), binding), binding);
export const unrestrictedWorkOn = (home, binding) => workPermissionControl(home, binding).mode === 'unrestricted';

export function setLocalWorkControl(home, binding, changes) {
  if (!verifiedWorkBinding(binding)) return false;
  return withLock(workAccessPath(home), () => {
    const d = load(home), entry = entryOf(d, binding), control = workControl(entry, binding);
    if (changes.remote === false) {
      entry.folders = entry.folders.filter(f => !f.delegation);
      delete control.commands;
      if (control.mode === 'unrestricted' && !control.localMode) control.mode = 'on_demand';
    }
    entry.control = { ...control, ...changes, ...(changes.mode ? { localMode: true } : {}), scope: commandScope(binding), id: control.id ?? randomBytes(16).toString('hex') };
    d.agents[keyOf(binding)] = entry;
    save(home, d);
    return true;
  });
}

/** Set one opt-in root for this agent. Changing or clearing it revokes grants made under that policy. */
export function setWorkFolderDelegation(home, binding, folderArg) {
  const folder = folderArg ? canonicalFolder(folderArg) : null;
  const why = folderArg && (!isAbsolute(folderArg) || !binding.identity || folderIdentity(binding.path) !== binding.identity
    ? 'not_found' : workFolderRefusal(home, folder));
  const identity = folder && folderIdentity(folder);
  if (why || (folderArg && !identity)) return { ok: false, reason: why || 'not_found' };
  return withLock(workAccessPath(home), () => {
    const d = load(home), entry = entryOf(d, binding);
    if (folder && liveDelegation(entry, binding)?.path === folder) return { ok: true };
    entry.folders = entry.folders.filter(f => !f.delegation);
    delete entry.delegation;
    if (folder) entry.delegation = { path: folder, identity, scope: commandScope(binding), id: randomBytes(16).toString('hex') };
    d.agents[keyOf(binding)] = entry;
    save(home, d);
    return { ok: true };
  });
}

/** Apply an authenticated hub order within the PC user's live root. The root and grant are checked under one lock. */
export function grantDelegatedWorkFolder(home, binding, folderArg, mode = 'folder', { coordinator = false, approver, team } = {}) {
  if ((mode === 'folder' || mode === 'requested_path') && (!isAbsolute(folderArg) || folderArg.split(/[\\/]/).includes('..'))) return 'outside_delegated_root';
  return withLock(workAccessPath(home), () => {
    const d = load(home), entry = entryOf(d, binding), policy = liveDelegation(entry, binding);
    const control = workControl(entry, binding);
    if (!verifiedWorkBinding(binding) || !control.remote) return 'remote_control_disabled';
    if (coordinator && (control.approver === 'operator' || (control.approverTeam && control.approverTeam !== team)
      || (mode !== 'folder' && control.approver !== 'coordinator'))) return 'operator_required';
    if (mode === 'unrestricted' || mode === 'max_security' || mode === 'on_demand') {
      if (coordinator) return 'operator_required';
      entry.control = { ...control, mode, localMode: false, ...(mode === 'on_demand' && approver ? { approver, approverTeam: team } : {}), commands: false,
        scope: commandScope(binding), id: control.id ?? randomBytes(16).toString('hex') };
      d.agents[keyOf(binding)] = entry;
      save(home, d);
      return 'granted';
    }
    if (control.mode === 'max_security') return 'max_security_enabled';
    if (mode === 'commands') {
      entry.control = { ...control, commands: true, scope: commandScope(binding), id: control.id ?? randomBytes(16).toString('hex') };
      d.agents[keyOf(binding)] = entry;
      save(home, d);
      return 'granted';
    }
    if (!policy && (mode === 'folder' || entry.delegation)) return 'delegation_disabled';
    const root = policy?.path;
    if (mode === 'requested_path') {
      const requested = resolve(folderArg);
      if ((root && !sameOrInside(requested, root, process.platform)) || requested.split(/[\\/]/).some(part => ['.git', '.claude', '.codex', '.mcp.json'].includes(part.toLowerCase()))) return 'outside_delegated_root';
      if (!canonicalFolder(requested)) {
        try {
          if (lstatSync(requested).isSymbolicLink() || pathKey(realpathSync.native(requested)) !== pathKey(requested)) return 'outside_delegated_root';
        } catch (err) { if (err.code !== 'ENOENT') return 'outside_delegated_root'; }
        folderArg = dirname(requested);
      }
    }
    const folder = canonicalFolder(folderArg);
    if (!folder || workFolderRefusal(home, folder) || folder.split(/[\\/]/).some(part => ['.claude', '.codex', '.mcp.json'].includes(part.toLowerCase()))
      || pathKey(folder) !== pathKey(resolve(folderArg))
      || (root && !sameOrInside(folder, root, process.platform))) return 'outside_delegated_root';
    const identity = folderIdentity(folder);
    if (!identity) return 'outside_delegated_root';
    const existing = entry.folders.find(f => pathKey(f.path) === pathKey(folder));
    const grantId = policy?.id ?? control.id ?? randomBytes(16).toString('hex');
    if (existing?.identity === identity && (!existing.delegation || existing.delegation === grantId)) return 'granted';
    if (!existing && entry.folders.length >= MAX_WORK_FOLDERS) return 'too_many_work_folders';
    entry.folders = entry.folders.filter(f => f !== existing).concat({ path: folder, identity, delegation: grantId });
    if (!policy) entry.control = { ...control, scope: commandScope(binding), id: grantId };
    d.agents[keyOf(binding)] = entry;
    save(home, d);
    return 'granted';
  });
}

/** Whether this agent's woken runs may use the shell (Files and commands). Off unless the PC user turned it on. */
export function commandsOn(home, binding, verifiedTeam) {
  const d = load(home), entry = entryOf(d, binding);
  const control = workControl(entry, binding);
  if (control.mode === 'max_security') return false;
  if (entry.commands && (entry.commandScope === undefined || entry.commandScope === commandScope(binding))) return true;
  if (control.mode === 'unrestricted' || control.commands) return true;
  const key = teamCommandKey(binding);
  return Boolean(key && verifiedTeam === binding.team && entry.denyTeamCommands !== key && d.commandTeams.includes(key) &&
    binding.identity && canonicalFolder(binding.path) === binding.path && folderIdentity(binding.path) === binding.identity);
}

export const standingTeamCommands = (home, binding) => load(home).commandTeams.includes(teamCommandKey(binding));
export function setStandingTeamCommands(home, binding, on) {
  const key = teamCommandKey(binding);
  if (!key) return false;
  return withLock(workAccessPath(home), () => {
    const d = load(home);
    d.commandTeams = d.commandTeams.filter(old => old !== key);
    if (on) d.commandTeams.push(key);
    save(home, d);
    return true;
  });
}
/** The folders a woken run may edit: the agent's own folder first, then its approved work folders. */
export function runFolders(home, binding) {
  const own = canonicalFolder(binding.path);
  return [...new Set([...(own ? [own] : []), ...workFolders(home, binding)])];
}

/**
 * Why a folder cannot be an agent's work folder, or null. It must exist and be a full path; a whole drive, the user's home folder, the
 * connector's own folder (or one that holds it) and a folder inside .git are refused.
 */
export function workFolderRefusal(home, folder) {
  if (!folder) return 'not_found';
  if (dirname(folder) === folder) return 'drive';
  const h = canonicalFolder(homedir());
  if (h && pathKey(h) === pathKey(folder)) return 'home';
  const c = canonicalFolder(home) ?? home;
  if (sameOrInside(folder, c, process.platform) || sameOrInside(c, folder, process.platform)) return 'connector';
  if (folder.split(/[\\/]/).some((p) => p.toLowerCase() === '.git')) return 'git';
  return null;
}
export const WORK_FOLDER_LINES = {
  not_found: 'That folder does not exist. Give the full path of a folder that is already there.',
  drive: 'A whole drive cannot be a work folder. Choose the project folder itself.',
  home: 'Your whole home folder cannot be a work folder. Choose the project folder itself.',
  connector: "The connector's own folder cannot be a work folder.",
  git: 'A folder inside .git cannot be a work folder.',
  too_many: `An agent can have at most ${MAX_WORK_FOLDERS} work folders.`,
};

/** Approves a folder for one agent. `{ok, path}` or `{ok: false, reason}` (a WORK_FOLDER_LINES key). */
export function addWorkFolder(home, binding, folderArg) {
  const folder = canonicalFolder(String(folderArg ?? '').trim() || '\0');
  const why = workFolderRefusal(home, folder);
  if (why) return { ok: false, reason: why };
  return withLock(workAccessPath(home), () => {
    const d = load(home), e = entryOf(d, binding);
    const rest = e.folders.filter((f) => pathKey(f.path) !== pathKey(folder));
    if (rest.length >= MAX_WORK_FOLDERS) return { ok: false, reason: 'too_many' };
    // Approving again renews the identity: a folder replaced since it was approved is approved as it is now.
    d.agents[keyOf(binding)] = { ...e, folders: [...rest, { path: folder, identity: folderIdentity(folder) }] };
    save(home, d);
    return { ok: true, path: folder };
  });
}
export function removeWorkFolder(home, binding, folderPath) {
  return withLock(workAccessPath(home), () => {
    const d = load(home), e = entryOf(d, binding);
    const rest = e.folders.filter((f) => pathKey(f.path) !== pathKey(String(folderPath)));
    if (rest.length === e.folders.length) return false;
    d.agents[keyOf(binding)] = { ...e, folders: rest };
    save(home, d);
    return true;
  });
}
function writeCommands(home, bindings, on, scopeToBinding) {
  return withLock(workAccessPath(home), () => {
    const d = load(home);
    for (const binding of bindings) {
      const entry = entryOf(d, binding);
      delete entry.commandScope;
      delete entry.denyTeamCommands;
      if (!on && entry.control) {
        delete entry.control.commands;
        if (entry.control.mode === 'unrestricted') entry.control.mode = 'on_demand';
      }
      const key = teamCommandKey(binding);
      d.agents[keyOf(binding)] = { ...entry, commands: on === true, ...(scopeToBinding ? { commandScope: commandScope(binding) } : {}),
        ...(!on && key ? { denyTeamCommands: key } : {}) };
    }
    save(home, d);
  });
}
export const setCommandsForBindings = (home, bindings, on) => writeCommands(home, bindings, on, true);
export const setCommands = (home, binding, on) => writeCommands(home, [binding], on, false);

/**
 * What a folder's settings were when the wake last started a Claude Code run there: `{guard_sha256, guard_items}` (guard.mjs), keyed by the
 * folder. A folder the PC user never allowed is held to this instead (wake.mjs): a change since a run there is a change no person made on purpose.
 */
export const wakeBaseline = (home, folder) => requireReadable(load(home)).guards[pathKey(folder)] ?? null;
export function setWakeBaseline(home, folder, rec) {
  withLock(workAccessPath(home), () => {
    const d = load(home), k = pathKey(folder);
    if (d.guards[k]?.guard_sha256 === rec.guard_sha256) return;
    d.guards[k] = { guard_sha256: rec.guard_sha256, guard_items: rec.guard_items };
    save(home, d);
  });
}

/** The digest the hub sends for a folder: forward slashes, lower case on Windows, no trailing slash. */
export const folderDigest = (p, win = WIN) => createHash('sha256').update(pathKey(p, win).replace(/\/+$/, '')).digest('hex');
/** The run folder a digest names, or null. */
export const folderForDigest = (home, binding, digest) => runFolders(home, binding).find((f) => folderDigest(f) === digest) ?? null;

/**
 * One small write in a folder a woken run may edit, made and removed at once: proof that the PC lets this user write there now. It cannot
 * predict the quota for larger files. A folder that is (or sits behind) a link is not written to.
 */
export async function probeWrite(folder) {
  try {
    const links = await reparsePointsAsync([folder]);
    if (!links || links.size) return 'unmanaged_permissions';
    const before = lstatSync(folder);
    if (!before.isDirectory()) return 'unmanaged_permissions';
    const path = join(folder, `.conclave-check-${randomBytes(12).toString('hex')}`);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    // The check file goes even when the write fails, and a removal a scanner holds up for a moment (Windows) is tried again.
    try { writeSync(fd, 'ok'); fsyncSync(fd); } finally { closeSync(fd); rmSync(path, { force: true, maxRetries: 5, retryDelay: 50 }); }
    return 'files_allowed';
  } catch (e) {
    if (e?.code === 'ENOSPC' || e?.code === 'EDQUOT') return 'work_storage_full';
    if (['EACCES', 'EPERM', 'EROFS'].includes(e?.code)) return 'work_read_only';
    return 'unmanaged_permissions';
  }
}
