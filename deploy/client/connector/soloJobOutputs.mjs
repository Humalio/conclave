import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
      mkdirSync(exportDir, { mode: 0o700 });
      const exportIdentity = folderIdentity(exportDir);
      if (!exportIdentity) return 'export_failed';
      prior = { ...prior, exportIdentity, keep: [...retained] };
      save(prior);
    }
    if (!currentExport()) return 'export_failed';
    for (const name of retained) {
      const file = expected.get(name), to = join(exportDir, name);
      if (!currentWorkspace() || !currentExport()) return 'export_failed';
      try {
        const exported = readOutput(to);
        if (exported.hash !== file.hash || exported.bytes !== file.bytes) return 'export_failed';
        continue;
      } catch (error) { if (error.code !== 'ENOENT') return 'export_failed'; }
      const source = readOutput(join(workspace, name));
      if (!matches(source, file)) return 'outputs_changed';
      writeFileSync(to, source.data, { flag: 'wx', mode: 0o600, flush: true });
      const exported = readOutput(to);
      if (exported.hash !== file.hash || exported.bytes !== file.bytes) return 'export_failed';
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
