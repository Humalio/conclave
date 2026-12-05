import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { REHAND_MS } from '../src/connector/connector.js';
import { testConfig } from './hub.js';
import { testCa } from './test-ca.mjs';
import { startBroker } from '../../deploy/client/connector/broker.mjs';
import { connect, request as connectorRequest } from '../../deploy/client/connector/hubclient.mjs';
import { putAgentKey, putHub } from '../../deploy/client/connector/keyfile.mjs';
import { bindFolder } from '../../deploy/client/connector/registry.mjs';
import { createWake, setWake } from '../../deploy/client/connector/wake.mjs';
import { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';
import { ORDER_REASONS } from '../../deploy/client/connector/orders.mjs';
import { prompt, requiredPaths, verify } from './fixtures/release-build-app.mjs';

const model = fileURLToPath(new URL('./fixtures/release-build-model.mjs', import.meta.url));
const roles = ['coordinator', 'worker', 'reviewer'] as const;
const caps = { ms: 30_000, tokens: 10_000 };
const actor = { kind: 'system' as const, id: null };
type Metric = { role: string; calls: number; tokens: number; ms: number };

it.each([
  { closeOnApprove: false, stopAfterClose: false, restartBeforeReview: false, coordinatorTurns: 2 },
  { closeOnApprove: true, stopAfterClose: false, restartBeforeReview: false, coordinatorTurns: 2 },
  { closeOnApprove: false, stopAfterClose: true, restartBeforeReview: false, coordinatorTurns: 3 },
  { closeOnApprove: false, stopAfterClose: true, restartBeforeReview: true, coordinatorTurns: 3 },
])('delivers verified output (close on approval: $closeOnApprove, stop after close: $stopAfterClose, restart before review: $restartBeforeReview)',
async ({ closeOnApprove, stopAfterClose, restartBeforeReview, coordinatorTurns }) => {
  const root = await mkdtemp(join(tmpdir(), 'conclave-release-build-'));
  const config = testConfig(root);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let wake: ReturnType<typeof createWake> | undefined;
  const folders: string[] = [];
  const hubId = 'release-build';
  let hubKey = hubId;
  let broker: Awaited<ReturnType<typeof startBroker>> | undefined;
  let tls: ReturnType<typeof createServer> | undefined;
  const keyStore = process.env.CONCLAVE_KEY_STORE;
  process.env.CONCLAVE_KEY_STORE = 'file';
  const diagnostics: string[] = [];
  try {
    const home = join(root, 'connector');
    const agentsDir = join(root, 'agents');
    const work = join(agentsDir, 'worker', 'work');
    const reviewCopy = join(root, 'review-copy');
    const single = join(root, 'single-build');
    const metrics = join(root, 'metrics.jsonl');
    await Promise.all([home, agentsDir, single, join(root, 'vault')].map(path => mkdir(path)));
    const hub = app = await buildApp(config);
    await hub.store.ready;
    await hub.fastify.ready();
    const pki = testCa('Release build');
    tls = createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => hub.fastify.server.emit('request', req, res));
    tls.listen(0, '127.0.0.1');
    await once(tls, 'listening');
    const origin = 'https://127.0.0.1:' + (tls.address() as { port: number }).port;
    const pc = hub.keys.createMachine('build-pc', null, actor);
    const pcKey = hub.keys.createAppKey({ machineId: pc.id, appName: 'conclave-connector', maxLiveSessions: 15 }, actor);
    const auth = { authorization: 'Bearer ' + pcKey.secret };
    const ca = pki.caSha256;
    const peer = connect({ origin, ca_pem: pki.caPem, ca_sha256: ca });
    expect(peer.ok).toBe(true);
    hubKey = putHub(home, { hubId, origin, caPem: pki.caPem, appKey: pcKey.secret });
    const agents = Object.fromEntries(await Promise.all(roles.map(async role => {
      const agent = hub.keys.createAgent(role, null, actor);
      const key = hub.keys.createSessionKey({ agentId: agent.id, label: role, machineId: pc.id }, actor);
      const folder = join(agentsDir, role);
      await mkdir(folder);
      folders.push(folder);
      bindFolder(home, folder, { hubId, caSha256: ca, agent: role });
      putAgentKey(home, hubKey, role, key.secret);
      setWake(home, role, true);
      return [role, { id: agent.id, key }] as const;
    })));
    const ctx = { hubKey, hub: peer.hub, auth, section: { hub_id: hubId, ca_sha256: ca,
      agents: Object.fromEntries(roles.map(role => [role, { session_key: agents[role].key.secret }])) } };

    async function request(_hub: unknown, method: string, path: string, opts?: { body?: unknown }) {
      const safeOpts = { ...opts, headers: auth, timeoutMs: 3000 };
      const response = await connectorRequest(ctx.hub, method, path, safeOpts);
      if (response.status >= 400) diagnostics.push(method + ' ' + path + ' returned ' + response.status);
      return response;
    }
    const startConnector = async () => {
      broker = await startBroker({ home, log: (message: string) => diagnostics.push(message) });
      return createWake({ home, broker, log: (message: string) => diagnostics.push(message), deps: {
        request, bin: () => process.execPath,
        args: (_provider: string, { session }: { session: string }) => [session],
        spawn: (bin: string, [session]: string[], opts: Parameters<typeof spawn>[2] & { cwd: string }) => {
          const role = basename(opts.cwd) as typeof roles[number];
          return spawn(bin, [model, role, role === 'reviewer' ? reviewCopy : work, metrics, session!, home,
            ...(stopAfterClose ? ['stop-after-close'] : [])], opts);
        },
      } });
    };
    let connector = wake = await startConnector();
    let lostReviewOrder: string | undefined;
    let recoveredReviewOrder = false;

    const team = hub.teams.create({ name: 'Release build', goal: 'Deliver the build request', members: roles.map(role => ({
      role, agent_id: agents[role].id, credential_id: agents[role].key.credential.id,
    })) }, actor);
    hub.teams.update(team.id, { close_on_approve: closeOnApprove }, actor);
    hub.teams.start(team.id, actor);
    const checkedIn = await request(ctx.hub, 'POST', '/connector/v1/check-in', { body: { version: CONNECTOR_VERSION } });
    expect(checkedIn.status).toBe(200);
    const started = performance.now();
    const ask = hub.requests.create({ team_id: team.id, text: prompt }, actor);
    const readMetrics = async () => (await readFile(metrics, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Metric);

    while (performance.now() - started < caps.ms) {
      const result = await request(ctx.hub, 'GET', '/connector/v1/orders');
      expect(result.status).toBe(200);
      for (const order of result.json.orders) {
        expect(order.kind).toBe('deliver');
        if (restartBeforeReview && !lostReviewOrder && order.payload.agent_id === agents.reviewer.id) {
          // Lose the first response after the hub records the handoff, as if the connector stopped during polling.
          expect(hub.teams.tasks(team.id).map(task => task.status)).toEqual(['in_review']);
          expect(hub.requests.get(ask.id).state).toBe('working');
          const workerRunning = () => !!connector.state(hubKey).agents[agents.worker.id]?.run;
          while (workerRunning() && performance.now() - started < caps.ms) {
            await connector.tick(ctx);
            await connector.finishAll();
            if (workerRunning()) await delay(50);
          }
          expect(workerRunning()).toBe(false);
          await broker!.close();
          broker = undefined;
          connector = wake = await startConnector();
          await connector.adopt(ctx);
          lostReviewOrder = order.id;
          // Advance only this handoff's age so the next real poll can offer it again without a two-minute sleep.
          expect(hub.db.prepare("UPDATE pc_actions SET handed_at=? WHERE id=? AND state='fetched'")
            .run(Date.now() - REHAND_MS - 1, order.id).changes).toBe(1);
          continue;
        }
        if (order.id === lostReviewOrder) recoveredReviewOrder = true;
        const outcome = await connector.onDeliver(ctx, order, ORDER_REASONS);
        if (outcome.state === 'failed') throw new Error('Connector refused a build delivery: ' + outcome.code);
        if (outcome.state === 'done') await request(ctx.hub, 'POST', '/connector/v1/orders/' + order.id + '/result', { body: { state: 'done' } });
      }
      await connector.tick(ctx);
      await connector.finishAll();
      if (diagnostics.some(line => line.includes('the turn ended with an error'))) throw new Error('The scripted model failed');
      const samples = await readMetrics();
      expect(samples.reduce((sum, item) => sum + item.tokens, 0)).toBeLessThanOrEqual(caps.tokens);
      expect(hub.db.prepare('SELECT COUNT(*) AS n FROM decisions').get()).toEqual({ n: 0 });
      expect(hub.db.prepare('SELECT COUNT(*) AS n FROM access_requests').get()).toEqual({ n: 0 });
      if (hub.requests.get(ask.id).state === 'done' && hub.teams.tasks(team.id).some(task => task.status === 'done') &&
          roles.every(role => samples.some(sample => sample.role === role) && !connector.state(hubKey).agents[agents[role].id]?.run)) break;
      await delay(50);
    }
    expect(hub.teams.tasks(team.id).map(task => task.status)).toEqual(['done']);
    expect(hub.requests.get(ask.id).state).toBe('done');
    expect(recoveredReviewOrder).toBe(restartBeforeReview);
    expect(hub.db.prepare('SELECT COUNT(*) AS n FROM request_replies WHERE request_id=? AND final=1').get(ask.id)).toEqual({ n: 1 });
    const [completed] = hub.teams.tasks(team.id);
    const login = await hub.fastify.inject({ method: 'POST', url: '/api/login',
      payload: { username: config.adminUsername, password: config.adminPassword } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
    for (const path of requiredPaths) {
      const file = await hub.fastify.inject({ headers: { cookie },
        url: `/api/tasks/${completed!.id}/attachments/submission/file?v=${completed!.share_version}&path=${encodeURIComponent(path)}` });
      expect(file.statusCode).toBe(200);
      expect(file.body).toBe(await readFile(join(reviewCopy, path), 'utf8'));
    }
    const conclaveMs = Math.round(performance.now() - started);
    expect(conclaveMs).toBeLessThan(caps.ms);

    const baselineStarted = performance.now();
    await promisify(execFile)(process.execPath, [model, 'single', single, metrics, 'single'], { timeout: caps.ms });
    await verify(single);
    const singleMs = Math.round(performance.now() - baselineStarted);
    expect(singleMs).toBeLessThan(caps.ms);
    const samples = await readMetrics();
    const summarize = (role: string) => samples.filter(sample => sample.role === role).reduce((total, sample) => ({
      calls: total.calls + sample.calls, tokens: total.tokens + sample.tokens, ms: total.ms + sample.ms, turns: total.turns + 1,
    }), { calls: 0, tokens: 0, ms: 0, turns: 0 });
    const agentsReport = Object.fromEntries(roles.map(role => [role, summarize(role)]));
    expect(Object.values(agentsReport).every(item => item.turns > 0 && item.calls > 0)).toBe(true);
    expect(agentsReport.coordinator!.turns).toBe(coordinatorTurns);
    const direct = summarize('single');
    expect(direct.tokens).toBeLessThanOrEqual(caps.tokens);
    const total = samples.filter(sample => sample.role !== 'single').reduce((n, sample) => n + sample.tokens, 0);
    console.log(JSON.stringify({ mode: 'scripted', result: 'pass', close_on_approve: closeOnApprove, stop_after_close: stopAfterClose,
      recovered_review_order: recoveredReviewOrder, caps, conclave: { wall_ms: conclaveMs, tokens: total, agents: agentsReport }, single: { ...direct, wall_ms: singleMs } }));
  } catch (error) {
    throw new Error('Scripted build failed. Connector events:\n' + diagnostics.slice(-30).join('\n'), { cause: error });
  } finally {
    for (const folder of folders) await wake?.stopFolder(folder, hubKey);
    await wake?.finishAll();
    await broker?.close();
    if (tls) { tls.closeAllConnections(); await new Promise<void>(resolve => tls!.close(() => resolve())); }
    await app?.close();
    if (keyStore === undefined) delete process.env.CONCLAVE_KEY_STORE;
    else process.env.CONCLAVE_KEY_STORE = keyStore;
    await rm(root, { force: true, recursive: true });
  }
}, 60_000);
