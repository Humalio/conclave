import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addDestination, resolveJobDecisionGrant, sourceAccess } from './connector/destinations.mjs';
import { folderIdentity } from './connector/paths.mjs';
import { beginJobSshAttempt, finishJobSshAttempt } from './connector/jobSsh.mjs';
import { runSoloJob } from './connector/soloJob.mjs';

const tool = fileURLToPath(new URL('./connector/soloJobTool.mjs', import.meta.url));
const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'conclave-job-decisions-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 }));
  const home = join(root, 'connector'), workspace = join(root, 'workspace'), project = join(root, 'project');
  const other = join(root, 'other');
  for (const dir of [home, workspace, project, other]) mkdirSync(dir);
  writeFileSync(join(project, 'notes.txt'), 'fixture project notes');
  const hubKey = 'demo-hub';
  const { destination } = addDestination(home, workspace, 'Work', { hubKey, agentDecisions: true });
  addDestination(home, project, 'Source', { hubKey, sourceRead: true });
  addDestination(home, other, 'Another hub', { hubKey: 'other-hub', sourceRead: true });
  const generation = resolveJobDecisionGrant(home, hubKey, destination.id);
  const roster = join(home, 'roster.json'), resourceFile = join(home, 'resources.json');
  const invoke = (kind, folders, ...requests) => {
    const delegation = { home, hubKey, destinationId: destination.id, generation, resourceFile, nativeWorkspace: kind === 'work', policy: { folders } };
    const args = [tool, workspace, folderIdentity(workspace), join(home, 'request.json'), '', '', kind, roster,
      '', '', '', '', '', JSON.stringify(delegation)];
    const stdout = execFileSync(process.execPath, args, { encoding: 'utf8',
      input: requests.map((r, id) => JSON.stringify({ jsonrpc: '2.0', id, ...r })).join('\n') + '\n' });
    return stdout.trim().split('\n').map(line => JSON.parse(line).result);
  };
  return { home, workspace, project, other, hubKey, destination, generation, roster, resourceFile, invoke };
}

test('a job acquires an exact standing read permission and keeps working in its current turn', t => {
  const f = fixture(t);
  const [outside, edit, allowed, read] = f.invoke('work', 'standing-read',
    call('request_folder', { path: f.other, reason: 'Read an unrelated source' }),
    call('request_folder', { path: f.project, reason: 'Edit the source in place', mode: 'edit' }),
    call('request_folder', { path: f.project, reason: 'Read related instructions', mode: 'read' }),
    call('read_source', { source: 1, path: 'notes.txt' }));
  assert.equal(outside.isError, true);
  assert.equal(edit.isError, true);
  assert.deepEqual(JSON.parse(allowed.content[0].text), { source: 1, mode: 'read' });
  assert.equal(read.structuredContent.text, 'fixture project notes');
  assert.equal(existsSync(join(f.home, 'request.json')), false, 'no operator approval order');
  const [anotherRole] = f.invoke('work', 'standing-read', call('read_source', { source: 1, path: 'notes.txt' }));
  assert.equal(anotherRole.structuredContent.text, 'fixture project notes');
});

test('the coordinator can disallow discovery and a revoked source never reads through an old decision', t => {
  const f = fixture(t);
  const [denied] = f.invoke('work', 'none', call('request_folder', { path: f.project, reason: 'Read notes' }));
  assert.equal(denied.isError, true);
  assert.equal(existsSync(f.resourceFile), false);
  const [allowed] = f.invoke('', 'standing-read', call('request_folder', { path: f.project, reason: 'Read notes' }));
  assert.equal(allowed.isError, undefined);
  addDestination(f.home, f.project, 'Source', { hubKey: f.hubKey, sourceRead: false });
  const [read] = f.invoke('', 'standing-read', call('read_source', { source: 1, path: 'notes.txt' }));
  assert.equal(read.isError, true);
});

test('changing job decision permission leaves the source permission alone and rotates the hub-scoped grant', t => {
  const f = fixture(t);
  const source = addDestination(f.home, f.workspace, 'Work', { hubKey: f.hubKey, sourceRead: true }).destination;
  assert.equal(resolveJobDecisionGrant(f.home, 'other-hub', f.destination.id), null);
  assert.equal(resolveJobDecisionGrant(f.home, f.hubKey, f.destination.id), f.generation);
  const changed = addDestination(f.home, f.workspace, 'Work', { hubKey: f.hubKey, agentDecisions: false }).destination;
  assert.deepEqual(sourceAccess(changed, f.hubKey), sourceAccess(source, f.hubKey));
  assert.equal(resolveJobDecisionGrant(f.home, f.hubKey, f.destination.id), null);
  addDestination(f.home, f.workspace, 'Work', { hubKey: f.hubKey, agentDecisions: true });
  assert.notEqual(resolveJobDecisionGrant(f.home, f.hubKey, f.destination.id), f.generation);
  const [stale] = f.invoke('work', 'standing-read', call('request_folder', { path: f.project, reason: 'Read notes' }));
  assert.equal(stale.isError, true);
});

test('a coordinator records a decision policy for its team', t => {
  const f = fixture(t);
  const [planned] = f.invoke('plan', 'standing-read', call('plan_team', {
    roles: [{role:'Builder', responsibility:'Build the app'}, {role:'Reviewer', responsibility:'Check the app'}],
    resource_policy: { folders: 'none', ssh: 'standing' },
  }));
  assert.equal(planned.isError, undefined);
  const plan = JSON.parse(readFileSync(f.roster, 'utf8'));
  assert.deepEqual(plan.policy, { folders: 'none', ssh: 'standing' });
  assert.equal(plan.roles.length, 2);
});

test('a necessary folder requests approval once and the same job preserves work across approval and restart', async t => {
  const f = fixture(t);
  const requests = f.invoke('work', 'standing-read',
    call('request_folder', { path: f.other, reason: 'Compare this exact folder' }),
    call('request_folder', { path: f.other, reason: 'Compare this exact folder', operator_approval: true }),
    call('request_folder', { path: f.other, reason: 'Compare this exact folder', operator_approval: true }));
  assert.equal(requests[0].isError, true);
  assert.equal(requests[1].isError, undefined);
  assert.equal(requests[2].isError, true);
  const ask = JSON.parse(readFileSync(join(f.home, 'request.json'), 'utf8'));
  const plan = { job_id:'job_essential_folder_fixture', operation:'solo_start', client:'codex', work_kind:'files',
    run_as:'agent', destination_id:f.destination.id, approval:f.destination.approval, brief:'Compare a fixture.' };
  const run = (orderId, fileAgent, additions = {}) => runSoloJob({ home: f.home, hubKey: f.hubKey, plan: { ...plan, ...additions.plan },
    orderId, fileAgent, program: () => ({}), allowCleanup: () => true, signal: additions.signal });
  const pending = await run('pca_original', async ({ workspace }) => {
    writeFileSync(join(workspace, 'draft.txt'), 'Saved before approval');
    return { folder_request: ask };
  });
  assert.equal(pending.result.folder_request.path, ask.path);
  assert.deepEqual(await run('pca_original', async () => assert.fail('duplicate turn')), pending);
  const destination = addDestination(f.home, f.other, 'Approved review folder', { hubKey: f.hubKey, sourceRead: true }).destination;
  const grant = { destination_id: destination.id, approval: sourceAccess(destination, f.hubKey).approval, mode: 'read' };
  const stop = new AbortController();
  const afterApproval = { plan: { source: grant } };
  const interrupted = await run('pca_approved', async ({ source, workspace }) => {
    assert.equal(source.path, ask.path);
    assert.equal(readFileSync(join(workspace, 'draft.txt'), 'utf8'), 'Saved before approval');
    stop.abort();
    return null;
  }, { ...afterApproval, signal: stop.signal });
  assert.equal(interrupted.state, 'wait');
  const resumed = await run('pca_approved', async ({ source, workspace, resumed }) => {
    assert.equal(resumed, true);
    assert.equal(source.path, ask.path);
    assert.equal(readFileSync(join(workspace, 'draft.txt'), 'utf8'), 'Saved before approval');
    return true;
  }, afterApproval);
  assert.equal(resumed.state, 'done');
});

test('an essential refused SSH alias holds the same job before execution and retries only after approval', async t => {
  const f = fixture(t), alias = 'fixture-ssh';
  const plan = { job_id:'job_essential_ssh_fixture', operation:'solo_start', client:'codex', work_kind:'files',
    run_as:'agent', destination_id:f.destination.id, approval:f.destination.approval, brief:'Verify a fixture.' };
  let approved = false, registrations = 0;
  const run = (orderId, fileAgent, ssh_target) => runSoloJob({ home: f.home, hubKey: f.hubKey,
    plan: { ...plan, ...(ssh_target ? { ssh_target } : {}) }, orderId, fileAgent, program: () => ({}), allowCleanup: () => true,
    registerJobSsh: async target => { assert.equal(target, alias); registrations++; return true; },
    sshPreflight: async (_home, target) => approved ? { grant: { alias: target } } : { problem: 'ssh_approval_required' } });
  const first = await run('pca_ssh_first', async ({ authorizeSsh, workspace }) => {
    writeFileSync(join(workspace, 'draft.txt'), 'Saved before SSH approval');
    const { waiting } = await authorizeSsh(alias, true);
    return { ssh_wait: { alias, problem: waiting } };
  });
  assert.equal(first.result.problem, 'ssh_approval_required');
  assert.equal(registrations, 1);
  assert.equal((await run('pca_ssh_waiting', async () => assert.fail('unapproved SSH'), alias)).result.problem, 'ssh_approval_required');
  approved = true;
  const done = await run('pca_ssh_approved', async ({ remote, workspace, sshStarted }) => {
    assert.equal(remote.alias, alias);
    assert.equal(readFileSync(join(workspace, 'draft.txt'), 'utf8'), 'Saved before SSH approval');
    finishJobSshAttempt(sshStarted, beginJobSshAttempt(sshStarted, 'verify'), { exit: 0 });
    return true;
  }, alias);
  assert.equal(done.state, 'done');
  assert.equal(done.result.ssh.verification, 'passed');
});

test('discovered SSH registers the exact preflighted alias before retaining verified remote work', async t => {
  const f = fixture(t);
  const order = [];
  const plan = { job_id:'job_discovered_ssh_fixture', operation:'solo_start', client:'codex', work_kind:'files',
    run_as:'agent', destination_id:f.destination.id, approval:f.destination.approval, brief:'Produce a fixture report.' };
  const result = await runSoloJob({
    home:f.home, hubKey:f.hubKey, plan, orderId:'pca_fixture', allowCleanup:()=>true,
    program:()=>({file:process.execPath, prefix:[]}),
    sshPreflight:async (_home, alias, hub) => {
      assert.equal(hub, f.hubKey);
      order.push('preflight:'+alias);
      return alias === 'fixture-ssh' ? { grant:{ alias } } : { problem:'ssh_approval_required' };
    },
    registerJobSsh:async alias => { order.push('register:'+alias); return true; },
    fileAgent:async ({ authorizeSsh, workspace, sshStarted }) => {
      assert.equal((await authorizeSsh('unapproved')).problem, 'ssh_approval_required');
      assert.equal((await authorizeSsh('fixture-ssh')).grant.alias, 'fixture-ssh');
      order.push('execute');
      const step = beginJobSshAttempt(sshStarted, 'verify');
      finishJobSshAttempt(sshStarted, step, { exit:0 });
      writeFileSync(join(workspace,'report.txt'), 'Fixture verified remote work.');
      return true;
    },
  });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.deepEqual(order, ['preflight:unapproved','preflight:fixture-ssh','register:fixture-ssh','execute']);
  assert.equal(result.result.ssh.verification, 'passed');
});
