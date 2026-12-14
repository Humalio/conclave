/**
 * Restore destinations (docs/connector.md "Restore destinations"): the folders on this PC the PC's user approved for a
 * restored team. The user adds one with `conclave destinations add <folder>` (or on the local screen); the hub sees only an id
 * and a plain label, never the path, and a restore order names a destination by that id. Stored in destinations.json.
 */
import { join, basename, resolve } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { neverPacked } from './pack.mjs';
import { gitPath } from './entries.mjs';
import { workFolderRefusal, WORK_FOLDER_LINES } from './workaccess.mjs';
import { randomBytes } from 'node:crypto';
import { readJson, atomicWrite, canonicalFolder, oneLine, folderIdentity, pathKey, withLock } from './paths.mjs';

export const DESTINATION_RE = /^dst_[a-z0-9]{6,32}$/;
export const MAX_DESTINATIONS = 20;
export const destinationsPath = (home) => join(home, 'destinations.json');

/** Every valid destination as {id, label, path}. */
export function listDestinations(home) {
  const j = readJson(destinationsPath(home), null);
  const list = Array.isArray(j?.destinations) ? j.destinations : [];
  return list.filter((d) => d && DESTINATION_RE.test(String(d.id)) && typeof d.path === 'string' && d.path && typeof d.label === 'string');
}

/**
 * True when the folder at an approved destination's path is not the folder the user approved: it was replaced (a junction or link put at
 * the same path, the folder removed and made again). The approval recorded its filesystem identity; one made before that has none and
 * is not checked. The user approves it again with `conclave destinations add`.
 */
export const destinationChanged = (d) => typeof d.identity === 'string' && folderIdentity(d.path) !== d.identity;

/** What a check-in reports: an id and a label each, never the path. A destination whose folder changed is not reported: it needs the user's approval again. */
export const sourceAccess = (destination, hubKey) => hubKey && Object.hasOwn(destination?.source_grants ?? {}, hubKey)
  ? destination.source_grants[hubKey] : null;

const jobGrant = (destination, hubKey) => hubKey && Object.hasOwn(destination?.job_decision_grants ?? {}, hubKey)
  ? destination.job_decision_grants[hubKey] : null;

export const repositoryAccess = (destination, hubKey) => hubKey && Object.hasOwn(destination?.repository_grants ?? {}, hubKey)
  ? destination.repository_grants[hubKey] : null;

/** A hub project id as the PC user types it for a repository approval. */
export const REPOSITORY_PROJECT_RE = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The project a repository approval names. An approval made before approvals named one names none: the hub offers it to no project and
 * the PC syncs it to none, until the user approves it again for a project.
 */
export const repositoryProject = (grant) => typeof grant?.project === 'string' && REPOSITORY_PROJECT_RE.test(grant.project) ? grant.project : null;

/** The folder an attachment names, only for the exact approval and only for the project the PC user approved it for. */
export function resolveRepositoryDestination(home, hubKey, target) {
  const d = resolveDestination(home, target.destination_id);
  const grant = repositoryAccess(d, hubKey);
  return grant && grant.approval === target.approval && repositoryProject(grant) && repositoryProject(grant) === target.project_id &&
    sameDirectory(d.path, d.identity) ? { ...d, selected: grant.selected ?? [] } : null;
}

export function selectRepositoryFile(home, hubKey, id, path, include) {
  if (!path || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git'))
    throw new Error('Use a repository-relative file path with forward slashes.');
  withLock(destinationsPath(home), () => {
    const list = listDestinations(home);
    const d = list.find(item => item.id === id);
    const grant = repositoryAccess(d, hubKey);
    if (!grant || !sameDirectory(d.path, d.identity)) throw new Error('Approve repository sync for this destination first.');
    const selected = new Set(grant.selected ?? []);
    if (include) {
      const file = join(d.path, path);
      let eligible = false;
      try {
        eligible = !neverPacked(path) && lstatSync(file).isFile() && pathKey(realpathSync.native(file)) === pathKey(resolve(file)) &&
          execFileSync(gitPath(home) ?? 'git', ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', d.path,
            'ls-files', '--others', '--exclude-standard', '-z', '--', path], { windowsHide: true, timeout: 10000, encoding: 'utf8' }) === path + '\0';
      } catch { /* Missing, ignored and inaccessible files stay local. */ }
      if (!eligible) throw new Error('Choose an existing, nonignored untracked file in this repository. Credential and client files stay local.');
      selected.add(path);
    } else selected.delete(path);
    grant.selected = [...selected];
    saveDestinations(home, list);
  });
}

/** The standing job decision grant is local to this hub and this directory identity. */
export function resolveJobDecisionGrant(home, hubKey, id) {
  const destination = resolveDestination(home, id);
  const grant = jobGrant(destination, hubKey);
  return typeof grant === 'string' && /^[a-f0-9]{32}$/.test(grant) && sameDirectory(destination.path, destination.identity) ? grant : null;
}

export const reportDestinations = (home, withApprovals = false, hubKey, repositories = true) => listDestinations(home).filter(d => !destinationChanged(d)).map(d => {
  const grant = sourceAccess(d, hubKey);
  return { id: d.id, label: d.label, ...(repositories && repositoryProject(repositoryAccess(d, hubKey)) ? { repository_approval: repositoryAccess(d, hubKey).approval, repository_project: repositoryProject(repositoryAccess(d, hubKey)) } : {}), ...(withApprovals && d.identity && /^[a-f0-9]{32}$/.test(d.approval ?? '')
    ? { approval: d.approval, ...(grant ? { source_read: true, source_approval: grant.approval, ...(grant.write ? { source_write: true } : {}) } : {}) } : {}) };
});

/** The destination an order names, or null. */
export const resolveDestination = (home, id) => listDestinations(home).find((d) => d.id === id) ?? null;

export function sameDirectory(path, identity) {
  const actual = canonicalFolder(path);
  return Boolean(identity && actual && pathKey(path) === pathKey(actual) && folderIdentity(path) === identity);
}

/** Resolve only the exact approval generation captured when the work was authorized. */
export function resolveWorkDestination(home, target) {
  const destination = resolveDestination(home, target.destination_id);
  return destination?.approval && destination.approval === target.approval && sameDirectory(destination.path, destination.identity)
    ? destination : null;
}

export function resolveSourceDestination(home, hubKey, target) {
  const destination = resolveDestination(home, target.destination_id);
  const grant = sourceAccess(destination, hubKey);
  return grant?.approval === target.approval && grant?.approval && sameDirectory(destination.path, destination.identity)
    ? { ...destination, source_write: grant.write } : null;
}

const saveDestinations = (home, destinations) => atomicWrite(destinationsPath(home),
  JSON.stringify({ version: 1, destinations }, null, 2) + '\n');

/**
 * Placement stays PC-wide. Read and patch permissions apply only to the selected paired hub. Repository sync is approved for one project
 * on that hub (repositoryProject, its id): the hub lets only that project attach the folder, and the PC syncs it to no other.
 */
export function addDestination(home, folderArg, label, { hubKey, sourceRead, sourceWrite, agentDecisions, repositorySync, repositoryProject: project } = {}) {
  const changeSource = (agentDecisions === undefined && repositorySync === undefined) || sourceRead !== undefined || sourceWrite !== undefined;
  sourceRead = Boolean(sourceRead || sourceWrite);
  sourceWrite = sourceWrite === true;
  if ((sourceRead || agentDecisions !== undefined || repositorySync) && !hubKey) return { ok: false, reason: 'Choose a paired hub for access' };
  if (repositorySync && !REPOSITORY_PROJECT_RE.test(String(project ?? ''))) return { ok: false, reason: 'Name the hub project this folder syncs with (its id, shown in the project repository sheet)' };
  const folder = canonicalFolder(folderArg);
  if (!folder) return { ok: false, reason: 'the folder does not exist' };
  if (repositorySync) {
    const refusal = workFolderRefusal(home, folder);
    if (refusal) return { ok: false, reason: WORK_FOLDER_LINES[refusal] ?? refusal };
  }
  return withLock(destinationsPath(home), () => {
    const list = listDestinations(home);
    const have = list.find(d => d.path === folder);
    if (!have && list.length >= MAX_DESTINATIONS) return { ok: false, reason: `at most ${MAX_DESTINATIONS} destinations` };
    const unchanged = have?.approval && !destinationChanged(have);
    const previous = unchanged ? sourceAccess(have, hubKey) : null;
    const grantChanged = hubKey && changeSource && (Boolean(previous) !== sourceRead || (previous && previous.write !== sourceWrite));
    const decisionsChanged = hubKey && agentDecisions !== undefined && Boolean(jobGrant(unchanged ? have : null, hubKey)) !== agentDecisions;
    const repoBefore = repositoryAccess(unchanged ? have : null, hubKey);
    const repoChanged = hubKey && repositorySync !== undefined && (Boolean(repoBefore) !== repositorySync || (repositorySync && repositoryProject(repoBefore) !== project));
    if (unchanged && !grantChanged && !decisionsChanged && !repoChanged) return { ok: true, destination: have, existed: true };
    const grants = { ...(unchanged ? have.source_grants : null) };
    if (hubKey && changeSource && (!unchanged || grantChanged)) {
      delete grants[hubKey];
      if (sourceRead) Object.defineProperty(grants, hubKey, { value: { approval: randomBytes(16).toString('hex'), write: sourceWrite }, enumerable: true });
    }
    const decisionGrants = { ...(unchanged ? have.job_decision_grants : null) };
    if (decisionsChanged) {
      delete decisionGrants[hubKey];
      if (agentDecisions) Object.defineProperty(decisionGrants, hubKey, { value: randomBytes(16).toString('hex'), enumerable: true });
    }
    const repoGrants = { ...(unchanged ? have.repository_grants : null) };
    if (repoChanged) {
      delete repoGrants[hubKey];
      if (repositorySync) Object.defineProperty(repoGrants, hubKey, { value: { approval: randomBytes(16).toString('hex'), project, selected: [] }, enumerable: true });
    }
    const destination = {
      ...(Object.keys(repoGrants).length ? { repository_grants: repoGrants } : {}),
      id: have?.id ?? `dst_${randomBytes(6).toString('hex')}`,
      label: have?.label ?? (oneLine(label || basename(folder) || folder).slice(0, 80) || 'Destination'),
      path: folder, identity: folderIdentity(folder),
      approval: unchanged ? have.approval : randomBytes(16).toString('hex'), source_grants: grants,
      ...(Object.keys(decisionGrants).length ? { job_decision_grants: decisionGrants } : {}),
    };
    saveDestinations(home, have ? list.map(d => d.id === have.id ? destination : d) : [...list, destination]);
    return { ok: true, destination, ...(have ? { reapproved: true } : {}) };
  });
}

export function removeDestination(home, id) {
  return withLock(destinationsPath(home), () => {
    const list = listDestinations(home);
    if (!list.some(d => d.id === id)) return false;
    saveDestinations(home, list.filter(d => d.id !== id));
    return true;
  });
}
