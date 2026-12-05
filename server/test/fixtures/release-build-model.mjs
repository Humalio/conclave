import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { build, prompt, requiredPaths, verify } from './release-build-app.mjs';

const [role, work, metrics, session, home, stopAfterClose] = process.argv.slice(2);
const started = performance.now();
let calls = 0;
const usage = { input_tokens: 0, output_tokens: 0 };
// Synthetic usage gives the budget check a deterministic input. It measures no model billing.
const emit = row => process.stdout.write(JSON.stringify(row) + '\n');

async function script(client) {
  async function call(name, args) {
    calls++;
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(name + ' failed: ' + result.content.map(entry => entry.text).join(' '));
    usage.input_tokens += 100;
    usage.output_tokens += 25;
    return result.structuredContent;
  }
  const { tools } = await client.listTools();
  // No connector file tool: a woken run edits with its client's own tools, in folders the PC user approved.
  assert.equal(tools.some(tool => tool.name === 'work_files'), false);
  const { teams: [team] } = await call('team_info', {});
  const { tasks } = await call('task_list', { team_id: team.team_id, detail: 'full' });
  if (role === 'coordinator') {
    // A task the operator opened goes to the worker, with the reviewer.
    const opened = tasks.find(task => task.status === 'open');
    if (opened) {
      const worker = team.members.find(member => member.role === 'worker'), reviewer = team.members.find(member => member.role === 'reviewer');
      await call('task_assign', { task_id: opened.id, agent_id: worker.agent_id, reviewer: reviewer.agent_id });
      return;
    }
    const approved = tasks.find(task => task.status === 'approved');
    const finished = !approved && !tasks.length
      ? (await call('task_list', { team_id: team.team_id, status: 'done' })).tasks[0]
      : null;
    const { requests } = await call('request_list', {});
    const request = requests.find(item => item.text.startsWith(prompt));
    if (approved || finished) {
      if (!request) return;
      if (approved) {
        await call('task_complete', { task_id: approved.id });
        if (stopAfterClose === 'stop-after-close') return;
      }
      await call('request_reply', { request_id: request.id, text: 'Built and reviewed the to-do app. The README and tests are attached to the task.', final: true });
      return;
    }
    if (tasks.length) return;
    assert.ok(request, 'the coordinator received the fixed request');
    const worker = team.members.find(member => member.role === 'worker');
    const reviewer = team.members.find(member => member.role === 'reviewer');
    const { task } = await call('task_create', { team_id: team.team_id, title: 'Build the to-do app', description: request.text,
      request_id: request.id, reviewer: reviewer.agent_id, required_artifacts: requiredPaths,
      operator_request: { source: 'Build request', start_now: true } });
    await call('task_assign', { task_id: task.id, agent_id: worker.agent_id, reviewer: reviewer.agent_id });
  } else if (role === 'worker') {
    const task = tasks.find(item => item.status === 'assigned');
    assert.ok(task);
    assert.equal(task.description, prompt);
    await call('task_start', { task_id: task.id });
    // Straight into the approved work folder, as Claude Code's own edit tools would.
    await build(work);
    const attachments = await Promise.all(requiredPaths.map(async path => ({ path, content: await readFile(join(work, path), 'utf8') })));
    await call('task_submit', { task_id: task.id, summary: 'Built the app, README and tests.', attachments });
  } else if (role === 'reviewer') {
    const task = tasks.find(item => item.status === 'in_review');
    assert.ok(task?.share_id && task.share_version);
    await mkdir(work);
    for (const path of requiredPaths) {
      const file = await call('share_read', { share_id: task.share_id, version: task.share_version, path });
      assert.equal(file.encoding, 'utf8');
      assert.equal(file.truncated, false);
      await writeFile(join(work, path), file.content);
    }
    await verify(work);
    await call('task_review', { task_id: task.id, version: task.version, decision: 'approve', comments: 'Verified the README, startup and tests.' });
  } else {
    throw new Error('Unexpected role');
  }
}

emit({ type: 'system', subtype: 'init', session_id: session });
try {
  if (role === 'single') {
    await build(work);
    usage.input_tokens = 100;
    usage.output_tokens = 25;
  } else {
    const client = new Client({ name: 'scripted-build', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: [fileURLToPath(new URL('./release-build-relay.mjs', import.meta.url)), home],
        // The MCP SDK starts with a minimal environment. Keep the broker's socket directory for long connector paths.
        env: { CONCLAVE_KEY_STORE: 'file',
          ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
        },
      }));
      await script(client);
    } finally { await client.close(); }
  }
  await appendFile(metrics, JSON.stringify({ role, calls, ms: Math.round(performance.now() - started), tokens: usage.input_tokens + usage.output_tokens }) + '\n');
  emit({ type: 'result', is_error: false, session_id: session, usage, permission_denials: [] });
} catch (error) {
  console.error(error.message);
  emit({ type: 'result', is_error: true, session_id: session });
  process.exitCode = 1;
}
