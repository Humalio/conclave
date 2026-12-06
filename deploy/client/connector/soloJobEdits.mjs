import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from './paths.mjs';
import { holdsKey } from './pack.mjs';
import { collisionKey } from './syncpath.mjs';
import { isolatedNodeTests } from './soloJobChecks.mjs';

export const PROJECT_PATCH = 'project-changes.patch';
export const MAX_EDIT_BYTES = 48 * 1024;
const MAX_CHANGES = 12;
const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const render = (prefix, items) => items.map(line => prefix + line +
  (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');

export function formatFilePatch(path, before, after) {
  if (before === after) return '';
  const oldLines = lines(before), newLines = lines(after), min = Math.min(oldLines.length, newLines.length);
  let start = 0, end = 0;
  while (start < min && oldLines[start] === newLines[start]) start++;
  while (end < min - start && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]) end++;
  const left = Math.max(0, start - 3), contextAfter = Math.min(end, 3);
  const oldEnd = oldLines.length - end, newEnd = newLines.length - end;
  const oldCount = oldEnd + contextAfter - left, newCount = newEnd + contextAfter - left;
  const hunk = '@@ -' + (oldCount ? left + 1 : left) + ',' + oldCount +
    ' +' + (newCount ? left + 1 : left) + ',' + newCount + ' @@\n';
  const name = side => JSON.stringify(side + '/' + path);
  return 'diff --git ' + name('a') + ' ' + name('b') + '\n--- ' + name('a') + '\n+++ ' + name('b') + '\n' + hunk
    + render(' ', oldLines.slice(left, start)) + render('-', oldLines.slice(start, oldEnd))
    + render('+', newLines.slice(start, newEnd)) + render(' ', oldLines.slice(oldEnd, oldEnd + contextAfter));
}

const recordPath = (root, path) => join(root, sha256(collisionKey(path)) + '.json');

export function projectEditor(root, reader) {
  return {
    read(path) {
      reader.verify();
      const file = recordPath(root, path);
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).after : reader.read(path);
    },
    stage(path, text) {
      reader.verify();
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_EDIT_BYTES || text.includes('\0') || holdsKey(text))
        throw new Error('Unsupported file content.');
      const file = recordPath(root, path), first = !existsSync(file);
      if (first && readdirSync(root).length >= MAX_CHANGES) throw new Error('File edit limit reached.');
      const old = first ? { path, before: reader.read(path) } : JSON.parse(readFileSync(file, 'utf8'));
      const crlf = old.before.includes('\r\n') && !old.before.replace(/\r\n/g, '').includes('\n');
      const after = crlf ? text.replace(/\r?\n/g, '\r\n') : old.before.includes('\r\n') ? text : text.replace(/\r\n/g, '\n');
      writeFileSync(file, JSON.stringify({ ...old, after }), { mode: 0o600, flush: true });
    },
  };
}

export function prepareProjectPatch({ root, scratch, workspace, verifySource, env, runTests }) {
  const edits = readdirSync(root).sort().map(file => JSON.parse(readFileSync(join(root, file), 'utf8')))
    .filter(edit => edit.before !== edit.after).sort((a, b) => a.path.localeCompare(b.path));
  if (!edits.length) return null;
  if (edits.some(edit => verifySource.read(edit.path) !== edit.before)) throw new Error('Source changed during editing.');
  const patch = edits.map(edit => formatFilePatch(edit.path, edit.before, edit.after)).join('');
  const checks = [];
  for (const [index, edit] of edits.entries()) {
    const ext = /\.(mjs|cjs|js|json)$/i.exec(edit.path)?.[1]?.toLowerCase();
    if (!ext) continue;
    let passed;
    if (ext === 'json') {
      try { JSON.parse(edit.after); passed = true; } catch { passed = false; }
    } else {
      const file = join(scratch, 'syntax-' + index + '.' + ext);
      writeFileSync(file, edit.after, { flag: 'wx', mode: 0o600 });
      passed = spawnSync(process.execPath, ['--check', file], { cwd: scratch, env, timeout: 5000,
        stdio: 'ignore', windowsHide: true }).status === 0;
    }
    checks.push({ file: edit.path, operation: 'syntax', passed });
  }
  if (runTests) checks.push(runTests({ scratch, edits, env }));
  writeFileSync(join(workspace, PROJECT_PATCH), patch, { flag: 'wx', mode: 0o600, flush: true });
  return { review: { preview: patch.length <= 20000 ? patch : '', truncated: patch.length > 20000, changed_files: edits.length, checks },
    files: edits.map(({ path, before, after }) => ({ path, before: sha256(before), after: sha256(after) })) };
}
