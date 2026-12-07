import { constants, lstatSync, openSync, fstatSync, closeSync, readSync, realpathSync, opendirSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { listDestinations, resolveSourceDestination, sameDirectory, sourceAccess } from './destinations.mjs';
import { holdsKey, neverPacked, safeRel } from './pack.mjs';
import { pathKey } from './paths.mjs';
import { relRefusal, sameOrInside } from './syncpath.mjs';

export function requestedProjectPath(path) {
  if (typeof path !== 'string' || path.length > 500 || !isAbsolute(path) ||
      /[\x00-\x1f\x7f]/.test(path) || path.split(/[\\/]/).includes('..')) return null;
  const clean = normalize(path);
  return dirname(clean) === clean ? null : clean.replace(/[\\/]$/, '');
}

export function knownProjectDestination(home, path, hubKey) {
  const requested = requestedProjectPath(path);
  if (!requested) return null;
  const matches = listDestinations(home).filter(d => sourceAccess(d, hubKey) &&
    pathKey(requestedProjectPath(d.path)) === pathKey(requested) && sameDirectory(d.path, d.identity));
  return matches.length === 1 ? matches[0] : null;
}

// Match known complete paths with spaces, as well as explicitly quoted or line-final paths.
// Leave briefs naming several folders to the agent so it can request the actual source first.
export function preflightFolder(home, brief, hubKey) {
  const paths = new Set();
  const quotes = /(["'`])([^\r\n]+?)\1|“([^”\r\n]+)”|‘([^’\r\n]+)’/g;
  for (const match of brief.matchAll(quotes)) {
    const path = requestedProjectPath(match[2] ?? match[3] ?? match[4]);
    if (path) paths.add(pathKey(path));
  }
  const unquoted = brief.replace(quotes, '\u0000');
  for (const match of unquoted.matchAll(/(?:^|[\t ])([^\s"'`“”‘’\x00]+)[\t ]*$/gm)) {
    const path = requestedProjectPath(match[1]);
    if (path) paths.add(pathKey(path));
  }
  const natural = process.platform === 'win32' ? unquoted.replace(/\//g, '\\').toLowerCase() : unquoted;
  for (const d of listDestinations(home)) {
    if (!sourceAccess(d, hubKey)) continue;
    const path = requestedProjectPath(d.path);
    if (!path || !/[ \t]/.test(path)) continue;
    const key = pathKey(path);
    const needle = (process.platform === 'win32' ? path.toLowerCase() : path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[\\s(])${needle}(?=[\\t ]*(?:$|[\\r\\n,;)]|\\.(?=$|\\s)))`).test(natural)) paths.add(key);
  }
  if (paths.size !== 1) return null;
  const [path] = paths;
  const destination = knownProjectDestination(home, path, hubKey);
  if (!destination) return null;
  return { path: destination.path, reason: 'The job brief names this project folder.', detected_destination: destination.id };
}

export function approvedProjectSource(home, target, request, hubKey) {
  const grant = resolveSourceDestination(home, hubKey, target);
  const requested = requestedProjectPath(request.path);
  if ((request.detected_destination && request.detected_destination !== grant?.id) || !grant || !requested || pathKey(requestedProjectPath(grant.path)) !== pathKey(requested)) return null;
  return { home, hubKey, target, path: grant.path, identity: grant.identity, mode: target.mode === 'edit' && (request.mode === 'edit' || !request.mode && request.detected_destination) ? 'edit' : 'read', checks: target.checks, canApply: grant.source_write === true };
}

export function sourceSelectionMismatch(home, target, request, hubKey) {
  const selected = resolveSourceDestination(home, hubKey, target);
  const requested = requestedProjectPath(request.path);
  const selectedPath = requestedProjectPath(selected?.path);
  return Boolean(selectedPath && requested && pathKey(selectedPath) !== pathKey(requested));
}

const MAX_READ = 48 * 1024;
const MAX_TURN_READ = 512 * 1024;
const readable = (rel, directory) => safeRel(rel) && !relRefusal(rel) &&
  !rel.split('/').some(part => part.startsWith('.')) && !neverPacked(directory ? rel + '/item' : rel);

function targetOf(source, rel, directory) {
  const approved = resolveSourceDestination(source.home, source.hubKey, source.target);
  if (!approved || approved.path !== source.path || approved.identity !== source.identity ||
      !sameDirectory(source.path, source.identity)) throw new Error('Source authorization changed.');
  if (rel === '' && directory) return source.path;
  if (!readable(rel, directory)) throw new Error('Unsupported path.');
  let at = source.path;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const st = lstatSync(at);
    if (st.isSymbolicLink() || ((directory || i < parts.length - 1) ? !st.isDirectory() : !st.isFile()))
      throw new Error('Not a regular source entry.');
  }
  if (!sameOrInside(realpathSync.native(at), source.path, process.platform)) throw new Error('Source path escaped.');
  return at;
}

export function projectReader(source, readBudget = { bytes: 0 }) {
  return {
    verify() { targetOf(source, '', true); },
    list(path) {
      const dir = opendirSync(targetOf(source, path, true));
      const names = [];
      let seen = 0;
      try {
        for (let entry; (entry = dir.readSync()) !== null; ) {
          if (++seen > 500 || names.length === 100) break;
          const rel = path ? path + '/' + entry.name : entry.name;
          if (!entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile()) && readable(rel, entry.isDirectory()))
            names.push(entry.name + (entry.isDirectory() ? '/' : ''));
        }
      } finally { dir.closeSync(); }
      return JSON.stringify({ entries: names.sort(), truncated: seen > 500 || names.length === 100 });
    },
    read(path) {
      const file = targetOf(source, path, false), before = lstatSync(file, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_READ) ||
          readBudget.bytes + Number(before.size) > MAX_TURN_READ) throw new Error('File or turn read limit reached.');
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes;
      try {
        const open = fstatSync(fd, { bigint: true });
        if (!open.isFile() || open.nlink !== 1n || open.ino !== before.ino || open.dev !== before.dev || open.size !== before.size ||
            targetOf(source, path, false) !== file) throw new Error('Source file changed.');
        const actual = lstatSync(file, { bigint: true });
        if (!actual.isFile() || open.ino !== actual.ino || open.dev !== actual.dev) throw new Error('Source file changed.');
        bytes = Buffer.alloc(Number(open.size));
        for (let offset = 0; offset < bytes.length;) {
          const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!n) throw new Error('Source file changed.');
          offset += n;
        }
      } finally { closeSync(fd); }
      if (bytes.includes(0) || holdsKey(bytes)) throw new Error('Binary or protected content.');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      readBudget.bytes += bytes.length;
      return text;
    },
  };
}
