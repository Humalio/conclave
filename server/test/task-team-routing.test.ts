import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { deliveryWhy } from '../src/connector/deliveryWhy.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const actor = { kind: 'system' as const, id: null };
let root: string, app: App;
type Order = { id: string; payload: { agent_id?: string; items?: { task?: string; notice: string }[]; operation?: string; team_id?: string } };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-team-route-'));
  mkdirSync(join(root, 'vault'));
  app = await buildApp(testConfig(root));
  await app.store.ready;
});

afterEach(async () => {
  await app?.close();
  rmSync(root, { force: true, recursive: true });
});

const shared = () => app.keys.createAgent('Fixture shared worker', null, actor).id;

function pc(name: string) {
  const { id } = app.keys.createMachine(name, null, actor);
  const { secret } = app.keys.createAppKey({ machineId: id, appName: 'connector' }, actor);
  app.connector.checkIn(id, { version: '1.0.22' });
  const http = (method: 'GET' | 'POST', path: string, payload?: object) => app.fastify.inject({
    method, url: `/connector/v1${path}`, payload, headers: { authorization: `Bearer ${secret}` },
  });
  const orders = async () => {
    const response = await http('GET', '/orders');
    expect(response.statusCode).toBe(200);
    return response.json().orders as Order[];
  };
  return { id, http, orders };
}

function team(name: string, agent: string, machineId: string, createdAt: number) {
  const key = app.keys.createSessionKey({ agentId: agent, label: 'Worker', machineId }, actor);
  const worker = key.credential.id;
  const coordinator = app.keys.createAgent(`Fixture coordinator ${name}`, null, actor);
  const lead = app.keys.createSessionKey({ agentId: coordinator.id, label: 'Coordinator', machineId }, actor).credential.id;
  app.db.prepare('UPDATE credentials SET created_at=? WHERE id=?').run(createdAt, worker);
  const { id } = app.teams.create({ name, goal: 'Respond', members: [
    { agent_id: coordinator.id, role: 'coordinator', credential_id: lead }, { agent_id: agent, role: 'worker', credential_id: worker },
  ] }, actor);
  app.teams.update(id, { coordinator_reviews: true }, actor);
  app.teams.start(id, actor);
  return { id, worker, secret: key.secret };
}

const assign = (teamId: string, agent: string, title: string) => app.teams.createByOperator(actor, { team_id: teamId, title, assignee: agent });
const bind = (key: string, machine: string | null) => app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(machine, key);
const orderFor = (orders: Order[], task: string) => orders.find(order => order.payload.items?.some(item => item.task === task));

describe('named task routing by team membership', () => {
  it('ends a scoped turn token after a round trip without disturbing manual or other-team runs', async () => {
    const agent = shared(), first = pc('fixture-token-first'), second = pc('fixture-token-second');
    const membership = team('Fixture token route', agent, first.id, Date.now() - 10_000);
    const other = team('Fixture separate route', agent, first.id, Date.now() - 5000);
    const task = assign(membership.id, agent, 'Keep the right running turn');
    const separate = assign(other.id, agent, 'Keep separate team running');
    const scope = { agent_id: agent, task: task.id }, separateScope = { agent_id: agent, task: separate.id };
    const firstOrders = await first.orders();
    const admit = async (target: typeof first, details: typeof scope, order: string, run = randomUUID()) => {
      const response = await target.http('POST', '/wake/admit', { ...details, order, run });
      expect(response.json()).toMatchObject({ state: 'admitted', task_token: true });
      return run;
    };
    const issue = (target: typeof first, secret: string, taskLaunch?: string) => target.http('POST', '/turn-tokens', {
      session_key: secret, run: `r-${randomUUID()}`, ...(taskLaunch ? { task_launch: taskLaunch } : {}),
    });
    const renew = (target: typeof first, token: string) => target.http('POST', '/turn-tokens/renew', { token });
    const expectRefusal = (response: Awaited<ReturnType<typeof issue>>) => {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: 'login_required' });
    };
    const who = (token: string) => app.fastify.inject({ method: 'POST', url: '/mcp',
      headers: { 'x-agent-hub-session': token, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_whoami', arguments: {} } },
    });
    const launch = await admit(first, scope, orderFor(firstOrders, task.id)!.id);
    const otherLaunch = await admit(first, separateScope, orderFor(firstOrders, separate.id)!.id);
    expectRefusal(await issue(first, other.secret, launch));
    expectRefusal(await issue(first, membership.secret, randomUUID()));
    const issued = await issue(first, membership.secret, launch);
    const manual = await issue(first, membership.secret);
    const distinct = await issue(first, other.secret, otherLaunch);
    for (const response of [issued, manual, distinct]) expect(response.statusCode).toBe(200);
    const token = issued.json().token, manualToken = manual.json().token, distinctToken = distinct.json().token;
    expect((await who(token)).json().result.structuredContent.agent_id).toBe(agent);
    expect((await renew(first, token)).statusCode).toBe(200);

    app.keys.setBinding(membership.worker, second.id, actor);
    const moved = app.connector.wakeAgain(agent, actor, task.id);
    const secondOrder = orderFor(await second.orders(), task.id)!;
    expect(secondOrder.id).toBe(moved.order);
    const newLaunch = await admit(second, scope, secondOrder.id);
    const next = await issue(second, membership.secret, newLaunch);
    expect(next.statusCode).toBe(200);
    expect((await who(next.json().token)).json().result.structuredContent.agent_id).toBe(agent);
    const oldUse = await who(token);
    expect(oldUse.json().result?.structuredContent?.agent_id).toBeUndefined();
    expect(JSON.stringify(oldUse.json())).toContain('This task wake is no longer assigned');
    expectRefusal(await renew(first, token));
    expect((await renew(first, manualToken)).statusCode).toBe(200);
    expect((await renew(first, distinctToken)).statusCode).toBe(200);

    app.keys.setBinding(membership.worker, first.id, actor);
    expectRefusal(await renew(first, token));
    expectRefusal(await issue(first, membership.secret, launch));
    expectRefusal(await renew(second, next.json().token));
    const returned = app.connector.wakeAgain(agent, actor, task.id);
    expect(orderFor(await first.orders(), task.id)?.id).toBe(returned.order);
    expect((await first.http('POST', '/wake/admit', { ...scope, order: returned.order!, run: launch })).json()).toEqual({ state: 'stale' });
    const freshLaunch = await admit(first, scope, returned.order!);
    const fresh = await issue(first, membership.secret, freshLaunch);
    expect(fresh.statusCode).toBe(200);
    expect((await first.http('POST', '/wake/settle', { agent_id: agent, run: freshLaunch, counters: null })).statusCode).toBe(200);
    expectRefusal(await renew(first, fresh.json().token));
    expect((await first.http('POST', '/wake/admit', { ...scope, order: returned.order!, run: freshLaunch })).json()).toEqual({ state: 'stale' });
  });

  it('keeps fetched and receipt-free work stale after the binding moves away and back', async () => {
    const agent = shared(), first = pc('fixture-round-first'), second = pc('fixture-round-second');
    const membership = team('Fixture route', agent, first.id, Date.now() - 10_000);
    const task = assign(membership.id, agent, 'Keep a fresh task route');
    const scope = { agent_id: agent, task: task.id };
    const original = orderFor(await first.orders(), task.id)!;
    const prior = (await first.http('POST', '/wake/validate', { ...scope, order: original.id })).json();
    expect(prior).toMatchObject({ state: 'ready', turn: expect.any(String) });
    expect(prior.route_epoch).toBeUndefined();

    bind(membership.worker, second.id);
    app.connector.wakeAgain(agent, actor, task.id);
    const moved = orderFor(await second.orders(), task.id)!;
    const secondScope = (await second.http('POST', '/wake/validate', { ...scope, order: moved.id })).json();
    expect(secondScope).toMatchObject({ state: 'ready', turn: prior.turn, route_epoch: 1 });
    expect((await second.http('POST', '/wake/check', scope)).json()).toMatchObject({
      held: [{ task: task.id, phase: 'queued' }], task_open: true,
    });
    expect((await second.http('POST', '/wake/check', { ...scope, route_epoch: 0 })).json()).toMatchObject({
      held: [], task_open: false,
    });
    const run = randomUUID();
    expect((await second.http('POST', '/wake/admit', { ...scope, order: moved.id, run, route_epoch: 1 })).json()).toMatchObject({ state: 'admitted' });
    app.connector.wakeReport(second.id, { agent_id: agent, state: 'running', task: task.id, run, route_epoch: 1 });

    bind(membership.worker, first.id);
    expect(app.connector.taskWakeRoute(agent, task.id)).toBe('waiting');
    const attempts = [{ ...scope, order: original.id }, { ...scope, turn: prior.turn }, { ...scope, turn: prior.turn, route_epoch: 0 }];
    for (const attempt of attempts) {
      expect((await first.http('POST', '/wake/validate', attempt)).json()).toEqual({ state: 'stale' });
      expect((await first.http('POST', '/wake/admit', { ...attempt, run: randomUUID() })).json()).toEqual({ state: 'stale' });
    }
    expect((await first.http('POST', '/wake/check', scope)).json()).toMatchObject({ held: [], task_open: false });
    expect((await second.http('POST', '/wake/admit', { ...scope, order: moved.id, run: randomUUID() })).json()).toEqual({ state: 'stale' });

    const retry = app.connector.wakeAgain(agent, actor, task.id);
    expect(orderFor(await first.orders(), task.id)?.id).toBe(retry.order);
    const current = (await first.http('POST', '/wake/validate', { ...scope, order: retry.order })).json();
    expect(current).toMatchObject({ state: 'ready', turn: prior.turn, route_epoch: 2 });
    const ownContinuation = { ...scope, turn: current.turn, route_epoch: current.route_epoch };
    expect((await first.http('POST', '/wake/validate', ownContinuation)).json()).toMatchObject({ state: 'ready' });
    expect((await first.http('POST', '/wake/admit', { ...ownContinuation, run: randomUUID() })).json()).toMatchObject({ state: 'admitted' });

    const replacementKey = app.keys.createSessionKey({ agentId: agent, label: 'Replacement', machineId: first.id }, actor).credential.id;
    app.db.prepare('UPDATE team_members SET credential_id=? WHERE team_id=? AND agent_id=?').run(replacementKey, membership.id, agent);
    app.db.prepare('UPDATE team_members SET credential_id=? WHERE team_id=? AND agent_id=?').run(membership.worker, membership.id, agent);
    expect((await first.http('POST', '/wake/validate', ownContinuation)).json()).toEqual({ state: 'stale' });
    expect((await first.http('POST', '/wake/validate', { ...scope, order: retry.order })).json()).toEqual({ state: 'stale' });
  });

  it('replaces an unhanded order on the original PC after a silent round trip', async () => {
    const agent = shared(), first = pc('fixture-queued-first'), second = pc('fixture-queued-second');
    const membership = team('Fixture queued route', agent, first.id, Date.now());
    const task = assign(membership.id, agent, 'Replace a stale queued order');
    const original = app.db.prepare("SELECT id FROM pc_actions WHERE state='queued' AND agent_id=? AND machine_id=?")
      .get(agent, first.id) as { id: string };
    bind(membership.worker, second.id);
    bind(membership.worker, first.id);
    expect(orderFor(await first.orders(), task.id)).toBeUndefined();
    const current = orderFor(await first.orders(), task.id)!;
    expect(current.id).not.toBe(original.id);
    expect((await first.http('POST', '/wake/validate', { agent_id: agent, task: task.id, order: current.id })).json())
      .toMatchObject({ state: 'ready', route_epoch: 2 });
  });

  it('resumes and admits each assignment on its team PC and checks access in the same place', async () => {
    const agent = shared(), first = pc('fixture-first'), second = pc('fixture-second');
    const teamA = team('First fixture team', agent, first.id, Date.now() - 10_000);
    const teamB = team('Second fixture team', agent, second.id, Date.now());
    app.teams.pause(teamA.id, 'admin', actor);
    const taskA = assign(teamA.id, agent, 'Resume a task');
    expect(orderFor(await first.orders(), taskA.id)).toBeUndefined();
    const taskB = assign(teamB.id, agent, 'Start a task');
    app.teams.resume(teamA.id, actor);

    const firstOrders = await first.orders(), secondOrders = await second.orders();
    expect(orderFor(firstOrders, taskB.id)).toBeUndefined();
    expect(orderFor(secondOrders, taskA.id)).toBeUndefined();
    const orderA = orderFor(firstOrders, taskA.id)!;
    expect(orderA.payload.items).toEqual([{ task: taskA.id, notice: 'task_assigned' }]);
    expect(orderFor(secondOrders, taskB.id)?.payload.items).toEqual([{ task: taskB.id, notice: 'task_assigned' }]);

    const task = { agent_id: agent, task: taskA.id, order: orderA.id };
    expect((await first.http('POST', '/wake/validate', task)).json()).toMatchObject({ state: 'ready' });
    expect((await second.http('POST', '/wake/validate', task)).json()).toEqual({ state: 'stale' });
    expect((await second.http('POST', '/wake/admit', { ...task, run: randomUUID() })).json()).toEqual({ state: 'stale' });
    expect((await first.http('POST', '/wake/admit', { ...task, run: randomUUID() })).json()).toMatchObject({ state: 'admitted' });
    const check = (anchor: typeof first) => anchor.http('POST', '/wake/check', { agent_id: agent });
    expect((await check(first)).json().held).toMatchObject([{ task: taskA.id }]);
    expect((await check(second)).json().held).toMatchObject([{ task: taskB.id }]);

    app.connector.wakeReport(second.id, { agent_id: agent, state: 'running', task: taskB.id, run: 'other-team-run' });
    expect(deliveryWhy(app.db, agent, taskA.id).waiting_behind).toBeNull();
    const access = app.connector.checkWorkAccess(agent, 'C:/Fixture/Work', teamA.id);
    expect((await second.orders()).some(order => order.payload.operation === 'work_access')).toBe(false);
    const order = (await first.orders()).find(candidate => candidate.payload.operation === 'work_access')!;
    expect(order.payload).toMatchObject({ agent_id: agent, team_id: teamA.id });
    expect((await first.http('POST', `/orders/${order.id}/result`, { state: 'done', result: { code: 'files_allowed' } })).statusCode).toBe(200);
    expect(await access).toEqual({ write: true, commands: false, reason: 'files_allowed' });
  });

  it('redirects an unhanded assignment, rejects a moved receipt and retries on the new team PC', async () => {
    const agent = shared(), first = pc('fixture-old'), replacement = pc('fixture-new'), other = pc('fixture-other-team');
    const teamA = team('First fixture team', agent, first.id, Date.now() - 10_000);
    team('Second fixture team', agent, other.id, Date.now());
    const task = assign(teamA.id, agent, 'Follow a repaired team binding');
    expect(app.connector.taskWakeRoute(agent, task.id)).toBe('connector');

    bind(teamA.worker, replacement.id);
    expect(orderFor(await first.orders(), task.id)).toBeUndefined();
    expect(orderFor(await other.orders(), task.id)).toBeUndefined();
    const handed = orderFor(await replacement.orders(), task.id)!;
    expect(handed).toBeDefined();
    const old = { task: task.id, agent_id: agent, order: handed.id };
    expect((await replacement.http('POST', '/wake/validate', old)).json()).toMatchObject({ state: 'ready' });

    bind(teamA.worker, first.id);
    expect((await replacement.http('POST', '/wake/validate', old)).json()).toEqual({ state: 'stale' });
    expect((await replacement.http('POST', '/wake/admit', { ...old, run: randomUUID() })).json()).toEqual({ state: 'stale' });
    expect((await replacement.http('POST', `/orders/${handed.id}/result`, { state: 'done' })).statusCode).toBe(200);
    expect(app.teams.turns.current(task.id)?.delivered_at).toBeNull();

    const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
    const cookie = login.cookies.map(c => `${c.name}=${c.value}`).join('; ');
    const retry = await app.fastify.inject({ method: 'POST', url: `/api/agents/${agent}/wake/again`,
      headers: { cookie, 'x-csrf-token': login.json().csrf }, payload: { task_id: task.id } });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ pc: first.id, task: task.id });
    expect(orderFor(await first.orders(), task.id)?.id).toBe(retry.json().order);

    bind(teamA.worker, null);
    expect(app.connector.taskWakeRoute(agent, task.id)).toBe('manual');
    expect(await app.connector.checkWorkAccess(agent, 'C:/Fixture/Work', teamA.id)).toMatchObject({ reason: 'no_connector' });
    expect(orderFor(await other.orders(), task.id)).toBeUndefined();
  });
});
