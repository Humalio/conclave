// Work folders (docs/connector.md, "Work folders"): what a woken Claude Code run may edit with its own tools. The store, the folders a
// run gets, the refusals, and the one small write that proves a folder is writable. Temporary folders only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, parse } from 'node:path';
import { canonicalFolder, folderIdentity } from './connector/paths.mjs';
import { addWorkFolder, removeWorkFolder, workFolders, listWorkFolders, runFolders, commandsOn, setCommands, folderDigest, folderForDigest, probeWrite, workFolderRefusal, workFolderDelegation, configuredWorkFolderDelegation, setWorkFolderDelegation, grantDelegatedWorkFolder, setLocalWorkControl, unrestrictedWorkOn, workPermissionControl, MAX_WORK_FOLDERS } from './connector/workaccess.mjs';
import { clientFor } from './connector/clients/index.mjs';

const tmp = [];
const mk = (p = 'cn-wa-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return canonicalFolder(d); };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const setup = () => { const home = mk(), agent = mk(); return { home, b: { hub_id: 'hub-a', agent: 'dev', path: agent }, agent }; };

test('permission questions and modes respect the selected approver and a local-only override', () => {
  const { home, b, agent } = setup(), root = mk(), folder = join(root, 'paper'), sibling = mk();
  mkdirSync(folder);
  const binding = { ...b, identity: folderIdentity(agent) };
  assert.equal(setWorkFolderDelegation(home, binding, root).ok, true);
  assert.equal(workPermissionControl(home, binding).remote, true);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'commands', { coordinator: true }), 'operator_required');
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'on_demand', { approver: 'coordinator' }), 'granted');
  assert.equal(grantDelegatedWorkFolder(home, binding, join(sibling, 'paper.tex'), 'requested_path'), 'outside_delegated_root');
  assert.equal(grantDelegatedWorkFolder(home, binding, join(folder, 'paper.tex'), 'requested_path'), 'granted');
  assert.deepEqual(runFolders(home, binding), [agent, folder]);
  assert.equal(commandsOn(home, binding), false);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'commands', { coordinator: true }), 'granted');
  assert.equal(commandsOn(home, binding), true);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'unrestricted', { coordinator: true }), 'operator_required');
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'unrestricted'), 'granted');
  assert.deepEqual(runFolders(home, binding), [agent, folder]);
  assert.equal(unrestrictedWorkOn(home, binding), true);
  const args = clientFor('claude').wakeArgs({ prompt: 'check', session: 'session', dirs: [agent], commands: true, unrestricted: true });
  assert.ok(args.includes('bypassPermissions'));
  assert.ok(!args.includes('--disallowedTools'));
  assert.equal(commandsOn(home, binding), true);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'max_security'), 'granted');
  assert.deepEqual(runFolders(home, binding), [agent]);
  assert.equal(commandsOn(home, binding), false);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'commands'), 'max_security_enabled');
  assert.equal(setLocalWorkControl(home, binding, { remote: false }), true);
  assert.equal(grantDelegatedWorkFolder(home, binding, '', 'unrestricted'), 'remote_control_disabled');
  assert.equal(setLocalWorkControl(home, binding, { mode: 'unrestricted' }), true);
  assert.equal(unrestrictedWorkOn(home, binding), true);
});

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

test('console grants require a live opt-in root and are revoked without changing manual grants', () => {
  const { home, agent, b } = setup(), parent = mk(), root = join(parent, 'team'), requested = join(root, 'paper');
  const manual = mk(), sibling = join(parent, 'team-other'), alias = join(root, 'alias');
  const binding = { ...b, ca_sha256: 'hub-ca', identity: folderIdentity(agent), agent_id: 'agent-a', team: 'team-a' };
  mkdirSync(requested, { recursive: true }); mkdirSync(sibling);
  mkdirSync(join(requested, '.claude'));
  symlinkSync(sibling, alias, 'junction');
  assert.equal(grantDelegatedWorkFolder(home, binding, requested), 'delegation_disabled');
  assert.equal(setWorkFolderDelegation(home, binding, root).ok, true);
  assert.equal(workFolderDelegation(home, binding), canonicalFolder(root));
  assert.equal(grantDelegatedWorkFolder(home, binding, parent), 'outside_delegated_root');
  assert.equal(grantDelegatedWorkFolder(home, binding, sibling), 'outside_delegated_root');
  assert.equal(grantDelegatedWorkFolder(home, binding, alias), 'outside_delegated_root');
  assert.equal(grantDelegatedWorkFolder(home, binding, join(requested, '.claude')), 'outside_delegated_root');
  assert.equal(grantDelegatedWorkFolder(home, { ...binding, agent_id: 'new-agent' }, requested), 'delegation_disabled');
  assert.equal(grantDelegatedWorkFolder(home, binding, requested), 'granted');
  assert.equal(grantDelegatedWorkFolder(home, binding, requested), 'granted');
  assert.equal(commandsOn(home, binding), false);
  addWorkFolder(home, binding, manual);
  assert.deepEqual(runFolders(home, binding), [agent, canonicalFolder(requested), canonicalFolder(manual)]);
  renameSync(root, join(parent, 'old')); mkdirSync(requested, { recursive: true });
  assert.equal(workFolderDelegation(home, binding), null);
  assert.deepEqual(configuredWorkFolderDelegation(home, binding), { path: root, live: false });
  assert.equal(grantDelegatedWorkFolder(home, binding, join(sibling, 'paper.tex'), 'requested_path'), 'delegation_disabled');
  assert.deepEqual(workFolders(home, binding), [manual]);
  assert.equal(setWorkFolderDelegation(home, binding, null).ok, true);
  assert.deepEqual(listWorkFolders(home, binding), [{ path: manual, live: true }]);
});

test('a damaged or unsupported policy preserves its contents and keeps remote control disabled', () => {
  const { home, agent, b } = setup(), binding = { ...b, identity: folderIdentity(agent) };
  const path = join(home, 'work-access.json');
  for (const data of ['{', 'null', '{"version":2,"agents":{}}']) {
    writeFileSync(path, data);
    assert.equal(workPermissionControl(home, binding).remote, false);
    assert.equal(commandsOn(home, binding), false);
    assert.equal(grantDelegatedWorkFolder(home, binding, '', 'unrestricted'), 'remote_control_disabled');
    assert.throws(() => setCommands(home, binding, true), /Cannot read work-access.json/);
    assert.equal(readFileSync(path, 'utf8'), data);
  }
});

test('the write probe leaves nothing behind and says when a folder cannot be written', async () => {
  const d = mk();
  assert.equal(await probeWrite(d), 'files_allowed');
  assert.deepEqual(readdirSync(d), []);
  assert.equal(await probeWrite(join(d, 'missing')), 'unmanaged_permissions');
});
