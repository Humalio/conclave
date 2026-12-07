import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sameDirectory } from './destinations.mjs';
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
