import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sameDirectory } from './destinations.mjs';
import { holdsKey, neverPacked } from './pack.mjs';
import { folderIdentity, sha256 } from './paths.mjs';

export const MAX_JOB_FILES = 20;
export const MAX_JOB_FILE_BYTES = 5 * 1024 * 1024;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9])?$/;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
export const isJobOutputName = name => typeof name === 'string' && NAME.test(name) && !RESERVED.test(name);
const identity = st => st.dev + ':' + st.ino;
const plainFile = st => st.isFile() && st.nlink === 1n && st.ino !== 0n && st.size <= BigInt(MAX_JOB_FILE_BYTES);

export function readOutput(path) {
  const before = lstatSync(path, { bigint: true });
  if (!plainFile(before)) throw new Error('Unsupported output');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const open = fstatSync(fd, { bigint: true });
    if (!plainFile(open) || identity(open) !== identity(before)) throw new Error('Output changed');
    const data = Buffer.alloc(Number(open.size));
    let offset = 0;
    while (offset < data.length) {
      const read = readSync(fd, data, offset, data.length - offset, offset);
      if (!read) throw new Error('Output changed while reading');
      offset += read;
    }
    const after = lstatSync(path, { bigint: true });
    if (!plainFile(after) || identity(after) !== identity(open) || after.size !== open.size || after.mtimeNs !== open.mtimeNs)
      throw new Error('Output changed while reading');
    return { data, hash: sha256(data), id: identity(open), bytes: data.length };
  } finally { closeSync(fd); }
}

export function inspectJobOutputs(workspace) {
  const names = readdirSync(workspace).sort();
  if (names.length > MAX_JOB_FILES || new Set(names.map(n => n.toLowerCase())).size !== names.length ||
      names.some(name => !isJobOutputName(name))) throw new Error('Unsupported output names');
  return names.map(name => {
    const { hash, id, bytes } = readOutput(join(workspace, name));
    return { name, hash, id, bytes };
  });
}
export const describeJobOutputs = files => files.map(({ name, bytes }) => ({ name, bytes }));

export const NATIVE_JOB_ARCHIVE = 'project.tar.gz';
const PROJECT_LIMIT = 1024;
const PROJECT_BYTES = 24 * 1024 * 1024;
const PROJECT_IGNORED = new Set(['.git', '.hg', '.svn', '.claude', '.codex', '.ssh', '.conclave', '.conclave-tmp', 'node_modules', '.cache', '.venv', '__pycache__']);
const ignored = name => PROJECT_IGNORED.has(name.toLowerCase()) || neverPacked(name) === 'credential';

function tarHeader(path, size, mode) {
  const header = Buffer.alloc(512);
  const cut = path.length > 100 ? path.lastIndexOf('/') : -1;
  const name = path.slice(cut + 1), prefix = cut < 0 ? '' : path.slice(0, cut);
  if (!name || name.length > 100 || prefix.length > 155) throw new Error('Unsupported project path');
  const octal = (value, offset, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
  header.write(name, 0, 100, 'ascii');
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write('ustar\x0000', 257, 8, 'ascii');
  header.write(prefix, 345, 155, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

/** Snapshot normal project files into the existing flat output catalog. Links and replacements fail closed. */
export function archiveJobProject(project, projectIdentity, workspace, workspaceIdentity) {
  const entries = [];
  let bytes = 0, count = 0;
  function walk(directory, relative, id, depth) {
    if (depth > 10 || !sameDirectory(project, projectIdentity) || !sameDirectory(directory, id)) throw new Error('Project folder changed');
    const names = readdirSync(directory).sort();
    count += names.length;
    if (count > PROJECT_LIMIT) throw new Error('Too many project entries');
    const seen = new Set();
    for (const name of names) {
      if (ignored(name)) continue;
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || name.endsWith('.') || RESERVED.test(name) || seen.has(name.toLowerCase()))
        throw new Error('Unsupported project entry');
      seen.add(name.toLowerCase());
      const path = join(directory, name), archivePath = relative + name;
      const stat = lstatSync(path, { bigint: true });
      if (!sameDirectory(directory, id)) throw new Error('Project folder changed');
      if (stat.isDirectory()) walk(path, archivePath + '/', identity(stat), depth + 1);
      else {
        const file = readOutput(path);
        if (file.id !== identity(stat) || !sameDirectory(directory, id)) throw new Error('Project file changed');
        if (holdsKey(file.data)) throw new Error('A project file contains a credential');
        bytes += file.bytes;
        if (bytes > PROJECT_BYTES) throw new Error('Project exceeds the artifact limit');
        entries.push(tarHeader(archivePath, file.bytes, stat.mode & 0o111n ? 0o755 : 0o644), file.data, Buffer.alloc((512 - file.bytes % 512) % 512));
      }
    }
    if (!sameDirectory(directory, id)) throw new Error('Project folder changed');
  }
  walk(project, '', projectIdentity, 0);
  if (!entries.length) return false;
  if (!sameDirectory(workspace, workspaceIdentity)) throw new Error('Job workspace changed');
  const outputs = readdirSync(workspace);
  const archived = gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
  if (archived.length > MAX_JOB_FILE_BYTES) throw new Error('Project archive exceeds 5 MB');
  if (!sameDirectory(workspace, workspaceIdentity)) throw new Error('Job workspace changed');
  const output = join(workspace, NATIVE_JOB_ARCHIVE);
  if (outputs.includes(NATIVE_JOB_ARCHIVE)) {
    if (!readOutput(output).data.equals(archived)) throw new Error('Job archive changed');
    return true;
  }
  if (outputs.length >= MAX_JOB_FILES) throw new Error('Job output limit reached');
  writeFileSync(output, archived, {flag: 'wx', mode: 0o600, flush: true});
  return true;
}

const matches = (file, expected) => file.id === expected.id && file.hash === expected.hash && file.bytes === expected.bytes;
const stagePrefix = jobId => `.conclave-kept-${jobId}-`;
const exportStage = (name, jobId) => typeof name === 'string' && (/^\.conclave-kept-[A-Za-z0-9]{6}$/.test(name) ||
  (name.startsWith(stagePrefix(jobId)) && /^[A-Za-z0-9]{6}$/.test(name.slice(stagePrefix(jobId).length))));

function missing(path) {
  try { lstatSync(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

export function checkRetainedFiles(prior, jobId) {
  const directory = join(prior.root, jobId + '-kept');
  if (!sameDirectory(directory, prior.exportIdentity)) return false;
  try {
    return prior.keep.every(name => {
      const original = prior.files.find(file => file.name === name);
      const copy = readOutput(join(directory, name));
      return original && copy.hash === original.hash && copy.bytes === original.bytes;
    });
  } catch { return false; }
}

// Copy every selected output before unlinking any original. Never traverse a subdirectory or a link.
export function cleanJobOutputs({ workspace, prior, jobId, keep, catalog, save, beforeRemove }) {
  if (JSON.stringify(catalog) !== JSON.stringify(describeJobOutputs(prior.files ?? []))) return 'outputs_changed';
  const expected = new Map((prior.files ?? []).map(f => [f.name, f]));
  if (!Array.isArray(keep) || keep.some(name => !expected.has(name))) return 'outputs_changed';
  const retained = new Set(keep);
  if (prior.keep && JSON.stringify([...retained]) !== JSON.stringify(prior.keep)) return 'outputs_changed';
  const exportDir = join(prior.root, jobId + '-kept');
  const currentWorkspace = () => sameDirectory(prior.root, prior.rootIdentity) && sameDirectory(workspace, prior.identity);
  const currentExport = () => sameDirectory(prior.root, prior.rootIdentity) && sameDirectory(exportDir, prior.exportIdentity);

  let actual;
  try {
    actual = inspectJobOutputs(workspace);
    if (!currentWorkspace() || actual.some(f => !expected.has(f.name) || !matches(f, expected.get(f.name))) ||
        (prior.phase !== 'removing' && actual.length !== expected.size)) return 'outputs_changed';
  } catch { return 'outputs_changed'; }

  if (retained.size) try {
    if (!prior.exportIdentity) {
      if (!currentWorkspace()) return 'outputs_changed';
      if (!missing(exportDir)) return 'export_failed';
      // Record the private directory before copying. Retries trust its identity at either path.
      const stage = mkdtempSync(join(prior.root, stagePrefix(jobId)));
      const exportIdentity = folderIdentity(stage);
      if (!exportIdentity) return 'export_failed';
      prior = { ...prior, exportIdentity, exportStage: basename(stage), keep: [...retained] };
      save(prior);
    }
    const staged = !currentExport();
    if (staged && (!exportStage(prior.exportStage, jobId) || !missing(exportDir))) return 'export_failed';
    const target = staged ? join(prior.root, prior.exportStage) : exportDir;
    const currentTarget = () => sameDirectory(prior.root, prior.rootIdentity) && sameDirectory(target, prior.exportIdentity);
    if (!currentTarget() || (staged && readdirSync(target).some(name => !retained.has(name)))) return 'export_failed';
    for (const name of retained) {
      const file = expected.get(name), to = join(target, name);
      if (!currentWorkspace() || !currentTarget()) return 'export_failed';
      let copy;
      try {
        copy = readOutput(to);
      } catch (error) { if (error.code !== 'ENOENT') return 'export_failed'; }
      if (copy && copy.hash === file.hash && copy.bytes === file.bytes) continue;
      const source = readOutput(join(workspace, name));
      if (!matches(source, file)) return 'outputs_changed';
      // Only a journaled file in the private directory can be retried as a partial copy.
      if (copy) {
        if (!staged || prior.exportPending !== name || copy.bytes >= file.bytes ||
            !copy.data.equals(source.data.subarray(0, copy.bytes)) || !currentTarget() || !matches(readOutput(to), copy))
          return 'export_failed';
        unlinkSync(to);
      }
      if (staged) {
        prior = { ...prior, exportPending: name };
        save(prior);
      }
      writeFileSync(to, source.data, { flag: 'wx', mode: 0o600, flush: true });
      const exported = readOutput(to);
      if (exported.hash !== file.hash || exported.bytes !== file.bytes) return 'export_failed';
    }
    if (staged) {
      if (!currentWorkspace() || !currentTarget() || readdirSync(target).some(name => !retained.has(name))) return 'export_failed';
      // Node's portable rename cannot reserve an absent directory name atomically on POSIX.
      if (!missing(exportDir)) return 'export_failed';
      renameSync(target, exportDir);
    }
    if (!currentExport() || !checkRetainedFiles(prior, jobId)) return 'export_failed';
    if (prior.exportPending) {
      const { exportPending, ...verified } = prior;
      prior = verified;
    }
  } catch { return 'export_failed'; }

  const problem = beforeRemove?.(prior);
  if (problem) return problem;
  save({ ...prior, phase: 'removing', keep: [...retained] });
  try {
    for (const file of actual) {
      if (!currentWorkspace()) return 'outputs_changed';
      const path = join(workspace, file.name);
      if (!matches(readOutput(path), file)) return 'outputs_changed';
      unlinkSync(path);
    }
    if (!currentWorkspace()) return 'outputs_changed';
    rmdirSync(workspace);
  } catch { return 'outputs_changed'; }
  return null;
}
