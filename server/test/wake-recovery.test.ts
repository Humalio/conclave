import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';
import { createWake } from '../../deploy/client/connector/wake.mjs';
import { bindFolder } from '../../deploy/client/connector/registry.mjs';
import { ORDER_REASONS } from '../../deploy/client/connector/orders.mjs';
import { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';

const system = { kind: 'system' as const, id: null };

async function trial(mode: 'denial' | 'late', run: (w: any) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'runtime-proposal-'));
  const home = join(root, 'connector'), folder = join(root, 'seat'), barrier = join(root, 'allow-exit');
  for (const dir of [home, folder, join(root, 'vault')]) mkdirSync(dir);
  const app = await buildApp(testConfig(root));
  const client = new Client({ name: 'runtime-proposal', version: '1' });
  const hubId = 'local-probe';
  let wake: ReturnType<typeof createWake> | undefined;
  try {
    await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const origin = 'http://127.0.0.1:' + (app.fastify.server.address() as { port: number }).port;
    const { cookie, csrf } = await adminLogin(origin);
    const pc = app.keys.createMachine('test-pc', null, system);
    const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'conclave-connector', maxLiveSessions: 10 }, system);
    const agent = (label: string, role: 'coordinator' | 'worker' | 'reviewer', bound = false) => {
      const row = app.keys.createAgent(label, null, system);
      const key = app.keys.createSessionKey({ agentId: row.id, label, ...(bound ? { machineId: pc.id } : {}) }, system);
      return { agent_id: row.id, credential_id: key.credential.id, secret: key.secret, role };
    };
    const coordinator = agent('coordinator', 'coordinator', mode === 'late');
    const worker = agent('worker', 'worker', mode === 'denial');
    const alternate = agent('alternate', 'worker');
    const reviewer = agent('reviewer', 'reviewer');
    const target = mode === 'late' ? coordinator : worker;
    const team = app.teams.create({ name: 'Runtime probe', goal: 'Probe recovery', members: [coordinator, worker, alternate, reviewer] }, system);
    app.teams.start(team.id, system);
    const ca = 'e'.repeat(64), label = target.role;
    bindFolder(home, folder, { hubId, caSha256: ca, agent: label });
    const ctx = { hubKey: hubId, hub: { origin }, section: { hub_id: hubId, ca_sha256: ca, agents: { [label]: { session_key: target.secret } } }, auth: {}, wakeBudget: false };
    const exchange = async (method: string, route: string, headers: HeadersInit, body?: unknown) => {
      const r = await fetch(origin + route, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
      return { status: r.status, json: await r.json() };
    };
    const api = (method: string, route: string, body?: unknown) =>
      exchange(method, '/api' + route, { cookie, 'x-csrf-token': csrf }, body);
    const cn = (method: string, route: string, body?: unknown) =>
      exchange(method, '/connector/v1' + route, { authorization: 'Bearer ' + appKey.secret }, body);
    const checks: any[] = [];
    const prompts: string[] = [];
    let launches = 0;
    const script = mode === 'denial'
      ? "const fixed=require('node:fs').existsSync(" + JSON.stringify(barrier) + ");console.log(JSON.stringify({type:'result',session_id:'denied-turn',is_error:!fixed,permission_denials:fixed?[]:[{tool_name:'Write',tool_input:{file_path:'output.txt'}}]}))"
      : "const fs=require('node:fs');const gate=" + JSON.stringify(barrier) + ";const t=setInterval(()=>{if(fs.existsSync(gate)&&fs.readFileSync(gate,'utf8')==='release'){clearInterval(t);console.log(JSON.stringify({type:'result',session_id:'request-turn',is_error:false}));}},20);";
    const newWake = () => createWake({ home, deps: {
      bin: () => process.execPath,
      args: (_provider: string, { prompt }: { prompt: string }) => {
        prompts.push(prompt);
        launches++;
        return ['-e', script];
      },
      request: async (_hub: unknown, method: string, route: string, opts?: { body?: unknown }) => {
        const response = await cn(method, route.replace('/connector/v1', ''), opts?.body);
        if (route.endsWith('/wake/check')) checks.push(response.json);
        return response;
      },
    } });
    wake = newWake();
    const restart = async () => {
      await wake!.finishAll();
      wake = newWake();
      await wake.adopt(ctx);
      await wake.tick(ctx);
    };
    const checkIn = await cn('POST', '/check-in', { version: CONNECTOR_VERSION });
    expect(checkIn.status).toBe(200);
    ctx.wakeBudget = checkIn.json.token_wake_budget === true;
    const localRun = () => wake!.state(ctx.hubKey).agents[target.agent_id]?.run;
    const deliver = async (order: any) => {
      const result = await wake!.onDeliver(ctx, order, ORDER_REASONS);
      if (result.state === 'done') await cn('POST', '/orders/' + order.id + '/result', { state: 'done' });
      return result;
    };
    const drain = async () => {
      const orders = (await cn('GET', '/orders')).json.orders;
      expect(orders).toHaveLength(1);
      return deliver(orders[0]);
    };
    const settle = async () => {
      const stopAt = Date.now() + 5000;
      do {
        await wake!.tick(ctx);
        await wake!.finishAll();
        if (!localRun()) return;
        await delay(30);
      } while (Date.now() < stopAt);
      throw new Error('Fake child did not exit');
    };
    const mcp = async (name: string, args: Record<string, unknown> = {}) => {
      const turnToken = app.connector.issueTurn(pc.id, target.secret, 'test-turn').token;
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: { 'x-agent-hub-session': turnToken } } }));
      const result = await client.callTool({ name, arguments: args });
      await client.close();
      app.connector.revokeTurn(pc.id, turnToken);
      expect(result.isError).not.toBe(true);
      return result.structuredContent;
    };
    const ask = async (text: string) => {
      const response = await api('POST', '/asks', { team_id: team.id, text });
      expect(response.status).toBe(200);
      return response.json.request.id;
    };
    const get = async (request: string) => (await api('GET', '/asks/' + request)).json.request;
    await run({
      app, team, target, alternate, api, cn, mcp, ask, get, deliver, drain, localRun, settle, restart, checks, prompts,
      launches: () => launches,
      hold: () => writeFileSync(barrier, 'hold'),
      release: () => writeFileSync(barrier, 'release'),
    });
  } finally {
    writeFileSync(barrier, 'release');
    await wake?.stopFolder(folder, hubId);
    await wake?.finishAll();
    await client.close();
    await app.close();
  }
}

it('does not launch or acknowledge the new turn for an order fetched before reassignment away and back', async () => {
  await trial('denial', async ({ app, team, target, alternate, api, cn, deliver, launches }) => {
    const created = await api('POST', '/teams/' + team.id + '/tasks', { title: 'Build a tracker' });
    expect(created.status).toBe(200);
    const task = created.json.task;
    const assign = '/teams/' + team.id + '/tasks/' + task.id + '/reassign';
    expect((await api('POST', assign, { agent_id: target.agent_id })).status).toBe(200);
    const initialTurn = app.teams.turns.current(task.id)!.id;
    const older = (await cn('GET', '/orders')).json.orders[0];
    expect(older.payload.items).toEqual([{ notice: 'task_assigned', task: task.id }]);
    expect((await api('POST', assign, { agent_id: alternate.agent_id })).status).toBe(200);
    expect((await api('POST', assign, { agent_id: target.agent_id })).status).toBe(200);
    expect(app.teams.turns.current(task.id)?.id).not.toBe(initialTurn);
    await deliver(older);
    expect(launches()).toBe(0);
    expect(app.teams.turns.current(task.id)?.delivered_at).toBeNull();
    const outcome = app.db.prepare('SELECT state, result FROM pc_actions WHERE id=?').get(older.id);
    expect(outcome).toMatchObject({ state: 'failed', result: expect.stringContaining('stale_work') });
  });
});

it('allows a retry after the same worker started its queued task, without allowing the old order itself to run again', async () => {
  await trial('denial', async ({ app, team, target, api, cn, mcp }) => {
    const task = (await api('POST', '/teams/' + team.id + '/tasks', { title: 'Build a tracker' })).json.task;
    expect((await api('POST', '/teams/' + team.id + '/tasks/' + task.id + '/reassign', { agent_id: target.agent_id })).status).toBe(200);
    const initialTurn = app.teams.turns.current(task.id)!.id;
    const order = (await cn('GET', '/orders')).json.orders[0];
    await mcp('task_start', { task_id: task.id });
    const current = app.teams.turns.current(task.id)!;
    expect(current).toMatchObject({ phase: 'work' });
    const body = { agent_id: target.agent_id, task: task.id, turn: initialTurn };
    expect((await cn('POST', '/wake/validate', body)).json).toEqual({
      state: 'ready', turn: current.id, team_id: team.id, operator_brief: 'Build a tracker',
    });
    expect((await cn('POST', '/wake/validate', { ...body, order: order.id })).json).toEqual({ state: 'stale' });
  });
});

it('retries the same assigned task after a permission refusal and rejects Stop while the process is absent', async () => {
  await trial('denial', async ({ team, target, api, drain, localRun, settle, launches, release }) => {
    const created = await api('POST', '/teams/' + team.id + '/tasks', { title: 'Build a tracker' });
    expect(created.status).toBe(200);
    const task = created.json.task;
    expect((await api('POST', '/teams/' + team.id + '/tasks/' + task.id + '/reassign', { agent_id: target.agent_id })).status).toBe(200);
    expect(['open', 'reported']).toContain((await drain()).state);
    await settle();
    expect(localRun()).toBeFalsy();
    const path = '/agents/' + target.agent_id + '/wake';
    expect((await api('GET', path)).json.run.state).toBe('needs_approval');
    expect((await api('POST', path + '/stop', {})).status).toBe(409);
    release();
    const retry = await api('POST', path + '/again', {});
    expect(retry.status).toBe(200);
    expect(retry.json.task).toBe(task.id);
    expect(['open', 'reported']).toContain((await drain()).state);
    expect(launches()).toBe(2);
  });
});

it('gives a late request its own delivery and stops when the scripted worker reads nothing', async () => {
  await trial('late', async ({ ask, get, mcp, drain, localRun, settle, checks, prompts, launches, release }) => {
    const first = await ask('Check the totals.');
    expect((await drain()).state).toBe('reported');
    await mcp('request_reply', { request_id: first, text: 'Totals checked.', final: true });
    const second = await ask('Also check the dates.');
    expect((await drain()).state).toBe('open');
    expect(localRun().late ?? []).toHaveLength(0);
    release();
    await settle();
    expect(checks.map((check) => check.pending_requests)).toEqual([1, 1]);
    expect(launches()).toBe(2);
    expect(prompts[1]).toContain('request_list');
    expect((await get(first)).state).toBe('done');
    expect((await get(second)).state).toBe('sent');
  });
});

it('carries a pre-pause unread request into Resume after recreating the connector', async () => {
  await trial('late', async ({ team, api, cn, mcp, ask, get, deliver, drain, settle, restart, checks, prompts, launches, hold, release }) => {
    const first = await ask('Check the totals.');
    expect((await drain()).state).toBe('reported');
    await mcp('request_reply', { request_id: first, text: 'Totals checked.', final: true });
    const second = await ask('Also check the dates.');
    expect((await drain()).state).toBe('open');
    expect((await api('POST', '/teams/' + team.id + '/pause', { reason: 'Switching laptops' })).status).toBe(200);
    release();
    await settle();
    expect(checks.at(-1)).toMatchObject({ pending_requests: 0, paused: true });
    await restart();
    expect(launches()).toBe(1);
    expect((await get(second))).toMatchObject({ state: 'waiting', reason: 'team_paused' });
    expect((await cn('GET', '/orders')).json.orders).toEqual([]);
    expect((await api('POST', '/teams/' + team.id + '/resume', {})).status).toBe(200);
    const orders = (await cn('GET', '/orders')).json.orders;
    expect(orders).toHaveLength(1);
    expect(orders[0].payload.items).toEqual([{ notice: 'team_resumed' }, { notice: 'request' }]);
    hold();
    expect((await deliver(orders[0])).state).toBe('reported');
    expect(launches()).toBe(2);
    expect(prompts[1]).toContain('request_list');
    await mcp('request_reply', { request_id: second, text: 'Dates checked.', final: true });
    release();
    await settle();
    expect((await get(second)).state).toBe('done');
    expect(launches()).toBe(2);
  });
});

it('skips the separate launch when the running inbox already answered the late request', async () => {
  await trial('late', async ({ ask, get, mcp, drain, settle, launches, release }) => {
    const first = await ask('Check the totals.');
    expect((await drain()).state).toBe('reported');
    await mcp('request_reply', { request_id: first, text: 'Totals checked.', final: true });
    const second = await ask('Also check the dates.');
    expect((await drain()).state).toBe('open');
    await mcp('request_reply', { request_id: second, text: 'Dates checked.', final: true });
    release();
    await settle();
    expect((await get(second)).state).toBe('done');
    expect(launches()).toBe(1);
  });
});
