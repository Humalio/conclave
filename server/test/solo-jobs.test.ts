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
import { testCa } from './test-ca.mjs';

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
    solo_files_opt_in: true, ...(ssh ? { solo_ssh_opt_in: true } : {}), remote_cleanup: true, clients: [{ client: 'codex', version: '1.0.0' }], destinations: reportDestinations(home, true, hubKey) });
  expect((await checkIn()).json().solo_jobs).toBe(true);
  const approved = reportDestinations(home, true)[0];
  const input = { machine_id: pc, destination_id: approved.id, approval: approved.approval, client: 'codex', brief: '  Which is larger, 7 or 3?\r\n', start_key: 'test-job-operation-01' };
  const next = async (preflight = false, ssh = false) => {
    const response = await connector('GET', '/orders');
    expect(response.statusCode).toBe(200);
    const [order] = response.json().orders;
    expect(validateOrder(order).ok).toBe(true);
    const plan = await connector('POST', '/solo-job/plan', { job_id: order.payload.job_id, order: order.id, file_jobs: true, folder_jobs: true, team_jobs: true, ...(ssh ? { ssh_jobs: true } : {}), ...(preflight ? { folder_preflight: true, project_edits: true } : {}) });
    expect(plan.statusCode, plan.body).toBe(200);
    return { order, plan: plan.json() };
  };
  const report = async (id: string, outcome: { state: string; result: unknown }) => {
    const response = await connector('POST', `/orders/${id}/result`, outcome);
    expect(response.statusCode, response.body).toBe(200);
  };
  return { hub, home, dest, pc, key, admin, connector, checkIn, input, next, report };
}

describe('disposable Solo text jobs', () => {
  it('retains folder approval across SSH retry, finishes the job before an update, and cleans the workspace', async () => {
    const f = await setup();
    const sourcePath = f.dest + '-source';
    mkdirSync(sourcePath);
    writeFileSync(join(sourcePath, 'readme.txt'), 'approved source');
    let sshReady = true, launches = 0, installs = 0;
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
    const run = (plan: Awaited<ReturnType<typeof f.next>>['plan'], orderId: string, signal?: AbortSignal) => runSoloJob({
      home: f.home, hubKey, orderId, plan, signal, allowCleanup: () => true,
      sshPreflight: async () => sshReady ? { grant: { alias: 'fixture' } } : { problem: 'ssh_unreachable' },
      program: () => ({ file: 'fixture', prefix: [] }),
      fileAgent: async ({ source, remote, workspace }) => {
        launches++;
        expect(remote?.alias).toBe('fixture');
        expect(projectReader(source).read('readme.txt')).toBe('approved source');
        writeFileSync(join(workspace, 'result.txt'), 'complete');
        await finishJob;
        expect(signal?.aborted).toBe(false);
        return true;
      },
    });
    const stop = new AbortController();
    let worker: Promise<string> | undefined;
    try {
      await f.checkIn(true, hubKey);
      const started = await f.admin('POST', '/solo-jobs', { ...f.input, brief: `Inspect "${sourcePath}"`, work_kind: 'files', ssh_target: 'fixture' });
      expect(started.statusCode, started.body).toBe(200);
      const { id } = started.json().job;
      const first = await f.next(true, true);
      await f.report(first.order.id, await run(first.plan, first.order.id));
      expect(launches).toBe(0);
      const folder = await f.admin('POST', `/solo-jobs/${id}/folder-decision`, {
        order: first.order.id, grant: { destination_id: grantEntry.id, approval: sourceAccess(grantEntry, hubKey).approval },
      });
      expect(folder.statusCode, folder.body).toBe(200);
      sshReady = false;
      const unreachable = await f.next(true, true);
      await f.report(unreachable.order.id, await run(unreachable.plan, unreachable.order.id));
      expect(launches).toBe(0);
      const recover = await f.admin('POST', `/solo-jobs/${id}/retry-ssh`, { order: unreachable.order.id });
      expect(recover.statusCode, recover.body).toBe(200);
      sshReady = true;
      worker = runWorker({ home: f.home, signal: stop.signal, claudeJson: join(f.home, 'claude.json'), log: () => {}, deps: {
        noBridge: true, noStream: true, noSync: true, intervalMs: 40, exec: () => ({ status: 1, stdout: '', stderr: '' }),
        runSoloJob: ({ plan, orderId, signal }: { plan: Parameters<typeof runSoloJob>[0]['plan']; orderId: string; signal?: AbortSignal }) => run(plan, orderId, signal),
        updateTo: async () => { installs++; return { ok: true, source: 'hub' }; },
      } });
      await expect.poll(() => launches, { timeout: 5000 }).toBe(1);
      expect((await f.admin('POST', '/connector/versions', { version: '1.0.23' })).statusCode).toBe(200);
      expect((await f.admin('POST', '/connector/versions/1.0.23/approve')).statusCode).toBe(200);
      const ordered = await f.admin('POST', `/pcs/${f.pc}/actions`, { kind: 'update', version: '1.0.23' });
      expect(ordered.statusCode, ordered.body).toBe(200);
      const updateId = ordered.json().action.id;
      const updateAction = async () => (await f.admin('GET', `/pcs/${f.pc}/actions`)).json().actions.find((a: { id: string }) => a.id === updateId);
      await expect.poll(async () => (await updateAction()).state, { timeout: 5000 }).toBe('fetched');
      expect(installs).toBe(0);
      closeJob();
      await expect.poll(() => installs, { timeout: 5000 }).toBe(1);
      expect(await worker).toBe('restart');
      expect(launches).toBe(1);
      expect(installs).toBe(1);
      expect(await updateAction()).toMatchObject({ state: 'fetched', result: { phase: 'awaiting_check_in' } });
      await f.connector('POST', '/check-in', { version: '1.0.23' });
      expect(await updateAction()).toMatchObject({ state: 'done' });
      expect((await f.admin('POST', `/solo-jobs/${id}/accept`, { keep: [] })).statusCode).toBe(200);
      const cleanup = await f.next(true, true);
      await f.report(cleanup.order.id, await run(cleanup.plan, cleanup.order.id));
      expect(existsSync(join(f.dest, id))).toBe(false);
      expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
    } finally {
      closeJob();
      stop.abort();
      await worker;
      tls.closeAllConnections();
      await new Promise<void>(resolve => tls.close(() => resolve()));
    }
  }, 20_000);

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
        fileAgent: async ({ text, remote, workspace }) => {
          expect(text).toBe(input.brief);
          expect(remote.alias).toBe(input.ssh_target);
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
    expect((await runSoloJob(options)).result).toEqual({ problem: 'interrupted' });
    expect(runs).toBe(1);
    queueResult(f.home, 'fixture', order.id, answer.state, answer.result);
    await f.report(order.id, answer);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'ready', answer: '7' }]);
    const accept = () => f.admin('POST', `/solo-jobs/${id}/accept`, {});
    await accept();
    await accept();
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'cleanup_pending', brief: null, answer: null }]);
    const work = join(f.dest, id);
    expect(existsSync(work)).toBe(true);
    const cleanup = await f.next();
    writeFileSync(join(work, 'unexpected.txt'), 'Keep this file.');
    const blocked = await runSoloJob({ home: f.home, hubKey: 'fixture', plan: cleanup.plan, allowCleanup: () => true });
    expect(blocked.result).toEqual({ problem: 'workspace_not_empty' });
    expect(existsSync(join(work, 'unexpected.txt'))).toBe(true);
    await f.report(cleanup.order.id, blocked);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toMatchObject([{ state: 'cleanup_pending', problem: 'workspace_not_empty' }]);
    renameSync(join(work, 'unexpected.txt'), join(f.dest, 'kept.txt'));
    await accept();
    const retry = await f.next();
    const completed = await runSoloJob({ home: f.home, hubKey: 'fixture', plan: retry.plan, allowCleanup: () => true });
    expect(completed).toEqual({ state: 'done', result: null });
    await f.report(retry.order.id, completed);
    expect(existsSync(work)).toBe(false);
    expect(pendingResults(f.home, 'fixture')).toEqual([]);
    expect((await f.admin('GET', '/solo-jobs')).json().jobs).toEqual([]);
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
    expect(refused.result).toEqual({ folder_request: ask, unavailable: true });
    await f.report(mismatch.order.id, refused);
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
    expect((await run(resumed, async () => { throw new Error('Must not relaunch'); })).result).toMatchObject({ problem: 'interrupted' });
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
