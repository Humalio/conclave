/**
 * What a woken Claude Code worker may touch (docs/connector.md, "Work folders"). A woken run edits files with Claude Code's own tools
 * (`--permission-mode acceptEdits`), confined to the agent's own folder and the work folders the PC user approved for that agent on the
 * connector screen; nothing else. Shell commands stay off (`--disallowedTools Bash`) unless the PC user set the agent to
 * **Files and commands** there. On Windows the shell is not confined to those folders, which the screen says before it asks.
 *
 * Stored in work-access.json, per hub and label (`<hub id>/<label>`, as wake.json), so a same-named agent of another hub
 * inherits nothing: `{version: 1, agents: {"hub/label": {folders: [{path, identity}], commands: bool}}}`. The hub never sees a
 * path: the coordinator's work access check sends a digest of the folder it means, which the connector matches here.
 */
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { constants, closeSync, fsyncSync, lstatSync, openSync, rmSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { readJson, atomicWrite, canonicalFolder, folderIdentity, pathKey, reparsePointsAsync, WIN, withLock } from './paths.mjs';
import { sameOrInside } from './syncpath.mjs';

export const MAX_WORK_FOLDERS = 20;
export const workAccessPath = (home) => join(home, 'work-access.json');
const keyOf = (b) => `${b.hub_id}/${b.agent}`;
const commandScope = b => JSON.stringify([b.ca_sha256, b.team, b.agent_id, b.path, b.identity]);
export const teamCommandKey = b => b.hub_id && b.ca_sha256 && b.team ? JSON.stringify([b.hub_id, b.ca_sha256, b.team]) : null;

function load(home) {
  const j = readJson(workAccessPath(home), null);
  const d = j && typeof j === 'object' && j.agents && typeof j.agents === 'object' ? j : { version: 1, agents: {} };
  if (!d.guards || typeof d.guards !== 'object') d.guards = {};
  if (!Array.isArray(d.commandTeams)) d.commandTeams = [];
  return d;
}
const save = (home, d) => atomicWrite(workAccessPath(home), JSON.stringify({ version: 1, agents: d.agents, guards: d.guards, commandTeams: d.commandTeams }, null, 2) + '\n');
const entryOf = (d, b) => {
  const e = d.agents[keyOf(b)];
  return { folders: Array.isArray(e?.folders) ? e.folders.filter((f) => f && typeof f.path === 'string' && f.path) : [], commands: e?.commands === true, ...(typeof e?.commandScope === 'string' ? { commandScope: e.commandScope } : {}),
    ...(typeof e?.denyTeamCommands === 'string' ? { denyTeamCommands: e.denyTeamCommands } : {}) };
};

/**
 * The approved work folders of one agent, as they are now: a folder that is gone, or that was replaced since it was approved (another
 * folder or a link put at the same path), is left out until the PC user approves it again.
 */
export function workFolders(home, binding) {
  return entryOf(load(home), binding).folders.filter((f) => canonicalFolder(f.path) === f.path && (!f.identity || folderIdentity(f.path) === f.identity)).map((f) => f.path);
}
/** Every approved folder, live or not, for the screen: `{path, live}`. */
export function listWorkFolders(home, binding) {
  const live = new Set(workFolders(home, binding));
  return entryOf(load(home), binding).folders.map((f) => ({ path: f.path, live: live.has(f.path) }));
}
/** Whether this agent's woken runs may use the shell (Files and commands). Off unless the PC user turned it on. */
export function commandsOn(home, binding, verifiedTeam) {
  const d = load(home), entry = entryOf(d, binding);
  if (entry.commands && (entry.commandScope === undefined || entry.commandScope === commandScope(binding))) return true;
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
export const wakeBaseline = (home, folder) => load(home).guards[pathKey(folder)] ?? null;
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
