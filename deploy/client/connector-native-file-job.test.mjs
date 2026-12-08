import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runFileAgent, runFileTeam } from './connector/fileJobAgent.mjs';
import { runNativeJobProcess } from './connector/nativeJobProcess.mjs';
import { runSoloJob } from './connector/soloJob.mjs';
import { addDestination, resolveJobDecisionGrant } from './connector/destinations.mjs';
import { folderIdentity } from './connector/paths.mjs';
import { archiveJobProject, cleanJobOutputs, describeJobOutputs, inspectJobOutputs, NATIVE_JOB_ARCHIVE } from './connector/soloJobOutputs.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'conclave-native-work-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 }));
  const workspace = join(root, 'job_fixture1234567890'), home = join(root, 'scratch');
  mkdirSync(workspace);
  mkdirSync(home);
  const report = join(root, 'launches.jsonl'), stub = join(root, 'tool-client.mjs');
  const { destination } = addDestination(root, root, 'Fixture workspace', { hubKey: 'fixture', agentDecisions: true });
  const delegation = { home: root, hubKey: 'fixture', destinationId: destination.id,
    generation: resolveJobDecisionGrant(root, 'fixture', destination.id) };
  writeFileSync(stub, `
    import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import { join } from 'node:path';
    const [report, ...args] = process.argv.slice(2);
    const tools = JSON.parse(args.find(key => key.startsWith('mcp_servers=')).match(/args=(\\[.*?\\]),required=true/)[1]);
    const input = [];
    for await (const part of process.stdin) input.push(part);
    const role = tools[6], native = args.includes('workspace-write');
    const delegation = tools[13] ? JSON.parse(tools[13]) : null;
    const prior = existsSync(join(process.cwd(), 'src', 'assemble.js'));
    appendFileSync(report, JSON.stringify({ role, native, prior, env: process.env.TMP, flags: args.filter(x => !x.startsWith('mcp_servers=')),
      cwd: process.cwd(), delegation, prompt: Buffer.concat(input).toString() })+'\\n');
    if (role === 'plan') {
      writeFileSync(tools[7], JSON.stringify({roles:[{role:'Builder', responsibility:'Build'},{role:'Verifier', responsibility:'Check'}],
        policy:{folders:'standing-read'}}));
    } else if (native && !prior) {
      mkdirSync('src');
      writeFileSync('src/assemble.js','export const amount = 4;\\n');
      writeFileSync('demo.mp4',Buffer.from([0,5,11,255]));
      writeFileSync('.env.local','fixture credential-shaped content');
      writeFileSync('.gitignore','node_modules\\n');
      mkdirSync('node_modules');
      writeFileSync('node_modules/dependency.txt','discarded');
      writeFileSync(join(process.env.TMP, 'cache'), 'discarded');
    }
    if (process.env.FIXTURE_END === 'early' && !prior) {
      console.log(JSON.stringify({type:'thread.started'})); process.exit(0);
    }
    if (delegation?.sshRequestFile) writeFileSync(delegation.sshRequestFile, JSON.stringify({ alias:'fixture-target', reason:'Inspect the service' }));
    if (native && !delegation?.sshRequestFile &&
        !['unfinished','unsubmitted_exit'].includes(process.env.FIXTURE_END)) {
      const request = (id, name, args) => JSON.stringify({ jsonrpc:'2.0', id, method:'tools/call', params:{name,arguments:args} });
      const result = spawnSync(process.execPath, tools, { encoding:'utf8', input:
        [request(1,'finish_role',{}), request(2,'write_output',{name:'late.txt',text:'too late'})].join('\\n') + '\\n' });
      const replies = result.stdout.trim().split(/\\r?\\n/).map(line => JSON.parse(line).result);
      if (replies[0].isError || !replies[1].isError) process.exit(1);
    }
    if (process.env.FIXTURE_END === 'submitted_early') {
      console.log(JSON.stringify({type:'thread.started'}));
    } else if (['submit','unfinished'].includes(process.env.FIXTURE_END)) {
      setInterval(() => {}, 1_000);
    } else {
      console.log(JSON.stringify({type:'turn.completed'}));
    }
  `);
  const observations = () => readFileSync(report, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  const options = { home, client: 'codex', program: { file: process.execPath, prefix: [stub, report] },
    text: 'Build a working app', env: { ...process.env }, workspace, identity: folderIdentity(workspace) };
  return { root, workspace, home, options, observations, delegation };
}

function unpack(path) {
  const tar = gunzipSync(readFileSync(path)), files = new Map();
  for (let cursor = 0; tar[cursor];) {
    const header = tar.subarray(cursor, cursor + 512);
    const field = (start, length) => header.subarray(start, start + length).toString('ascii').split('\0')[0];
    assert.equal(field(257, 6), 'ustar');
    const length = Number.parseInt(field(124, 12), 8);
    const prefix = field(345, 155), basename = field(0, 100);
    files.set(prefix ? prefix + '/' + basename : basename, tar.subarray(cursor + 512, cursor + 512 + length));
    cursor += 512 + Math.ceil(length / 512) * 512;
  }
  return files;
}

test('a delegated native Codex job packages nested code and binary output, then existing cleanup keeps the archive', async t => {
  const f = fixture(t);
  assert.equal(await runFileAgent({ ...f.options, nativeWorkspace: true, delegation: f.delegation }), true);
  const [launch] = f.observations();
  assert.equal(launch.native, true);
  assert.ok(launch.flags.includes('sandbox_workspace_write.network_access=false'));
  assert.equal(launch.flags.includes('shell_tool'), false);
  assert.equal(launch.delegation.policy.folders, 'standing-read');
  assert.equal(launch.delegation.nativeWorkspace, true);
  assert.notEqual(launch.cwd, f.workspace);
  assert.equal(dirname(launch.env), launch.cwd);
  const files = inspectJobOutputs(f.workspace), catalog = describeJobOutputs(files), native = unpack(join(f.workspace, NATIVE_JOB_ARCHIVE));
  assert.deepEqual([...native.keys()], ['.gitignore', 'demo.mp4', 'src/assemble.js']);
  assert.equal(native.get('src/assemble.js').toString('utf8'), 'export const amount = 4;\n');
  assert.deepEqual([...native.get('demo.mp4')], [0,5,11,255]);
  const jobId = f.workspace.slice(f.root.length+1), prior = { root: f.root, rootIdentity: folderIdentity(f.root), identity: f.options.identity, files };
  assert.equal(cleanJobOutputs({ workspace: f.workspace, prior, jobId, keep: [NATIVE_JOB_ARCHIVE], catalog, save: () => {} }), null);
  assert.equal(existsSync(f.workspace), false);
  assert.deepEqual([...unpack(join(f.root, jobId+'-kept', NATIVE_JOB_ARCHIVE)).keys()], [...native.keys()]);
});

test('a submitted native role can finish at its deadline while an unsubmitted artifact stays incomplete', async t => {
  for (const [mode, completed] of [['submit', true], ['unfinished', false]]) {
    const f = fixture(t), observed = [];
    assert.equal(Boolean(await runFileAgent({ ...f.options, env: { ...f.options.env, FIXTURE_END: mode },
      timeout: 1_500, nativeWorkspace: true, delegation: f.delegation, observe: (...args) => observed.push(args) })), completed);
    assert.equal(observed[0][1].termination, 'timeout');
    assert.equal(existsSync(join(f.workspace, 'late.txt')), false);
    assert.equal(existsSync(join(f.workspace, NATIVE_JOB_ARCHIVE)), true);
  }
});

test('a normal Codex exit with files and no submission does not complete the job', async t => {
  const f = fixture(t);
  assert.equal(await runFileAgent({ ...f.options, env: { ...f.options.env, FIXTURE_END: 'unsubmitted_exit' },
    nativeWorkspace: true, delegation: f.delegation }), false);
  assert.equal(existsSync(join(f.workspace, NATIVE_JOB_ARCHIVE)), true);
});

test('a Codex file turn that stops early retries from the saved workspace once', async t => {
  const f = fixture(t);
  const opts = { ...f.options, env: { ...f.options.env, FIXTURE_END: 'early' }, onChild: () => {}, retryLocal: true,
    nativeWorkspace: true, delegation: f.delegation };
  assert.equal(await runFileAgent(opts), true);
  assert.deepEqual(f.observations().map(run => run.prior), [false, true]);
  assert.match(f.observations()[1].prompt, /Continue from the saved project/);
});

test('a submitted Codex role stays complete when the client exits before its terminal event', async t => {
  const f = fixture(t);
  const opts = { ...f.options, env: { ...f.options.env, FIXTURE_END: 'submitted_early' }, onChild: () => {}, retryLocal: true,
    nativeWorkspace: true, delegation: f.delegation };
  assert.equal(await runFileAgent(opts), true);
  assert.equal(f.observations().length, 1);
});

test('an unfinished SSH turn never automatically sends the remote work again', async t => {
  const f = fixture(t);
  assert.equal(await runFileAgent({ ...f.options, env: { ...f.options.env, FIXTURE_END: 'early' }, onChild: () => {}, retryLocal: true,
    nativeWorkspace: true, delegation: f.delegation, remote: { alias: 'fixture-ssh' } }), false);
  assert.equal(f.observations().length, 1);
});

test('a terminal Codex event preserves usage and closes a still-running client', async () => {
  const row = { type: 'turn.completed', usage: { input_tokens: 110, output_tokens: 10 } };
  const transcript = await runNativeJobProcess(process.execPath,
    ['-e', `console.log(${JSON.stringify(JSON.stringify(row))}); setInterval(() => {}, 1_000);`],
    { env: process.env, prompt: '', timeout: 5_000, exitGrace: 150 });
  assert.equal(transcript.termination, 'exit_grace');
  assert.deepEqual(JSON.parse(transcript.stdout), row);
});

test('a stopped native client also stops the command it launched', async t => {
  const f = fixture(t), heartbeat = join(f.root, 'heartbeat');
  const command = "const {appendFileSync}=require('node:fs'); setInterval(()=>appendFileSync(process.argv[1],'.'),50);";
  const client = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]]," +
    "{stdio:['ignore','inherit','inherit'],windowsHide:true}); setInterval(()=>{},1000);";
  const transcript = await runNativeJobProcess(process.execPath, ['-e', client, command, heartbeat],
    { env: process.env, prompt: '', timeout: 1_500 });
  assert.equal(transcript.termination, 'timeout');
  const stopped = readFileSync(heartbeat, 'utf8');
  assert.ok(stopped.length > 1);
  await delay(250);
  assert.equal(readFileSync(heartbeat, 'utf8'), stopped);
});

test('a native team keeps its planner read-only and reuses the decided policy and one project', async t => {
  const f = fixture(t);
  const result = await runFileTeam({ ...f.options, nativeWorkspace: true, delegation: f.delegation });
  assert.deepEqual(result, { completed: true, team: [{ role: 'Builder', completed: true }, { role: 'Verifier', completed: true }] });
  const [planner, builder, verifier] = f.observations();
  assert.equal(planner.native, false);
  assert.ok(planner.flags.includes('shell_tool'));
  assert.match(planner.prompt, /default standing PC permissions/);
  assert.equal(builder.cwd, verifier.cwd);
  assert.equal(builder.prior, false);
  assert.equal(verifier.prior, true);
  assert.equal(builder.delegation.resourceFile, verifier.delegation.resourceFile);
  assert.equal(verifier.delegation.policy.folders, 'standing-read');
  assert.equal(inspectJobOutputs(f.workspace)[0].name, NATIVE_JOB_ARCHIVE);
});

test('a job with no native workspace approval keeps the legacy read-only launch', async t => {
  const f = fixture(t);
  assert.equal(await runFileAgent(f.options), true);
  const [launch] = f.observations();
  assert.equal(launch.native, false);
  assert.ok(launch.flags.includes('read-only'));
  assert.ok(launch.flags.includes('shell_tool'));
  assert.deepEqual(inspectJobOutputs(f.workspace), []);
});

test('a native team keeps its checkpoints and has no fixed working-role timer', async t => {
  for (const roleCount of [2, 3]) {
    const f = fixture(t), limits = [], checkpoints = [];
    const roles = Array.from({ length: roleCount }, (_, index) => ({ role: 'Role ' + index, responsibility: 'Check the work.' }));
    const result = await runFileTeam({ ...f.options, nativeWorkspace: true, delegation: f.delegation,
      saveProgress: p => checkpoints.push(p.teamProgress.completedRoles) }, async options => {
      if (options.teamRole.kind === 'plan') return { roles };
      limits.push(options.timeout);
      return true;
    });
    assert.equal(result.completed, true);
    assert.equal(limits.length, roleCount);
    assert.ok(limits.every(ms => ms === undefined));
    assert.deepEqual(checkpoints, Array.from({ length: roleCount + 1 }, (_, i) => i));
  }
});

test('a stopped connector resumes a local team on the same order and skips its finished role', async t => {
  const f = fixture(t), placement = join(f.root, 'placement');
  mkdirSync(placement);
  const { destination } = addDestination(f.root, placement, 'Restart fixture', { hubKey: 'fixture', agentDecisions: true });
  const plan = { job_id: 'job_restart_fixture', operation: 'solo_start', client: 'codex', work_kind: 'files', run_as: 'team',
    destination_id: destination.id, approval: destination.approval, brief: 'Build and verify the fixture.' };
  const stop = new AbortController();
  const args = { home: f.root, hubKey: 'fixture', plan, orderId: 'pca_restart_fixture', program: () => f.options.program, allowCleanup: () => true };
  const interrupted = await runSoloJob({ ...args, signal: stop.signal,
    fileTeam: options => runFileTeam(options, async launch => {
      const result = await runFileAgent(launch);
      if (launch.teamRole.role === 'Builder') stop.abort();
      return result;
    }) });
  assert.equal(interrupted.state, 'wait');
  assert.deepEqual(f.observations().map(it => it.role), ['plan', 'work']);
  const finished = await runSoloJob(args);
  assert.equal(finished.state, 'done');
  assert.deepEqual(finished.result.team.map(it => it.completed), [true, true]);
  const last = f.observations().at(-1);
  assert.equal(last.prior, true);
  assert.match(last.prompt, /Continue from the saved project/);
  assert.match(last.prompt, /role is Verifier/);
  assert.equal(f.observations().length, 3);
  assert.deepEqual(await runSoloJob(args), finished);
  assert.equal(f.observations().length, 3);
});

test('a stopped Claude team resumes its unfinished role, retains outputs and replays its completion', async t => {
  const f = fixture(t), placement = join(f.root, 'claude-placement');
  mkdirSync(placement);
  const { destination } = addDestination(f.root, placement, 'Restart fixture');
  const stub = join(f.root, 'claude-tool-client.mjs'), trace = join(f.root, 'claude-launches');
  writeFileSync(stub, `
    import { appendFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const [trace, ...args] = process.argv.slice(2);
    const tools = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.conclave_outputs.args;
    const input = [];
    for await (const part of process.stdin) input.push(part);
    const prompt = Buffer.concat(input).toString();
    const role = tools[6] === 'plan' ? 'Planner' : prompt.includes('role is Builder') ? 'Builder' : 'Verifier';
    appendFileSync(trace, role + '\\n');
    const call = (name, args) => {
      const request = JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{name,arguments:args} });
      const child = spawnSync(process.execPath, tools, { encoding:'utf8', input:request+'\\n' });
      const response = JSON.parse(child.stdout).result;
      if (response.isError) throw new Error(JSON.stringify(response));
      return response;
    };
    if (role === 'Planner') call('plan_team',{roles:[{role:'Builder',responsibility:'Build'},{role:'Verifier',responsibility:'Verify'}]});
    if (role === 'Builder') call('write_output',{name:'work.txt',text:'checkpoint'});
    if (role === 'Verifier') {
      if (!call('read_job_file',{name:'work.txt'}).content[0].text.includes('checkpoint')) process.exit(2);
      call('write_output',{name:'review.txt',text:'checked'});
    }
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false}));
  `);
  const plan = { job_id: 'job_claude_restart_fixture', operation: 'solo_start', client: 'claude', work_kind: 'files', run_as: 'team',
    destination_id: destination.id, approval: destination.approval, brief: 'Build and verify the fixture.' };
  const stop = new AbortController();
  const args = { home: f.root, hubKey: 'fixture', plan, orderId: 'pca_claude_restart_fixture', allowCleanup: () => true,
    program: () => ({ file: process.execPath, prefix: [stub, trace] }) };
  const interrupted = await runSoloJob({ ...args, signal: stop.signal, fileTeam: options => runFileTeam(options, async launch => {
    assert.equal(launch.timeout, undefined);
    const result = await runFileAgent(launch);
    if (launch.teamRole.role === 'Builder') stop.abort();
    return result;
  }) });
  assert.equal(interrupted.state, 'wait');
  const finished = await runSoloJob(args);
  assert.equal(finished.state, 'done');
  assert.deepEqual(finished.result.team.map(role => role.completed), [true, true]);
  assert.deepEqual(await runSoloJob(args), finished);
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split(/\r?\n/), ['Planner', 'Builder', 'Verifier']);
  const cleanup = { ...args, orderId: 'pca_claude_cleanup_fixture', plan: { ...plan, operation: 'solo_cleanup', keep: [], catalog: finished.result.outputs } };
  assert.equal((await runSoloJob(cleanup)).state, 'done');
  assert.equal(existsSync(join(placement, plan.job_id)), false);
});

test('a solo agent whose SSH request is denied resumes locally in the same project', async t => {
  const f = fixture(t), requested = [];
  assert.equal(await runFileAgent({ ...f.options, nativeWorkspace: true, delegation: f.delegation,
    authorizeSsh: async alias => { requested.push(alias); return { problem: 'ssh_approval_required' }; } }), true);
  assert.deepEqual(requested, ['fixture-target']);
  const [started, resumed] = f.observations();
  assert.equal(started.cwd, resumed.cwd);
  assert.equal(resumed.prior, true);
  assert.equal(resumed.delegation.sshRequestFile, undefined);
  assert.match(resumed.prompt, /SSH access is unavailable/);
  assert.equal(inspectJobOutputs(f.workspace)[0].name, NATIVE_JOB_ARCHIVE);
});

test('only the first working role can resume once with newly authorized SSH', async t => {
  const f = fixture(t), calls = [], requested = [];
  const grant = { alias: 'fixture-target' };
  const result = await runFileTeam({ ...f.options, nativeWorkspace: true, delegation: f.delegation,
    authorizeSsh: async alias => { requested.push(alias); return { grant }; } }, async options => {
    calls.push(options);
    if (options.teamRole.kind === 'plan') return { roles: [{role:'Worker', responsibility:'Build'},{role:'Reviewer', responsibility:'Check'}], policy: { folders: 'none', ssh: 'standing' } };
    if (options.authorizeSsh) return { ssh_request: { alias: grant.alias, reason: 'Inspect the service' } };
    return true;
  });
  assert.equal(result.completed, true);
  assert.deepEqual(requested, [grant.alias]);
  assert.equal(calls[1].teamRole.role, calls[2].teamRole.role);
  assert.equal(calls[1].project.path, calls[2].project.path);
  assert.equal(calls[2].authorizeSsh, undefined);
  assert.deepEqual(calls[2].remote, grant);
  assert.equal(calls[3].authorizeSsh, undefined);
  assert.equal(calls[3].remote, undefined);
});

test('revoking and reapplying PC delegation during planning blocks the next role', async t => {
  const f = fixture(t), calls = [];
  const result = await runFileTeam({ ...f.options, nativeWorkspace: true, delegation: f.delegation }, async options => {
    calls.push(options.teamRole.kind);
    addDestination(f.root, f.root, 'Fixture workspace', { hubKey: 'fixture', agentDecisions: false });
    addDestination(f.root, f.root, 'Fixture workspace', { hubKey: 'fixture', agentDecisions: true });
    return { roles: [{role:'Worker', responsibility:'Build'},{role:'Reviewer', responsibility:'Check'}], policy: { folders: 'none', ssh: 'none' } };
  });
  assert.equal(result.problem, 'destination_changed');
  assert.deepEqual(calls, ['plan']);
});

test('the native project archive refuses linked files', t => {
  const f = fixture(t);
  const project = join(f.home, 'project');
  mkdirSync(project);
  const data = join(f.home, 'data.txt');
  writeFileSync(data, 'not part of the project');
  linkSync(data, join(project, 'out.txt'));
  assert.throws(() => archiveJobProject(project, folderIdentity(project), f.workspace, f.options.identity), /Unsupported output/);
  assert.deepEqual(inspectJobOutputs(f.workspace), []);
  assert.equal(readFileSync(data,'utf8'), 'not part of the project');
});

test('the native project archive refuses a credential in an ordinary source file', t => {
  const f = fixture(t);
  const project = join(f.home, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'out.txt'), 'ah_ses_' + 'a'.repeat(12) + '_' + 'b'.repeat(20));
  assert.throws(() => archiveJobProject(project, folderIdentity(project), f.workspace, f.options.identity), /contains a credential/);
  assert.deepEqual(inspectJobOutputs(f.workspace), []);
});
