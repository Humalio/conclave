/** Text files for a woken worker. The relay never supplies an absolute path or a workspace root. */
import { constants, lstatSync, openSync, closeSync, fstatSync, fsyncSync, mkdirSync, opendirSync, readSync, realpathSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { atomicWrite, folderIdentity, pathKey, reparsePoints, reparsePointsAsync } from './paths.mjs';
import { relRefusal, sameOrInside } from './syncpath.mjs';

export const WORK_ROOT = 'work';
// Keep the complete write request below the broker's existing 16 KiB line limit, even with JSON escaping.
const WRITE_MAX = 8 * 1024;
const READ_MAX = 64 * 1024;
const PATH_MAX = 240;
const safeSegment = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;
const protectedFile = /^(?:agents(?:\.override)?|claude|hermes)\.md$/i;
const operations = ['list', 'read', 'write'];
const validPath = path => typeof path === 'string' && path.length <= PATH_MAX &&
  !relRefusal(path, 'win32') && path.split('/').every(part => safeSegment.test(part) && !protectedFile.test(part));

export const WORK_FILES_TOOL = {
  name: 'work_files',
  description: 'List, read or write UTF-8 project files inside your agent’s work/ folder while you hold a task. Paths are relative to work/. Write replaces a file or creates it and its parent folders. List with an empty path for the workspace root. Write at most 8 KiB per call and use smaller files if needed.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'path'], properties: {
    action: { type: 'string', enum: operations },
    path: { type: 'string', maxLength: PATH_MAX },
    text: { type: 'string', maxLength: WRITE_MAX },
  } },
};

export function fileRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['action', 'path', 'text'].includes(key))) return null;
  const { action, path, text } = input;
  if (!operations.includes(action) || !(action === 'list' && path === '' || validPath(path))) return null;
  if (action !== 'write') return text === undefined ? { action, path } : null;
  if (typeof text !== 'string' || Buffer.byteLength(JSON.stringify(text), 'utf8') > WRITE_MAX) return null;
  return { action, path, text };
}

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const stat = path => { try { return lstatSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; return null; } };
const refuse = () => { throw new Error('unsafe target'); };

function plainPath(path, type, before = stat(path)) {
  if (!before || !(type === 'dir' ? before.isDirectory() : before.isFile() && before.nlink === 1)) refuse();
  if (pathKey(realpathSync.native(path)) !== pathKey(path)) refuse();
  return before;
}

function readText(path, before) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1 || !same(before, current) || !same(current, plainPath(path, 'file'))) refuse();
    const buffer = Buffer.alloc(READ_MAX + 1);
    let used = 0;
    while (used < buffer.length) {
      const n = readSync(fd, buffer, used, buffer.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used > READ_MAX) return { ok: false, reason: 'file_too_large' };
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used)) };
  } finally { closeSync(fd); }
}

function list(path) {
  const entries = [];
  const dir = opendirSync(path);
  try {
    let count = 0, entry;
    while (count < 250 && (entry = dir.readSync())) {
      count++;
      if (validPath(entry.name) && (entry.isFile() || entry.isDirectory())) entries.push(entry.name + (entry.isDirectory() ? '/' : ''));
    }
    return { ok: true, entries: entries.sort(), partial: count === 250 && !!dir.readSync() };
  } finally { dir.closeSync(); }
}

function workspacePaths(home, folder, identity, path) {
  if (!identity || folderIdentity(folder) !== identity) refuse();
  plainPath(folder, 'dir');
  const connector = realpathSync.native(home), workspace = join(folder, WORK_ROOT);
  if (sameOrInside(workspace, connector, process.platform) || sameOrInside(connector, workspace, process.platform)) refuse();
  const parts = [WORK_ROOT, ...(path ? path.split('/') : [])];
  const paths = [folder];
  for (const part of parts) paths.push(join(paths.at(-1), part));
  return paths;
}

function operate(input, paths, links) {
  if (!links || links.size) refuse();
  const target = paths.at(-1);
  if (input.action === 'list' && input.path === '' && !stat(target)) return { ok: true, entries: [], partial: false };
  const dirs = input.action === 'list' ? paths.slice(1) : paths.slice(1, -1);
  for (const dir of dirs) {
    if (!stat(dir) && input.action === 'write') {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    plainPath(dir, 'dir');
  }
  if (input.action === 'list') return list(target);
  const before = stat(target);
  if (input.action === 'read') return readText(target, plainPath(target, 'file', before));
  if (before) plainPath(target, 'file', before);
  atomicWrite(target, input.text, true);
  return { ok: true };
}

const fileError = (e) => ({ ok: false, reason: e?.code === 'ENOENT' ? 'missing_work_file' : 'unsafe_or_unavailable_work_file' });

/** The agent folder and its filesystem identity come only from the connector's registered binding. */
export function workFile(home, folder, identity, raw) {
  const input = fileRequest(raw);
  if (!input) return { ok: false, reason: 'invalid_file_request' };
  try {
    const paths = workspacePaths(home, folder, identity, input.path);
    return operate(input, paths, reparsePoints(paths));
  } catch (e) { return fileError(e); }
}

export async function workFileAsync(home, folder, identity, raw, authorize) {
  const input = fileRequest(raw);
  if (!input) return { ok: false, reason: 'invalid_file_request' };
  try {
    const paths = workspacePaths(home, folder, identity, input.path);
    const links = await reparsePointsAsync(paths);
    if (!links || links.size) refuse();
    if (authorize && !(await authorize())) return { ok: false, reason: 'work_files_unavailable' };
    return operate(input, workspacePaths(home, folder, identity, input.path), links);
  } catch (e) { return fileError(e); }
}

/** A bounded native write in the managed root, after the hub authorized the work access check. */
export async function probeWorkWrite(home, folder, identity) {
  try {
    const paths = workspacePaths(home, folder, identity, '');
    const links = await reparsePointsAsync(paths);
    if (!links || links.size) return 'unmanaged_permissions';
    const workspace = workspacePaths(home, folder, identity, '').at(-1);
    let created = false;
    if (!stat(workspace)) {
      try { mkdirSync(workspace, { mode: 0o700 }); created = true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const before = plainPath(workspace, 'dir');
    const path = join(workspace, 'conclave-check-' + randomBytes(12).toString('hex'));
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        if (!same(before, plainPath(workspace, 'dir'))) refuse();
        writeSync(fd, 'ok');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
        if (!same(before, plainPath(workspace, 'dir'))) refuse();
        unlinkSync(path);
      }
    } finally {
      const current = created ? stat(workspace) : null;
      if (current?.isDirectory() && same(before, current)) {
        try { rmdirSync(workspace); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e?.code)) throw e; }
      }
    }
    return 'files_allowed';
  } catch (e) {
    if (e?.code === 'ENOSPC' || e?.code === 'EDQUOT') return 'work_storage_full';
    if (['EACCES', 'EPERM', 'EROFS'].includes(e?.code)) return 'work_read_only';
    return 'unmanaged_permissions';
  }
}
