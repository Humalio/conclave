import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { folderIdentity, sha256 } from './connector/paths.mjs';
import { applyJobPatch } from './connector/soloApplyProject.mjs';
import { inspectJobOutputs } from './connector/soloJobOutputs.mjs';
import { addDestination, sourceAccess, removeDestination } from './connector/destinations.mjs';
import { approvedProjectSource, preflightFolder, projectReader } from './connector/soloJobSource.mjs';
import { allowJobSshTarget, describeJobSshTarget, preflightJobSsh, revokeJobSshTarget, runJobSsh } from './connector/jobSsh.mjs';
import { runFileTeam } from './connector/fileJobAgent.mjs';
import { formatFilePatch } from './connector/soloJobEdits.mjs';

const tool = fileURLToPath(new URL('./connector/soloJobTool.mjs', import.meta.url));
function call(workspace, identity, names) {
  const request = names.map(({ name, text }, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write_output', arguments: { name, text } },
  }));
  const stdout = execFileSync(process.execPath, [tool, workspace, identity], {
    input: request.join('\n') + '\n', encoding: 'utf8',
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
  assert.equal(preflightFolder(home, `Inspect \`${project}\` then check \`${project}\`.`, 'fixture')?.detected_destination, a.id);
  for (const text of [
    `Inspect ${spaces}`, `Inspect ${project}-copy`, `Inspect "${join(project, 'subfolder')}"`,
    `Inspect "${unknown}"`, `Inspect "${project}" and "${unknown}"`, `Inspect "${project}" and "${spaces}"`,
    `The path is ${project} backup`, 'Inspect a relative folder.',
  ]) assert.equal(preflightFolder(home, text, 'fixture'), null, text);
  removeDestination(home, b.id);
  assert.equal(preflightFolder(home, `Inspect "${spaces}"`, 'fixture'), null);
  renameSync(project, project + '-old');
  mkdirSync(project);
  assert.equal(preflightFolder(home, `Inspect "${project}"`, 'fixture'), null);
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
  assert.deepEqual(commands.at(-1), { command: 'printf "ok"', timeout: 30000 });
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
    + '[ "$previous" = fixture ] || exit 255\nprintf "%s" "$last"\n', { mode: 0o700 });
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const request = join(home, 'request.json'), started = join(home, 'ssh-started');
  const run = (withGrant, kind = '') => execFileSync(process.execPath, [
    tool, workspace, folderIdentity(workspace), request, '', '', kind, '', withGrant ? JSON.stringify(grant) : '', receipt, started,
  ], { encoding: 'utf8', env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
    input: rpc(1, 'tools/list') + '\n' + rpc(2, 'tools/call', { name: 'run_ssh', arguments: { command: 'printf test' } })
      + (withGrant && !kind ? '\n' + rpc(3, 'tools/call', { name: 'request_folder', arguments: { path: workspace, reason: 'Read an existing project.' } }) : '') + '\n',
  }).trim().split('\n').map(line => JSON.parse(line).result);
  assert.ok(run(false)[1].isError);
  assert.ok(run(true, 'plan')[1].isError);
  const [list, output, folder] = run(true);
  assert.match(folder.content[0].text, /Remote work already started/);
  assert.equal(existsSync(request), false);
  assert.ok(list.tools.some(entry => entry.name === 'run_ssh'));
  assert.equal(JSON.parse(output.content[0].text).stdout, 'printf test');
  assert.equal(readFileSync(receipt, 'utf8'), '{"succeeded":true}');
  revokeJobSshTarget(home, 'fixture', 'hub-fixture');
  assert.ok(run(true)[1].isError);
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
