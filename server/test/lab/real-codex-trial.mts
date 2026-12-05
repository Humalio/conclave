/**
 * A lab trial, never part of the suite (docs/connector.md, "Codex wake"): a disposable loopback hub, a connector and its own agent
 * folders, with the real Codex CLI the PC is signed in to as coordinator and worker. It costs real model usage. From server/:
 * node --import tsx test/lab/real-codex-trial.mts <codex executable> <scratch parent folder>
 */
import { createServer } from 'node:https';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { buildApp } from '../../src/app.js';
import { testConfig } from '../hub.js';
import { testCa } from '../test-ca.mjs';
import { startBroker } from '../../../deploy/client/connector/broker.mjs';
import { connect, request as hubRequest } from '../../../deploy/client/connector/hubclient.mjs';
import { putAgentKey, putHub } from '../../../deploy/client/connector/keyfile.mjs';
import { bindFolder } from '../../../deploy/client/connector/registry.mjs';
import { approveFolderByConnector } from '../../../deploy/client/connector/approvals.mjs';
import { codex, codexToml, overrideText } from '../../../deploy/client/connector/clients/codex.mjs';
import { createWake, setWake } from '../../../deploy/client/connector/wake.mjs';
import { CONNECTOR_VERSION } from '../../../deploy/client/connector/version.mjs';
import { ORDER_REASONS } from '../../../deploy/client/connector/orders.mjs';
import { runningAgents } from '../../../deploy/client/connector/run.mjs';

const [program, scratch] = process.argv.slice(2);
if (!program || !scratch) throw new Error('Provide the existing Codex executable and a scratch parent directory. This uses the signed-in model account.');
process.env.CONCLAVE_KEY_STORE = 'file';
const root = await mkdtemp(join(scratch, 'conclave-real-codex-'));
const home = join(root, 'connector');
const actor = { kind: 'system' as const, id: null };
const config = testConfig(root, { adminPassword: randomBytes(18).toString('base64url'), pepper: randomBytes(32).toString('hex') });
await mkdir(config.vaultDir);
await mkdir(home);
await writeFile(join(root, 'hub.env'), `ADMIN_USERNAME=${config.adminUsername}\nADMIN_PASSWORD=${config.adminPassword}\n`, { mode: 0o600 });
const hub = await buildApp(config);
const consoleUrl = await hub.fastify.listen({ host: '127.0.0.1', port: 0 });
const pki = testCa('Local real Codex trial');
const tls = createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => hub.fastify.server.emit('request', req, res));
tls.listen(0, '127.0.0.1');
await once(tls, 'listening');
const origin = 'https://127.0.0.1:' + (tls.address() as { port: number }).port;
const peer = connect({ origin, ca_pem: pki.caPem, ca_sha256: pki.caSha256 });
if (!peer.ok) throw new Error('Local certificate did not verify');
const machine = hub.keys.createMachine('local-codex-trial', null, actor);
const appKey = hub.keys.createAppKey({ machineId: machine.id, appName: 'conclave-connector', maxLiveSessions: 15 }, actor);
const headers = { authorization: 'Bearer ' + appKey.secret };
const hubId = 'codex-trial';
const hubKey = putHub(home, { hubId, origin, caPem: pki.caPem, appKey: appKey.secret });
const relay = join(root, 'relay.mjs');
const relayImport = new URL('../../deploy/client/connector/mcpserver.mjs', import.meta.url).href;
await writeFile(relay, `import { runMcp } from ${JSON.stringify(relayImport)};\nprocess.env.CONCLAVE_KEY_STORE='file';\nawait runMcp(process.argv[3], { home: ${JSON.stringify(home)} });\n`);

const roles = ['coordinator', 'worker', 'reviewer'] as const;
const agents = await Promise.all(roles.map(async role => {
  const folder = join(root, role);
  await mkdir(join(folder, '.codex'), { recursive: true });
  const agent = hub.keys.createAgent(role, null, actor);
  const key = hub.keys.createSessionKey({ agentId: agent.id, machineId: machine.id, label: role }, actor);
  await writeFile(join(folder, '.codex', 'config.toml'), codexToml({ node: process.execPath, connector: relay, folder, approveTools: true }));
  return { role, folder, agent, key };
}));
const team = hub.teams.create({ name: 'Codex integration trial', goal: 'Find and verify one ordinary Conclave reliability improvement',
  members: agents.map(({ role, agent, key }) => ({ role, agent_id: agent.id, credential_id: key.credential.id })) }, actor);
hub.teams.start(team.id, actor);
const request = (_hub: unknown, method: string, path: string, options?: { body?: unknown }) => hubRequest(peer.hub, method, path, { ...options, headers, timeoutMs: 5000 });
for (const { role, folder, agent, key } of agents) {
  const result = await request(peer.hub, 'POST', '/connector/v1/agent-role', { body: { agent_id: agent.id } });
  const roleText = result.json?.instructions;
  if (!roleText) throw new Error(`Missing hub role file for ${role}`);
  await writeFile(join(folder, 'AGENTS.override.md'), overrideText(roleText));
  await writeFile(join(folder, 'AGENTS.md'), 'Use only Conclave MCP tools. Work from the supplied evidence without a shell or filesystem. Submit the report with a text attachment directly through task_submit. The reviewer must read that attachment before approving.\n');
  putAgentKey(home, hubKey, role, key.secret);
  const binding = bindFolder(home, folder, { hubId, caSha256: pki.caSha256, origin, agent: role, agentId: agent.id, provider: 'codex', team });
  setWake(home, role, true);
  if (role === 'reviewer') approveFolderByConnector(home, folder, binding);
}
const ctx = { hubKey, hub: peer.hub, auth: headers, section: { hub_id: hubId, ca_sha256: pki.caSha256,
  agents: Object.fromEntries(agents.map(({ role, key }) => [role, { session_key: key.secret }])) } };
const log = (message: string) => console.log(message);
const broker = await startBroker({ home, log });
let launched = 0;
const wake = createWake({ home, broker, log, deps: { request, bin: () => program,
  args: (_provider: string, opts: Parameters<typeof codex.wakeArgs>[0]) => codex.wakeArgs(opts),
  spawn: (bin: string, args: string[], opts: Parameters<typeof spawn>[2] & { cwd: string }) => {
    const role = basename(opts.cwd);
    if (++launched > 8) throw new Error('Local trial launch budget reached');
    const trust = `projects={${JSON.stringify(opts.cwd)}={trust_level="trusted"}}`;
    console.log(`CLI launch ${launched} for ${role}`);
    return spawn(bin, [...args.slice(0, -1), '--ignore-user-config', '--skip-git-repo-check', '-c', trust,
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', args.at(-1)!], opts);
  },
} });

// Start an independent, desktop-style session via Codex app-server. Only the test operator sends prompts to it.
const reviewer = agents.find(agent => agent.role === 'reviewer')!;
const appServer = spawn(program, ['app-server', '--listen', 'stdio://', '-c', 'mcp_servers={}', '-c', 'approval_policy="never"'],
  { cwd: reviewer.folder, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
const events = createInterface({ input: appServer.stdout });
let messageId = 0;
const replies = new Map<number, (message: any) => void>();
const observedTools: string[] = [];
let startedTurns = 0;
let turnFinished: ((status: string) => void) | undefined;
events.on('line', line => {
  const message = JSON.parse(line);
  if ('id' in message && !message.method) { replies.get(message.id)?.(message); replies.delete(message.id); }
  else if ('id' in message) appServer.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Interactive requests are unavailable in this read-only trial' } }) + '\n');
  if (message.method === 'item/completed' && message.params?.item?.type === 'mcpToolCall') {
    const item = message.params.item;
    if (item.server === 'conclave' && item.status === 'completed') observedTools.push(item.tool);
  }
  if (message.method === 'turn/started') startedTurns++;
  if (message.method === 'turn/completed') turnFinished?.(message.params.turn.status);
});
const deadline = (ms: number) => delay(ms, undefined, { ref: false }).then(() => { throw new Error('Codex app-server did not answer in time'); });
const rpc = async (method: string, params: object) => {
  const id = ++messageId;
  const response = new Promise<any>(resolve => replies.set(id, resolve));
  appServer.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  const answer = await Promise.race([response, deadline(20_000)]);
  if (answer.error) throw new Error(`Codex app-server refused ${method}: ${answer.error.message}`);
  return answer.result;
};
console.log(`Hub ${consoleUrl}  Lab ${root}`);
await rpc('initialize', { clientInfo: { name: 'conclave_local_trial', title: 'Conclave local trial', version: '1' }, capabilities: null });
appServer.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
const { thread } = await rpc('thread/start', { cwd: reviewer.folder, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true,
  config: { mcp_servers: { conclave: { command: process.execPath, args: [relay, 'mcp', reviewer.folder], default_tools_approval_mode: 'approve' } } } });
const turn = async (text: string) => {
  const completed = new Promise<string>(resolve => { turnFinished = resolve; });
  await rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] });
  const status = await Promise.race([completed, deadline(90_000)]);
  turnFinished = undefined;
  if (status !== 'completed') throw new Error(`Codex app-server turn finished with state ${status}`);
};
await turn('Call the Conclave team_info tool once to connect this reviewer session to the local trial; then stop. Do not review anything yet and do not use other tools.');
if (!observedTools.includes('team_info')) throw new Error('The Codex app-server session did not call team_info through its Conclave MCP relay');
console.log('Open Codex app-server reviewer verified through a real Conclave MCP tool call');
const checkedIn = await request(peer.hub, 'POST', '/connector/v1/check-in', { body: { version: CONNECTOR_VERSION } });
if (checkedIn.status !== 200) throw new Error('Connector check-in failed');
const ask = hub.requests.create({ team_id: team.id, text: 'Assign the worker one independently reviewed task to assess this Conclave fix. Evidence: a fresh Codex process printed thread.started and exited before turn.started. The connector stored that ID, and the next wake got “no rollout found”. The proposed guard discards a fresh Codex ID if it has no turn or item event, result, or usage pause. It keeps existing resumed IDs, and operator Stop keeps its separate behavior. Have the worker explain the tradeoff and propose regression cases for task and inbox wakes. Set FINDING.md as the required artifact and tell the worker to submit it inline using task_submit attachments: [{path:"FINDING.md",content:"..."}]. The reviewer must read it before approval. Finish with one final answer. Use Conclave MCP only, no shell, additional tasks or operator questions. The evidence here is sufficient.' }, actor);
const start = Date.now();
let previous = '';
let reviewerDelivery = '';
let turnsBeforeDelivery = startedTurns;
try {
  while (Date.now() - start < 360_000 && launched <= 8) {
    const poll = await request(ctx.hub, 'GET', '/connector/v1/orders');
    if (poll.status !== 200) throw new Error('Connector poll failed');
    for (const order of poll.json.orders) {
      if (order.kind !== 'deliver') continue;
      if (order.payload.agent_id === reviewer.agent.id) {
        turnsBeforeDelivery = startedTurns;
        console.log(`Reviewer relay open before delivery: ${runningAgents(home, hubKey).some(agent => agent.agent_id === reviewer.agent.id)}`);
      }
      const state = await wake.onDeliver(ctx, order, ORDER_REASONS);
      if (state.state === 'done' || state.state === 'failed') {
        await request(ctx.hub, 'POST', `/connector/v1/orders/${order.id}/result`, { body: state });
        if (order.payload.agent_id === reviewer.agent.id) {
          reviewerDelivery = `${state.state} ${state.code ?? ''}`;
          console.log(`Open reviewer order ${reviewerDelivery}`);
        }
      }
    }
    await wake.tick(ctx);
    await wake.finishAll();
    const tasks = hub.teams.tasks(team.id);
    const status = `${hub.requests.get(ask.id).state} ${tasks.map(task => task.status).join(',')}`;
    if (previous !== status) console.log(`State ${previous = status}`);
    if (reviewerDelivery && tasks.some(task => task.status === 'in_review') && !observedTools.includes('task_review')) {
      await delay(5000);
      if (startedTurns > turnsBeforeDelivery) console.log('The open reviewer started a new turn on its own');
      else {
        console.log('No review tool call arrived unaided; issuing a manual app-session prompt');
        await turn('Use Conclave task_list and the task attachment tools to find the pending review and read FINDING.md. Check whether the file reports a concrete, evidence-backed reliability finding or a clear no-finding result. Call task_review for the current version with your verdict. Do not use any other servers or external services.');
      }
      console.log(`Open reviewer tools ${observedTools.join(', ')}`);
      if (!observedTools.includes('task_review')) break;
    }
    if (hub.requests.get(ask.id).state === 'done') break;
    if (tasks.some(task => task.status === 'blocked')) break;
    if (launched && !Object.values(wake.state(hubKey).agents).some((state: any) => state.run || state.queue.length) && !tasks.length) break;
    await delay(400);
  }
  if (hub.requests.get(ask.id).state === 'done') {
    const settlesBy = Date.now() + 15_000;
    while (Date.now() < settlesBy && Object.values(wake.state(hubKey).agents).some((state: any) => state.run)) {
      await delay(200);
      await wake.tick(ctx);
      await wake.finishAll();
    }
  }
} finally {
  const state = hub.requests.get(ask.id).state;
  const tasks = hub.teams.tasks(team.id);
  const verified = state === 'done' && tasks.length === 1 && tasks[0]?.status === 'done' && observedTools.includes('share_read') && observedTools.includes('task_review');
  if (!verified) process.exitCode = 1;
  await writeFile(join(root, 'summary.json'), JSON.stringify({ consoleUrl, root, launched, reviewerDelivery, observedTools, state, verified,
    tasks: tasks.map(task => ({ id: task.id, status: task.status })) }, null, 2));
  for (const { folder } of agents) await wake.stopFolder(folder, hubKey);
  await wake.finishAll();
  appServer.stdin.end();
  appServer.kill();
  await broker.close();
  tls.closeAllConnections();
  await new Promise<void>(resolve => tls.close(() => resolve()));
  await hub.close();
}
