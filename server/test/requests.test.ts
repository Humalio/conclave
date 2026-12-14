/**
 * Requests (docs/workflow-reference.md, "Requests"): the operator asks a team, the recipient is woken at once (a paused team
 * holds it for the resume), and every answer links back to the one thread: a task, a question, a report or a reply. The
 * state follows from the links; a turn the request woke links its work without request_id when exactly one was open.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { CREATION_RECEIPT_KEEP_MS } from '../src/teams/teams.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';
import { scopeOf } from '../src/admin/scopes.js';
import { ASSISTANT_TAGS } from '../src/admin/assistantTags.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', cookie = '', csrf = '', appKey = '', connPc = '', connKey = '';
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
/** An MCP session: a login with the session key (through the given app key), or a turn token already issued. */
async function mcp(key: string, o: { secret?: string; token?: string }): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const token = o.token ?? ok(await c.callTool({ name: 'session_login', arguments: { session_key: o.secret } }) as Res).session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}
let n = 0;
/** A running team in its own project: coordinator, worker and reviewer, each logged in; the coordinator's key is on the connector PC. */
async function team(o: { teamRulesOnly?: boolean } = {}) {
  const name = `RQ${++n}`;
  const agent = async (label: string, machineId?: string) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label, ...(machineId ? { machineId } : {}) }, sys);
    if (!o.teamRulesOnly) app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, secret: k.secret, label: `${name}-${label}`, call: await mcp(machineId ? connKey : appKey, { secret: k.secret }) };
  };
  const [c, w, r] = [await agent('coord', connPc), await agent('worker'), await agent('rev')];
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  app.blueprint.ensureTeamProject(id);
  /** A connector turn of the coordinator, as a wake would start it. */
  const turn = async () => mcp(connKey, { token: app.connector.issueTurn(connPc, c.secret, `run-${++n}`).token });
  return { id, c, w, r, all: [c, w, r], turn };
}
/** Every delivery order of the agent, with its items. */
const orders = (agent: string) => (app.db.prepare("SELECT payload FROM pc_actions WHERE kind='deliver' AND agent_id=? ORDER BY created_at, rowid").all(agent) as { payload: string }[])
  .map((o) => JSON.parse(o.payload).items as { notice: string; task?: string; request?: { id: string; attempt: number } }[]);
/** Put the keys on a PC (where delivery orders go) that reported this connector version. */
const bindAll = (creds: string[], version = '1.0.10') => {
  const pc = `pc-rq-${++n}`;
  app.db.prepare("INSERT OR IGNORE INTO machines (id, name, status, created_at) VALUES (?, ?, 'active', ?)").run(pc, pc, Date.now());
  app.db.prepare('INSERT OR REPLACE INTO connector_reports (machine_id, version, first_check_in_at, last_check_in_at) VALUES (?, ?, ?, ?)').run(pc, version, Date.now(), Date.now());
  for (const c of creds) app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, c);
  return pc;
};
const notices = (agent: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY rowid').all(agent, kind) as { body: string }[]).map((x) => x.body);
const ask = async (team_id: string, words: string, agent_id?: string) => {
  const r = await api('POST', '/asks', { team_id, text: words, ...(agent_id ? { agent_id } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.request as { id: string; state: string; agent_id: string };
};
const get = async (id: string) => (await api('GET', `/asks/${id}`)).body.request as { state: string; reason: string | null; done_by: string | null; items: { type: string; id: string }[]; needs_you: Record<string, unknown>[] };
const linked = (table: 'tasks' | 'decisions', id: string) => (app.db.prepare(`SELECT request_id FROM ${table} WHERE id=?`).get(id) as { request_id: string | null }).request_id;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrq-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  const pc = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 120 }, sys).secret;
  connPc = (await api('POST', '/pcs', { name: 'connector-pc' })).body.pc.id as string;
  connKey = app.keys.createAppKey({ machineId: connPc, appName: 'conclave-connector', maxLiveSessions: 80 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('request retries and changes of attempt', () => {
  it('lists eligible Ask recipients and suppresses stale open-chat reports', async () => {
    const X = await team();
    for (const agent of X.all) app.keys.endTokens(agent.cred, 'test');
    const pc = bindAll([X.w.cred]);
    app.connector.checkIn(pc, { agents: [{ agent_id: X.w.id, state: 'open' }] });
    const recipients = async () => {
      const { status, body } = await api('GET', '/asks/recipients');
      expect(status).toBe(200);
      return body.recipients.filter((row: {team_id: string}) => row.team_id === X.id);
    };
    expect(await recipients()).toContainEqual({ team_id: X.id, team_name: app.teams.team(X.id)!.name,
      agent_id: X.w.id, agent_label: X.w.label, pc_name: pc, delivery: 'open_reported' });
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=1 WHERE machine_id=?').run(pc);
    expect(await recipients()).toContainEqual(expect.objectContaining({ agent_id: X.w.id, delivery: 'offline' }));
    app.db.prepare("UPDATE credentials SET status='suspended' WHERE id=?").run(X.w.cred);
    expect(await recipients()).not.toContainEqual(expect.objectContaining({ agent_id: X.w.id }));
    app.teams.pause(X.id, 'admin', sys);
    expect(await recipients()).toEqual([expect.objectContaining({ agent_id: X.c.id, delivery: 'paused' })]);
    expect(scopeOf('GET', '/api/asks/recipients')).toBe('admin');
  });

  it('wakes two teams on their respective PCs for concurrent Asks to the same coordinator', async () => {
    const agent = app.keys.createAgent('Coordinator on two PCs', null, sys);
    const keyOne = app.keys.createSessionKey({ agentId: agent.id, label: 'First binding', machineId: connPc }, sys);
    const keyTwo = app.keys.createSessionKey({ agentId: agent.id, label: 'Second binding' }, sys);
    const otherPc = bindAll([keyTwo.credential.id], '1.0.22');
    const otherAppKey = app.keys.createAppKey({ machineId: otherPc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    app.connector.checkIn(connPc, { version: '1.0.22', usage_opt_in: true });
    app.db.prepare('UPDATE credentials SET created_at=? WHERE id=?').run(Date.now() - 10_000, keyOne.credential.id);
    const make = async (label: string, credential_id: string) => {
      const { id } = app.teams.create({ name: label, goal: 'Respond',
        members: [{ agent_id: agent.id, role: 'coordinator', credential_id }] }, sys);
      app.teams.start(id, sys);
      expect((await api('PUT', `/teams/${id}/answer-only`, { enabled: true })).status).toBe(200);
      return id;
    };
    const firstTeam = await make('First binding team', keyOne.credential.id);
    const secondTeam = await make('Second binding team', keyTwo.credential.id);
    const recipients = (await api('GET', '/asks/recipients')).body.recipients;
    expect(recipients).toContainEqual(expect.objectContaining({ team_id: firstTeam, agent_id: agent.id, pc_name: 'connector-pc' }));
    expect(recipients).toContainEqual(expect.objectContaining({ team_id: secondTeam, agent_id: agent.id, pc_name: otherPc }));
    const first = 'First team question.', second = 'Second team question.';
    const [one, two] = await Promise.all([api('POST', '/asks', { team_id: firstTeam, text: first, answer_only: true }),
      api('POST', '/asks', { team_id: secondTeam, text: second, answer_only: true })]);
    expect(one.body.request).toMatchObject({ state: 'sent', reason: null });
    expect(two.body.request).toMatchObject({ state: 'sent', reason: null });
    const [ordersOne, ordersTwo] = [connPc, otherPc].map(pc => app.connector.fetchOrders(pc).filter(row => row.payload.agent_id === agent.id));
    expect(ordersOne).toHaveLength(1);
    expect(ordersTwo).toHaveLength(1);
    const [orderOne, orderTwo] = [ordersOne[0]!.id, ordersTwo[0]!.id];
    expect(app.connector.wakeCheck(connPc, agent.id).pending_requests).toBe(1);
    expect(app.connector.wakeCheck(otherPc, agent.id).pending_requests).toBe(1);
    const callOne = await mcp(connKey, { token: app.connector.issueTurn(connPc, keyOne.secret, randomUUID()).token });
    const callTwo = await mcp(otherAppKey, { token: app.connector.issueTurn(otherPc, keyTwo.secret, randomUUID()).token });
    for (const [call, own, remote] of [[callOne, one.body.request, two.body.request], [callTwo, two.body.request, one.body.request]] as const) {
      const inbox = await call('request_list');
      expect(ok(inbox).requests.map((r: { id: string }) => r.id)).toEqual([own.id]);
      expect(ok(inbox).notices.map((n: { body: string }) => n.body).join('\n')).toContain(own.text);
      expect(text(inbox)).not.toContain(remote.text);
      const wrongReply = await call('request_reply', { request_id: remote.id, text: 'Wrong PC', final: true });
      expect(wrongReply.isError).toBe(true);
    }
    for (const [pc, good, wrong, words] of [[connPc, orderOne, orderTwo, first], [otherPc, orderTwo, orderOne, second]] as const) {
      const start = (order: string) => app.connector.admitWake(pc, { agent_id: agent.id, order, run: randomUUID() });
      expect(start(wrong)).toEqual({ state: 'stale' });
      expect(start(good)).toMatchObject({ state: 'admitted' });
      expect(app.connector.answerOnlyPlan(pc, agent.id, wrong)).toEqual({ plan: null });
      const plan = app.connector.answerOnlyPlan(pc, agent.id, good).plan!;
      expect(plan.text).toBe(words);
      expect(app.connector.finishAnswerOnly(pc, { agent_id: agent.id, order: good, request_id: plan.id, attempt: plan.attempt, answer: 'Confirmed' }))
        .toEqual({ ok: true, replayed: false });
    }
    expect(await get(one.body.request.id)).toMatchObject({ state: 'done' });
    expect(await get(two.body.request.id)).toMatchObject({ state: 'done' });
  });

  it('waits for the selected team key, redirects an unhanded Ask, and retries a fetched Ask on the new PC', async () => {
    const agent = app.keys.createAgent('Moving Ask recipient', null, sys);
    const teamKey = app.keys.createSessionKey({ agentId: agent.id, label: 'Selected key' }, sys).credential;
    app.keys.createSessionKey({ agentId: agent.id, label: 'Other key', machineId: connPc }, sys);
    app.connector.checkIn(connPc, { version: '1.0.22' });
    const { id: team } = app.teams.create({ name: 'Moving Ask team', goal: 'Respond',
      members: [{ agent_id: agent.id, role: 'coordinator', credential_id: teamKey.id }] }, sys);
    app.teams.start(team, sys);
    const fetchFor = (pc: string) => app.connector.fetchOrders(pc).filter(row => row.payload.agent_id === agent.id);
    const queued = await ask(team, 'Queued on the selected key');
    expect(await get(queued.id)).toMatchObject({ state: 'waiting', reason: 'no_paired_pc' });
    expect(fetchFor(connPc)).toEqual([]);
    const move = (pc: string) => app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pc, teamKey.id);
    const otherPc = bindAll([teamKey.id], '1.0.22');
    expect(app.connector.wakeAgain(agent.id, sys, undefined, team).pc).toBe(otherPc);
    move(connPc);
    expect(fetchFor(otherPc)).toEqual([]);
    const old = fetchFor(connPc);
    expect(old).toHaveLength(1);
    move(otherPc);
    expect(app.connector.admitWake(connPc, { agent_id: agent.id, order: old[0]!.id, run: randomUUID() })).toEqual({ state: 'stale' });
    expect(fetchFor(otherPc)).toEqual([]);
    expect(await get(queued.id)).toMatchObject({ state: 'waiting', reason: 'request_pc_changed' });
    expect((await api('POST', `/asks/${queued.id}/retry`, { reopened_at: null })).body.request).toMatchObject({ state: 'sent' });
    expect(fetchFor(otherPc)).toHaveLength(1);
  });

  it('delivers an Ask automatically when its coordinator pairs the selected key', async () => {
    const agent = app.keys.createAgent('Coordinator awaiting pairing', null, sys);
    const key = app.keys.createSessionKey({ agentId: agent.id, label: 'Selected key' }, sys);
    const otherKey = app.keys.createSessionKey({ agentId: agent.id, label: 'Other key' }, sys).credential;
    const otherPc = bindAll([otherKey.id], '1.0.22');
    const { id: team } = app.teams.create({ name: 'Team awaiting pairing', goal: 'Respond',
      members: [{ agent_id: agent.id, role: 'coordinator', credential_id: key.credential.id }] }, sys);
    app.teams.start(team, sys);
    const request = await ask(team, 'Confirm the fixture is ready.');
    expect(await get(request.id)).toMatchObject({ state: 'waiting', reason: 'no_paired_pc' });
    app.connector.checkIn(otherPc, { version: '1.0.22' });
    expect(app.connector.fetchOrders(otherPc).filter(row => row.payload.agent_id === agent.id)).toEqual([]);

    app.keys.setBinding(key.credential.id, connPc, sys);
    const checkIn = () => fetch(`${base}/connector/v1/check-in`, { method: 'POST',
      headers: { authorization: `Bearer ${connKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ version: '1.0.22' }) });
    expect((await (await checkIn()).json()).orders).toBeGreaterThan(0);
    const deliveries = app.connector.fetchOrders(connPc).filter(row => row.payload.agent_id === agent.id);
    expect(deliveries.map(row => row.payload.items)).toEqual([[{ notice: 'request' }]]);
    expect(await get(request.id)).toMatchObject({ state: 'sent' });

    await checkIn();
    expect(orders(agent.id).flat().filter(item => item.request?.id === request.id)).toHaveLength(1);
    const turn = app.connector.issueTurn(connPc, key.secret, randomUUID()).token;
    const call = await mcp(connKey, { token: turn });
    expect(ok(await call('request_list')).requests.map((r: { id: string }) => r.id)).toEqual([request.id]);
    expect(ok(await call('request_reply', { request_id: request.id, text: 'Ready.', final: true })).state).toBe('done');
    expect(await get(request.id)).toMatchObject({ state: 'done' });
  });

  it('lets the operator immediately retry a seen Ask on the new PC without an automatic duplicate', async () => {
    const X = await team();
    app.connector.checkIn(connPc, { version: '1.0.22' });
    const request = await ask(X.id, 'Check the fixture status.');
    const fetchFor = (pc: string) => app.connector.fetchOrders(pc).filter(row => row.payload.agent_id === X.c.id);
    const handed = fetchFor(connPc);
    expect(handed).toHaveLength(1);
    const oldTurn = await X.turn();
    expect(ok(await oldTurn('request_list')).requests.map((r: { id: string }) => r.id)).toEqual([request.id]);
    const reply = { request_id: request.id, text: 'Fixture is green.', final: true };
    expect(ok(await oldTurn('request_reply', { ...reply, final: false })).state).toBe('seen');

    const newPc = bindAll([X.c.cred], '1.0.22');
    expect(await get(request.id)).toMatchObject({ state: 'waiting', reason: 'request_pc_changed', recovery: { action: 'retry' } });
    app.db.prepare('UPDATE pc_actions SET handed_at=? WHERE id=?').run(Date.now() - 3 * 60_000, handed[0]!.id);
    expect(fetchFor(connPc)).toEqual([]);
    expect(await get(request.id)).toMatchObject({ state: 'waiting', reason: 'request_pc_changed', recovery: { action: 'retry' } });
    expect((await oldTurn('request_reply', reply)).isError).toBe(true);
    app.teams.pause(X.id, 'admin', sys);
    app.teams.resume(X.id, sys);
    expect(app.requests.awaitingWake(X.c.id)).toEqual([]);
    expect(fetchFor(newPc).flatMap(row => row.payload.items)).not.toContainEqual({ notice: 'request' });

    const retried = await api('POST', `/asks/${request.id}/retry`, { reopened_at: null });
    expect(retried.status).toBe(200);
    expect(retried.body.request).toMatchObject({ state: 'sent', reopened_at: expect.any(Number) });
    expect(fetchFor(newPc).map(row => row.payload.items)).toEqual([[{ notice: 'request' }]]);
    expect(orders(X.c.id).at(-1)).toEqual([{ notice: 'request', request: { id: request.id, attempt: retried.body.request.reopened_at } }]);
  });

  it('keeps two asks to one coordinator in different team orders and explains a real budget denial on its own request', async () => {
    const coordinator = app.keys.createAgent('Shared Ask coordinator', null, sys);
    const session = app.keys.createSessionKey({ agentId: coordinator.id, label: 'Coordinator', machineId: connPc }, sys);
    const make = (name: string) => {
      const { id } = app.teams.create({ name, goal: 'Answer operators',
        members: [{ agent_id: coordinator.id, role: 'coordinator', credential_id: session.credential.id }] }, sys);
      app.teams.start(id, sys);
      return id;
    };
    const limited = make('Limited Asks'), ordinary = make('Ordinary Asks');
    app.connector.checkIn(connPc, { version: '1.0.22', usage_opt_in: true });
    const budget = app.connector.wakeBudget;
    budget.set(limited, { daily_input: 100, reserve_input: 20, max_launches: 1, max_turn_ms: 60_000 });
    const first = await ask(limited, 'Explain the first status.'), second = await ask(ordinary, 'Explain the second status.');
    const outgoing = app.connector.fetchOrders(connPc).filter((row) => row.payload.agent_id === coordinator.id);
    expect(outgoing).toHaveLength(2);
    const run = () => ({ agent_id: coordinator.id, run: randomUUID(), order: outgoing[0]!.id });
    expect(app.connector.admitWake(connPc, run())).toMatchObject({ state: 'admitted', input_cap: 20 });
    expect(app.connector.admitWake(connPc, run())).toMatchObject({ state: 'held', reason: 'launch_budget' });
    expect(await get(first.id)).toMatchObject({ state: 'waiting', reason: 'launch_budget', recovery: null });
    expect(app.connector.admitWake(connPc, { ...run(), order: outgoing[1]!.id })).toMatchObject({ state: 'admitted', input_cap: null });
    expect(await get(second.id)).toMatchObject({ state: 'sent', reason: null });
    budget.set(limited, null);
    expect(await get(first.id)).toMatchObject({ state: 'sent', reason: null });
  });

  it('reassigns an existing ask after departure and rejects the former recipient and stale retry', async () => {
    const make = (label: string, pc?: string) => {
      const agent = app.keys.createAgent(label, null, sys);
      const session = app.keys.createSessionKey({ agentId: agent.id, label, ...(pc ? { machineId: pc } : {}) }, sys);
      return { agent_id: agent.id, role: 'coordinator' as const, credential_id: session.credential.id };
    };
    const previous = make('Earlier recipient'), replacement = make('Replacement coordinator', connPc);
    const { id: team } = app.teams.create({ name: 'Ask recovery team', goal: 'Respond', members: [previous, replacement] }, sys);
    app.teams.start(team, sys);
    const intent = { team_id: team, agent_id: previous.agent_id, text: '  Keep the exact report\r\n', submission_key: 'persistent-reassign-fixture' };
    const made = await api('POST', '/asks', intent);
    expect(made.status).toBe(200);
    const request = made.body.request.id;
    expect(made.body.request).toMatchObject({ state: 'waiting', reason: 'no_paired_pc', recovery: { action: 'retry' }, text: intent.text });
    expect(app.requests.forAgent(previous.agent_id).map((r) => r.id)).toContain(request);
    app.teams.removeMember(team, previous.agent_id, sys);
    expect(app.requests.forAgent(previous.agent_id)).toEqual([]);
    expect(await get(request)).toMatchObject({ state: 'waiting', reason: 'recipient_unavailable',
      recovery: { action: 'reassign', recipient_id: replacement.agent_id } });
    const reopened_at = null, agent_id = replacement.agent_id;
    const sent = await api('POST', `/asks/${request}/retry`, { reopened_at, agent_id });
    expect(sent.status).toBe(200);
    expect(sent.body.request).toMatchObject({ id: request, agent_id, text: intent.text, reopened_at: expect.any(Number) });
    expect((await api('POST', `/asks/${request}/retry`, { reopened_at, agent_id })).status).toBe(409);
    expect((await api('POST', '/asks', intent)).body.request.id).toBe(request);
    expect(app.requests.forAgent(replacement.agent_id).map((r) => r.id)).toContain(request);
  });

  it('lets the operator retry the same ask when the agent read it but did not answer', async () => {
    const agent = app.keys.createAgent('Silent recipient', null, sys);
    const { credential } = app.keys.createSessionKey({ agentId: agent.id, label: 'Coordinator', machineId: connPc }, sys);
    const { id: team } = app.teams.create({ name: 'Unanswered Asks', goal: 'Respond',
      members: [{ agent_id: agent.id, role: 'coordinator', credential_id: credential.id }] }, sys);
    app.teams.start(team, sys);
    app.connector.checkIn(connPc, { version: '1.0.22' });
    const request = await ask(team, 'Check the fixture status.');
    const ago = Date.now() - 31 * 60_000;
    app.db.prepare('UPDATE requests SET created_at=?, updated_at=? WHERE id=?').run(ago, ago, request.id);
    app.db.prepare("UPDATE agent_notices SET delivered_at=? WHERE ref_id=? AND kind='request'").run(ago, request.id);
    expect(await get(request.id)).toMatchObject({ state: 'waiting', reason: 'no_reply', recovery: { action: 'retry' } });
    const retry = await api('POST', `/asks/${request.id}/retry`, { reopened_at: null });
    expect(retry.status).toBe(200);
    expect(retry.body.request).toMatchObject({ id: request.id, agent_id: agent.id, state: 'sent', reopened_at: expect.any(Number) });
    expect(app.connector.fetchOrders(connPc).filter((order) => order.payload.agent_id === agent.id)).toHaveLength(1);
  });

  it('attributes the first request-only wake and reserves capacity before admitting another', async () => {
    const X = await team();
    app.connector.checkIn(connPc, { version: '1.0.20', usage_opt_in: true });
    const request = await ask(X.id, 'Review the current report.');
    const order = app.connector.fetchOrders(connPc).find(row => row.kind === 'deliver' && row.payload.agent_id === X.c.id)!;
    const budget = app.connector.wakeBudget;
    budget.set(X.id, { daily_input: 100, reserve_input: 60, max_launches: 3, max_turn_ms: 60_000 });
    const first = { agent_id: X.c.id, run: randomUUID(), order: order.id };
    const second = { ...first, run: randomUUID() };
    expect(app.connector.admitWake(connPc, first)).toMatchObject({ state: 'admitted', input_cap: 60 });
    expect(app.connector.admitWake(connPc, first)).toMatchObject({ state: 'admitted' });
    expect(app.connector.admitWake(connPc, second)).toMatchObject({ state: 'held', reason: 'input_budget' });
    expect(budget.view(X.id)).toMatchObject({ reserved: 60, launches: 1, runs: [{ task_id: null, request_id: request.id }] });
    const counters = { input: 20, cache_read: 10, cache_write: 0, output: 4, reasoning: null };
    app.connector.settleWake(connPc, { ...first, counters });
    app.connector.settleWake(connPc, { ...first, counters: { ...counters, input: 99 } });
    expect(app.connector.admitWake(connPc, second)).toMatchObject({ state: 'admitted' });
    expect(budget.view(X.id)).toMatchObject({ input: 30, reserved: 60, launches: 2 });
  });

  it('admits ordinary work without caps when its team has no budget and usage is off', async () => {
    const X = await team();
    app.connector.checkIn(connPc, { version: '1.0.21', usage_opt_in: false });
    await ask(X.id, 'Review the current report.');
    const order = app.connector.fetchOrders(connPc).find(row => row.kind === 'deliver' && row.payload.agent_id === X.c.id)!;
    for (let i = 0; i < 3; i++) {
      expect(app.connector.admitWake(connPc, { agent_id: X.c.id, order: order.id, run: randomUUID() }))
        .toEqual({ state: 'admitted', input_cap: null, deadline: null });
    }
    expect(app.connector.wakeBudget.view(X.id)).toMatchObject({ config: null, launches: 0 });
  });

  it('routes status wakes for a shared coordinator to the team that asked', async () => {
    const coordinator = app.keys.createAgent('Shared status coordinator', null, sys);
    const session = app.keys.createSessionKey({ agentId: coordinator.id, label: 'Coordinator', machineId: connPc }, sys);
    const make = (name: string) => app.teams.create({ name, goal: 'Report progress',
      members: [{ agent_id: coordinator.id, role: 'coordinator', credential_id: session.credential.id }] }, sys).id;
    const first = make('First status team'), other = make('Another status team');
    app.teams.start(first, sys);
    app.teams.start(other, sys);
    const project = app.blueprint.ensureTeamProject(other);
    app.connector.checkIn(connPc, { version: '1.0.22', usage_opt_in: true });
    const budget = app.connector.wakeBudget;
    budget.set(first, { daily_input: 100, reserve_input: 60, max_launches: 3, max_turn_ms: 60_000 });
    app.blueprint.requestReport(project.id, null, { kind: 'operator', id: null }, { scope: 'team', teamId: other });
    app.connector.deliver(coordinator.id, { notice: 'status_request', team: first });
    const delivered = app.connector.fetchOrders(connPc).filter(o => o.payload.agent_id === coordinator.id);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.payload).not.toHaveProperty('team_scope');
    const admit = (index: number) => app.connector.admitWake(connPc, { agent_id: coordinator.id, order: delivered[index]!.id, run: randomUUID() });
    expect(admit(0)).toEqual({ state: 'admitted', input_cap: null, deadline: null });
    expect(admit(1)).toMatchObject({ state: 'admitted', input_cap: 60 });
    expect(budget.view(first)).toMatchObject({ launches: 1 });
  });

  it('allows one explicitly enabled connector answer and rejects an old attempt even after a lost response', async () => {
    const X = await team();
    app.connector.checkIn(connPc, { version: '1.0.20' });
    const created = await api('POST', '/asks', { team_id: X.id, text: 'Which total is greater, 3 or 2?', answer_only: true });
    const id = created.body.request.id;
    const find = (except?: string) => app.connector.fetchOrders(connPc)
      .find(row => row.kind === 'deliver' && row.payload.agent_id === X.c.id && row.id !== except)!;
    const order = find();
    expect(app.connector.answerOnlyPlan(connPc, X.c.id, order.id)).toEqual({ plan: null });
    expect((await api('PUT', '/teams/' + X.id + '/answer-only', { enabled: true })).status).toBe(200);
    const plan = app.connector.answerOnlyPlan(connPc, X.c.id, order.id).plan!;
    expect(plan).toMatchObject({ id, text: 'Which total is greater, 3 or 2?', attempt: 0 });
    expect(app.connector.answerOnlyPlan(connPc, X.w.id, order.id)).toEqual({ plan: null });
    await ask(X.id, 'Use the ordinary wake.');
    const ordinary = find(order.id);
    expect(app.connector.answerOnlyPlan(connPc, X.c.id, ordinary.id)).toEqual({ plan: null });
    app.connector.wakeBudget.set(X.id, { daily_input: 100, reserve_input: 60, max_launches: 3, max_turn_ms: 60_000 });
    expect(app.connector.admitWake(connPc, { agent_id: X.c.id, order: order.id, run: randomUUID(), answer_only: true }))
      .toEqual({ state: 'standard_wake' });
    expect(app.connector.wakeBudget.view(X.id).launches).toBe(0);
    app.connector.wakeBudget.set(X.id, null);
    const msg = { agent_id: X.c.id, order: order.id, request_id: id, attempt: 0, answer: '3' };
    expect(app.connector.finishAnswerOnly(connPc, msg)).toEqual({ ok: true, replayed: false });
    expect(app.connector.finishAnswerOnly(connPc, msg)).toEqual({ ok: true, replayed: true });
    expect((await get(id)).items.filter(item => item.type === 'reply')).toHaveLength(1);
    expect((await api('POST', '/asks/' + id + '/reopen')).status).toBe(200);
    expect(() => app.connector.finishAnswerOnly(connPc, msg)).toThrow(/earlier request attempt|no longer belongs/);
    const fresh = app.connector.fetchOrders(connPc).find(row => row.kind === 'deliver'
      && row.payload.agent_id === X.c.id && row.id !== order.id && row.id !== ordinary.id)!;
    expect(app.connector.answerOnlyPlan(connPc, X.c.id, fresh.id).plan?.attempt).toBeGreaterThan(0);
  });

  it.each([17, 1271, 31279])('delivers the current file across retries and a second operator view (seed %i)', async (seed) => {
    let random = seed;
    // Shuffle only events that can legitimately arrive in any order. Keep the seed in the test name.
    const interleave = async (steps: (() => Promise<void>)[]) => {
      while (steps.length) {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        const [step] = steps.splice(Math.floor(random / 2 ** 32 * steps.length), 1);
        await step!();
      }
    };
    const X = await team();
    const otherView = await adminLogin(base, 'admin', 'admin-password-long');
    const reload = async () => {
      const response = await fetch(`${base}/api/asks?team=${X.id}`, { headers: { cookie: otherView.cookie } });
      expect(response.status).toBe(200);
      const { requests } = await response.json() as { requests: { id: string; state: string }[] };
      expect(requests).toHaveLength(1);
      return requests[0]!;
    };
    const intent = { team_id: X.id, text: 'Deliver the current report and its README.', submission_key: `build-report-${seed}` };
    // The operator lost the response body and opens Requests again while the team is paused.
    bindAll(X.all.map(({ cred }) => cred));
    app.teams.pause(X.id, 'admin', sys);
    expect((await api('POST', '/asks', intent)).status).toBe(200);
    const request = await reload();
    expect(request.state).toBe('waiting');
    expect(orders(X.c.id)).toEqual([]);
    const retryAsk = async () => {
      const receipt = await api('POST', '/asks', intent);
      expect(receipt.status).toBe(200);
      expect(receipt.body.request.id).toBe(request.id);
    };
    await interleave([retryAsk, async () => { app.teams.resume(X.id, sys); }]);
    expect(orders(X.c.id).flat().filter(({ notice }) => notice === 'plan_request')).toHaveLength(1);

    const { task } = ok(await X.c.call('task_create', { team_id: X.id, request_id: request.id, title: 'Build report',
      reviewer: X.r.id, required_artifacts: ['README.md'], operator_request: { source: 'Requests', start_now: true } }));
    ok(await X.c.call('task_assign', { task_id: task.id, agent_id: X.w.id }));
    ok(await X.w.call('task_start', { task_id: task.id }));
    const first = { task_id: task.id, request_id: 'first-report', summary: 'First report',
      attachments: [{ path: 'README.md', content: '# First report' }] };
    const firstVersion = ok(await X.w.call('task_submit', first)).task.version;
    ok(await X.w.call('task_withdraw', { task_id: task.id }));
    const content = '# Corrected report';
    const second = { ...first, request_id: 'corrected-report', summary: 'Corrected report',
      attachments: [{ path: 'README.md', content }] };
    const currentVersion = ok(await X.w.call('task_submit', second)).task.version;
    const approval = { task_id: task.id, decision: 'approve', comments: 'Verified the README.' };
    await interleave([
      retryAsk,
      async () => { expect((await reload()).state).toBe('working'); },
      async () => { expect((await X.w.call('task_submit', first)).isError).toBe(true); },
      async () => { expect((await X.r.call('task_review', { ...approval, version: firstVersion })).isError).toBe(true); },
      async () => { expect(ok(await X.w.call('task_submit', second)).task.version).toBe(currentVersion); },
    ]);
    expect(app.taskAttachments.consoleView(task.id).rounds).toHaveLength(2);
    const question = ok(await X.c.call('team_ask', { team_id: X.id, request_id: request.id, question: 'Where should the report go?',
      options: [{ key: 'a', label: 'Archive' }, { key: 'b', label: 'Inbox' }] }));
    ok(await X.r.call('task_review', { ...approval, version: currentVersion }));
    ok(await X.c.call('task_complete', { task_id: task.id }));
    expect(ok(await X.c.call('request_reply', { request_id: request.id, text: 'Report drafted.', final: true })).state).toBe('needs_you');
    expect((await api('POST', `/decisions/${question.decision_id}/answer`, { option: 'a', options_version: 1 })).status).toBe(200);
    expect((await reload()).state).toBe('seen');
    ok(await X.c.call('request_reply', { request_id: request.id, text: 'Verified report ready for the archive.', final: true }));
    expect((await reload()).state).toBe('done');
    const download = await fetch(`${base}/api/tasks/${task.id}/attachments/submission/file?v=${app.teams.task(task.id)!.share_version}&path=README.md`,
      { headers: { cookie: otherView.cookie } });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(content);
  });

  it('uses one receipt across simultaneous retries and allows an intentional second Ask', async () => {
    const X = await team();
    const intent = { team_id: X.id, text: 'Review the totals.', submission_key: 'one-confirmation' };
    const outcomes = await Promise.all([api('POST', '/asks', intent), api('POST', '/asks', intent)]);
    expect(outcomes.map((r) => r.status)).toEqual([200, 200]);
    const id = outcomes[0]!.body.request.id;
    expect(outcomes[1]!.body.request.id).toBe(id);
    expect(notices(X.c.id, 'request')).toHaveLength(1);
    expect((await api('POST', '/asks', { ...intent, text: 'Check the dates' })).status).toBe(409);
    const edited = await api('POST', '/asks', { ...intent, text: 'Check the dates', recover_existing: true });
    expect(edited.status).toBe(200);
    expect(edited.body.request).toMatchObject({ id, text: intent.text });
    expect(notices(X.c.id, 'request')).toHaveLength(1);
    expect((await api('POST', '/asks', { ...intent, team_id: 'team-different-fixture', recover_existing: true })).status).toBe(409);
    expect((await api('POST', '/asks', { ...intent, agent_id: X.w.id, recover_existing: true })).status).toBe(409);
    expect((await api('POST', '/asks', { ...intent, answer_only: true, recover_existing: true })).status).toBe(409);
    const distinct = await api('POST', '/asks', { ...intent, submission_key: 'intentional-second-request' });
    expect(distinct.status).toBe(200);
    expect(distinct.body.request.id).not.toBe(id);
  });

  it('does not wake a returning PC for an ask the operator already closed', async () => {
    const X = await team();
    const pc = bindAll(X.all.map(({ cred }) => cred), '1.0.19');
    const closed = await ask(X.id, 'Review the outdated report.');
    await api('POST', `/asks/${closed.id}/close`);
    expect(app.connector.fetchOrders(pc).filter(order => order.kind === 'deliver')).toEqual([]);
    expect((await api('POST', `/asks/${closed.id}/reopen`)).status).toBe(200);
    expect(app.connector.fetchOrders(pc).filter(order => order.kind === 'deliver').map(order => order.payload.items))
      .toEqual([[{ notice: 'request' }]]);
  });

  it('keeps the active ask in a folded order and stops handing it out after both asks close', async () => {
    const X = await team();
    const pc = bindAll(X.all.map(({ cred }) => cred), '1.0.19');
    const first = await ask(X.id, 'Review the first report.');
    const second = await ask(X.id, 'Review the second report.');
    const orders = app.connector.fetchOrders(pc).filter(order => order.kind === 'deliver');
    expect(orders).toHaveLength(1);
    expect(orders[0]!.payload.items).toEqual([{ notice: 'request' }]);
    const makeDue = () => app.db.prepare('UPDATE pc_actions SET handed_at=? WHERE id=?').run(Date.now() - 180_000, orders[0]!.id);
    await api('POST', `/asks/${first.id}/close`);
    makeDue();
    expect(app.connector.fetchOrders(pc).filter(order => order.kind === 'deliver')).toEqual(orders);
    await api('POST', `/asks/${second.id}/close`);
    makeDue();
    expect(app.connector.fetchOrders(pc).filter(order => order.kind === 'deliver')).toEqual([]);
    // The order ends as expired with a fixed code beside its sentence.
    const ended = app.db.prepare('SELECT state, result FROM pc_actions WHERE id=?').get(orders[0]!.id) as { state: string; result: string };
    expect(ended.state).toBe('expired');
    expect(JSON.parse(ended.result)).toEqual({ code: 'request_closed', reason: 'The request was closed or reopened before delivery.' });
  });

  it('creates and links one task while two sessions retry the same creation', async () => {
    const X = await team();
    const request = await ask(X.id, 'Make the export.');
    await ask(X.id, 'Also check the dates.');
    const first = await X.turn(), second = await X.turn();
    const args = { team_id: X.id, request_id: request.id, creation_key: 'build-export-once', title: 'Build export',
      attachments: [{ path: 'example.txt', content: 'Synthetic example.' }] };
    const results = (await Promise.all([first('task_create', args), second('task_create', args)])).map(ok);
    expect(results[0].task.id).toBe(results[1].task.id);
    expect(results.filter((value) => value.replayed)).toHaveLength(1);
    expect((await get(request.id)).items).toMatchObject([{ type: 'task', id: results[0].task.id }]);
    expect((await first('task_create', { ...args, title: 'Different task' })).isError).toBe(true);
  });

  it('forgets a creation key 30 days after its task was created, and keeps a newer one', async () => {
    const X = await team();
    const turn = await X.turn();
    const make = async (key: string) => ok(await turn('task_create', { team_id: X.id, creation_key: key, title: 'Keyed ' + key })).task.id as string;
    const old = await make('old-key'), fresh = await make('fresh-key');
    const keys = () => (app.db.prepare('SELECT mutation_key FROM task_creation_receipts WHERE team_id=? ORDER BY mutation_key').all(X.id) as { mutation_key: string }[]).map((r) => r.mutation_key);
    expect(keys()).toEqual(['fresh-key', 'old-key']);
    app.db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(Date.now() - CREATION_RECEIPT_KEEP_MS - 1000, old);
    app.teams.tick(true);
    expect(keys()).toEqual(['fresh-key']);
    expect(app.teams.task(old)).toBeTruthy();
    expect(app.teams.task(fresh)).toBeTruthy();
  });

  it('refuses to link a staged task to a request reopened before the attachment finished staging', async () => {
    const X = await team();
    const request = await ask(X.id, 'Validate the export.');
    const args = { team_id: X.id, request_id: request.id, creation_key: 'export-with-file', title: 'Validate export',
      attachments: [{ path: 'example.txt', content: 'Synthetic staged file.' }] };
    const { promise: entered, resolve: staging } = Promise.withResolvers<void>();
    const { promise: barrier, resolve: release } = Promise.withResolvers<void>();
    const put = app.store.putBlob.bind(app.store);
    const staged = vi.spyOn(app.store, 'putBlob').mockImplementationOnce(async (...input) => {
      staging();
      await barrier;
      return put(...input);
    });
    const call = X.c.call('task_create', args);
    try {
      await entered;
      expect((await api('POST', '/asks/' + request.id + '/close')).status).toBe(200);
      expect((await api('POST', '/asks/' + request.id + '/reopen')).status).toBe(200);
    } finally { release(); staged.mockRestore(); }
    const stale = await call;
    expect(stale.isError).toBe(true);
    expect(text(stale)).toMatch(/reopened this request/);
    expect((await get(request.id)).items).toEqual([]);
    const next = ok(await X.c.call('task_create', args));
    expect((await get(request.id)).items).toMatchObject([{ type: 'task', id: next.task.id }]);
  });

  it('protects reopened work from old replies and delayed Close, Reopen and Undo actions', async () => {
    const X = await team();
    const r = await ask(X.id, 'Confirm the export.');
    const path = '/asks/' + r.id;
    ok(await X.c.call('request_reply', { request_id: r.id, text: 'First export checked.', final: true }));
    const old = (await api('GET', path)).body.request;
    const current = (await api('POST', path + '/reopen', { done_at: old.done_at })).body.request;
    expect(current.reopened_at).toBeGreaterThan(old.done_at);
    expect((await api('POST', path + '/close', { reopened_at: null })).status).toBe(409);
    const stale = await X.c.call('request_reply', { request_id: r.id, text: 'Delayed confirmation.', final: true });
    expect(stale.isError).toBe(true);
    expect(text(stale)).toMatch(/current reopened_at/);
    const open = ok(await X.c.call('request_list')).requests[0];
    ok(await X.c.call('request_reply', { request_id: r.id, text: 'Current export checked.', final: true, reopened_at: open.reopened_at }));
    expect((await get(r.id)).state).toBe('done');
    expect((await api('POST', path + '/reopen', { done_at: old.done_at })).status).toBe(409);

    await api('POST', path + '/reopen');
    const dismissed = (await api('POST', path + '/dismiss')).body.request;
    const undo = { reopen: true, dismissed_at: dismissed.dismissed_at };
    const restored = (await api('POST', path + '/restore', undo)).body.request;
    ok(await X.c.call('request_reply', { request_id: r.id, text: 'New export checked.', final: true, reopened_at: restored.reopened_at }));
    const before = notices(X.c.id, 'request').length;
    expect((await api('POST', path + '/restore', undo)).body.request.state).toBe('done');
    expect(notices(X.c.id, 'request')).toHaveLength(before);
    const secondDismissal = (await api('POST', path + '/dismiss')).body.request;
    expect(secondDismissal.dismissed_at).toBeGreaterThan(dismissed.dismissed_at);
    expect((await api('POST', path + '/restore', undo)).status).toBe(409);
    const visible = (await api('POST', path + '/reopen')).body.request;
    expect(visible.dismissed_at).toBeNull();
    expect((await api('GET', '/asks?team=' + X.id)).body.requests.map((row: { id: string }) => row.id)).toEqual([r.id]);
  });

  it('holds a final reply behind an open question, an information request and a corrected decision', async () => {
    const X = await team();
    const r = await ask(X.id, 'Export this in the format I confirm.');
    const question = ok(await X.c.call('team_ask', { team_id: X.id, request_id: r.id, question: 'Choose a format.',
      options: [{ key: 'a', label: 'CSV' }, { key: 'b', label: 'JSON' }], recommended: 'a' }));
    const path = '/decisions/' + question.decision_id;
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'CSV ready.', final: true })).state).toBe('needs_you');
    expect((await api('POST', path + '/more-info', { note: 'What opens in a spreadsheet?' })).status).toBe(200);
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'decision_needs_info', needs_you: [] });
    const corrected = ok(await X.c.call('team_ask_update', { decision_id: question.decision_id, context: 'CSV opens as a table.',
      options: [{ key: 'a', label: 'CSV with headings' }, { key: 'b', label: 'JSON' }] }));
    expect(corrected).toMatchObject({ status: 'open', options_version: 2 });
    expect((await api('POST', path + '/answer', { option: 'a', options_version: 1 })).status).toBe(409);
    ok(await X.c.call('team_ask_update', { decision_id: question.decision_id, relayed_answer: 'Use CSV', chosen: 'a', source: 'Local chat' }));
    expect((await get(r.id)).state).toBe('needs_you');
    expect((await api('POST', path + '/overturn', { option: 'b' })).status).toBe(200);
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'decision_corrected' });
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'Corrected to JSON.', final: true })).state).toBe('done');
  });

  it('does not validate a premature result when the operator answers in another tab later', async () => {
    const X = await team();
    const r = await ask(X.id, 'Use the export format I confirm.');
    const q = ok(await X.c.call('team_ask', { team_id: X.id, request_id: r.id, question: 'Choose a format.',
      options: [{ key: 'a', label: 'CSV' }, { key: 'b', label: 'JSON' }], recommended: 'a' }));
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'CSV is ready.', final: true })).state).toBe('needs_you');
    expect((await api('POST', '/decisions/' + q.decision_id + '/answer', { option: 'b', options_version: 1 })).status).toBe(200);
    expect((await get(r.id)).state).toBe('seen');
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'JSON is ready.', final: true })).state).toBe('done');
  });

  it.each([
    { action: 'answer', body: { option: 'b' }, relayed: false, waiting: 'seen' },
    { action: 'decline', body: { note: 'Ask the destination owner.' }, relayed: false, waiting: 'seen' },
    { action: 'confirm', body: {}, relayed: true, waiting: 'seen' },
    { action: 'overturn', body: { option: 'b' }, relayed: true, waiting: 'waiting' },
  ])('does not validate a premature result when the $action arrives in the same millisecond', async ({ action, body, relayed, waiting }) => {
    const X = await team();
    const r = await ask(X.id, 'Use the export format the operator settles.');
    const frozen = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const q = ok(await X.c.call('team_ask', { team_id: X.id, request_id: r.id, question: 'Choose a format.',
        options: [{ key: 'a', label: 'CSV' }, { key: 'b', label: 'JSON' }], recommended: 'a' }));
      if (relayed) ok(await X.c.call('team_ask_update', { decision_id: q.decision_id, relayed_answer: 'Use CSV', chosen: 'a', source: 'Local chat' }));
      expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'CSV is ready.', final: true })).state).toBe('needs_you');
      expect((await api('POST', '/decisions/' + q.decision_id + '/' + action, body)).status).toBe(200);
      expect((await get(r.id)).state).toBe(waiting);
      expect(app.requests.get(r.id).items).toContainEqual(expect.objectContaining({ type: 'reply', text: 'CSV is ready.', final: true }));
      expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'The current outcome follows the settled choice.', final: true })).state).toBe('done');
    } finally { frozen.mockRestore(); }
  });

  it('shows a stopped team as waiting even with a linked task, and keeps unfinished work available as history', async () => {
    const X = await team();
    const finished = await ask(X.id, 'Report the invoice total.');
    ok(await X.c.call('request_reply', { request_id: finished.id, text: '42 units.', final: true }));
    const request = await ask(X.id, 'Prepare the invoice export.');
    const { task } = ok(await X.c.call('task_create', { team_id: X.id, request_id: request.id, title: 'Build export' }));
    expect(await get(request.id)).toMatchObject({ state: 'working' });
    expect((await api('POST', `/teams/${X.id}/stop`, {})).status).toBe(200);
    expect(await get(finished.id)).toMatchObject({ state: 'done', team_ended: true });
    const waiting = await get(request.id);
    expect(waiting).toMatchObject({ state: 'waiting', reason: 'team_ended', team_ended: true, recovery: null, needs_you: [] });
    expect(waiting.items).toContainEqual(expect.objectContaining({ type: 'task', id: task.id }));
    expect((await X.c.call('request_reply', { request_id: request.id, text: 'Ready.', final: true })).isError).toBe(true);
    expect((await api('POST', `/asks/${request.id}/dismiss`, {})).status).toBe(200);
    expect((await api('POST', `/asks/${request.id}/restore`, { reopen: true })).body.request)
      .toMatchObject({ state: 'waiting', reason: 'team_ended', reopened_at: null });
    expect((await api('POST', `/asks/${request.id}/close`, {})).body.request.state).toBe('done');
    expect((await api('POST', `/asks/${request.id}/reopen`, {})).status).toBeGreaterThanOrEqual(400);
  });

  it('keeps cancelled work from completing a request with an earlier final reply', async () => {
    const X = await team();
    const r = await ask(X.id, 'Prepare a spreadsheet.');
    const { task } = ok(await X.c.call('task_create', { team_id: X.id, request_id: r.id, title: 'Build spreadsheet' }));
    ok(await X.c.call('task_assign', { task_id: task.id, agent_id: X.w.id }));
    ok(await X.w.call('task_start', { task_id: task.id }));
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'Ready.', final: true })).state).toBe('working');
    ok(await X.c.call('task_cancel', { task_id: task.id, reason: 'Missing source data.' }));
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'task_cancelled' });
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'Closing the cancelled attempt.', final: true })).state).toBe('waiting');
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'task_cancelled' });
  });

  it('accepts a fresh result when obsolete work is cancelled after its verified replacement is already done', async () => {
    const X = await team();
    const r = await ask(X.id, 'Deliver the current export and its instructions.');
    const { task: obsolete } = ok(await X.c.call('task_create', { team_id: X.id, request_id: r.id, title: 'Initial approach' }));
    const { task: replacement } = ok(await X.c.call('task_create', { team_id: X.id, request_id: r.id, title: 'Replacement export',
      reviewer: X.r.id, required_artifacts: ['README.md'] }));
    ok(await X.c.call('task_assign', { task_id: obsolete.id, agent_id: X.w.id }));
    ok(await X.c.call('task_assign', { task_id: replacement.id, agent_id: X.w.id }));
    ok(await X.w.call('task_start', { task_id: replacement.id }));
    const submission = ok(await X.w.call('task_submit', { task_id: replacement.id, summary: 'Instructions verified',
      attachments: [{ path: 'README.md', content: '# Current export instructions' }] }));
    ok(await X.r.call('task_review', { task_id: replacement.id, decision: 'approve', comments: 'Verified the replacement instructions.', version: submission.task.version }));
    ok(await X.c.call('task_complete', { task_id: replacement.id }));
    const frozen = vi.spyOn(Date, 'now').mockReturnValue(app.teams.task(replacement.id)!.updated_at);
    try {
      expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'Replacement delivered.', final: true })).state).toBe('working');
      ok(await X.c.call('task_cancel', { task_id: obsolete.id, reason: 'Superseded by the verified replacement.' }));
      expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'task_cancelled' });
      expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'The verified replacement is the current delivery.', final: true })).state).toBe('done');
    } finally { frozen.mockRestore(); }
  });

  it('keeps dependent work blocked after an operator declines to decide', async () => {
    const X = await team();
    const r = await ask(X.id, 'Use the file format I choose.');
    const { task } = ok(await X.c.call('task_create', { team_id: X.id, request_id: r.id, title: 'Build export' }));
    ok(await X.c.call('task_assign', { task_id: task.id, agent_id: X.w.id }));
    const q = ok(await X.c.call('team_ask', { team_id: X.id, request_id: r.id, task_id: task.id,
      question: 'Choose a format.', options: [{ key: 'a', label: 'CSV' }, { key: 'b', label: 'JSON' }] }));
    const outcome = await api('POST', '/decisions/' + q.decision_id + '/decline', { note: 'No format approved.' });
    expect(outcome.status).toBe(200);
    expect(app.decisions.get(q.decision_id)).toMatchObject({ status: 'declined' });
    expect(app.teams.task(task.id)?.status).toBe('blocked');
    expect((await X.w.call('task_start', { task_id: task.id })).isError).toBe(true);
    ok(await X.c.call('task_unblock', { task_id: task.id, note: 'Use the agreed project default.' }));
    expect(app.teams.task(task.id)?.status).toBe('assigned');
  });
});

describe('requests', () => {
  it('keeps an old open request visible after more than a thousand newer requests have closed', async () => {
    const X = await team();
    const now = Date.now(), old = `req-old-${X.id}`;
    const insert = app.db.prepare('INSERT INTO requests(id, team_id, agent_id, author, text, created_at, updated_at, closed_at) VALUES (?,?,?,?,?,?,?,?)');
    insert.run(old, X.id, X.c.id, 'operator', 'Still waiting', now - 10_000, now - 10_000, null);
    for (let i = 0; i < 1_000; i++) {
      const time = now - 5_000 + i;
      insert.run(`req-${X.id}-${i}`, X.id, X.c.id, 'operator', `Closed ${i}`, time, time, time);
    }
    app.db.prepare('INSERT INTO request_replies(id, request_id, agent_id, text, created_at) VALUES(?,?,?,?,?)').run(`reply-${X.id}`, old, X.c.id, 'Still working on it', now);
    const detail = await get(old);
    expect(detail.state).not.toBe('done');
    const { body } = await api('GET', `/asks?team=${X.id}&state=${detail.state}&limit=1`);
    expect(body.counts).toMatchObject({ all: 1001, done: 1000, [detail.state]: 1 });
    expect(body.requests).toMatchObject([{ id: old, items: [{ type: 'reply', text: 'Still working on it' }] }]);
    const unfiltered = await api('GET', `/asks?team=${X.id}&limit=1`);
    expect(unfiltered.body.requests).toMatchObject([{ id: old }]);
  });

  it('wakes the coordinator at once with the words and how to answer: plan_request on connector 1.0.10, request on 1.0.11', async () => {
    const X = await team();
    const oldPc = bindAll([X.c.cred]);
    const r = await ask(X.id, 'Where is the release?');
    expect(r.agent_id).toBe(X.c.id);
    expect(r.state).toBe('sent');
    expect(app.connector.fetchOrders(oldPc).map(order => order.payload.items)).toEqual([[{ notice: 'plan_request' }]]);
    const body = notices(X.c.id, 'request').at(-1)!;
    expect(body).toContain('"Where is the release?"');
    expect(body).toContain(`request_reply {request_id: "${r.id}"`);

    const Y = await team();
    const newPc = bindAll([Y.w.cred], '1.0.11');
    await ask(Y.id, 'Can you check the logs?', Y.w.id);
    expect(app.connector.fetchOrders(newPc).map(order => order.payload.items)).toEqual([[{ notice: 'request' }]]);
    // The wake reaches the agent on its next call: the request is seen, and request_list shows it.
    const list = ok(await Y.w.call('request_list'));
    expect(list.requests.map((x: { text: string }) => x.text)).toEqual(['Can you check the logs?']);
    expect((await get(list.requests[0].id)).state).toBe('seen');
  });

  it('says where the wake went once the PC answers: the open chat, its next message, or a new session (docs/connector.md, "Into the open chat")', async () => {
    const X = await team();
    bindAll([X.w.cred], '1.0.11');
    const r = await ask(X.id, 'Is the nightly build green?', X.w.id);
    const pc = (app.db.prepare('SELECT bound_machine_id m FROM credentials WHERE id=?').get(X.w.cred) as { m: string }).m;
    const originalOrder = (app.db.prepare("SELECT id FROM pc_actions WHERE kind='deliver' AND agent_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(X.w.id) as { id: string }).id;
    // The PC answers the order (the connector's result route, with a fetched order).
    const answer = (state: 'done' | 'failed', result: unknown) => {
      app.db.prepare("UPDATE pc_actions SET state='fetched', fetched_at=? WHERE id=?").run(Date.now(), originalOrder);
      app.connector.reportOrder(pc, originalOrder, state, result);
    };
    expect(await get(r.id)).toMatchObject({ state: 'sent', via: null });
    answer('failed', { code: 'chat_in_use', reason: 'Not delivered: the agent chat is in use.' });
    expect(await get(r.id)).toMatchObject({ state: 'sent', via: 'next_message' });
    await ask(X.id, 'And the weekly one?', X.w.id);
    answer('done', { code: 'open_session' });
    expect(await get(r.id)).toMatchObject({ state: 'sent', via: 'open_session' });
    answer('done', { code: 'new_session' });
    expect(await get(r.id)).toMatchObject({ state: 'sent', via: 'new_session' });
    // An older connector says only done: where it went is not known, and nothing is made up.
    answer('done', null);
    expect(await get(r.id)).toMatchObject({ state: 'sent', via: null });
    // Once the agent reads it, the row says Seen, and where the wake went no longer matters.
    ok(await X.w.call('request_list'));
    expect(await get(r.id)).toMatchObject({ state: 'seen', via: null });
  });

  it('a member with only the rights its team gives it can list and answer its requests', async () => {
    const X = await team({ teamRulesOnly: true });
    const r = await ask(X.id, 'Status of the build?', X.w.id);
    expect(ok(await X.w.call('request_list')).requests.map((x: { id: string }) => x.id)).toEqual([r.id]);
    expect(ok(await X.w.call('request_reply', { request_id: r.id, text: 'Green.', final: true })).state).toBe('done');
  });

  it('refuses a request to a team that is not running or paused, to a non-member, and empty words', async () => {
    const X = await team();
    expect((await api('POST', '/asks', { team_id: X.id, text: '  ' })).status).toBe(400);
    const stranger = app.keys.createAgent(`RQ-stranger-${++n}`, null, sys).id;
    expect((await api('POST', '/asks', { team_id: X.id, text: 'Hi', agent_id: stranger })).status).toBe(400);
    const draft = app.teams.create({ name: `RQD${++n}`, goal: 'g', members: [{ agent_id: X.c.id, role: 'coordinator', credential_id: X.c.cred }] }, sys).id;
    expect((await api('POST', '/asks', { team_id: draft, text: 'Hi' })).status).toBe(409);
  });

  it('a paused team holds the wake (waiting, team paused); the resume wakes the recipient once with it', async () => {
    const X = await team();
    bindAll(X.all.map((a) => a.cred));
    app.teams.pause(X.id, 'admin', sys);
    const r = await ask(X.id, 'Summarise the week.');
    expect(orders(X.c.id)).toEqual([]);
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'team_paused' });
    app.teams.resume(X.id, sys);
    expect(orders(X.c.id)).toEqual([[{ notice: 'team_resumed' }, { notice: 'plan_request', request: { id: r.id, attempt: 0 } }]]);
    expect(notices(X.c.id, 'team_resumed').at(-1)).toContain('a request from the operator (request_list)');
    expect((await get(r.id)).state).toBe('sent');
  });

  it('holds progress and final replies from an already open manual session until the team resumes', async () => {
    const X = await team();
    const request = await ask(X.id, 'Check the fixture status.');
    expect(ok(await X.c.call('request_list')).requests.map((r: { id: string }) => r.id)).toEqual([request.id]);
    const reply = { request_id: request.id, text: 'Fixture is green.' };
    app.teams.pause(X.id, 'admin', sys);
    for (const final of [false, true]) {
      const refused = await X.c.call('request_reply', { ...reply, final });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('The team is paused.');
    }
    expect(await get(request.id)).toMatchObject({ state: 'waiting', reason: 'team_paused', items: [] });
    app.teams.resume(X.id, sys);
    expect(ok(await X.c.call('request_reply', { ...reply, final: true })).state).toBe('done');
  });

  it('answers a new operator request with a status report even when another was filed today', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    ok(await X.c.call('bp_report', { team_id: X.id, health: 'on_track', done: ['Initial status.'] }));
    expect(text(await X.c.call('bp_report', { team_id: X.id, health: 'on_track', done: ['Duplicate update.'] }))).toMatch(/one status report per 24 h/i);
    const r = await ask(X.id, 'What is the current status?');
    const report = ok(await X.c.call('bp_report', { team_id: X.id, health: 'on_track', answer: 'The checks are complete.', request_id: r.id }));
    expect(report.requested).toBe(true);
    expect((await get(r.id)).items).toContainEqual(expect.objectContaining({ type: 'report', id: report.key }));
    expect(text(await X.c.call('bp_report', { team_id: X.id, health: 'on_track', request_id: r.id }))).toMatch(/already|done|one status report/i);
  });

  it('identifies the exact linked task holding a request', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Investigate the alert.');
    const make = async (title: string) => ok(await X.c.call('task_create', { team_id: X.id, title, reviewer: X.r.id, request_id: r.id })).task.id as string;
    const overdue = await make('Take an overdue reading');
    const blocked = await make('Read the blocked report');
    app.db.prepare('UPDATE tasks SET overdue_at=? WHERE id=?').run(Date.now() - 10_000, overdue);
    app.db.prepare("UPDATE tasks SET status='blocked' WHERE id=?").run(blocked);
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'task_blocked', waiting_task_id: blocked });
    app.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(blocked);
    expect(await get(r.id)).toMatchObject({ state: 'waiting', reason: 'task_overdue', waiting_task_id: overdue });
  });

  it('requires the approving reviewer to supply a requested walkthrough and lets them fill legacy gaps', async () => {
    const X = await team();
    const pc = bindAll(X.all.map((m) => m.cred));
    app.db.prepare('UPDATE connector_reports SET usage_opt_in=1 WHERE machine_id=?').run(pc);
    const prepare = async (title: string) => {
      const { task } = ok(await X.c.call('task_create', { team_id: X.id, title, reviewer: X.r.id }));
      ok(await X.c.call('task_assign', { task_id: task.id, agent_id: X.w.id }));
      ok(await X.w.call('task_start', { task_id: task.id }));
      const url = '/teams/' + X.id + '/tasks/' + task.id;
      const detail = (await api('GET', url)).body.task;
      expect(detail).toMatchObject({ architecture_requested: false, architecture_note: null });
      const enabled = await api('PUT', url + '/architecture', { enabled: true, version: detail.version });
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
      expect(enabled.body.task.architecture_requested).toBe(true);
      expect((await api('PUT', url + '/architecture', { enabled: false, version: detail.version })).status).toBe(409);
      return { id: task.id, url };
    };
    const submit = async (id: string, extra: Record<string, unknown> = {}) => {
      const { task } = ok(await X.w.call('task_submit', { task_id: id, summary: 'Updated and checked the export.', ...extra }));
      expect((await api('GET', '/teams/' + X.id + '/tasks/' + id)).body.task.architecture_note).toBeNull();
      return { task_id: id, decision: 'approve', comments: 'Verified.', version: task.version };
    };
    const withNote = await prepare('Explain the export');
    const note = '## System context\n\n```mermaid\nflowchart LR\n  App --> Export\n```';
    expect(notices(X.w.id, 'task_architecture').some((body) => body.includes(withNote.id))).toBe(true);
    const review = await submit(withNote.id, { architecture: 'Draft from the worker', attachments: [{ path: 'README.md', content: '# Export' }] });
    const read = ok(await X.r.call('task_list', { task_id: withNote.id }));
    expect(read.tasks[0].architecture_note).toBe('Draft from the worker');
    expect((await X.r.call('task_review', review)).isError).toBe(true);
    expect(app.teams.task(withNote.id)?.status).toBe('in_review');
    ok(await X.r.call('task_review', { ...review, architecture: note }));
    if (app.teams.task(withNote.id)?.status === 'approved') ok(await X.c.call('task_complete', { task_id: withNote.id }));
    const finished = (await api('GET', withNote.url)).body.task;
    expect(finished).toMatchObject({ status: 'done', architecture_requested: true, architecture_note: note });
    expect((await api('PUT', withNote.url + '/architecture', { enabled: false, version: finished.version })).status).toBe(409);
    const completed = '/teams/' + X.id + '/completed';
    ok(await X.c.call('task_create', { team_id: X.id, title: 'Unfinished work' }));
    expect((await api('GET', completed)).body.tasks).toMatchObject([{ id: withNote.id, hidden: false, done_at: expect.any(Number) }]);
    // The row badges' counts come with the list, one reply for every row.
    expect((await api('GET', completed)).body.tasks[0]).toMatchObject({ reviews: 1, returned: 0, questions: 0, files: expect.any(Number), started_at: expect.any(Number) });
    expect((await api('POST', withNote.url + '/dismiss', { dismissed: true })).status).toBe(200);
    expect((await api('GET', completed)).body.tasks[0]).toMatchObject({ id: withNote.id, hidden: true });
    const restore = await api('POST', withNote.url + '/dismiss', { dismissed: false });
    expect(restore.body.task).toMatchObject({ status: 'done', dismissed_at: null, restored_to_board_at: expect.any(Number) });

    // A task approved under the old flow, before the walkthrough was requested.
    app.db.prepare('UPDATE teams SET close_on_approve=0 WHERE id=?').run(X.id);
    const { task: old } = ok(await X.c.call('task_create', { team_id: X.id, title: 'Explain the index', reviewer: X.r.id }));
    ok(await X.c.call('task_assign', { task_id: old.id, agent_id: X.w.id }));
    ok(await X.w.call('task_start', { task_id: old.id }));
    ok(await X.r.call('task_review', await submit(old.id)));
    const late = { id: old.id, url: '/teams/' + X.id + '/tasks/' + old.id };
    expect((await api('PUT', late.url + '/architecture', { enabled: true, version: app.teams.task(late.id)!.version })).status).toBe(200);
    ok(await X.c.call('task_complete', { task_id: late.id }));
    const waiting = (await api('GET', late.url)).body.task;
    expect(waiting).toMatchObject({ status: 'done', architecture_requested: true, architecture_note: null });
    expect(waiting.architecture_reviewer).toBe(X.r.label);
    expect(notices(X.r.id, 'task_architecture').some((body) => body.includes(late.id))).toBe(true);
    app.db.prepare("UPDATE agent_notices SET created_at=? WHERE kind='task_architecture' AND ref_id=?").run(Date.now() - 70_000, late.id);
    const retry = await api('POST', late.url + '/architecture', {});
    expect(retry.body).toEqual({ reviewer: X.r.id });
    expect(orders(X.r.id).flat()).toContainEqual(expect.objectContaining({ notice: 'plan_request', task: late.id }));
    expect((await api('POST', late.url + '/architecture', {})).status).toBe(409);
    const order = app.connector.fetchOrders(pc).find((row) => row.kind === 'deliver' && row.payload.agent_id === X.r.id &&
      row.payload.items?.some((i: { notice: string; task?: string }) => i.notice === 'plan_request' && i.task === late.id))!;
    const wake = { agent_id: X.r.id, task: late.id, run: 'walkthrough-usage-test', order: order.id };
    expect(app.connector.admitWake(pc, { ...wake, order: undefined })).toEqual({ state: 'stale' });
    expect(app.connector.admitWake(pc, { ...wake, agent_id: X.w.id })).toEqual({ state: 'stale' });
    const admission = app.connector.admitWake(pc, wake);
    expect(admission.state).toBe('admitted');
    expect(admission).not.toHaveProperty('task_token');
    const update = { task_id: late.id, version: waiting.version, architecture: '## System context\n\nThe new index serves the export.' };
    expect((await X.w.call('task_update', update)).isError).toBe(true);
    expect((await X.c.call('task_update', update)).isError).toBe(true);
    ok(await X.r.call('task_update', update));
    expect((await api('GET', late.url)).body.task).toMatchObject({ status: 'done', architecture_note: update.architecture, walkthrough_tokens_missing: true });
    app.connector.settleWake(pc, { agent_id: X.r.id, run: wake.run, counters: { input: 50, output: 100, cache_read: 200, cache_write: 10, reasoning: null } });
    expect((await api('GET', late.url)).body.task).toMatchObject({ recorded_tokens: 360, walkthrough_tokens_missing: false });
  });

  it('filters open decisions by specific task before limiting the list', async () => {
    const X = await team();
    const make = async (title: string) => {
      const { task } = ok(await X.c.call('task_create', { team_id: X.id, title }));
      const decision = ok(await X.c.call('team_ask', { team_id: X.id, task_id: task.id, question: 'What should we do about ' + title + '?' }));
      return { id: task.id, decision: decision.decision_id };
    };
    await make('the first task');
    const selected = await make('the second task');
    const result = await api('GET', '/decisions?' + new URLSearchParams({ team: X.id, task: selected.id, status: 'open', limit: '1' }));
    expect(result.status).toBe(200);
    expect(result.body.decisions).toMatchObject([{ id: selected.decision, task_id: selected.id, status: 'open', blocks_task: true }]);
  });

  it('traces an open follow-up back to the original request and forward from the first task', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Ship the export, then document it.');
    const first = ok(await X.c.call('task_create', { team_id: X.id, title: 'Build export', request_id: r.id })).task.id;
    const parallel = ok(await X.c.call('task_create', { team_id: X.id, title: 'Check sample data', request_id: r.id })).task.id;
    const after = ok(await X.c.call('task_create', { team_id: X.id, title: 'Document export', follows: first })).task.id;
    const latest = ok(await X.c.call('task_create', { team_id: X.id, title: 'Publish docs', follows: after })).task.id;
    expect(linked('tasks', after)).toBeNull();
    const detail = await api('GET', `/teams/${X.id}/tasks/${after}`);
    expect(detail.status).toBe(200);
    expect(detail.body.task.lineage).toMatchObject({
      truncated: false, requests: [{ id: r.id, text: 'Ship the export, then document it.' }],
      tasks: expect.arrayContaining([
        expect.objectContaining({ id: first, request_id: r.id, follows: null }),
        expect.objectContaining({ id: parallel, request_id: r.id, follows: null }),
        expect.objectContaining({ id: after, follows: first, request_id: null }),
        expect.objectContaining({ id: latest, follows: after }),
      ]),
    });
    expect(app.requests.taskLineage(first)?.tasks.map((t) => t.id)).toContain(latest);
    expect(app.requests.taskLineage(first, [])).toBeNull();
    const other = await team();
    expect((await other.c.call('task_create', { team_id: other.id, title: 'Unrelated', follows: first })).isError).toBe(true);
  });

  it('links a task, a question and a report given request_id; the state follows: working, needs you, done', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Ship the export.');
    const task = ok(await X.c.call('task_create', { team_id: X.id, title: 'Export', reviewer: X.r.id, request_id: r.id })).task.id as string;
    expect(linked('tasks', task)).toBe(r.id);
    expect((await get(r.id)).state).toBe('working');
    const q = ok(await X.c.call('team_ask', { team_id: X.id, question: 'CSV or JSON?', context: '**Both** are supported.', options: [{ key: 'a', label: 'CSV', effect: 'Easy to open in a **spreadsheet**.' }, { key: 'b', label: 'JSON' }], recommended: 'a', request_id: r.id }));
    expect(linked('decisions', q.decision_id)).toBe(r.id);
    const v = await get(r.id);
    expect(v.state).toBe('needs_you');
    expect(v.needs_you).toEqual([expect.objectContaining({ decision_id: q.decision_id, context: '**Both** are supported.', options: [{ key: 'a', label: 'CSV', effect: 'Easy to open in a **spreadsheet**.' }, { key: 'b', label: 'JSON' }], recommended: 'a', options_version: 1, allows_text: true })]);
    // The operator answers the linked question through the existing answer route.
    expect((await api('POST', `/decisions/${q.decision_id}/answer`, { option: 'a' })).status).toBe(200);
    expect((await get(r.id)).state).toBe('working');
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task);
    expect((await get(r.id)).state).toBe('seen'); // every task done, but no reply or report yet
    ok(await X.c.call('bp_report', { team_id: X.id, health: 'on_track', done: ['Export shipped'], request_id: r.id }));
    const d = await get(r.id);
    expect(d).toMatchObject({ state: 'done', done_by: 'tasks_done' });
    expect(d.items.map((i) => i.type)).toEqual(['task', 'question', 'report']);
    // A done request takes no more links; another team's request is refused.
    expect((await X.c.call('task_create', { team_id: X.id, title: 'More', request_id: r.id })).isError).toBe(true);
    const Y = await team();
    const other = await ask(Y.id, 'Elsewhere');
    expect(text(await X.c.call('task_create', { team_id: X.id, title: 'Wrong', request_id: other.id }))).toMatch(/No request with this id/);
  });

  it('assigns the original operator brief in one worker wake and keeps the independent review', async () => {
    const X = await team();
    const pc = bindAll(X.all.map(({ cred }) => cred), '1.0.21');
    const brief = '  Read fields `at` and `amount`.\r\n\r\n  Keep their names.\t';
    const response = await api('POST', `/teams/${X.id}/tasks`, {
      title: 'Reconcile events', description: 'Implementation notes', operator_brief: brief, assignee: X.w.id, reviewer: X.r.id,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const task = response.body.task;
    expect(task).toMatchObject({ status: 'assigned', assignee: X.w.id, reviewer: X.r.id });
    expect(linked('tasks', task.id)).toBeNull();
    expect(orders(X.c.id).flat().filter(item => item.task === task.id)).toEqual([]);
    expect(orders(X.r.id).flat().filter(item => item.task === task.id)).toEqual([]);
    expect(orders(X.w.id).flat().filter(item => item.task === task.id)).toEqual([expect.objectContaining({ notice: 'task_assigned' })]);
    expect(app.connector.wakeValidate(pc, { agent_id: X.w.id, task: task.id }))
      .toMatchObject({ state: 'ready', operator_brief: brief });
    expect(ok(await X.w.call('task_list', { task_id: task.id })).tasks[0]).toMatchObject({ operator_brief: brief, description: 'Implementation notes' });
    expect(() => app.db.prepare('UPDATE tasks SET operator_brief=? WHERE id=?').run('changed', task.id)).toThrow(/immutable/);
    ok(await X.w.call('task_start', { task_id: task.id }));
    ok(await X.w.call('task_submit', { task_id: task.id, summary: 'Ready to review' }));
    expect(orders(X.r.id).flat().filter(item => item.task === task.id)).toEqual([expect.objectContaining({ notice: 'review_requested' })]);
    expect(app.connector.wakeValidate(pc, { agent_id: X.r.id, task: task.id }))
      .toMatchObject({ state: 'ready', operator_brief: brief });
  });

  it('preserves direct assignments across a pause without waking a worker early', async () => {
    const X = await team();
    const pc = bindAll(X.all.map(({ cred }) => cred), '1.0.21');
    app.teams.pause(X.id, 'admin', sys);
    const brief = '  Keep the original text.\n';
    const response = await api('POST', `/teams/${X.id}/tasks`, { title: 'Direct task', description: brief, assignee: X.w.id });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const id = response.body.task.id;
    expect(app.teams.task(id)).toMatchObject({ status: 'assigned', operator_brief: brief, description: null });
    expect(orders(X.w.id).flat().filter(item => item.task === id)).toEqual([]);
    expect(app.connector.wakeValidate(pc, { agent_id: X.w.id, task: id })).toEqual({ state: 'held', reason: 'team_paused' });
    expect((await api('POST', `/teams/${X.id}/resume`)).status).toBe(200);
    expect(orders(X.w.id).flat().filter(item => item.task === id)).toHaveLength(1);
  });

  it('rejects invalid direct assignments before creating a task or wake', async () => {
    const X = await team(), Y = await team();
    const pc = bindAll(X.all.map(({ cred }) => cred), '1.0.21');
    const fixtures = [
      { assignee: X.r.id },
      { assignee: Y.w.id },
      { reviewer: X.r.id },
      { assignee: X.w.id, reviewer: X.w.id },
      { assignee: X.w.id, reviewer: Y.r.id },
      { assignee: X.w.id, operator_brief: '  \n' },
    ];
    for (const fields of fixtures) {
      const response = await api('POST', `/teams/${X.id}/tasks`, { title: 'Invalid task', ...fields });
      expect(response.status, JSON.stringify(response.body)).toBe(400);
    }
    expect(app.teams.tasks(X.id)).toEqual([]);
    expect(app.connector.fetchOrders(pc).flatMap(order => order.kind === 'deliver' ? order.payload.items : [])
      .filter(item => item.notice === 'task_assigned' || item.notice === 'task_opened')).toEqual([]);
  });

  it('keeps the original operator text beside editable notes and returns it only for current task wakes', async () => {
    const X = await team();
    const pc = bindAll(X.all.map((member) => member.cred), '1.0.20');
    const words = 'Decode the exact fields `at` and `amount`.\r\n\r\n  Preserve field names.\t';
    const request = await ask(X.id, words);
    const original = app.requests.get(request.id).text;
    const task = ok(await X.c.call('task_create', { team_id: X.id, request_id: request.id, title: 'Reconcile events',
      description: 'Implementation notes', reviewer: X.r.id, operator_request: { source: 'Requests', start_now: true } })).task;
    expect(app.teams.task(task.id)?.operator_brief).toBe(original);
    expect(original).toBe(words);
    ok(await X.c.call('task_update', { task_id: task.id, version: task.version, description: 'New implementation notes' }));
    expect(app.teams.task(task.id)).toMatchObject({ description: 'New implementation notes', operator_brief: original });
    expect(() => app.db.prepare('UPDATE tasks SET operator_brief=? WHERE id=?').run('changed', task.id)).toThrow(/immutable/);

    ok(await X.c.call('task_assign', { task_id: task.id, agent_id: X.w.id }));
    const workerTurn = app.teams.turns.current(task.id)!.id;
    expect(app.connector.wakeValidate(pc, { agent_id: X.w.id, task: task.id, turn: workerTurn }))
      .toEqual({ state: 'ready', turn: workerTurn, team_id: X.id, operator_brief: original });
    expect(app.connector.wakeValidate(connPc, { agent_id: X.w.id, task: task.id, turn: workerTurn })).toEqual({ state: 'stale' });
    expect(app.connector.wakeValidate(pc, { agent_id: X.r.id, task: task.id })).toEqual({ state: 'stale' });
    const detail = ok(await X.w.call('task_list', { task_id: task.id })).tasks[0];
    expect(detail).toMatchObject({ description: 'New implementation notes', operator_brief: original });
    expect(ok(await X.w.call('task_list', { team_id: X.id, detail: 'full' })).tasks[0]).not.toHaveProperty('operator_brief');

    ok(await X.w.call('task_start', { task_id: task.id }));
    ok(await X.w.call('task_submit', { task_id: task.id, summary: 'Ready to review' }));
    const reviewTurn = app.teams.turns.current(task.id)!.id;
    expect(app.connector.wakeValidate(pc, { agent_id: X.r.id, task: task.id, turn: reviewTurn }))
      .toEqual({ state: 'ready', turn: reviewTurn, team_id: X.id, operator_brief: original });
    expect(app.connector.wakeValidate(pc, { agent_id: X.w.id, task: task.id, turn: workerTurn })).toEqual({ state: 'stale' });
  });

  it('a turn links one open request automatically and requires a choice when two are open', async () => {
    const X = await team();
    const r = await ask(X.id, 'Plan the next sprint.');
    const t1 = ok(await (await X.turn())('task_create', { team_id: X.id, title: 'Sprint plan' })).task.id as string;
    expect(linked('tasks', t1)).toBe(r.id);
    // The coordinator's own login does not stamp.
    const t2 = ok(await X.c.call('task_create', { team_id: X.id, title: 'From a login' })).task.id as string;
    expect(linked('tasks', t2)).toBeNull();
    // A second open request: the agent names the one it answers before creating work.
    await ask(X.id, 'And the budget?');
    const unclear = await (await X.turn())('task_create', { team_id: X.id, title: 'Unclear' });
    expect(unclear.isError).toBe(true);
    expect(text(unclear)).toMatch(/Include the intended request_id/);
    // A request made after the turn began is not this turn's.
    const Y = await team();
    const turn = await Y.turn();
    await new Promise((res) => setTimeout(res, 5));
    await ask(Y.id, 'Later ask');
    const t4 = ok(await turn('task_create', { team_id: Y.id, title: 'Before the ask' })).task.id as string;
    expect(linked('tasks', t4)).toBeNull();
  });

  it('a turn woken for something else links nothing: the one open request was already seen in an earlier turn', async () => {
    const X = await team();
    const r = await ask(X.id, 'Draft the roadmap.');
    // The request's turn: its wake reaches the agent here, which reads it and answers later.
    const first = await X.turn();
    expect(ok(await first('request_list')).requests.map((x: { id: string }) => x.id)).toEqual([r.id]);
    expect((await get(r.id)).state).toBe('seen');
    await new Promise((res) => setTimeout(res, 5));
    // A later turn (woken for a review, say): its work is not the request's answer.
    const later = await X.turn();
    const t = ok(await later('task_create', { team_id: X.id, title: 'Unrelated fix' })).task.id as string;
    expect(linked('tasks', t)).toBeNull();
    ok(await later('bp_report', { team_id: X.id, health: 'on_track', done: ['Fix filed'] }));
    expect((await get(r.id)).items).toEqual([]);
    // Named, it still links.
    const t2 = ok(await later('task_create', { team_id: X.id, title: 'Roadmap', request_id: r.id })).task.id as string;
    expect(linked('tasks', t2)).toBe(r.id);
  });

  it('a final reply leaves the request working while a linked task is open; done once the tasks are, or when the operator closes it', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Ship the new export.');
    const a = ok(await X.c.call('task_create', { team_id: X.id, title: 'Export API', request_id: r.id })).task.id as string;
    const b = ok(await X.c.call('task_create', { team_id: X.id, title: 'Export page', request_id: r.id })).task.id as string;
    app.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(a);
    const fin = await X.c.call('request_reply', { request_id: r.id, text: 'Both parts are under way.', final: true });
    expect(ok(fin).state).toBe('working');
    expect(text(fin)).toMatch(/stays open until its linked tasks finish/);
    expect(text(fin)).not.toMatch(/the request is done/);
    expect(ok(await X.c.call('request_list')).requests.map((x: { id: string }) => x.id)).toEqual([r.id]);
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(a);
    expect((await get(r.id)).state).toBe('working');
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(b);
    expect(await get(r.id)).toMatchObject({ state: 'done', done_by: 'final_reply' });
    // The operator's close ends it with tasks still open.
    const r2 = await ask(X.id, 'And the import?');
    ok(await X.c.call('task_create', { team_id: X.id, title: 'Import', request_id: r2.id }));
    ok(await X.c.call('request_reply', { request_id: r2.id, text: 'Started.', final: true }));
    expect((await get(r2.id)).state).toBe('working');
    expect((await api('POST', `/asks/${r2.id}/close`)).body.request).toMatchObject({ state: 'done', done_by: 'closed' });
  });

  it('a relayed question shows what the coordinator recorded, for the operator to confirm or overturn', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Pick the export format.', X.w.id);
    const q = ok(await X.w.call('team_ask', { team_id: X.id, question: 'CSV or JSON?', options: [{ key: 'a', label: 'CSV' }, { key: 'b', label: 'JSON' }], request_id: r.id }));
    expect((await get(r.id)).needs_you).toEqual([expect.objectContaining({ decision_id: q.decision_id, status: 'open', relayed: null })]);
    ok(await X.c.call('team_ask_update', { decision_id: q.decision_id, relayed_answer: 'JSON, for the API users.', chosen: 'b', source: 'chat with operator, 2 Dec' }));
    const v = await get(r.id);
    expect(v.state).toBe('needs_you');
    expect(v.needs_you).toEqual([expect.objectContaining({ decision_id: q.decision_id, status: 'relayed',
      relayed: { option: 'b', option_label: 'JSON', text: 'JSON, for the API users.', source: 'chat with operator, 2 Dec', by: X.c.id, by_label: X.c.label, at: expect.any(Number) } })]);
    // Confirmed by the operator: nothing waits on them any more.
    expect((await api('POST', `/decisions/${q.decision_id}/confirm`, {})).status).toBe(200);
    expect((await get(r.id)).needs_you).toEqual([]);
  });

  it('after a reopen, the tasks that answered the first ask do not make it done again', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Fix the login page.');
    const task = ok(await X.c.call('task_create', { team_id: X.id, title: 'Login fix', request_id: r.id })).task.id as string;
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task);
    ok(await X.c.call('request_reply', { request_id: r.id, text: 'Fixed and deployed.' }));
    expect(await get(r.id)).toMatchObject({ state: 'done', done_by: 'tasks_done' });
    await new Promise((res) => setTimeout(res, 5));
    expect((await api('POST', `/asks/${r.id}/reopen`)).status).toBe(200);
    ok(await X.c.call('request_reply', { request_id: r.id, text: 'Looking again.' }));
    expect((await get(r.id)).state).toBe('seen');
  });

  it('replies: only the recipient; final makes it done; close and reopen; a reopen wakes again and needs a new answer', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const r = await ask(X.id, 'Is the hub up?');
    expect(text(await X.w.call('request_reply', { request_id: r.id, text: 'Yes' }))).toMatch(/No request with this id was sent to you/);
    expect(ok(await X.c.call('request_reply', { request_id: r.id, text: 'Checking.' })).state).toBe('seen');
    const fin = await X.c.call('request_reply', { request_id: r.id, text: 'Yes, all green.', final: true });
    expect(ok(fin).state).toBe('done');
    expect(text(fin)).toMatch(/the request is done/);
    expect((await get(r.id)).done_by).toBe('final_reply');
    expect((await X.c.call('request_reply', { request_id: r.id, text: 'Again' })).isError).toBe(true);
    expect(ok(await X.c.call('request_list')).requests).toEqual([]);

    const woken = notices(X.c.id, 'request').length;
    expect((await api('POST', `/asks/${r.id}/reopen`)).body.request.state).not.toBe('done');
    expect(notices(X.c.id, 'request')).toHaveLength(woken + 1);
    expect((await api('POST', `/asks/${r.id}/close`)).body.request).toMatchObject({ state: 'done', done_by: 'closed' });
    expect((await api('POST', `/asks/${r.id}/reopen`)).body.request.state).not.toBe('done');
    expect((await get(r.id)).items.map((i) => i.type)).toEqual(['reply', 'reply']);
  });

  it('lists with a state filter and counts; a member sees only the teams granted to them', async () => {
    const X = await team(), Y = await team();
    const a = await ask(X.id, 'One'), b = await ask(Y.id, 'Two');
    await api('POST', `/asks/${b.id}/close`);
    const all = (await api('GET', '/asks')).body;
    expect(all.requests.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(all.counts.done).toBeGreaterThanOrEqual(1);
    // Each row carries its items, and the teams shown say whether they are paused.
    expect(all.requests.every((x: { items: unknown[] }) => Array.isArray(x.items))).toBe(true);
    expect(all.teams[X.id]).toEqual({ paused: false });
    const done = (await api('GET', '/asks?state=done')).body.requests.map((x: { id: string }) => x.id);
    expect(done).toContain(b.id);
    expect(done).not.toContain(a.id);
    expect((await api('GET', `/asks?team=${X.id}`)).body.requests.map((x: { id: string }) => x.id)).toEqual([a.id]);
    // A member's view (the routes pass the teams granted with tasks): other teams' requests are not there.
    expect(app.requests.list({ teams: [X.id] }).requests.map((x) => x.id)).toEqual([a.id]);
    expect(app.requests.list({ teams: [] }).counts.all).toBe(0);
    expect(() => app.requests.get(b.id, [X.id])).toThrow(/request not found/);
  });

  it('a dismiss that closes an open request comes after the close, even within the same millisecond', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const open = await ask(X.id, 'Close and dismiss at once');
    const requests = app.requests as unknown as { now: () => number };
    const was = requests.now, fixed = Date.now() + 10_000;
    requests.now = () => fixed;
    try {
      expect((await api('POST', `/asks/${open.id}/dismiss`)).body.request).toMatchObject({ state: 'done', closed: true });
    } finally { requests.now = was; }
    const row = app.db.prepare('SELECT closed_at, dismissed_at FROM requests WHERE id=?').get(open.id) as { closed_at: number; dismissed_at: number };
    expect(row.dismissed_at).toBeGreaterThan(row.closed_at);
  });

  it('dismiss takes a request out of the list and its counts, closing it first when open; restore brings it back; nothing is deleted', async () => {
    const X = await team();
    bindAll(X.all.map((m) => m.cred));
    const open = await ask(X.id, 'Still working on it?'), done = await ask(X.id, 'Already answered');
    await api('POST', `/asks/${done.id}/close`);
    const before = (await api('GET', `/asks?team=${X.id}`)).body;
    expect(before).toMatchObject({ dismissed: 0, counts: { all: 2 } });
    const rows = () => app.db.prepare("SELECT (SELECT COUNT(*) FROM requests) r, (SELECT COUNT(*) FROM request_replies) p, (SELECT COUNT(*) FROM tasks WHERE request_id IS NOT NULL) t").get();
    const kept = rows();

    // A done request: dismissed as it is.
    const d1 = (await api('POST', `/asks/${done.id}/dismiss`)).body.request;
    expect(d1).toMatchObject({ id: done.id, state: 'done', closed: false });
    expect(d1.dismissed_at).toBeGreaterThan(0);
    // An open request: closed first, so it waits on nobody; closed says so, for the console's Undo.
    const d2 = (await api('POST', `/asks/${open.id}/dismiss`)).body.request;
    expect(d2).toMatchObject({ id: open.id, state: 'done', done_by: 'closed', closed: true });
    // The operator lost the first response and retries. The receipt must still offer the right Undo.
    const retried = (await api('POST', `/asks/${open.id}/dismiss`)).body.request;
    expect(retried).toMatchObject({ closed: true, dismissed_at: d2.dismissed_at });

    const list = (await api('GET', `/asks?team=${X.id}`)).body;
    expect(list.requests).toEqual([]);
    expect(list.counts).toMatchObject({ all: 0, done: 0, done_today: 0 });
    expect(list.dismissed).toBe(2);
    expect((await api('GET', `/asks?team=${X.id}&dismissed=1`)).body.requests.map((x: { id: string }) => x.id).sort()).toEqual([open.id, done.id].sort());
    // Nothing deleted: the request still opens with its items, and no row went.
    expect((await get(done.id)).state).toBe('done');
    expect(rows()).toEqual(kept);
    // Audited: the close of the open one, then each dismiss.
    const acts = (app.db.prepare("SELECT action, target_id, details FROM audit_events WHERE target_id IN (?, ?) AND action LIKE 'request.%' ORDER BY id").all(open.id, done.id) as { action: string; target_id: string; details: string }[]);
    expect(acts.filter((a) => a.action !== 'request.create').map((a) => [a.action, a.target_id === open.id ? 'open' : 'done', JSON.parse(a.details ?? '{}').closed])).toEqual([
      ['request.close', 'done', undefined], ['request.dismiss', 'done', false], ['request.close', 'open', undefined], ['request.dismiss', 'open', true]]);

    // Undo after a dismiss that closed it: back in the list and asked again (the recipient is woken).
    const woken = notices(X.c.id, 'request').length;
    const u = (await api('POST', `/asks/${open.id}/restore`, { reopen: retried.closed, dismissed_at: retried.dismissed_at })).body.request;
    expect(u.dismissed_at).toBeNull();
    expect(u.state).not.toBe('done');
    expect(notices(X.c.id, 'request')).toHaveLength(woken + 1);
    // Restore from Show dismissed: back as it is, still done.
    expect((await api('POST', `/asks/${done.id}/restore`, {})).body.request).toMatchObject({ state: 'done', dismissed_at: null });
    expect((await api('GET', `/asks?team=${X.id}`)).body).toMatchObject({ dismissed: 0, counts: { all: 2 } });
    expect((app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='request.restore' AND target_id IN (?, ?)").get(open.id, done.id) as { n: number }).n).toBe(2);

    // Delete: only a dismissed request, in the dismissed state the operator saw; its work is detached and its replies go.
    ok(await X.c.call('request_reply', { request_id: open.id, text: 'On it.' }));
    const task = (await api('POST', `/teams/${X.id}/tasks`, { title: 'Release summary' })).body.task.id as string;
    app.db.prepare('UPDATE tasks SET request_id=? WHERE id=?').run(open.id, task);
    const count = (table: string) => (app.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE request_id=?`).get(open.id) as { n: number }).n;
    expect(count('request_replies')).toBeGreaterThan(0);
    // Not dismissed: refused, nothing removed.
    expect((await api('DELETE', `/asks/${open.id}`, { dismissed_at: Date.now() })).status).toBe(409);
    const dismissed = (await api('POST', `/asks/${open.id}/dismiss`)).body.request;
    // A stale screen (another dismissal time) is refused too.
    expect((await api('DELETE', `/asks/${open.id}`, { dismissed_at: dismissed.dismissed_at - 1 })).status).toBe(409);
    expect(count('request_replies')).toBeGreaterThan(0);
    expect((await api('DELETE', `/asks/${open.id}`, { dismissed_at: dismissed.dismissed_at })).body).toEqual({ deleted: true });
    expect(app.db.prepare('SELECT 1 FROM requests WHERE id=?').get(open.id)).toBeUndefined();
    expect(count('request_replies')).toBe(0);
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE ref_kind='request' AND ref_id=?").get(open.id)).toEqual({ n: 0 });
    expect(linked('tasks', task)).toBeNull();
    expect(app.db.prepare("SELECT details FROM audit_events WHERE action='request.delete' AND target_id=?").get(open.id)).toEqual({ details: JSON.stringify({ team: X.id }) });
    expect((await api('GET', `/asks/${open.id}`)).status).toBe(404);
  });

  it('refuses a delayed Dismiss from before the operator reopened the request', async () => {
    const X = await team();
    const request = await ask(X.id, 'Review the revised report.');
    const path = `/asks/${request.id}`;
    const first = (await api('GET', path)).body.request;
    const closed = (await api('POST', path + '/close', { reopened_at: first.reopened_at })).body.request;
    const current = (await api('POST', path + '/reopen', { done_at: closed.done_at })).body.request;
    expect(current.reopened_at).toBeGreaterThan(closed.done_at);
    expect(await api('POST', path + '/dismiss', { reopened_at: first.reopened_at })).toMatchObject({ status: 409 });
    expect((await api('GET', path)).body.request).toMatchObject({ reopened_at: current.reopened_at, dismissed_at: null, closed_at: null });
    expect((await api('GET', `/asks?team=${X.id}`)).body.requests.map((row: { id: string }) => row.id)).toEqual([request.id]);
  });

  it('refuses the first Undo after a second Dismiss in the same millisecond', async () => {
    const X = await team();
    const request = await ask(X.id, 'File the finished report.');
    const path = `/asks/${request.id}`;
    const frozen = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const first = (await api('POST', path + '/dismiss')).body.request;
      const restored = await api('POST', path + '/restore', { dismissed_at: first.dismissed_at });
      expect(restored.status).toBe(200);
      const second = (await api('POST', path + '/dismiss')).body.request;
      expect(second.dismissed_at).toBeGreaterThan(first.dismissed_at);
      expect((await api('POST', path + '/restore', { dismissed_at: first.dismissed_at, reopen: true })).status).toBe(409);
      expect((await api('GET', path)).body.request.dismissed_at).toBe(second.dismissed_at);
    } finally { frozen.mockRestore(); }
  });

  it('permanently deletes only a currently dismissed request and keeps the linked task', async () => {
    const X = await team(), request = await ask(X.id, 'Investigate the fixture');
    const path = `/asks/${request.id}`;
    const { task } = ok(await X.c.call('task_create', { team_id: X.id, request_id: request.id, title: 'Linked fixture work',
      description: 'Check the fixture', assignee_agent_id: X.w.id }));
    ok(await X.c.call('request_reply', { request_id: request.id, text: 'Started checking.' }));
    expect((await api('DELETE', path, { dismissed_at: 1 })).status).toBe(409);
    const { request: dismissed } = (await api('POST', path + '/dismiss')).body;
    expect((await api('DELETE', path, { dismissed_at: dismissed.dismissed_at - 1 })).status).toBe(409);
    expect(await api('DELETE', path, { dismissed_at: dismissed.dismissed_at })).toEqual({ status: 200, body: { deleted: true } });
    expect((await api('GET', path)).status).toBe(404);
    expect((await api('POST', path + '/restore')).status).toBe(404);
    expect(app.db.prepare('SELECT request_id FROM tasks WHERE id=?').get(task.id)).toMatchObject({ request_id: null });
    expect(app.db.prepare('SELECT 1 FROM request_replies WHERE request_id=?').get(request.id)).toBeUndefined();
    expect((await api('GET', `/asks?team=${X.id}&dismissed=1`)).body.dismissed).toBe(0);
    expect(scopeOf('DELETE', '/api/asks/:id')).toBe('admin');
  });

  it("dismiss and restore are the operator's alone: admin routes, never open to the Assistant, and no agent tool", async () => {
    for (const p of ['/api/asks/:id/dismiss', '/api/asks/:id/restore']) {
      expect(scopeOf('POST', p)).toBe('admin');
      expect(ASSISTANT_TAGS[`POST ${p}`]).toBe('never');
    }
    const X = await team();
    const r = await ask(X.id, 'Dismiss me');
    // Signed out: refused, and the request is not touched.
    const out = await fetch(`${base}/api/asks/${r.id}/dismiss`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(out.status).toBe(401);
    expect((await get(r.id)).state).not.toBe('done');
    expect((await api('POST', '/asks/req_nothing/dismiss')).status).toBe(404);
    // Agents answer requests with request_list and request_reply only: no tool dismisses or restores one.
    const tools = readFileSync(join(process.cwd(), 'src', 'mcp', 'requestTools.ts'), 'utf8');
    expect([...tools.matchAll(/reg\('(request_[a-z_]+)'/g)].map((m) => m[1])).toEqual(['request_list', 'request_reply']);
  });
});
