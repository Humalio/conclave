import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { folderIdentity, sha256 } from './connector/paths.mjs';
import { applyJobPatch } from './connector/soloApplyProject.mjs';
import { inspectJobOutputs } from './connector/soloJobOutputs.mjs';
import { addDestination, sourceAccess, removeDestination } from './connector/destinations.mjs';
import { flushOutbox, pendingResults, sendResult } from './connector/outbox.mjs';
import { approvedProjectSource, preflightFolder, projectReader } from './connector/soloJobSource.mjs';
import { allowJobSshTarget, beginJobSshAttempt, describeJobSshTarget, finishJobSshAttempt, preflightJobSsh, readJobSshEvidence, revokeJobSshTarget, runJobSsh } from './connector/jobSsh.mjs';
import { runFileTeam } from './connector/fileJobAgent.mjs';
import { forgetSoloCompletion, runSoloJob } from './connector/soloJob.mjs';
import { formatFilePatch } from './connector/soloJobEdits.mjs';

const tool = fileURLToPath(new URL('./connector/soloJobTool.mjs', import.meta.url));
const scratchCrash = `
  import fs from 'node:fs';
  import { basename } from 'node:path';
  import { syncBuiltinESMExports } from 'node:module';
  const [home, input] = process.argv.slice(1);
  const plan = JSON.parse(input);
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (path, ...args) => {
    mkdir(path, ...args);
    if (basename(path).startsWith(plan.job_id + '.scratch-')) process.exit(73);
  };
  syncBuiltinESMExports();
  const { runSoloJob } = await import(${JSON.stringify(new URL('./connector/soloJob.mjs', import.meta.url).href)});
  await runSoloJob({ home, hubKey: 'fixture', orderId: 'pca_start', plan, allowCleanup: () => true,
    program: () => ({}), run: async () => { throw Error('Should never launch the model'); } });
`;

for (const addFile of [false, true]) {
  test(`cleanup after a crash during scratch setup ${addFile ? 'preserves a nonempty directory' : 'removes the empty allocation'}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'conclave-scratch-recovery-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const home = join(root, 'connector'), placement = join(root, 'jobs'), jobId = 'job_fixture_scratch';
    mkdirSync(placement);
    const { destination } = addDestination(home, placement, 'Fixture workspace');
    const start = { job_id: jobId, operation: 'solo_start', client: 'codex', work_kind: 'answer',
      destination_id: destination.id, approval: destination.approval, brief: 'Fixture answer.' };
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', scratchCrash, home, JSON.stringify(start)], { encoding: 'utf8' });
    assert.equal(child.status, 73, child.stderr);
    const workspace = join(placement, jobId);
    const recordDir = join(home, 'solo-jobs', sha256('fixture').slice(0, 32));
    const receipt = JSON.parse(readFileSync(join(recordDir, jobId + '.json'), 'utf8'));
    assert.equal(receipt.scratchParent, folderIdentity(recordDir));
    assert.equal(receipt.scratchIdentity, undefined);
    const scratch = join(recordDir, receipt.scratchName);
    if (addFile) writeFileSync(join(scratch, 'unexpected'), 'leave intact');
    const clean = () => runSoloJob({ home, hubKey: 'fixture', orderId: 'pca_cleanup',
      plan: { job_id: jobId, operation: 'solo_cleanup', work_kind: 'answer', keep: [], catalog: [] }, allowCleanup: () => true });
    if (addFile) {
      assert.deepEqual(await clean(), { state: 'failed', result: { problem: 'workspace_changed' } });
      assert.equal(readFileSync(join(scratch, 'unexpected'), 'utf8'), 'leave intact');
      assert.equal(existsSync(workspace), true);
    } else {
      assert.deepEqual(await clean(), { state: 'done', result: null });
      assert.deepEqual(await clean(), { state: 'done', result: null });
      assert.equal(existsSync(scratch), false);
      assert.equal(existsSync(workspace), false);
    }
  });
}

test('Windows cleanup retries a scratch file still held by a stopping client', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-scratch-lock-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 }));
  const home = join(root, 'connector'), jobId = 'job_fixture_scratch_lock';
  const recordDir = join(home, 'solo-jobs', sha256('fixture').slice(0, 32));
  const scratch = join(recordDir, jobId + '.scratch');
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(recordDir, jobId + '.json'), JSON.stringify({ phase: 'unallocated', scratchIdentity: folderIdentity(scratch) }));
  const heldFile = join(scratch, 'held'), release = join(root, 'release');
  writeFileSync(heldFile, 'fixture');
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$file = [IO.File]::Open($env:CONCLAVE_FIXTURE_HELD, 'Open', 'Read', 'None')",
    '[Console]::WriteLine("locked")',
    'for ($i = 0; $i -lt 100 -and !(Test-Path -LiteralPath $env:CONCLAVE_FIXTURE_RELEASE); $i++) { Start-Sleep -Milliseconds 50 }',
    'Start-Sleep -Milliseconds 350',
    '$file.Dispose()',
  ].join('; ')], { env: { ...process.env, CONCLAVE_FIXTURE_HELD: heldFile, CONCLAVE_FIXTURE_RELEASE: release }, windowsHide: true });
  const closed = once(holder, 'close');
  try {
    const [ready] = await Promise.race([once(holder.stdout, 'data'), closed]);
    assert.match(String(ready), /locked/);
    assert.throws(() => rmSync(heldFile), error => ['EBUSY', 'EPERM'].includes(error.code));
    assert.deepEqual(await runSoloJob({ home, hubKey: 'fixture', orderId: 'pca_cleanup',
      plan: { job_id: jobId, operation: 'solo_cleanup' }, allowCleanup: () => true }), { state: 'wait', result: null });
    assert.equal(existsSync(heldFile), true);
    writeFileSync(release, 'ready');
    assert.deepEqual(await runSoloJob({ home, hubKey: 'fixture', orderId: 'pca_cleanup',
      plan: { job_id: jobId, operation: 'solo_cleanup' }, allowCleanup: () => true }), { state: 'done', result: null });
    assert.equal(existsSync(scratch), false);
  } finally {
    if (!existsSync(release)) holder.kill();
    await closed;
  }
});

function call(workspace, identity, names) {
  const request = names.map(({ name, text }, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write_output', arguments: { name, text } },
  }));
  const stdout = execFileSync(process.execPath, [tool, workspace, identity], {
    input: request.join('\n') + '\n', encoding: 'utf8',
  });
  return stdout.trim().split('\n').map(line => JSON.parse(line).result);
}

test('a second folder approval resumes once with two separately scoped sources before SSH and cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-two-folders-'));
  const home = join(root, 'connector'), placement = join(root, 'jobs');
  const firstFolder = join(root, 'first'), secondFolder = join(root, 'second');
  for (const [path, name] of [[placement, 'jobs'], [firstFolder, 'first'], [secondFolder, 'second']]) {
    mkdirSync(path);
    if (path !== placement) writeFileSync(join(path, 'same.txt'), name);
  }
  const destination = addDestination(home, placement, 'Job workspace').destination;
  const grant = (path, name, mode) => {
    const source = addDestination(home, path, name, { hubKey: 'fixture', sourceRead: true, sourceWrite: true }).destination;
    return { destination_id: source.id, approval: sourceAccess(source, 'fixture').approval, mode };
  };
  const firstGrant = grant(firstFolder, 'First', 'edit'), secondGrant = grant(secondFolder, 'Second', 'read');
  const plan = { operation: 'solo_start', job_id: 'job_two_folder_fixture', client: 'codex', work_kind: 'files',
    destination_id: destination.id, approval: destination.approval, additional_source: true,
    ssh_target: { alias: 'fixture' }, brief: 'Compare two approved inputs and verify the result.' };
  let launches = 0;
  const run = (orderId, updated = plan) => runSoloJob({ home, hubKey: 'fixture', orderId, plan: updated,
    program: () => ({}), allowCleanup: () => true, sshPreflight: async () => ({ grant: { alias: 'fixture' } }),
    fileAgent: async ({ workspace, identity, source, additionalSource, secondSource, sshStarted }) => {
      launches++;
      if (!source) return { folder_request: { path: firstFolder, mode: 'edit', reason: 'First input.' } };
      assert.equal(source.path, firstFolder);
      assert.equal(source.mode, 'edit');
      const request = join(root, secondSource ? 'request-after.json' : 'request-before.json');
      const edits = join(root, 'edits');
      mkdirSync(edits, { recursive: true });
      const toolCall = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
      if (!secondSource) {
        assert.equal(additionalSource, true);
        const remoteStarted = join(root, 'remote-started');
        beginJobSshAttempt(remoteStarted, 'work');
        const [blocked] = invokeJobTool(workspace, identity, request, source, edits, null, true, [
          toolCall('request_folder', { path: secondFolder, reason: 'Too late.' }),
        ], remoteStarted);
        assert.match(blocked.content[0].text, /Remote work already started/);
        assert.equal(existsSync(request), false);
        const [ask, edit] = invokeJobTool(workspace, identity, request, source, edits, null, true, [
          toolCall('request_folder', { path: secondFolder, reason: 'Compare inputs.', mode: 'read' }),
          toolCall('stage_edit', { path: 'same.txt', text: 'Discarded edit.' }),
        ]);
        assert.equal(ask.isError, undefined);
        assert.match(edit.content[0].text, /waiting for folder approval/);
        return { folder_request: JSON.parse(readFileSync(request, 'utf8')) };
      }
      assert.equal(secondSource.path, secondFolder);
      assert.equal(secondSource.mode, 'read');
      assert.equal(additionalSource, false);
      const [list, first, second, unknown, third] = invokeJobTool(workspace, identity, request, source, edits, secondSource, false, [
        { method: 'tools/list' }, toolCall('read_source', { path: 'same.txt' }),
        toolCall('read_source', { source: 2, path: 'same.txt' }), toolCall('read_source', { source: 3, path: 'same.txt' }),
        toolCall('request_folder', { path: join(root, 'third'), reason: 'Third input.' }),
      ]);
      assert.equal(list.tools.some(entry => entry.name === 'request_folder'), false);
      assert.equal(first.structuredContent.text, 'first');
      assert.equal(second.structuredContent.text, 'second');
      assert.equal(unknown.isError, true);
      assert.equal(third.isError, true);
      assert.equal(existsSync(sshStarted), false);
      finishJobSshAttempt(sshStarted, beginJobSshAttempt(sshStarted, 'verify'), { exit: 0 });
      writeFileSync(join(workspace, 'comparison.txt'), 'Both sources checked.');
      return true;
    },
  });
  const first = await run('pca_first');
  const pendingSecond = await run('pca_approved_first', { ...plan, source: firstGrant });
  assert.equal(pendingSecond.result.next_source, true);
  const approvedSecond = { ...plan, source: secondGrant, sources: [{ folder: first.result.folder_request, grant: firstGrant }] };
  assert.deepEqual(await run('pca_approved_first', approvedSecond), pendingSecond);
  const substitutedFirst = { ...approvedSecond, sources: [{ folder: pendingSecond.result.folder_request, grant: secondGrant }] };
  assert.deepEqual(await run('pca_false_first', substitutedFirst), { state: 'failed', result: { problem: 'source_unavailable' } });
  const refused = await run('pca_second_wrong', { ...approvedSecond, source: { ...secondGrant, mode: 'edit' } });
  assert.equal(refused.result.unavailable, true);
  assert.equal(refused.result.next_source, undefined);
  assert.equal(launches, 2);
  const simultaneous = await Promise.all([run('pca_approved_second', approvedSecond), run('pca_duplicate_second', approvedSecond)]);
  assert.equal(simultaneous.filter(result => result.state === 'failed' && result.result.problem === 'interrupted').length, 1);
  const completed = simultaneous.find(result => result.state === 'done');
  assert.ok(completed, JSON.stringify(simultaneous));
  assert.equal(completed.state, 'done', JSON.stringify(completed));
  assert.equal(completed.result.ssh.verification, 'passed');
  assert.equal(launches, 3);
  assert.deepEqual(await run('pca_approved_second', approvedSecond), completed);
  assert.equal((await run('pca_duplicate_second', approvedSecond)).result.problem, 'interrupted');
  assert.equal((await run('pca_cleanup', { ...plan, operation: 'solo_cleanup', catalog: completed.result.outputs, keep: [] })).state, 'done');
  assert.equal(existsSync(join(placement, plan.job_id)), false);
  assert.equal(readFileSync(join(firstFolder, 'same.txt'), 'utf8'), 'first');
  assert.equal(readFileSync(join(secondFolder, 'same.txt'), 'utf8'), 'second');
});

function invokeJobTool(workspace, identity, request, source, edits, secondSource, additionalSource, calls, sshStarted = '') {
  const stdout = execFileSync(process.execPath, [tool, workspace, identity, request, JSON.stringify(source), edits,
    '', '', '', '', sshStarted, secondSource ? JSON.stringify(secondSource) : '', additionalSource ? 'yes' : ''], {
    input: calls.map((call, id) => JSON.stringify({ jsonrpc: '2.0', id, ...call })).join('\n') + '\n', encoding: 'utf8',
  });
  return stdout.trim().split('\n').map(line => JSON.parse(line).result);
}

test('folder preflight recognizes only a complete, explicitly named project already approved locally', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-preflight-'));
  const home = join(root, 'connector');
  const project = join(root, 'project');
  const spaces = join(root, 'project backup');
  mkdirSync(project);
  mkdirSync(spaces);
  const a = addDestination(home, project, 'Project', { hubKey: 'fixture', sourceRead: true }).destination;
  const b = addDestination(home, spaces, 'Backup', { hubKey: 'fixture', sourceRead: true }).destination;
  const unknown = join(root, 'unknown');
  assert.equal(preflightFolder(home, `Inspect ${project}`, 'fixture')?.detected_destination, a.id);
  assert.equal(preflightFolder(home, `Inspect "${spaces}" and summarize it.`, 'fixture')?.detected_destination, b.id);
  assert.equal(preflightFolder(home, `Inspect “${spaces}” and summarize it.`, 'fixture')?.detected_destination, b.id);
  assert.equal(preflightFolder(home, `Inspect ${spaces}. Summarize it.`, 'fixture')?.detected_destination, b.id);
  assert.equal(preflightFolder(home, `The path is ${spaces}`, 'fixture')?.detected_destination, b.id);
  assert.equal(preflightFolder(home, `Inspect \`${project}\` then check \`${project}\`.`, 'fixture')?.detected_destination, a.id);
  for (const text of [
    `Inspect ${spaces} extra.`, `Inspect ${project}-copy`, `Inspect "${join(project, 'subfolder')}"`,
    `Inspect "${unknown}"`, `Inspect "${project}" and "${unknown}"`, `Inspect "${project}" and "${spaces}"`,
    `Inspect ${spaces}.\nThen use ${project}`, 'Inspect a relative folder.',
  ]) assert.equal(preflightFolder(home, text, 'fixture'), null, text);
  removeDestination(home, b.id);
  assert.equal(preflightFolder(home, `Inspect "${spaces}"`, 'fixture'), null);
  renameSync(project, project + '-old');
  mkdirSync(project);
  assert.equal(preflightFolder(home, `Inspect "${project}"`, 'fixture'), null);
});

test('a legacy hub still receives the old terminal result from a typed text turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-text-job-')), home = join(root, 'connector');
  const dest = addDestination(home, root, 'Workspace').destination;
  const result = await runSoloJob({ home, hubKey: 'fixture', orderId: 'pca_legacy',
    program: () => ({}), allowCleanup: () => true, run: async () => ({ kind: 'needs_tools' }),
    plan: { operation: 'solo_start', job_id: 'job_legacy_abcdef', client: 'codex', work_kind: 'answer',
      destination_id: dest.id, approval: dest.approval, brief: 'Read an approved folder.' } });
  assert.deepEqual(result, { state: 'failed', result: { problem: 'no_answer' } });
});

test('an exact path match on a read request cannot turn local write permission into an edit grant', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-read-mode-')), home = join(root, 'connector');
  const folder = addDestination(home, root, 'Read example', { hubKey: 'fixture', sourceRead: true, sourceWrite: true }).destination;
  const grant = { destination_id: folder.id, approval: sourceAccess(folder, 'fixture').approval, mode: 'edit' };
  const request = { path: root, reason: 'Inspect the existing project', mode: 'read', detected_destination: folder.id };
  assert.equal(approvedProjectSource(home, grant, request, 'fixture')?.mode, 'read');
});

test('a text job can continue on a new order only in its original empty workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'continue-text-job-')), home = join(root, 'connector');
  const dest = addDestination(home, root, 'Workspace').destination;
  const brief = '  Read the requested project.\n';
  const plan = { operation: 'solo_start', job_id: 'job_continue_file', client: 'codex', work_kind: 'answer', text_actions: true,
    destination_id: dest.id, approval: dest.approval, brief };
  let launches = 0;
  const run = (orderId, updated = plan) => runSoloJob({ home, hubKey: 'fixture', orderId, plan: updated,
    program: () => ({}), allowCleanup: () => true,
    run: async () => { launches++; return { kind: 'needs_tools' }; },
    fileAgent: async ({ text, workspace }) => { launches++; assert.equal(text, brief); writeFileSync(join(workspace, 'out.txt'), 'done'); return true; },
  });
  assert.deepEqual((await run('pca_initial')).result, { problem: 'needs_tools' });
  assert.deepEqual((await run('pca_initial')).result, { problem: 'needs_tools' });
  const files = { ...plan, work_kind: 'files', continued_text: true };
  const completed = await run('pca_next', files);
  assert.equal(completed.state, 'done');
  assert.deepEqual(await run('pca_next', files), completed);
  assert.equal(launches, 2);

  const second = { ...plan, job_id: 'job_continue_second' };
  await run('pca_second', second);
  writeFileSync(join(root, second.job_id, 'unexpected.txt'), 'keep');
  assert.equal((await run('pca_second_replay', { ...files, job_id: second.job_id })).result.problem, 'workspace_not_empty');
  assert.equal(launches, 3);
  assert.equal(readFileSync(join(root, second.job_id, 'unexpected.txt'), 'utf8'), 'keep');
});

test('a clarification question survives replay of the same order and is cleared by cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'clarify-text-job-')), home = join(root, 'connector');
  const dest = addDestination(home, root, 'Workspace').destination;
  const brief = '  Check the fixture.\n';
  const plan = { operation: 'solo_start', job_id: 'job_clarify_fixture', client: 'codex', work_kind: 'answer', text_actions: true,
    destination_id: dest.id, approval: dest.approval, brief };
  const question = 'Which fixture should I check?';
  let launches = 0;
  const run = (orderId, updated = plan) => runSoloJob({ home, hubKey: 'fixture', orderId, plan: updated,
    program: () => ({}), allowCleanup: () => true,
    run: async () => { launches++; return { kind: 'needs_clarification', question }; },
  });
  const recorded = join(home, 'solo-jobs', sha256('fixture').slice(0, 32), plan.job_id + '.json');
  const first = await run('pca_initial');
  assert.deepEqual(first, { state: 'failed', result: { problem: 'needs_clarification', question } });
  const receipt = readFileSync(recorded, 'utf8');
  assert.ok(!receipt.includes('Check the fixture.'));
  // The connector may stop before the worker saves or sends the first result.
  assert.deepEqual(await run('pca_initial'), first);
  assert.equal(launches, 1);
  assert.deepEqual(await run('pca_cleanup', { operation: 'solo_cleanup', job_id: plan.job_id }), { state: 'done', result: null });
  assert.deepEqual(JSON.parse(readFileSync(recorded, 'utf8')), { phase: 'clean' });
});

test('a completed file result replays the review, team and verified SSH evidence without another launch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-completion-'));
  const home = join(root, 'connector'), placement = join(root, 'jobs');
  mkdirSync(placement);
  const destination = addDestination(home, placement, 'Job workspace').destination;
  const plan = { operation: 'solo_start', job_id: 'job_file_receipt_fixture', client: 'codex', work_kind: 'files',
    destination_id: destination.id, approval: destination.approval, brief: 'Private fixture operator brief.', run_as: 'team', ssh_target: 'fixture' };
  const team = [{ role: 'Producer', completed: true }, { role: 'Checker', completed: true }];
  const review = { preview: 'A bounded patch preview.', truncated: false, changed_files: 1, checks: [] };
  let preflights = 0, launches = 0;
  const run = (orderId, updated = plan, signal) => runSoloJob({ home, hubKey: 'fixture', orderId, plan: updated,
    program: () => ({}), allowCleanup: () => true, signal,
    sshPreflight: async () => { preflights++; return { grant: { alias: 'fixture' } }; },
    fileTeam: async ({ workspace, sshStarted }) => {
      launches++;
      finishJobSshAttempt(sshStarted, beginJobSshAttempt(sshStarted, 'verify'), { exit: 0 });
      writeFileSync(join(workspace, 'report.txt'), 'Fixture artifact contents.');
      return { completed: true, team, review };
    },
  });
  const record = join(home, 'solo-jobs', sha256('fixture').slice(0, 32), plan.job_id + '.json');
  const original = await run('pca_initial');
  assert.deepEqual(original, { state: 'done', result: { answer: 'Created 1 file.',
    outputs: [{ name: 'report.txt', bytes: 26 }], team, review, ssh: { attempted: 1, failed: 0, unknown: 0, verification: 'passed' } } });
  const journal = readFileSync(record, 'utf8');
  assert.ok(!journal.includes(plan.brief) && !journal.includes('Fixture artifact contents.'));
  // No worker outbox write occurred. Replay even if the worker has begun shutting down.
  assert.deepEqual(await run('pca_initial', plan, AbortSignal.abort()), original);
  assert.equal((await run('pca_other')).result.problem, 'interrupted');
  assert.equal(preflights, 1);
  assert.equal(launches, 1);
  const artifact = join(placement, plan.job_id, 'report.txt');
  writeFileSync(artifact, 'Substituted file');
  assert.deepEqual(await run('pca_initial'), { state: 'failed', result: {
    problem: 'outputs_changed', outputs: original.result.outputs, ssh: original.result.ssh,
  } });
  assert.equal(readFileSync(artifact, 'utf8'), 'Substituted file');
  writeFileSync(artifact, 'Fixture artifact contents.');
  assert.deepEqual(await run('pca_cleanup', { ...plan, operation: 'solo_cleanup', catalog: original.result.outputs, keep: [] }),
    { state: 'done', result: null });
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { phase: 'clean' });
  assert.equal(existsSync(artifact), false);
});

test('the connector discards the journaled Text answer after the delayed outbox result settles', async () => {
  const root = mkdtempSync(join(tmpdir(), 'text-job-delivery-')), home = join(root, 'connector');
  const destination = addDestination(home, root, 'Workspace').destination;
  const jobId = 'job_text_outbox_fixture', orderId = 'pca_text_result', hubKey = 'fixture';
  const plan = { operation: 'solo_start', job_id: jobId, client: 'codex', work_kind: 'answer',
    destination_id: destination.id, approval: destination.approval, brief: 'Private fixture operator brief.' };
  const answer = 'Private fixture model answer.';
  const run = (order, updated = plan) => runSoloJob({ home, hubKey, orderId: order, plan: updated,
    program: () => ({}), allowCleanup: () => true, run: async () => answer });
  const result = await run(orderId);
  const record = join(home, 'solo-jobs', sha256(hubKey).slice(0, 32), jobId + '.json');
  let status = 503;
  const ctx = { home, hubKey,
    request: async (_hub, _method, url, { body }) => {
      assert.equal(url, `/connector/v1/orders/${orderId}/result`);
      assert.deepEqual(body, result);
      return { status, json: status === 404 ? { error: 'not_found' } : null };
    },
    onSoloSettled: (job, order) => forgetSoloCompletion(home, hubKey, job, order),
  };
  assert.equal(await sendResult(ctx, orderId, result.state, result.result, jobId), false);
  assert.equal(pendingResults(home, hubKey).length, 1);
  assert.ok(readFileSync(record, 'utf8').includes(answer));
  forgetSoloCompletion(home, hubKey, jobId, 'pca_different_order');
  assert.deepEqual(await run(orderId), result);
  status = 404; // The hub applied the result, but the worker lost the acknowledgment.
  assert.equal(await flushOutbox(ctx), 1);
  assert.deepEqual(pendingResults(home, hubKey), []);
  assert.equal(readFileSync(record, 'utf8').includes(answer), false);
  assert.deepEqual(await run('pca_cleanup', { operation: 'solo_cleanup', job_id: jobId }), { state: 'done', result: null });
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), { phase: 'clean' });
});

test('SSH approval pins the effective alias and does not inherit after revoke and reapproval', async () => {
  const home = mkdtempSync(join(tmpdir(), 'job-ssh-'));
  const commands = [];
  let port = 22, refused = '';
  const ssh = async (args, timeout) => {
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('ForwardAgent=no'));
    if (args[0] === '-G') return { stdout: `user fixture\nhostname fixture.invalid\nport ${port}\n` };
    assert.deepEqual(args.slice(-3, -1), ['--', 'fixture']);
    commands.push({ command: args.at(-1), timeout });
    if (refused) throw Object.assign(new Error('SSH fixture'), { stderr: refused, code: 255 });
    return { stdout: 'fixture output', stderr: '' };
  };
  assert.deepEqual(await preflightJobSsh(home, 'fixture', 'hub-fixture', ssh), { problem: 'ssh_approval_required' });
  assert.equal(await describeJobSshTarget('-oFake', ssh), null);
  const target = await describeJobSshTarget('fixture', ssh);
  assert.equal(await allowJobSshTarget(home, 'fixture', 'old', 'hub-fixture', ssh), false);
  assert.equal(await allowJobSshTarget(home, 'fixture', target.digest, 'hub-fixture', ssh), true);
  assert.deepEqual(await preflightJobSsh(home, 'fixture', 'different-hub', ssh), { problem: 'ssh_approval_required' });
  refused = 'Host key verification failed.';
  assert.deepEqual(await preflightJobSsh(home, 'fixture', 'hub-fixture', ssh), { problem: 'ssh_host_untrusted' });
  refused = 'Permission denied (publickey).';
  assert.deepEqual(await preflightJobSsh(home, 'fixture', 'hub-fixture', ssh), { problem: 'ssh_login_failed' });
  refused = '';
  const { grant } = await preflightJobSsh(home, 'fixture', 'hub-fixture', ssh);
  assert.deepEqual(await runJobSsh(grant, 'printf "ok"', ssh), { exit: 0, stdout: 'fixture output', stderr: '' });
  assert.deepEqual(commands.at(-1), { command: 'printf "ok"', timeout: undefined });
  assert.match((await runJobSsh(grant, ' -V', ssh)).error, /Provide a remote command/);
  assert.equal(commands.at(-1).command, 'printf "ok"');
  port = 2222;
  assert.deepEqual(await preflightJobSsh(home, 'fixture', 'hub-fixture', ssh), { problem: 'ssh_approval_required' });
  port = 22;
  assert.equal(revokeJobSshTarget(home, 'fixture', 'hub-fixture'), true);
  assert.equal(await allowJobSshTarget(home, 'fixture', target.digest, 'hub-fixture', ssh), true);
  assert.match((await runJobSsh(grant, 'true', ssh)).error, /approval changed/);
});

test('the actual job MCP tool sends the remote command through the pinned alias', { skip: process.platform === 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'job-ssh-mcp-'));
  const workspace = join(home, 'work'), bin = join(home, 'bin'), receipt = join(home, 'receipt.json');
  mkdirSync(workspace);
  mkdirSync(bin);
  const stdout = 'user fixture\nhostname fixture.invalid\nport 22\n';
  const inspect = async () => ({ stdout });
  const reviewed = await describeJobSshTarget('fixture', inspect);
  assert.equal(await allowJobSshTarget(home, 'fixture', reviewed.digest, 'hub-fixture', inspect), true);
  const { grant } = await preflightJobSsh(home, 'fixture', 'hub-fixture', inspect);
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nif [ "$1" = "-G" ]; then printf "user fixture\\nhostname fixture.invalid\\nport 22\\n"; exit 0; fi\n'
    + 'previous=""; last=""; for argument do previous="$last"; last="$argument"; done\n'
    + '[ "$previous" = fixture ] || exit 255\n[ "$last" = "verify-failed" ] && exit 3\nprintf "%s" "$last"\n', { mode: 0o700 });
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const request = join(home, 'request.json'), started = join(home, 'ssh-started');
  const run = (withGrant, kind = '') => execFileSync(process.execPath, [
    tool, workspace, folderIdentity(workspace), request, '', '', kind, '', withGrant ? JSON.stringify(grant) : '', receipt, started,
  ], { encoding: 'utf8', env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
    input: rpc(1, 'tools/list') + '\n' + rpc(2, 'tools/call', { name: 'run_ssh', arguments: { command: 'printf test' } })
      + (withGrant && !kind ? '\n' + rpc(3, 'tools/call', { name: 'request_folder', arguments: { path: workspace, reason: 'Read an existing project.' } })
        + '\n' + rpc(4, 'tools/call', { name: 'run_ssh', arguments: { command: 'verify-failed', purpose: 'verify' } }) : '') + '\n',
  }).trim().split('\n').map(line => JSON.parse(line).result);
  assert.ok(run(false)[1].isError);
  assert.ok(run(true, 'plan')[1].isError);
  const [list, output, folder, verification] = run(true);
  assert.match(folder.content[0].text, /Remote work already started/);
  assert.equal(existsSync(request), false);
  assert.ok(list.tools.some(entry => entry.name === 'run_ssh'));
  assert.equal(JSON.parse(output.content[0].text).stdout, 'printf test');
  assert.equal(JSON.parse(verification.content[0].text).exit, 3);
  assert.deepEqual(readJobSshEvidence(started), { attempted: 2, failed: 1, unknown: 0, verification: 'failed' });
  assert.doesNotMatch(readFileSync(started, 'utf8'), /printf test|verify-failed|fixture/);
  revokeJobSshTarget(home, 'fixture', 'hub-fixture');
  assert.ok(run(true)[1].isError);
  assert.equal(readJobSshEvidence(started).attempted, 2);
});

test('job completion requires an explicit SSH verification after the last remote work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'job-ssh-outcome-'));
  const home = join(root, 'connector'), workspace = join(root, 'work');
  mkdirSync(workspace);
  const placement = addDestination(home, workspace, 'Fixture workspace').destination;
  const base = { operation: 'solo_start', client: 'codex', work_kind: 'files', brief: 'Run and verify the fixture', destination_id: placement.id,
    approval: placement.approval, ssh_target: 'fixture' };
  const run = (suffix, steps, signal, afterCommand) => runSoloJob({ home, hubKey: 'fixture', plan: { ...base, job_id: `job_sshoutcome00${suffix}` },
    orderId: `pca_outcome_${suffix}`, signal, program: () => ({}), allowCleanup: () => true, sshPreflight: async () => ({ grant: { alias: 'fixture' } }),
    fileAgent: async ({ workspace: work, sshStarted }) => {
      for (const [purpose, result] of steps) {
        const attempt = beginJobSshAttempt(sshStarted, purpose);
        if (result !== null) finishJobSshAttempt(sshStarted, attempt, result);
      }
      afterCommand?.();
      writeFileSync(join(work, 'report.txt'), 'Fixture report');
      return true;
    },
  });
  const work = ['work', { exit: 0 }], verified = ['verify', { exit: 0 }], refused = ['verify', { exit: 3 }];
  const first = await run('01', [work, refused]);
  assert.equal(first.state, 'failed');
  assert.equal(first.result.problem, 'ssh_verification_failed');
  assert.deepEqual(first.result.outputs.map(file => file.name), ['report.txt']);
  assert.deepEqual(first.result.ssh, { attempted: 2, failed: 1, unknown: 0, verification: 'failed' });
  const recovered = await run('02', [work, refused, verified]);
  assert.equal(recovered.state, 'done');
  assert.deepEqual(recovered.result.ssh, { attempted: 3, failed: 1, unknown: 0, verification: 'passed' });
  assert.equal((await run('03', [verified, work])).result.problem, 'ssh_verification_required');
  const pending = await run('04', [work, ['verify', null]]);
  assert.equal(pending.result.problem, 'ssh_outcome_unknown');
  assert.deepEqual(pending.result.ssh, { attempted: 2, failed: 0, unknown: 1, verification: 'unknown' });
  const replay = await run('04', [verified]);
  assert.deepEqual(replay, pending);
  const stop = new AbortController();
  const disconnected = await run('05', [['work', null]], stop.signal, () => stop.abort());
  assert.equal(disconnected.result.problem, 'ssh_outcome_unknown');
  assert.equal(disconnected.result.ssh.attempted, 1);
  assert.deepEqual(await run('05', [verified], undefined, () => assert.fail('would replay remote work')), disconnected);
});

test('a command with unknown SSH outcome requires verification before further work', () => {
  const home = mkdtempSync(join(tmpdir(), 'job-ssh-uncertain-'));
  const receipt = join(home, 'ssh-started');
  const unknown = beginJobSshAttempt(receipt, 'work');
  finishJobSshAttempt(receipt, unknown, { error: 'Connection closed' });
  assert.throws(() => beginJobSshAttempt(receipt, 'work'), { reason: 'ssh_outcome_unknown' });
  const refused = beginJobSshAttempt(receipt, 'verify');
  finishJobSshAttempt(receipt, refused, { exit: 1 });
  assert.throws(() => beginJobSshAttempt(receipt, 'work'), { reason: 'ssh_outcome_unknown' });
  const check = beginJobSshAttempt(receipt, 'verify');
  finishJobSshAttempt(receipt, check, { exit: 0 });
  const work = beginJobSshAttempt(receipt, 'work');
  finishJobSshAttempt(receipt, work, { exit: 0 });
  assert.deepEqual(readJobSshEvidence(receipt), { attempted: 4, failed: 1, unknown: 1, verification: 'not_run' });
});

test('only the first working member of a temporary team receives its SSH grant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'job-ssh-team-'));
  const workspace = join(home, 'work');
  mkdirSync(workspace);
  const remote = { alias: 'fixture' }, seen = [];
  const result = await runFileTeam({ home, workspace, identity: folderIdentity(workspace), remote }, async options => {
    seen.push([options.teamRole.kind, options.remote]);
    return options.teamRole.kind === 'plan' ? { roles: [{ role: 'Setup' }, { role: 'Check the report' }] } : true;
  });
  assert.equal(result.completed, true);
  assert.deepEqual(seen, [['plan', undefined], ['work', remote], ['work', undefined]]);
});

test('the file job tool creates only new plain files in the exact workspace', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-tool-'));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'existing.txt'), 'Keep');
  const before = folderIdentity(workspace);
  const responses = call(workspace, before, [
    { name: '../outside.txt', text: 'Wrong' },
    { name: 'existing.txt', text: 'Wrong' },
    { name: 'EXISTING.txt', text: 'Wrong' },
    { name: 'CON.txt', text: 'Wrong' },
    { name: 'result.txt', text: 'Correct\n' },
  ]);
  assert.deepEqual(responses.map(r => r.isError === true), [true, true, true, true, false]);
  assert.equal(existsSync(join(root, 'outside.txt')), false);
  assert.equal(readFileSync(join(workspace, 'existing.txt'), 'utf8'), 'Keep');
  assert.equal(readFileSync(join(workspace, 'result.txt'), 'utf8'), 'Correct\n');
  renameSync(workspace, workspace + '-old');
  mkdirSync(workspace);
  assert.equal(call(workspace, before, [{ name: 'new.txt', text: 'Wrong' }])[0].isError, true);
  assert.equal(existsSync(join(workspace, 'new.txt')), false);
});

test('folder tools require an exact local read approval and stop after revocation', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-source-'));
  const home = join(root, 'connector'), source = join(root, 'source'), other = join(root, 'other');
  mkdirSync(source);
  mkdirSync(other);
  writeFileSync(join(source, 'visible.txt'), 'Visible project text');
  writeFileSync(join(source, '.env'), 'Excluded text');
  writeFileSync(join(other, 'outside.txt'), 'Unapproved text');
  const approval = addDestination(home, source, 'Project').destination;
  const grant = { destination_id: approval.id, approval: approval.approval };
  assert.equal(approvedProjectSource(home, grant, { path: source }, 'fixture'), null);
  const updated = addDestination(home, source, 'Project', { hubKey: 'fixture', sourceRead: true }).destination;
  grant.approval = sourceAccess(updated, 'fixture').approval;
  assert.equal(updated.approval, approval.approval, 'adding read approval does not interrupt an existing output job');
  assert.equal(approvedProjectSource(home, grant, { path: other }, 'fixture'), null);
  const read = projectReader(approvedProjectSource(home, grant, { path: source }, 'fixture'));
  assert.deepEqual(JSON.parse(read.list('')).entries, ['visible.txt']);
  assert.match(read.read('visible.txt'), /Visible project text/);
  assert.throws(() => read.read('.env'));
  assert.throws(() => read.read('../other/outside.txt'));
  removeDestination(home, grant.destination_id);
  assert.throws(() => read.read('visible.txt'));
});

test('revoking or downgrading source access leaves placement intact and invalidates only that hub’s grant', () => {
  const home = mkdtempSync(join(tmpdir(), 'file-job-grants-'));
  const folder = join(home, 'project');
  mkdirSync(folder);
  writeFileSync(join(folder, 'readme.txt'), 'fixture');
  const first = addDestination(home, folder, 'Project', { hubKey: 'one', sourceWrite: true }).destination;
  const second = addDestination(home, folder, 'Project', { hubKey: 'two', sourceRead: true }).destination;
  const checked = { destination_id: first.id, approval: sourceAccess(first, 'one').approval };
  const writer = approvedProjectSource(home, checked, { path: folder }, 'one');
  assert.equal(writer.canApply, true);
  assert.equal(approvedProjectSource(home, checked, { path: folder }, 'two'), null);
  const downgraded = addDestination(home, folder, undefined, { hubKey: 'one', sourceRead: true }).destination;
  assert.equal(downgraded.approval, first.approval);
  assert.equal(sourceAccess(downgraded, 'two').approval, sourceAccess(second, 'two').approval);
  assert.equal(sourceAccess(downgraded, 'one').write, false);
  assert.throws(() => projectReader(writer).read('readme.txt'), /authorization changed/);
  const revoked = addDestination(home, folder, undefined, { hubKey: 'one' }).destination;
  assert.equal(sourceAccess(revoked, 'one'), null);
  assert.equal(sourceAccess(revoked, 'two').write, false);
});

test('a late folder request resumes only the role that needed access', async () => {
  const home = mkdtempSync(join(tmpdir(), 'file-job-resume-team-'));
  const workspace = join(home, 'work');
  const folder = join(home, 'project');
  mkdirSync(workspace);
  mkdirSync(folder);
  const roles = [{ role: 'Outline', responsibility: 'Outline' }, { role: 'Edit', responsibility: 'Edit' }];
  const options = { home, workspace, identity: folderIdentity(workspace) };
  const seen = [];
  const first = await runFileTeam(options, async run => {
    seen.push(run.teamRole.role ?? 'plan');
    if (run.teamRole.kind === 'plan') return { roles };
    if (run.teamRole.role === 'Outline') {
      writeFileSync(join(workspace, 'outline.txt'), 'First deliverable.');
      return true;
    }
    return { folder_request: { path: folder, reason: 'Read project.' } };
  });
  assert.equal(first.progress.completedRoles, 1);
  const resumed = await runFileTeam({ ...options, progress: first.progress }, async run => {
    seen.push(run.teamRole.role);
    assert.ok(existsSync(join(run.workspace, 'outline.txt')));
    return true;
  });
  assert.deepEqual(seen, ['plan', 'Outline', 'Edit', 'Edit']);
  assert.ok(resumed.team.every(role => role.completed));
});

test('a job team starts fresh turns for brief-specific roles in one disposable workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-team-'));
  const workspace = join(root, 'work');
  mkdirSync(workspace);
  const observed = [];
  const result = await runFileTeam({ home: root, workspace, identity: folderIdentity(workspace), text: 'Write a handout' }, async opts => {
    observed.push([opts.teamRole.kind, opts.teamRole.role, opts.text, opts.workspace]);
    if (opts.teamRole.kind === 'plan') return { roles: [
      { role: 'Outline', responsibility: 'Create a short outline' },
      { role: 'Writer', responsibility: 'Write the finished handout' },
    ] };
    if (opts.teamRole.role === 'Outline') writeFileSync(join(workspace, 'outline.txt'), 'Introduction\n');
    else assert.equal(readFileSync(join(workspace, 'outline.txt'), 'utf8'), 'Introduction\n');
    return true;
  });
  assert.deepEqual(observed, [['plan', undefined, 'Write a handout', workspace],
    ['work', 'Outline', 'Write a handout', workspace], ['work', 'Writer', 'Write a handout', workspace]]);
  assert.deepEqual(result, { completed: true, team: [{ role: 'Outline', completed: true }, { role: 'Writer', completed: true }] });
});

test('a project patch preserves surrounding dirty text and represents a missing final newline', () => {
  const before = '// Local note\nexport const n = 2;';
  const after = '// Local note\nexport const n = 3;\n';
  const patch = formatFilePatch('src/local file.mjs', before, after);
  assert.match(patch, /--- "a\/src\/local file\.mjs"/);
  assert.match(patch, /\n \/\/ Local note\n-export const n = 2;\n\\ No newline at end of file\n\+export const n = 3;\n$/);
});

test('applying an approved patch is refused on stale source and is idempotent after success', () => {
  const root = mkdtempSync(join(tmpdir(), 'file-job-apply-'));
  const source = join(root, 'source'), workspace = join(root, 'work');
  mkdirSync(source);
  mkdirSync(workspace);
  const local = addDestination(root, source, 'Project', { hubKey: 'fixture', sourceWrite: true }).destination;
  const target = { destination_id: local.id, approval: sourceAccess(local, 'fixture').approval, mode: 'edit' };
  const existing = approvedProjectSource(root, target, { path: source, mode: 'edit' }, 'fixture');
  const old = 'before\n', revised = 'after\n', name = 'file.txt', path = join(source, name);
  writeFileSync(join(workspace, 'project-changes.patch'), formatFilePatch(name, old, revised));
  writeFileSync(path, 'Someone changed this before acceptance.\n');
  const prior = { identity: folderIdentity(workspace), files: inspectJobOutputs(workspace),
    applyPlan: { source: existing, files: [{ path: name, before: sha256(old), after: sha256(revised) }] } };
  const saved = [];
  const apply = () => applyJobPatch({ home: root, workspace, prior, env: process.env, git: 'git',
    save: state => saved.push({ applying: state.applying, applied: state.applied }) });
  assert.equal(apply(), 'project_changed');
  assert.equal(readFileSync(path, 'utf8'), 'Someone changed this before acceptance.\n');
  assert.deepEqual(saved, []);
  writeFileSync(path, old);
  assert.equal(apply(), null);
  assert.equal(readFileSync(path, 'utf8'), revised);
  assert.deepEqual(saved, [{ applying: true, applied: undefined }, { applying: true, applied: true }]);
  assert.equal(apply(), null);
  assert.equal(saved.length, 2);
});
