import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { buildApp, type App } from '../src/app.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';
import { addDestination, removeDestination, reportDestinations, sourceAccess } from '../../deploy/client/connector/destinations.mjs';
import { runSoloJob } from '../../deploy/client/connector/soloJob.mjs';
import { projectReader } from '../../deploy/client/connector/soloJobSource.mjs';
import { answerOnly } from '../../deploy/client/connector/answerOnly.mjs';
import { validateOrder } from '../../deploy/client/connector/orders.mjs';
import { pendingResults, queueResult } from '../../deploy/client/connector/outbox.mjs';
import { readJson, sha256 } from '../../deploy/client/connector/paths.mjs';
import { putHub } from '../../deploy/client/connector/keyfile.mjs';
import { runWorker } from '../../deploy/client/connector/worker.mjs';
import { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';
import { beginJobSshAttempt, finishJobSshAttempt } from '../../deploy/client/connector/jobSsh.mjs';
import { testCa } from './test-ca.mjs';
import { intakeOpen } from './intake.js';

const sys = { kind: 'system' as const, id: null };
let app: App | undefined;
afterEach(async () => { await app?.close(); });

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'solo-job-'));
  const home = join(root, 'connector'), dest = join(root, 'approved');
  mkdirSync(dest);
  mkdirSync(join(root, 'vault'));
  app = await buildApp(testConfig(root));
  const hub = app;
  await hub.store.ready;
  const login = await hub.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  expect(login.statusCode).toBe(200);
  const session = { cookie: login.cookies.map(c => `${c.name}=${c.value}`).join('; '), 'x-csrf-token': login.json().csrf };
  const admin = (method: 'GET' | 'POST', path: string, payload?: object) => hub.fastify.inject({ method, url: `/api${path}`, headers: session, payload });
  const machine = await admin('POST', '/pcs', { name: 'test-pc' });
  expect(machine.statusCode, machine.body).toBe(200);
  const pc = machine.json().pc.id;
  const key = hub.keys.createAppKey({ machineId: pc, appName: 'connector' }, sys).secret;
  const connector = (method: 'GET' | 'POST', path: string, payload?: object) => hub.fastify.inject({ method, url: `/connector/v1${path}`, headers: { authorization: `Bearer ${key}` }, payload });
  addDestination(home, dest, 'Job workspace');
  const checkIn = (ssh = false, hubKey = 'fixture') => connector('POST', '/check-in', { version: '1.0.21', solo_job_opt_in: true,
    solo_files_opt_in: true, ...(ssh ? { solo_ssh_opt_in: true, solo_ssh_evidence_opt_in: true } : {}), remote_cleanup: true, clients: [{ client: 'codex', version: '1.0.0' }], destinations: reportDestinations(home, true, hubKey) });
  expect((await checkIn()).json().solo_jobs).toBe(true);
  const approved = reportDestinations(home, true)[0];
  const input = { machine_id: pc, destination_id: approved.id, approval: approved.approval, client: 'codex', brief: '  Which is larger, 7 or 3?\r\n', start_key: 'test-job-operation-01' };
  const next = async (preflight = false, ssh = false, additionalSource = false) => {
    const response = await connector('GET', '/orders');
    expect(response.statusCode).toBe(200);
    const [order] = response.json().orders;
    expect(validateOrder(order).ok).toBe(true);
    const plan = await connector('POST', '/solo-job/plan', { job_id: order.payload.job_id, order: order.id, file_jobs: true, folder_jobs: true, team_jobs: true, ...(ssh ? { ssh_jobs: true, ssh_evidence: true } : {}), ...(preflight ? { folder_preflight: true, project_edits: true } : {}), ...(additionalSource ? { additional_source: true } : {}) });
    expect(plan.statusCode, plan.body).toBe(200);
    return { order, plan: plan.json() };
  };
  const report = async (id: string, outcome: { state: string; result: unknown }) => {
    const response = await connector('POST', `/orders/${id}/result`, outcome);
    expect(response.statusCode, response.body).toBe(200);
  };
  return { hub, home, dest, pc, key, admin, connector, checkIn, input, next, report };
}

describe('Hermes model selection in on-demand jobs', () => {
  const model = 'local/available-model';

  async function hermesFixture() {
    const f = await setup();
    const check = await f.connector('POST', '/check-in', { version: '1.0.22', solo_job_opt_in: true, solo_files_opt_in: true,
      solo_hermes_opt_in: true, remote_cleanup: true, clients: [{ client: 'hermes', version: '1.0.0' }, { client: 'codex', version: '1.0.0' }],
      hermes_models: [model], destinations: reportDestinations(f.home, true) });
    expect(check.json()).toMatchObject({ solo_hermes: true, solo_hermes_job_model: true });
    const input = { ...f.input, client: 'hermes', work_kind: 'files', model };
    const start = () => f.admin('POST', '/solo-jobs', input);
    return { ...f, input, start };
  }

  it('pins a reported PC model to the plan and job, and forgets it on cleanup', async () => {
    const f = await hermesFixture();
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, client: 'codex' })).statusCode).toBe(400);
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'answer' })).statusCode).toBe(400);
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, model: '../invalid model' })).statusCode).toBe(400);
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, model: 'not-reported' })).statusCode).toBe(409);
    const started = await f.start();
    expect(started.statusCode, started.body).toBe(200);
    const job = started.json().job;
    expect(job).toMatchObject({ model, client: 'hermes' });
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, model: undefined })).statusCode).toBe(409);
    expect((await f.start()).json()).toMatchObject({ replayed: true, job: { id: job.id, model } });
    const [order] = (await f.connector('GET', '/orders')).json().orders;
    const planned = await f.connector('POST', '/solo-job/plan', { job_id: job.id, order: order.id, file_jobs: true,
      hermes_jobs: true, hermes_job_model: true });
    expect(planned.statusCode, planned.body).toBe(200);
    const outcome = await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: order.id, plan: planned.json(),
      program: () => true, fileAgent: async ({ model: chosen, workspace }) => {
        expect(chosen).toBe(model);
        writeFileSync(join(workspace, 'result.txt'), 'done');
        return true;
      } });
    expect(outcome).toMatchObject({ state: 'done' });
    await f.report(order.id, outcome);
    const accepted = await f.admin('POST', '/solo-jobs/' + job.id + '/accept', { keep: [] });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const { order: cleanup, plan } = await f.next();
    expect(plan).not.toHaveProperty('model');
    const cleaned = await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: cleanup.id, plan, allowCleanup: () => true });
    expect(cleaned).toMatchObject({ state: 'done' });
    await f.report(cleanup.id, cleaned);
    expect(f.hub.db.prepare('SELECT model FROM solo_jobs WHERE id=?').get(job.id)).toMatchObject({ model: null });
  });

  it('rejects explicit model selection on older connectors and keeps default Hermes jobs compatible', async () => {
    const f = await hermesFixture();
    const job = (await f.start()).json().job;
    const [order] = (await f.connector('GET', '/orders')).json().orders;
    const old = { file_jobs: true, hermes_jobs: true };
    const refused = await f.connector('POST', '/solo-job/plan', { job_id: job.id, order: order.id, ...old });
    expect(refused.statusCode).toBe(409);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'failed', problem: 'requires_hermes_job_model' });
    const fallback = (await f.admin('POST', '/solo-jobs', { ...f.input, model: undefined, start_key: 'hermes-default-fixture' })).json().job;
    const [next] = (await f.connector('GET', '/orders')).json().orders;
    const nextPlan = await f.connector('POST', '/solo-job/plan', { job_id: fallback.id, order: next.id, ...old });
    expect(nextPlan.statusCode, nextPlan.body).toBe(200);
    expect(nextPlan.json()).not.toHaveProperty('model');
  });
});

describe('disposable Solo text jobs', () => {
  it('renews only the fetched Codex Files job on its own PC and keeps it alive beyond the original deadline', async () => {
    const f = await setup();
    const job = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' })).json().job;
    const { order, plan } = await f.next();
    expect(plan.renewable).toBe(true);
    const old = Date.now() - 23 * 60 * 60_000;
    f.hub.db.prepare('UPDATE pc_actions SET fetched_at=? WHERE id=?').run(old, order.id);
    const locked = f.hub.connector.locked;
    f.hub.connector.locked = pc => pc === f.pc;
    expect((await f.connector('POST', `/orders/${order.id}/progress`, { note: 'Still running.' })).statusCode).toBe(423);
    expect(f.hub.db.prepare('SELECT fetched_at FROM pc_actions WHERE id=?').get(order.id)).toMatchObject({ fetched_at: old });
    f.hub.connector.locked = locked;
    const progress = await f.connector('POST', `/orders/${order.id}/progress`, { note: 'Still running.' });
    expect(progress.statusCode).toBe(200);
    expect(f.hub.db.prepare('SELECT fetched_at FROM pc_actions WHERE id=?').get(order.id)).toMatchObject({ fetched_at: expect.any(Number) });
    expect((f.hub.db.prepare('SELECT fetched_at FROM pc_actions WHERE id=?').get(order.id) as { fetched_at: number }).fetched_at).toBeGreaterThan(old);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs.find((j: { id: string }) => j.id === job.id).state).toBe('running');
    f.hub.db.prepare('UPDATE pc_actions SET fetched_at=? WHERE id=?').run(Date.now() - 25 * 60 * 60_000, order.id);
    expect((await f.connector('POST', `/orders/${order.id}/progress`, { note: 'Too late.' })).statusCode).toBe(404);
  });

  it('renews a handed-out Claude Files job while its connector is working', async () => {
    const f = await setup();
    await f.connector('POST', '/check-in', { version: CONNECTOR_VERSION, solo_job_opt_in: true, solo_files_opt_in: true,
      solo_claude_opt_in: true, remote_cleanup: true, clients: [{ client: 'claude_code', version: '2.0.0' }], destinations: reportDestinations(f.home, true) });
    const submitted = await f.admin('POST', '/solo-jobs', { ...f.input, client: 'claude', work_kind: 'files' });
    expect(submitted.statusCode, submitted.body).toBe(200);
    const [order] = (await f.connector('GET', '/orders')).json().orders;
    const plan = await f.connector('POST', '/solo-job/plan', { job_id: submitted.json().job.id, order: order.id, file_jobs: true, claude_jobs: true });
    expect(plan.json()).toMatchObject({ renewable: true });
    const old = Date.now() - 60_000;
    f.hub.db.prepare('UPDATE pc_actions SET fetched_at=? WHERE id=?').run(old, order.id);
    expect((await f.connector('POST', `/orders/${order.id}/progress`, { note: 'Still running.' })).statusCode).toBe(200);
    expect(f.hub.db.prepare('SELECT fetched_at FROM pc_actions WHERE id=?').get(order.id)).not.toMatchObject({ fetched_at: old });
  });

  it('records one discovered SSH target on the negotiated order and then requires verification', async () => {
    const f = await setup();
    await f.checkIn(true);
    const started = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' })).json().job;
    const [order] = (await f.connector('GET', '/orders')).json().orders;
    const target = { job_id: started.id, order: order.id, alias: 'fixture-server' };
    const register = (data = target) => f.connector('POST', '/solo-job/ssh-target', data);
    expect((await register()).statusCode).toBe(404);
    const fetchSshPlan = () => f.connector('POST', '/solo-job/plan', {
      job_id: started.id, order: order.id, file_jobs: true, ssh_jobs: true, ssh_evidence: true,
    });
    expect((await fetchSshPlan()).json()).toMatchObject({ register_ssh_target: true });

    const wrongPc = f.hub.keys.createMachine('different-fixture-pc', null, sys).id;
    const wrongKey = f.hub.keys.createAppKey({ machineId: wrongPc, appName: 'connector' }, sys).secret;
    const other = (path: string, payload: object) => f.hub.fastify.inject({ method: 'POST', url: `/connector/v1${path}`,
      headers: { authorization: `Bearer ${wrongKey}` }, payload });
    expect((await other('/check-in', { version: '1.0.23', solo_job_opt_in: true, solo_files_opt_in: true,
      solo_ssh_opt_in: true, solo_ssh_evidence_opt_in: true, remote_cleanup: true })).statusCode).toBe(200);
    expect((await other('/solo-job/ssh-target', target)).statusCode).toBe(404);
    expect((await register({ ...target, order: 'pca_wrong' })).statusCode).toBe(404);
    expect((await register({ ...target, alias: '-flag' })).statusCode).toBe(400);
    expect((await register()).json()).toEqual({ ok: true });
    expect((await register()).json()).toEqual({ ok: true });
    expect((await register({ ...target, alias: 'different-server' })).statusCode).toBe(409);
    expect((await fetchSshPlan()).json()).toMatchObject({ ssh_target: target.alias, ssh_evidence: true });

    await f.report(order.id, { state: 'done', result: { answer: 'Premature success.', outputs: [{ name: 'result.txt', bytes: 42 }] } });
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      state: 'failed', problem: 'ssh_verification_required', ssh_target: target.alias,
    });
    expect((await register()).statusCode).toBe(404);
  });

  it('refuses to register SSH on an expired order or a plan that did not offer SSH', async () => {
    const f = await setup();
    await f.checkIn(true);
    const started = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' })).json().job;
    const plain = await f.next();
    const register = () => f.connector('POST', '/solo-job/ssh-target', { job_id: started.id, order: plain.order.id, alias: 'fixture-server' });
    expect(plain.plan.register_ssh_target).toBeUndefined();
    expect((await register()).statusCode).toBe(404);
    const negotiated = await f.connector('POST', '/solo-job/plan', {
      job_id: started.id, order: plain.order.id, file_jobs: true, ssh_jobs: true, ssh_evidence: true,
    });
    expect(negotiated.json().register_ssh_target).toBe(true);
    f.hub.db.prepare('UPDATE pc_actions SET expires_at=? WHERE id=?').run(Date.now() - 1, plain.order.id);
    expect((await register()).statusCode).toBe(404);
  });

  it('recovers the original SSH job after placement changes and keeps its receipt after cleanup', async () => {
    const f = await setup();
    await f.checkIn(true);
    const other = f.hub.keys.createMachine('second-fixture-pc', null, sys).id;
    const key = f.hub.keys.createAppKey({ machineId: other, appName: 'connector' }, sys).secret;
    const otherConnector = (method: 'GET' | 'POST', path: string, payload?: object) => f.hub.fastify.inject({
      method, url: `/connector/v1${path}`, payload, headers: { authorization: `Bearer ${key}` },
    });
    expect((await otherConnector('POST', '/check-in', { version: '1.0.22', solo_job_opt_in: true, solo_files_opt_in: true,
      solo_ssh_opt_in: true, solo_ssh_evidence_opt_in: true, remote_cleanup: true, clients: [{ client: 'codex', version: '1.0.0' }],
      destinations: reportDestinations(f.home, true) })).statusCode).toBe(200);
    const input = { ...f.input, work_kind: 'files', ssh_target: 'fixture' };
    const started = (await f.admin('POST', '/solo-jobs', input)).json().job;
    const changed = { ...input, machine_id: other };
    expect((await f.admin('POST', '/solo-jobs', changed)).statusCode).toBe(409);
    const recover = () => f.admin('POST', '/solo-jobs', { ...changed, brief: 'A new wording after a timeout.', recover_existing: true });
    expect((await recover()).json()).toMatchObject({ replayed: true, job: { id: started.id, machine_id: f.pc, brief: input.brief } });
    expect((await otherConnector('GET', '/orders')).json().orders).toEqual([]);
    expect((await f.admin('POST', `/solo-jobs/${started.id}/abandon`)).json().job.state).toBe('removed');
    expect((await recover()).json()).toMatchObject({ replayed: true, job: { id: started.id, state: 'removed', brief: null } });
    const race = { ...input, start_key: 'race-across-two-pcs', recover_existing: true };
    const responses = await Promise.all([f.admin('POST', '/solo-jobs', race), f.admin('POST', '/solo-jobs', { ...race, machine_id: other })]);
    expect(responses.map(response => response.statusCode)).toEqual([200, 200]);
    expect(new Set(responses.map(response => response.json().job.id)).size).toBe(1);
    expect(responses.filter(response => response.json().replayed)).toHaveLength(1);
  });
  it('recovers client setup with both folder grants during an SSH job, then replays, updates, and cleans up', async () => {
    const f = await setup();
    intakeOpen(f.hub);
    const sourcePath = f.dest + '-source';
    const secondPath = f.dest + '-comparison';
    mkdirSync(sourcePath);
    mkdirSync(secondPath);
    writeFileSync(join(sourcePath, 'readme.txt'), 'approved source');
    writeFileSync(join(secondPath, 'readme.txt'), 'second approved source');
    let sshReady = true, clientReady = true, launches = 0, installs = 0;
    let closeJob!: () => void;
    const finishJob = new Promise<void>(resolve => { closeJob = resolve; });
    const pki = testCa('Temporary job update');
    const tls = createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => f.hub.fastify.server.emit('request', req, res));
    tls.listen(0, '127.0.0.1');
    await once(tls, 'listening');
    const origin = 'https://127.0.0.1:' + (tls.address() as { port: number }).port;
    const hubKey = putHub(f.home, { hubId: 'fixture', origin, caPem: pki.caPem, appKey: f.key });
    // The local grant is keyed by the exact paired hub identity in production.
    const grantEntry = addDestination(f.home, sourcePath, 'Project', { hubKey, sourceRead: true }).destination;
    const secondEntry = addDestination(f.home, secondPath, 'Comparison', { hubKey, sourceRead: true }).destination;
    const run = (plan: Awaited<ReturnType<typeof f.next>>['plan'], orderId: string, signal?: AbortSignal) => runSoloJob({
      home: f.home, hubKey, orderId, plan, signal, allowCleanup: () => true,
      sshPreflight: async () => sshReady ? { grant: { alias: 'fixture' } } : { problem: 'ssh_unreachable' },
      program: () => clientReady ? { file: 'fixture', prefix: [] } : null,
      fileAgent: async ({ source, secondSource, remote, workspace, sshStarted }) => {
        launches++;
        expect(remote?.alias).toBe('fixture');
        expect(projectReader(source).read('readme.txt')).toBe('approved source');
        if (!secondSource) return { folder_request: { path: secondPath, mode: 'read', reason: 'Compare the second project' } };
        expect(projectReader(secondSource).read('readme.txt')).toBe('second approved source');
        finishJobSshAttempt(sshStarted, beginJobSshAttempt(sshStarted, 'verify'), { exit: 0 });
        writeFileSync(join(workspace, 'result.txt'), 'complete');
        await finishJob;
        expect(signal?.aborted).toBe(false);
        return true;
      },
    });
    const stop = new AbortController();
    let worker: Promise<string> | undefined;
    let replayed = false;
    try {
      await f.checkIn(true, hubKey);
      const started = await f.admin('POST', '/solo-jobs', { ...f.input, brief: `Inspect "${sourcePath}"`, work_kind: 'files', ssh_target: 'fixture' });
      expect(started.statusCode, started.body).toBe(200);
      const { id } = started.json().job;
      const first = await f.next(true, true, true);
      await f.report(first.order.id, await run(first.plan, first.order.id));
      expect(launches).toBe(0);
      const folder = await f.admin('POST', `/solo-jobs/${id}/folder-decision`, {
        order: first.order.id, grant: { destination_id: grantEntry.id, approval: sourceAccess(grantEntry, hubKey).approval },
      });
      expect(folder.statusCode, folder.body).toBe(200);
      sshReady = false;
      const unreachable = await f.next(true, true, true);
      await f.report(unreachable.order.id, await run(unreachable.plan, unreachable.order.id));
      expect(launches).toBe(0);
      const recover = await f.admin('POST', `/solo-jobs/${id}/retry-ssh`, { order: unreachable.order.id });
      expect(recover.statusCode, recover.body).toBe(200);
      sshReady = true;
      const afterSsh = await f.next(true, true, true);
      await f.report(afterSsh.order.id, await run(afterSsh.plan, afterSsh.order.id));
      expect(launches).toBe(1);
      const waiting = (await f.admin('GET', '/solo-jobs')).json().jobs[0];
      expect(waiting).toMatchObject({ state: 'waiting_for_folder', folder_request: { path: secondPath, prior_path: sourcePath } });

      const other = f.hub.keys.createMachine('different-team-pc', null, sys).id;
      const otherKey = f.hub.keys.createAppKey({ machineId: other, appName: 'connector' }, sys).secret;
      const otherConnector = (method: 'GET' | 'POST', path: string, payload?: object) => f.hub.fastify.inject({
        method, url: `/connector/v1${path}`, payload, headers: { authorization: `Bearer ${otherKey}` },
      });
      expect((await otherConnector('POST', '/check-in', { version: '1.0.22' })).statusCode).toBe(200);
      const coordinator = f.hub.keys.createAgent('Fixture coordinator', null, sys);
      const createTeam = (name: string, machineId: string) => {
        const key = f.hub.keys.createSessionKey({ agentId: coordinator.id, label: name, machineId }, sys);
        const { id } = f.hub.teams.create({ name, goal: 'Respond to the operator', members: [{ agent_id: coordinator.id, role: 'coordinator', credential_id: key.credential.id }] }, sys);
        f.hub.teams.start(id, sys);
        return { id, key };
      };
      const teamA = createTeam('First fixture team', f.pc), teamB = createTeam('Second fixture team', other);
      const askA = await f.admin('POST', '/asks', { team_id: teamA.id, text: 'First fixture ask.' });
      const askB = await f.admin('POST', '/asks', { team_id: teamB.id, text: 'Second fixture ask.' });
      expect(askA.statusCode, askA.body).toBe(200);
      expect(askB.statusCode, askB.body).toBe(200);
      const askPc = (id: string) => f.hub.db.prepare(`SELECT machine_id FROM pc_actions a WHERE kind='deliver' AND EXISTS (
        SELECT 1 FROM json_each(a.payload,'$.items') i WHERE json_extract(i.value,'$.request.id')=?)`).get(id);
      expect(askPc(askA.json().request.id)).toEqual({ machine_id: f.pc });
      expect(askPc(askB.json().request.id)).toEqual({ machine_id: other });
      expect((await f.connector('GET', '/orders')).json().orders.filter((o: { kind: string }) => o.kind === 'deliver')).toHaveLength(1);
      expect((await otherConnector('GET', '/orders')).json().orders.filter((o: { kind: string }) => o.kind === 'deliver')).toHaveLength(1);

      const tokenA = await f.connector('POST', '/turn-tokens', { session_key: teamA.key.secret, run: 'first-ask-run' });
      const tokenB = await otherConnector('POST', '/turn-tokens', { session_key: teamB.key.secret, run: 'second-ask-run' });
      expect(tokenA.statusCode).toBe(200);
      expect(tokenB.statusCode).toBe(200);
      const reportB = (state: string) => otherConnector('POST', '/wake/report', { agent_id: coordinator.id, run: 'second-ask-run', state });
      expect((await reportB('running')).statusCode).toBe(200);
      expect((await f.admin('POST', `/teams/${teamB.id}/pause`, { reason: 'Fixture operator paused one team' })).statusCode).toBe(200);
      expect((await f.connector('POST', '/turn-tokens/renew', { token: tokenA.json().token })).statusCode).toBe(200);
      expect((await otherConnector('POST', '/turn-tokens/renew', { token: tokenB.json().token })).json().error).toBe('paused');
      expect((await f.admin('POST', `/keys/${teamB.key.credential.id}/revoke`, {})).statusCode).toBe(200);
      expect((await reportB('stopped')).statusCode).toBe(200);
      expect(f.hub.connector.wakeRuns(other)[0]).toMatchObject({ run_id: 'second-ask-run', state: 'stopped' });

      const secondGrant = { destination_id: secondEntry.id, approval: sourceAccess(secondEntry, hubKey).approval };
      expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: first.order.id, grant: secondGrant })).statusCode).toBe(409);
      expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: afterSsh.order.id, grant: { ...secondGrant, mode: 'edit' } })).statusCode).toBe(404);
      expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: afterSsh.order.id, grant: secondGrant })).statusCode).toBe(200);
      clientReady = false;
      const missing = await f.next(true, true, true);
      const unavailable = await run(missing.plan, missing.order.id);
      expect(unavailable).toEqual({ state: 'failed', result: { problem: 'client_setup_required' } });
      await f.report(missing.order.id, unavailable);
      expect(launches).toBe(1);
      expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ id, state: 'failed', retry_setup_order: missing.order.id });
      clientReady = true;
      expect(await run(missing.plan, missing.order.id)).toEqual(unavailable);
      const retryClient = () => f.admin('POST', `/solo-jobs/${id}/retry-setup`, { order: missing.order.id });
      expect((await retryClient()).json().job).toMatchObject({ id, state: 'queued' });
      expect((await retryClient()).statusCode).toBe(409);
      worker = runWorker({ home: f.home, signal: stop.signal, claudeJson: join(f.home, 'claude.json'), log: () => {}, deps: {
        noBridge: true, noStream: true, noSync: true, intervalMs: 40, exec: () => ({ status: 1, stdout: '', stderr: '' }),
        runSoloJob: async ({ plan, orderId, signal }: { plan: Parameters<typeof runSoloJob>[0]['plan']; orderId: string; signal?: AbortSignal }) => {
          const result = await run(plan, orderId, signal);
          const replay = await run(plan, orderId, signal);
          expect(replay).toEqual(result);
          expect(replay).toMatchObject({ state: 'done', result: {
            outputs: [{ name: 'result.txt', bytes: 8 }], ssh: { attempted: 1, verification: 'passed' },
          } });
          replayed = true;
          return replay;
        },
        updateTo: async () => { installs++; return { ok: true, source: 'hub' }; },
      } });
      await expect.poll(() => launches, { timeout: 5000 }).toBe(2);
      const [major, minor, patch] = CONNECTOR_VERSION.split('.').map(Number);
      const nextVersion = `${major}.${minor}.${patch + 1}`;
      expect((await f.admin('POST', '/connector/versions', { version: nextVersion })).statusCode).toBe(200);
      expect((await f.admin('POST', `/connector/versions/${nextVersion}/approve`)).statusCode).toBe(200);
      const ordered = await f.admin('POST', `/pcs/${f.pc}/actions`, { kind: 'update', version: nextVersion });
      expect(ordered.statusCode, ordered.body).toBe(200);
      const updateId = ordered.json().action.id;
      const updateAction = async () => (await f.admin('GET', `/pcs/${f.pc}/actions`)).json().actions.find((a: { id: string }) => a.id === updateId);
      await expect.poll(async () => (await updateAction()).state, { timeout: 5000 }).toBe('fetched');
      expect(installs).toBe(0);
      closeJob();
      await expect.poll(() => installs, { timeout: 5000 }).toBe(1);
      expect(await worker).toBe('restart');
      expect(launches).toBe(2);
      expect(replayed).toBe(true);
      expect(installs).toBe(1);
      expect(await updateAction()).toMatchObject({ state: 'fetched', result: { phase: 'awaiting_check_in' } });
      await f.connector('POST', '/check-in', { version: nextVersion });
      expect(await updateAction()).toMatchObject({ state: 'done' });
      expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: ['result.txt'] })).statusCode).toBe(200);
      const cleanup = await f.next(true, true);
      await f.report(cleanup.order.id, await run(cleanup.plan, cleanup.order.id));
      expect(existsSync(join(f.dest, id))).toBe(false);
      expect(readFileSync(join(f.dest, id + '-kept', 'result.txt'), 'utf8')).toBe('complete');
      expect(readFileSync(join(sourcePath, 'readme.txt'), 'utf8')).toBe('approved source');
      expect(readFileSync(join(secondPath, 'readme.txt'), 'utf8')).toBe('second approved source');
      expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
    } finally {
      closeJob();
      stop.abort();
      await worker;
      tls.closeAllConnections();
      await new Promise<void>(resolve => tls.close(() => resolve()));
    }
  }, 20_000);

  it('opens a new folder decision if the approved source changes during client setup recovery', async () => {
    const f = await setup();
    const path = f.dest + '-source';
    mkdirSync(path);
    const source = addDestination(f.home, path, 'Fixture source', { hubKey: 'fixture', sourceRead: true }).destination;
    await f.checkIn();
    const { id } = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', brief: `Inspect "${path}"` })).json().job;
    const run = (item: Awaited<ReturnType<typeof f.next>>, available: boolean) => runSoloJob({ home: f.home, hubKey: 'fixture',
      orderId: item.order.id, plan: item.plan, allowCleanup: () => true,
      program: () => available ? { file: 'fixture', prefix: [] } : null,
      fileAgent: async () => { throw new Error('The removed folder approval cannot launch a client'); },
    });
    const asked = await f.next(true);
    await f.report(asked.order.id, await run(asked, false));
    expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: asked.order.id,
      grant: { destination_id: source.id, approval: sourceAccess(source, 'fixture').approval },
    })).statusCode).toBe(200);
    const blocked = await f.next(true);
    await f.report(blocked.order.id, await run(blocked, false));
    renameSync(path, path + '-retired');
    mkdirSync(path);
    addDestination(f.home, path, 'Replacement source', { hubKey: 'fixture', sourceRead: true });
    await f.checkIn();
    expect((await f.admin('POST', `/solo-jobs/${id}/retry-setup`, { order: blocked.order.id })).statusCode).toBe(200);
    const retry = await f.next(true);
    const outcome = await run(retry, true);
    expect(outcome).toMatchObject({ state: 'done', result: { folder_request: { path }, unavailable: true } });
    await f.report(retry.order.id, outcome);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ id, state: 'waiting_for_folder', problem: 'source_unavailable' });
  });

  it('makes a disconnected PC job recoverable through explicit manual cleanup', async () => {
    const f = await setup();
    const { id } = (await f.admin('POST', '/solo-jobs', f.input)).json().job;
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { local_cleanup: true })).statusCode).toBe(409);
    const disconnected = await f.admin('POST', `/pcs/${f.pc}/disconnect`, {});
    expect(disconnected.statusCode, disconnected.body).toBe(200);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ id, state: 'failed', problem: 'pc_disconnected', local_cleanup: true }]);
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, {})).statusCode).toBe(409);
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { local_cleanup: true })).json().job.state).toBe('removed');
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
  });

  it('keeps the selection after a lost workspace and accepts explicit local confirmation only after the cleanup ends', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' })).json().job.id;
    const workspace = join(f.dest, id);
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'result.txt'), '42\n');
    const started = await f.next();
    await f.report(started.order.id, { state: 'done', result: { answer: 'Completed', outputs: [{ name: 'result.txt', bytes: 3 }] } });
    const accept = (data: object) => f.admin('POST', `/solo-jobs/${id}/accept`, data);
    await accept({ keep: ['result.txt'] });
    const cleanup = await f.next();
    expect((await accept({ local_cleanup: true })).statusCode).toBe(409);
    await f.report(cleanup.order.id, { state: 'failed', result: { problem: 'workspace_changed' } });
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      state: 'cleanup_pending', problem: 'workspace_changed', local_cleanup: true, keep_outputs: ['result.txt'], destination_id: f.input.destination_id,
    });
    expect((await accept({ local_cleanup: true })).json().job.state).toBe('removed');
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
    expect(readFileSync(join(workspace, 'result.txt'), 'utf8')).toBe('42\n');
  });

  it('shows an incompatible PC before launching and retries the same immutable SSH brief after the setup changes', async () => {
    const f = await setup();
    const input = { ...f.input, work_kind: 'files', ssh_target: 'fixture' };
    const legacy = await f.connector('POST', '/check-in', { version: '1.0.22', solo_job_opt_in: true,
      solo_files_opt_in: true, solo_ssh_opt_in: true, remote_cleanup: true, clients: [{ client: 'codex', version: '1.0.0' }],
      destinations: reportDestinations(f.home, true, 'fixture') });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().solo_ssh).toBeUndefined();
    expect((await f.admin('POST', '/solo-jobs', input)).statusCode).toBe(409);
    await f.checkIn(true);
    const id = (await f.admin('POST', '/solo-jobs', input)).json().job.id;
    const [order] = (await f.connector('GET', '/orders')).json().orders;
    const missing = await f.connector('POST', '/solo-job/plan', { job_id: id, order: order.id, file_jobs: true, ssh_jobs: true });
    expect(missing.statusCode).toBe(409);
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      state: 'failed', problem: 'requires_ssh_jobs', retry_setup_order: order.id, brief: f.input.brief,
    });
    const retry = () => f.admin('POST', `/solo-jobs/${id}/retry-setup`, { order: order.id });
    expect((await retry()).json().job).toMatchObject({ state: 'queued', problem: null });
    expect((await retry()).statusCode).toBe(409);
    const resumed = await f.next(false, true);
    expect(resumed.order.id).not.toBe(order.id);
    expect(resumed.plan).toMatchObject({ job_id: id, brief: f.input.brief, ssh_target: 'fixture', ssh_evidence: true });
  });

  it('expires unanswered folder approval and clears the brief while keeping the manual cleanup path', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' })).json().job.id;
    const initial = await f.next();
    await f.report(initial.order.id, { state: 'done', result: { folder_request: { path: f.dest + '-original', reason: 'Read project' } } });
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'waiting_for_folder',
      folder_request: { expires_at: expect.any(Number), order: initial.order.id } });
    f.hub.db.prepare('UPDATE solo_jobs SET folder_wait_deadline=? WHERE id=?').run(Date.now() - 1, id);
    expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: initial.order.id, grant: null })).statusCode).toBe(409);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      state: 'failed', problem: 'folder_approval_expired', brief: null, folder_request: null, local_cleanup: true,
    });
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { local_cleanup: true })).json().job.state).toBe('removed');
  });

  it('continues a text choice as Files on the same job, accepts once, and cleans the existing workspace', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', f.input)).json().job.id;
    const first = await f.next();
    expect(first.plan.text_actions).toBe(true);
    const run = (item: Awaited<ReturnType<typeof f.next>>) => runSoloJob({
      home: f.home, hubKey: 'fixture', orderId: item.order.id, plan: item.plan, allowCleanup: () => true, program: () => true,
      run: async () => ({ kind: 'needs_tools' }),
      fileAgent: async ({ text, workspace }) => { expect(text).toBe(f.input.brief); writeFileSync(join(workspace, 'result.txt'), '42\n'); return true; },
    });
    await f.report(first.order.id, await run(first));
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      id, problem: 'needs_tools', continue_order: first.order.id, continue_placement_current: true, brief: f.input.brief,
    });
    const convert = () => f.admin('POST', `/solo-jobs/${id}/continue`, { order: first.order.id, work_kind: 'files' });
    expect((await convert()).json().job).toMatchObject({ id, state: 'queued', work_kind: 'files', brief: f.input.brief });
    expect((await convert()).statusCode).toBe(409);
    const resumed = await f.next();
    await f.report(resumed.order.id, await run(resumed));
    expect(readFileSync(join(f.dest, id, 'result.txt'), 'utf8')).toBe('42\n');
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: [] })).statusCode).toBe(200);
    const cleanup = await f.next();
    await f.report(cleanup.order.id, await run(cleanup));
    expect(existsSync(join(f.dest, id))).toBe(false);
  });

  it('reports a replaced approval before offering a Files continuation and preserves the brief for a fresh placement', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', f.input)).json().job.id;
    const { order } = await f.next();
    await f.report(order.id, { state: 'failed', result: { problem: 'needs_tools' } });
    const before = (await f.admin('GET', '/solo-jobs')).json().jobs[0];
    expect(before.continue_placement_current).toBe(true);
    renameSync(f.dest, f.dest + '-old');
    mkdirSync(f.dest);
    addDestination(f.home, f.dest, 'Replacement workspace');
    await f.checkIn();
    expect((await f.admin('POST', `/solo-jobs/${id}/continue`, { order: order.id, work_kind: 'files' })).statusCode).toBe(409);
    const stale = (await f.admin('GET', '/solo-jobs')).json().jobs[0];
    expect(stale).toMatchObject({ id, continue_placement_current: false, brief: f.input.brief });
    expect(stale.approval).toBeUndefined();
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
    const resumed = await f.admin('POST', '/solo-jobs', { ...f.input, approval: reportDestinations(f.home, true)[0].approval,
      work_kind: 'files', start_key: 'new-files-job-recovery' });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json().job).toMatchObject({ work_kind: 'files', brief: f.input.brief });
  });

  it('passes a clarification along with its question and leaves the original operator brief unchanged', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', f.input)).json().job.id;
    const first = await f.next();
    const outcome = await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: first.order.id, plan: first.plan, allowCleanup: () => true, program: () => true,
      run: async () => ({ kind: 'needs_clarification', question: 'Which project should I inspect?' }) });
    await f.report(first.order.id, outcome);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      problem: 'needs_clarification', question: 'Which project should I inspect?', brief: f.input.brief,
    });
    expect((await f.admin('POST', `/solo-jobs/${id}/continue`, { order: first.order.id, clarification: 'The current demo.' })).statusCode).toBe(200);
    const resumed = await f.next();
    expect(resumed.plan).toMatchObject({
      brief: f.input.brief, continued_text: true, clarification: 'Question: Which project should I inspect?\nAnswer: The current demo.',
    });
    await f.report(resumed.order.id, await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: resumed.order.id, plan: resumed.plan,
      allowCleanup: () => true, program: () => true, run: async ({ text }) => {
        expect(text.startsWith(f.input.brief)).toBe(true);
        expect(text).toContain('Answer: The current demo.');
        return { kind: 'answer', answer: '7' };
      } }));
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'ready', answer: '7', brief: f.input.brief });
  });

  it('does not call an older connector’s SSH file result verified', async () => {
    const f = await setup();
    await f.checkIn(true);
    const id = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', ssh_target: 'fixture' })).json().job.id;
    const fetched = await f.next(false, true);
    await f.report(fetched.order.id, { state: 'done', result: { answer: 'Created 1 file.', outputs: [{ name: 'result.txt', bytes: 3 }] } });
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      id, state: 'failed', problem: 'ssh_verification_required', outputs: [{ name: 'result.txt', bytes: 3 }],
      ssh: { attempted: 0, failed: 0, unknown: 0, verification: 'unknown' },
    });
    expect(f.hub.db.prepare('SELECT state FROM pc_actions WHERE id=?').get(fetched.order.id)).toMatchObject({ state: 'failed' });
  });

  it('refuses to dispatch an SSH brief again after its preflight approval window expires', async () => {
    const f = await setup();
    await f.checkIn(true);
    const id = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', ssh_target: 'fixture' })).json().job.id;
    const first = await f.next(false, true);
    await f.report(first.order.id, { state: 'failed', result: { problem: 'ssh_approval_required' } });
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'waiting_for_ssh', retry_expires_at: expect.any(Number) });
    const ago = Date.now() - 3 * 24 * 60 * 60_000;
    f.hub.db.prepare('UPDATE pc_actions SET created_at=?,fetched_at=?,finished_at=?,expires_at=? WHERE id=?').run(ago, ago, ago, ago, first.order.id);
    expect((await f.admin('POST', `/solo-jobs/${id}/retry-ssh`, { order: first.order.id })).statusCode).toBe(409);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      state: 'failed', problem: 'ssh_approval_expired', brief: null, local_cleanup: true,
    });
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
  });

  it('retains the SSH uncertainty when an operator abandons an already-dispatched job', async () => {
    const f = await setup();
    await f.checkIn(true);
    const id = (await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', ssh_target: 'fixture' })).json().job.id;
    await f.next(false, true);
    expect((await f.admin('POST', `/solo-jobs/${id}/abandon`, {})).json().job).toMatchObject({
      state: 'failed', brief: null, local_cleanup: true, ssh: { attempted: 0, failed: 0, unknown: 0, verification: 'unknown' },
    });
  });
  it('abandons an unsent job immediately and keeps an already dispatched job visible for local cleanup', async () => {
    const f = await setup();
    const unsent = (await f.admin('POST', '/solo-jobs', f.input)).json().job;
    expect((await f.admin('POST', `/solo-jobs/${unsent.id}/abandon`, {})).json().job.state).toBe('removed');
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
    const sent = (await f.admin('POST', '/solo-jobs', { ...f.input, start_key: 'another-job-operation' })).json().job;
    const running = await f.next();
    expect((await f.admin('POST', `/solo-jobs/${sent.id}/abandon`, {})).json().job)
      .toMatchObject({ state: 'failed', problem: 'job_abandoned', brief: null, local_cleanup: true });
    expect((await f.connector('POST', `/orders/${running.order.id}/result`, { state: 'done', result: { answer: 'late' } })).statusCode).toBe(404);
    expect((await f.admin('POST', `/solo-jobs/${sent.id}/accept`, { local_cleanup: true })).json().job.state).toBe('removed');
  });

  it('expires unsent and handed-out jobs but only asks for local cleanup when the PC could have started', async () => {
    const f = await setup();
    const { id } = (await f.admin('POST', '/solo-jobs', f.input)).json().job;
    const running = await f.next();
    const unsent = (await f.admin('POST', '/solo-jobs', { ...f.input, start_key: 'expired-job-operation' })).json().job;
    f.hub.db.prepare('UPDATE pc_actions SET created_at=? WHERE id=(SELECT order_id FROM solo_jobs WHERE id=?)').run(Date.now() - 25 * 60 * 60_000, unsent.id);
    f.hub.db.prepare('UPDATE pc_actions SET fetched_at=? WHERE id=?').run(Date.now() - 25 * 60 * 60_000, running.order.id);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs)
      .toMatchObject([{ id, state: 'failed', problem: 'order_expired', brief: null, local_cleanup: true }]);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toHaveLength(1);
  });

  it('cleans earlier output after a temporary team resumes against a replaced workspace approval', async () => {
    const f = await setup();
    const sourcePath = f.dest + '-source';
    mkdirSync(sourcePath);
    const source = addDestination(f.home, sourcePath, 'Source', { hubKey: 'fixture', sourceRead: true }).destination;
    await f.checkIn();
    const created = await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', run_as: 'team' });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().job.id;
    const run = (item: Awaited<ReturnType<typeof f.next>>, fileTeam?: NonNullable<Parameters<typeof runSoloJob>[0]['fileTeam']>) =>
      runSoloJob({ home: f.home, hubKey: 'fixture', orderId: item.order.id, plan: item.plan, program: () => true, allowCleanup: () => true, fileTeam });
    const first = await f.next();
    const paused = await run(first, async ({ workspace }) => {
      writeFileSync(join(workspace, 'notes.txt'), 'notes');
      return { folder_request: { path: sourcePath, reason: 'Read project inputs' }, progress: { next: 1 } };
    });
    expect(paused.result).toMatchObject({ outputs: [{ name: 'notes.txt' }] });
    await f.report(first.order.id, paused);
    removeDestination(f.home, f.input.destination_id);
    addDestination(f.home, f.dest, 'Reapproved workspace');
    await f.checkIn();
    const grant = { destination_id: source.id, approval: sourceAccess(source, 'fixture').approval };
    expect((await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: first.order.id, grant })).statusCode).toBe(200);
    const resumed = await f.next();
    const refusal = await run(resumed, async () => { throw new Error('Must not launch'); });
    expect(refusal.result).toEqual({ problem: 'destination_changed' });
    await f.report(resumed.order.id, refusal);
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: [] })).statusCode).toBe(200);
    const cleanup = await f.next();
    expect(cleanup.plan.catalog).toEqual([{ name: 'notes.txt', bytes: 5 }]);
    const cleaned = await run(cleanup);
    expect(cleaned.state).toBe('done');
    await f.report(cleanup.order.id, cleaned);
    expect(existsSync(join(f.dest, id, 'notes.txt'))).toBe(false);
  });
  it('keeps an SSH job waiting without launching the client and retries the same immutable brief', async () => {
    const f = await setup();
    const input = { ...f.input, work_kind: 'files', ssh_target: 'fixture-server' };
    expect((await f.admin('POST', '/solo-jobs', input)).statusCode).toBe(409);
    expect((await f.checkIn(true)).json().solo_ssh).toBe(true);
    const started = await f.admin('POST', '/solo-jobs', input);
    expect(started.statusCode, started.body).toBe(200);
    const id = started.json().job.id;
    const first = await f.next(false, true);
    let allowed = false, launches = 0, checks = 0;
    const run = (item: Awaited<ReturnType<typeof f.next>>) =>
      runSoloJob({ home: f.home, hubKey: 'fixture', orderId: item.order.id, plan: item.plan, allowCleanup: () => true,
        program: () => { launches++; return true; },
        sshPreflight: async (_home: string, alias: string) => {
          expect(alias).toBe(input.ssh_target);
          checks++;
          return allowed ? { grant: { alias } } : { problem: 'ssh_approval_required' };
        },
        fileAgent: async ({ text, remote, workspace, sshStarted }) => {
          expect(text).toBe(input.brief);
          expect(remote.alias).toBe(input.ssh_target);
          finishJobSshAttempt(sshStarted, beginJobSshAttempt(sshStarted, 'verify'), { exit: 0 });
          writeFileSync(join(workspace, 'result.txt'), 'Fixture completed');
          return true;
        } });
    const blocked = await run(first);
    expect(blocked).toEqual({ state: 'failed', result: { problem: 'ssh_approval_required' } });
    expect(await run(first)).toEqual(blocked);
    expect(checks).toBe(1);
    expect(launches).toBe(0);
    await f.report(first.order.id, blocked);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({
      id, state: 'waiting_for_ssh', ssh_target: input.ssh_target, retry_order: first.order.id,
    });
    expect((await f.admin('GET', '/needs-you')).json().items).toContainEqual(expect.objectContaining({ kind: 'solo_ssh_access', summary: input.ssh_target }));
    const retry = () => f.admin('POST', `/solo-jobs/${id}/retry-ssh`, { order: first.order.id });
    allowed = true;
    expect((await retry()).json().job).toMatchObject({ id, state: 'queued' });
    expect((await retry()).statusCode).toBe(409);
    const resumed = await f.next(false, true);
    await f.report(resumed.order.id, await run(resumed));
    expect(launches).toBe(1);
    expect(checks).toBe(2);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'ready',
      ssh: { attempted: 1, failed: 0, unknown: 0, verification: 'passed' } });
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: [] })).json().job.ssh_target).toBeUndefined();
    const cleanup = await f.next(false, true);
    await f.report(cleanup.order.id, await run(cleanup));
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
  });

  it('runs once on the selected PC, accepts once, and hides only after cleanup is confirmed', async () => {
    const f = await setup();
    const start = () => f.admin('POST', '/solo-jobs', f.input);
    const first = await start();
    expect(first.statusCode, first.body).toBe(200);
    const id = first.json().job.id;
    expect((await start()).json().job.id).toBe(id);
    expect((await f.admin('POST', '/solo-jobs', { ...f.input, brief: 'Changed' })).statusCode).toBe(409);
    const { order, plan } = await f.next();
    expect(order.payload).toEqual({ operation: 'solo_start', job_id: id });
    expect(plan.brief).toBe(f.input.brief);
    const other = (await f.admin('POST', '/pcs', { name: 'another-pc' })).json().pc.id;
    const wrongKey = f.hub.keys.createAppKey({ machineId: other, appName: 'connector' }, sys).secret;
    expect((await f.hub.fastify.inject({ method: 'POST', url: '/connector/v1/solo-job/plan',
      headers: { authorization: `Bearer ${wrongKey}` }, payload: { job_id: id, order: order.id } })).statusCode).toBe(404);
    let runs = 0;
    const model = join(f.dest, 'fixture-model.mjs');
    writeFileSync(model, 'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({kind:"answer",answer:"7"})}}));\n'
      + 'console.log(JSON.stringify({type:"turn.completed"}));\n');
    const options = { home: f.home, hubKey: 'fixture', plan, orderId: order.id, allowCleanup: () => true,
      program: () => ({ file: process.execPath, prefix: [model] }),
      run: async (runOptions: Parameters<typeof answerOnly>[0]) => {
        expect(runOptions.text).toBe(f.input.brief);
        expect(existsSync(join(f.dest, id))).toBe(true);
        runs++;
        return answerOnly(runOptions);
      } };
    const answer = await runSoloJob(options);
    expect(await runSoloJob(options)).toEqual({ state: 'done', result: { answer: '7' } });
    expect(runs).toBe(1);
    queueResult(f.home, 'fixture', order.id, answer.state, answer.result);
    await f.report(order.id, answer);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'ready', answer: '7' }]);
    const accept = () => f.admin('POST', `/solo-jobs/${id}/accept`, {});
    await accept();
    await accept();
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'cleanup_pending', brief: null, answer: '7' }]);
    const work = join(f.dest, id);
    expect(existsSync(work)).toBe(true);
    const cleanup = await f.next();
    writeFileSync(join(work, 'unexpected.txt'), 'Keep this file.');
    const blocked = await runSoloJob({ home: f.home, hubKey: 'fixture', plan: cleanup.plan, allowCleanup: () => true });
    expect(blocked.result).toEqual({ problem: 'workspace_not_empty' });
    expect(existsSync(join(work, 'unexpected.txt'))).toBe(true);
    await f.report(cleanup.order.id, blocked);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'cleanup_pending', problem: 'workspace_not_empty', answer: '7' }]);
    renameSync(join(work, 'unexpected.txt'), join(f.dest, 'kept.txt'));
    await accept();
    const retry = await f.next();
    const completed = await runSoloJob({ home: f.home, hubKey: 'fixture', plan: retry.plan, allowCleanup: () => true });
    expect(completed).toEqual({ state: 'done', result: null });
    await f.report(retry.order.id, completed);
    expect(existsSync(work)).toBe(false);
    expect(pendingResults(f.home, 'fixture')).toEqual([]);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
    expect((f.hub.db.prepare('SELECT answer FROM solo_jobs WHERE id=?').get(id) as { answer: string | null }).answer).toBeNull();
    expect((await start()).json().job.state).toBe('removed');
    expect(f.hub.db.prepare('SELECT id FROM pc_actions WHERE id=?').get(order.id)).toBeUndefined();
    expect(existsSync(model)).toBe(true);
  });

  it('finishes interrupted cleanups once an empty workspace is already gone', async () => {
    const f = await setup();
    const created = await f.admin('POST', '/solo-jobs', f.input);
    const id = created.json().job.id;
    const { order, plan } = await f.next();
    const outcome = await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: order.id, plan,
      allowCleanup: () => true, program: () => true, run: async () => '7' });
    await f.report(order.id, outcome);
    await f.admin('POST', `/solo-jobs/${id}/accept`, {});
    const cleanup = await f.next();
    const receipt = join(f.home, 'solo-jobs', sha256('fixture').slice(0, 32), id + '.json');
    writeFileSync(receipt, JSON.stringify({ ...readJson(receipt), phase: 'removing' }));
    rmdirSync(join(f.dest, id));
    const retry = await runSoloJob({ home: f.home, hubKey: 'fixture', plan: cleanup.plan, allowCleanup: () => true });
    expect(retry).toEqual({ state: 'done', result: null });
    await f.report(cleanup.order.id, retry);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
  });

  it('keeps the answer after cleanup expires and clears it after local confirmation', async () => {
    const f = await setup();
    const id = (await f.admin('POST', '/solo-jobs', f.input)).json().job.id as string;
    const { order } = await f.next();
    await f.report(order.id, { state: 'done', result: { answer: '7' } });
    const accept = (data: object) => f.admin('POST', `/solo-jobs/${id}/accept`, data);
    expect((await accept({})).json().job).toMatchObject({ state: 'cleanup_pending', answer: '7' });
    f.hub.db.prepare("UPDATE pc_actions SET state='expired' WHERE json_extract(payload,'$.job_id')=? AND json_extract(payload,'$.operation')='solo_cleanup'").run(id);
    f.hub.connector.soloJobs.orderExpired();
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([
      { id, state: 'cleanup_pending', problem: 'order_expired', local_cleanup: true, answer: '7' },
    ]);
    expect((await accept({ local_cleanup: true })).json().job).toMatchObject({ state: 'removed', answer: null });
  });

  it('keeps only selected files and waits for the PC to return before removing the active job', async () => {
    const f = await setup();
    const response = await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' });
    expect(response.statusCode).toBe(200);
    const id = response.json().job.id;
    const { order, plan } = await f.next();
    expect((await f.connector('POST', '/solo-job/plan', { job_id: id, order: order.id })).statusCode).toBe(409);
    expect(plan.work_kind).toBe('files');
    const keepText = '7\n', dropText = 'scratch\n';
    const result = await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: order.id, plan,
      allowCleanup: () => true, program: () => true, fileAgent: async ({ workspace, text }) => {
        expect(text).toBe(f.input.brief);
        writeFileSync(join(workspace, 'result.txt'), keepText);
        writeFileSync(join(workspace, 'scratch.txt'), dropText);
        return true;
      } });
    expect(result).toEqual({ state: 'done', result: { answer: 'Created 2 files.', outputs: [
      { name: 'result.txt', bytes: keepText.length }, { name: 'scratch.txt', bytes: dropText.length },
    ] } });
    await f.report(order.id, result);
    const accept = (data: object) => f.admin('POST', `/solo-jobs/${id}/accept`, data);
    expect((await accept({})).statusCode).toBe(400);
    expect((await accept({ keep: ['other.txt'] })).statusCode).toBe(400);
    f.hub.db.prepare('UPDATE connector_reports SET last_check_in_at=0 WHERE machine_id=?').run(f.pc);
    expect((await accept({ keep: ['result.txt'] })).json().job.state).toBe('cleanup_pending');
    expect((await accept({ keep: ['scratch.txt'] })).statusCode).toBe(409);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'cleanup_pending', brief: null, answer: null }]);
    const work = join(f.dest, id), exported = join(f.dest, id + '-kept');
    expect(existsSync(work)).toBe(true);
    expect(existsSync(exported)).toBe(false);
    expect((await f.checkIn()).statusCode).toBe(200);

    const cleanup = await f.next();
    writeFileSync(join(work, 'unexpected.txt'), 'Leave me here.');
    const runCleanup = (p: typeof plan) => runSoloJob({ home: f.home, hubKey: 'fixture', plan: p, allowCleanup: () => true });
    const blocked = await runCleanup(cleanup.plan);
    expect(blocked.result).toEqual({ problem: 'outputs_changed' });
    await f.report(cleanup.order.id, blocked);
    expect(readFileSync(join(work, 'unexpected.txt'), 'utf8')).toBe('Leave me here.');
    expect(existsSync(exported)).toBe(false);
    unlinkSync(join(work, 'unexpected.txt'));
    mkdirSync(exported);
    writeFileSync(join(exported, 'unrelated.txt'), 'Keep me too.');
    await accept({});
    const collision = await f.next();
    const refused = await runCleanup(collision.plan);
    expect(refused.result).toEqual({ problem: 'export_failed' });
    expect(readFileSync(join(exported, 'unrelated.txt'), 'utf8')).toBe('Keep me too.');
    expect(readFileSync(join(work, 'result.txt'), 'utf8')).toBe(keepText);
    await f.report(collision.order.id, refused);
    renameSync(exported, exported + '-unrelated');

    await accept({});
    const retry = await f.next();
    const done = await runCleanup(retry.plan);
    expect(done).toEqual({ state: 'done', result: null });
    await f.report(retry.order.id, done);
    expect(readFileSync(join(exported, 'result.txt'), 'utf8')).toBe(keepText);
    expect(existsSync(join(exported, 'scratch.txt'))).toBe(false);
    expect(existsSync(work)).toBe(false);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
    expect(f.hub.db.prepare('SELECT outputs,keep_outputs FROM solo_jobs WHERE id=?').get(id)).toEqual({ outputs: null, keep_outputs: null });
  });

  it('asks before resolving or launching the client, binds the grant, and removes only that job’s live data', async () => {
    const f = await setup();
    const sourcePath = f.dest + ' project';
    const otherPath = f.dest + ' other';
    mkdirSync(sourcePath);
    mkdirSync(otherPath);
    const sourceDest = addDestination(f.home, sourcePath, 'Project', { hubKey: 'fixture', sourceRead: true }).destination;
    const other = addDestination(f.home, otherPath, 'Other', { hubKey: 'fixture', sourceRead: true }).destination;
    expect((await f.checkIn()).json().solo_folder_preflight).toBe(true);
    const brief = `Fix "${sourcePath}" with the retention canary.`;
    const start = () => f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files', brief });
    const id = (await start()).json().job.id;
    const first = await f.next(true);
    expect(first.plan.folder_preflight).toBe(true);
    let launches = 0, privateScratch = '';
    const run = (item: Awaited<ReturnType<typeof f.next>>) =>
      runSoloJob({ home: f.home, hubKey: 'fixture', orderId: item.order.id, plan: item.plan, allowCleanup: () => true,
        program: () => { launches++; return true; }, fileAgent: async ({ home, source, workspace }) => {
          expect(source.mode).toBe('edit');
          expect(source.canApply).toBe(false);
          privateScratch = home;
          writeFileSync(join(home, 'interrupted-review.txt'), 'retention canary');
          writeFileSync(join(workspace, 'keep.txt'), 'Keep this file.');
          writeFileSync(join(workspace, 'discard.txt'), 'retention canary');
          return true;
        } });
    const ask = await run(first);
    expect(ask.result).toMatchObject({ folder_request: { path: sourcePath, detected_destination: sourceDest.id } });
    expect(await run(first)).toEqual(ask);
    expect(launches).toBe(0);
    await f.report(first.order.id, ask);
    const grant = (d: typeof sourceDest) => f.admin('POST', `/solo-jobs/${id}/folder-decision`, {
      order: first.order.id, grant: { destination_id: d.id, approval: sourceAccess(d, 'fixture').approval, mode: 'edit' } });
    expect((await grant(other)).statusCode).toBe(404);
    expect((await grant(sourceDest)).statusCode).toBe(200);
    expect((await grant(sourceDest)).statusCode).toBe(409);
    const resumed = await f.next(true);
    expect(resumed.plan.folder_preflight).toBeUndefined();
    await f.report(resumed.order.id, await run(resumed));
    expect(launches).toBe(1);
    expect(existsSync(join(privateScratch, 'interrupted-review.txt'))).toBe(true);
    const before = join(f.dest, 'before.sqlite');
    f.hub.db.prepare('VACUUM INTO ?').run(before);
    expect(readFileSync(before).includes(Buffer.from('retention canary'))).toBe(true);
    expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: ['keep.txt'] })).statusCode).toBe(200);
    const cleanup = await f.next(true);
    const otherJob = (await f.admin('POST', '/solo-jobs', { ...f.input, start_key: 'unrelated-job-0001' })).json().job.id;
    await f.report(cleanup.order.id, await run(cleanup));
    expect((await run(cleanup)).state).toBe('done');
    expect((await f.connector('POST', `/orders/${cleanup.order.id}/result`, { state: 'done', result: null })).statusCode).toBe(404);
    expect(existsSync(privateScratch)).toBe(false);
    expect(readJson(join(privateScratch, '..', id + '.json'))).toEqual({ phase: 'clean' });
    expect(readFileSync(join(f.dest, id + '-kept', 'keep.txt'), 'utf8')).toBe('Keep this file.');
    expect(existsSync(join(f.dest, id + '-kept', 'discard.txt'))).toBe(false);
    expect((await start()).json().job).toMatchObject({ id, state: 'removed', brief: null, answer: null, review: null,
      team: null, outputs: [], destination_id: '', export_folder: null });
    expect(f.hub.db.prepare("SELECT json_extract(payload,'$.job_id') AS job FROM pc_actions WHERE machine_id=?").all(f.pc))
      .toEqual([{ job: otherJob }]);
    const after = join(f.dest, 'after.sqlite');
    f.hub.db.prepare('VACUUM INTO ?').run(after);
    expect(readFileSync(after).includes(Buffer.from('retention canary'))).toBe(false);
    expect(readFileSync(before).includes(Buffer.from('retention canary'))).toBe(true);
  });

  it('pauses for the agent’s folder request, checks the PC’s exact approval, and resumes only the current job', async () => {
    const f = await setup();
    const sourcePath = f.dest + '-source';
    mkdirSync(sourcePath);
    writeFileSync(join(sourcePath, 'readme.txt'), 'Keep the original.');
    writeFileSync(join(sourcePath, '.env'), 'protected');
    const payload = { ...f.input, work_kind: 'files', brief: `Read ${sourcePath} and write result.txt` };
    const result = await f.admin('POST', '/solo-jobs', payload);
    expect(result.statusCode).toBe(200);
    const id = result.json().job.id;
    const run = async (item: Awaited<ReturnType<typeof f.next>>, fileAgent: NonNullable<Parameters<typeof runSoloJob>[0]['fileAgent']>) =>
      runSoloJob({ home: f.home, hubKey: 'fixture', orderId: item.order.id, plan: item.plan,
        allowCleanup: () => true, program: () => true, fileAgent });
    const first = await f.next();
    const ask = { path: sourcePath, reason: 'Read project inputs' };
    await f.report(first.order.id, await run(first, async () => ({ folder_request: ask })));
    const waiting = (await f.admin('GET', '/solo-jobs')).json().jobs[0];
    expect(waiting).toMatchObject({ state: 'waiting_for_folder', folder_request: { ...ask, order: first.order.id } });
    const needs = await f.admin('GET', '/needs-you');
    expect(needs.json().items).toContainEqual(expect.objectContaining({ kind: 'solo_folder_access', summary: sourcePath }));
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
    const decide = (order: string, grant: object | null) => f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order, grant });
    expect((await decide(first.order.id, { destination_id: f.input.destination_id, approval: f.input.approval })).statusCode).toBe(409);
    mkdirSync(f.dest + '-other');
    const other = addDestination(f.home, f.dest + '-other', 'Other folder', { hubKey: 'fixture', sourceRead: true }).destination;
    await f.checkIn();
    const wrong = { destination_id: other.id, approval: sourceAccess(other, 'fixture').approval };
    expect((await decide(first.order.id, wrong)).statusCode).toBe(200);
    const mismatch = await f.next();
    const refused = await run(mismatch, async () => { throw new Error('Must not launch'); });
    expect(refused.result).toEqual({ folder_request: ask, unavailable: true, mismatch: true });
    await f.report(mismatch.order.id, refused);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'waiting_for_folder', problem: 'source_mismatch' });
    expect((await decide(first.order.id, null)).statusCode).toBe(409);

    const approved = addDestination(f.home, sourcePath, 'Local project', { hubKey: 'fixture', sourceRead: true }).destination;
    const grant = { destination_id: approved.id, approval: sourceAccess(approved, 'fixture').approval };
    expect((await decide(mismatch.order.id, grant)).statusCode).toBe(409);
    await f.checkIn();
    expect((await decide(mismatch.order.id, grant)).statusCode).toBe(200);
    expect((await decide(mismatch.order.id, grant)).statusCode).toBe(409);
    const resumed = await f.next();
    expect((await f.connector('POST', '/solo-job/plan', { job_id: id, order: resumed.order.id, file_jobs: true })).statusCode).toBe(409);
    let calls = 0;
    const completed = await run(resumed, async ({ source, text, workspace }) => {
      ++calls;
      expect(text).toBe(payload.brief);
      const project = projectReader(source);
      expect(project.list('')).toContain('readme.txt');
      expect(project.list('')).not.toContain('.env');
      expect(() => project.read('.env')).toThrow();
      expect(() => project.read('../outside.txt')).toThrow();
      expect(project.read('readme.txt')).toContain('Keep the original.');
      writeFileSync(join(workspace, 'result.txt'), 'Reviewed.');
      return true;
    });
    expect(calls).toBe(1);
    expect(completed.state).toBe('done');
    expect(await run(resumed, async () => { throw new Error('Must not relaunch'); })).toEqual(completed);
    await f.report(resumed.order.id, completed);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs[0]).toMatchObject({ state: 'ready', folder_request: null });
    await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: [] });
    const cleanup = await f.next();
    await f.report(cleanup.order.id, await run(cleanup, async () => false));
    expect(readFileSync(join(sourcePath, 'readme.txt'), 'utf8')).toBe('Keep the original.');
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
  });

  it('declines folder access without queueing another agent turn', async () => {
    const f = await setup();
    const response = await f.admin('POST', '/solo-jobs', { ...f.input, work_kind: 'files' });
    const id = response.json().job.id;
    const start = await f.next();
    const ask = { path: f.dest + '-other', reason: 'Read input' };
    await f.report(start.order.id, await runSoloJob({ home: f.home, hubKey: 'fixture', orderId: start.order.id,
      plan: start.plan, program: () => true, fileAgent: async () => ({ folder_request: ask }) }));
    const deny = await f.admin('POST', `/solo-jobs/${id}/folder-decision`, { order: start.order.id, grant: null });
    expect(deny.json().job).toMatchObject({ state: 'failed', problem: 'folder_denied', folder_request: null });
    expect((await f.connector('GET', '/orders')).json().orders).toEqual([]);
  });

  it('refuses a delayed start after a destination is replaced and reapproved', async () => {
    const f = await setup();
    const created = await f.admin('POST', '/solo-jobs', f.input);
    const id = created.json().job.id;
    renameSync(f.dest, f.dest + '-old');
    mkdirSync(f.dest);
    addDestination(f.home, f.dest, 'New approval');
    expect(reportDestinations(f.home, true)[0]).toMatchObject({ id: f.input.destination_id });
    expect(reportDestinations(f.home, true)[0].approval).not.toBe(f.input.approval);
    await f.checkIn();
    const { order, plan } = await f.next();
    const result = await runSoloJob({ home: f.home, hubKey: 'fixture', plan, allowCleanup: () => true,
      run: async () => { throw new Error('Must not start'); } });
    expect(result.result).toEqual({ problem: 'destination_changed' });
    await f.report(order.id, result);
    expect(existsSync(join(f.dest, id))).toBe(false);
  });
});
