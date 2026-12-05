// Work folders (docs/connector.md, "Work folders"): what a woken Claude Code run may edit with its own tools. The store, the folders a
// run gets, the refusals, and the one small write that proves a folder is writable. Temporary folders only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, renameSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, parse } from 'node:path';
import { canonicalFolder } from './connector/paths.mjs';
import { addWorkFolder, removeWorkFolder, workFolders, listWorkFolders, runFolders, commandsOn, setCommands, folderDigest, folderForDigest, probeWrite, workFolderRefusal, MAX_WORK_FOLDERS } from './connector/workaccess.mjs';

const tmp = [];
const mk = (p = 'cn-wa-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return canonicalFolder(d); };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const setup = () => { const home = mk(), agent = mk(); return { home, b: { hub_id: 'hub-a', agent: 'dev', path: agent }, agent }; };

test('an agent edits its own folder with no step, and an approved folder after it; nothing else', () => {
  const { home, b, agent } = setup(), project = mk();
  assert.deepEqual(runFolders(home, b), [agent]);
  assert.equal(addWorkFolder(home, b, project).ok, true);
  assert.deepEqual(runFolders(home, b), [agent, project]);
  assert.deepEqual(workFolders(home, { ...b, hub_id: 'hub-b' }), [], 'another hub inherits nothing');
  assert.equal(removeWorkFolder(home, b, project), true);
  assert.deepEqual(runFolders(home, b), [agent]);
});

test('a folder replaced since it was approved is left out until it is approved again', () => {
  const { home, b } = setup(), parent = mk(), project = join(parent, 'p');
  mkdirSync(project);
  assert.equal(addWorkFolder(home, b, project).ok, true);
  renameSync(project, join(parent, 'old')); mkdirSync(project);
  assert.deepEqual(workFolders(home, b), []);
  assert.deepEqual(listWorkFolders(home, b).map((f) => f.live), [false]);
  assert.equal(addWorkFolder(home, b, project).ok, true);
  assert.deepEqual(workFolders(home, b), [canonicalFolder(project)]);
});

test('a drive, the home folder, the connector folder, a .git folder and a missing folder are refused', () => {
  const { home, b } = setup();
  assert.equal(workFolderRefusal(home, parse(home).root), 'drive');
  assert.equal(workFolderRefusal(home, canonicalFolder(homedir())), 'home');
  assert.equal(workFolderRefusal(home, home), 'connector');
  const g = join(mk(), '.git'); mkdirSync(g);
  assert.equal(addWorkFolder(home, b, g).reason, 'git');
  assert.equal(addWorkFolder(home, b, join(home, 'nope', 'missing')).reason, 'not_found');
  assert.equal(addWorkFolder(home, b, '').reason, 'not_found');
});

test('at most so many folders per agent', () => {
  const { home, b } = setup();
  for (let i = 0; i < MAX_WORK_FOLDERS; i++) assert.equal(addWorkFolder(home, b, mk()).ok, true);
  assert.equal(addWorkFolder(home, b, mk()).reason, 'too_many');
});

test('commands are off by default and set per agent', () => {
  const { home, b } = setup();
  assert.equal(commandsOn(home, b), false);
  setCommands(home, b, true);
  assert.equal(commandsOn(home, b), true);
  assert.equal(commandsOn(home, { ...b, agent: 'other' }), false);
});

test('the hub names a folder by its digest; only a run folder answers', () => {
  const { home, b, agent } = setup(), project = mk();
  assert.equal(folderForDigest(home, b, folderDigest(agent)), agent);
  assert.equal(folderForDigest(home, b, folderDigest(project)), null);
  addWorkFolder(home, b, project);
  assert.equal(folderForDigest(home, b, folderDigest(project)), project);
  assert.equal(folderDigest('C:\\Work\\P\\', true), folderDigest('c:/work/p', true), 'case, slashes and a trailing slash do not matter on Windows');
});

test('the write probe leaves nothing behind and says when a folder cannot be written', async () => {
  const d = mk();
  assert.equal(await probeWrite(d), 'files_allowed');
  assert.deepEqual(readdirSync(d), []);
  assert.equal(await probeWrite(join(d, 'missing')), 'unmanaged_permissions');
});
