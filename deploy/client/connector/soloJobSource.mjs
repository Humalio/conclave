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

// Match only complete, explicit paths. A quoted path can contain spaces. A bare
// path must be a single token at the end of a line, so a parent or prefix will not match.
export function preflightFolder(home, brief, hubKey) {
  const paths = new Set();
  for (const match of brief.matchAll(/(["'`])([^\r\n]+?)\1|“([^”\r\n]+)”|‘([^’\r\n]+)’|(?:^|[\t ])([^\s"'`“”‘’]+)[\t ]*$/gm)) {
    const path = requestedProjectPath(match[2] ?? match[3] ?? match[4] ?? match[5]);
    if (path) paths.add(pathKey(path));
  }
  if (paths.size !== 1) return null;
  const [path] = paths;
  const matches = listDestinations(home).filter(d => sourceAccess(d, hubKey) &&
    pathKey(requestedProjectPath(d.path)) === path && sameDirectory(d.path, d.identity));
  if (matches.length !== 1) return null;
  const destination = matches[0];
  return { path: destination.path, reason: 'The job brief names this project folder.', detected_destination: destination.id };
}

export function approvedProjectSource(home, target, request, hubKey) {
  const grant = resolveSourceDestination(home, hubKey, target);
  const requested = requestedProjectPath(request.path);
  if ((request.detected_destination && request.detected_destination !== grant?.id) || !grant || !requested || pathKey(requestedProjectPath(grant.path)) !== pathKey(requested)) return null;
  return { home, hubKey, target, path: grant.path, identity: grant.identity, mode: target.mode === 'edit' && (request.mode === 'edit' || request.detected_destination) ? 'edit' : 'read', checks: target.checks, canApply: grant.source_write === true };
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

export function projectReader(source) {
  let total = 0;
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
          total + Number(before.size) > MAX_TURN_READ) throw new Error('File or turn read limit reached.');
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
      total += bytes.length;
      return text;
    },
  };
}
