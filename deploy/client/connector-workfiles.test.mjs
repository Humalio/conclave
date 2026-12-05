import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, linkSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalFolder, folderIdentity, WIN } from './connector/paths.mjs';
import { probeWorkWrite, workFile, workFileAsync } from './connector/workfiles.mjs';

function workspace(t) {
  const base = mkdtempSync(join(tmpdir(), 'cn-work-files-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const agent = join(base, 'agent'), home = join(base, 'connector');
  mkdirSync(agent); mkdirSync(home);
  const folder = canonicalFolder(agent), identity = folderIdentity(folder);
  return { base, folder, identity, home, use: (action, path, text) => workFile(home, folder, identity, { action, path, ...(text !== undefined ? { text } : {}) }) };
}

test('creates the first project files with no pre-existing workspace', t => {
  const w = workspace(t);
  assert.deepEqual(w.use('list', ''), { ok: true, entries: [], partial: false });
  assert.deepEqual(w.use('write', 'src/main.js', 'export const count = 1;\n'), { ok: true });
  assert.deepEqual(w.use('read', 'src/main.js'), { ok: true, text: 'export const count = 1;\n' });
  assert.deepEqual(w.use('write', 'src/main.js', 'export const count = 2;\n'), { ok: true });
  assert.deepEqual(w.use('list', ''), { ok: true, entries: ['src/'], partial: false });
  assert.equal(readFileSync(join(w.folder, 'work', 'src', 'main.js'), 'utf8'), 'export const count = 2;\n');
});

test('preflight performs a clean write in the managed root and broker operations preserve its binding', async (t) => {
  const w = workspace(t);
  assert.equal(await probeWorkWrite(w.home, w.folder, w.identity), 'files_allowed');
  assert.deepEqual(await workFileAsync(w.home, w.folder, w.identity, { action: 'list', path: '' }), { ok: true, entries: [], partial: false });
  assert.deepEqual(await workFileAsync(w.home, w.folder, w.identity, { action: 'write', path: 'example.txt', text: 'sample' }), { ok: true });
  assert.deepEqual(await workFileAsync(w.home, w.folder, w.identity, { action: 'read', path: 'example.txt' }), { ok: true, text: 'sample' });
  assert.equal(await probeWorkWrite(w.home, w.folder, 'stale identity'), 'unmanaged_permissions');
});

test('rejects invalid names, binary content and replacement of a registered folder', t => {
  const w = workspace(t);
  for (const name of ['', '../outside.js', '/outside.js', 'C:/outside.js', 'a\\\\b', '.git/config', '.env', 'AGENTS.md', 'NUL.txt', 'x.']) {
    assert.equal(w.use('write', name, '').reason, 'invalid_file_request', name);
  }
  assert.equal(w.use('write', 'large.txt', '\n'.repeat(5000)).reason, 'invalid_file_request');
  assert.equal(workFile(w.home, w.folder, 'different', { action: 'write', path: 'file.txt', text: '' }).ok, false);
  assert.equal(w.use('write', 'readme.txt', '').ok, true);
  writeFileSync(join(w.folder, 'work', 'binary.txt'), Buffer.from([0xff, 0xfd]));
  assert.equal(w.use('read', 'binary.txt').ok, false);
});

test('refuses links under work/ and workspaces that overlap the connector', t => {
  const w = workspace(t);
  const outside = join(w.base, 'other');
  mkdirSync(outside);
  writeFileSync(join(outside, 'file.txt'), 'original');
  assert.equal(w.use('write', 'readme.txt', '').ok, true);
  const area = join(w.folder, 'work');
  symlinkSync(outside, join(area, 'linked'), WIN ? 'junction' : 'dir');
  linkSync(join(outside, 'file.txt'), join(area, 'hard.txt'));
  for (const name of ['linked/file.txt', 'hard.txt']) {
    assert.equal(w.use('read', name).ok, false);
    assert.equal(w.use('write', name, 'replacement').ok, false);
  }
  assert.equal(readFileSync(join(outside, 'file.txt'), 'utf8'), 'original');
  assert.equal(workFile(w.home, w.home, folderIdentity(w.home), { action: 'write', path: 'file.txt', text: '' }).ok, false);
});
