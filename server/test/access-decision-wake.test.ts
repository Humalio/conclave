/**
 * A decision on something the agent asked for wakes it (docs/connector.md, "Delivery orders"): approving or denying its
 * access request, and approving or denying its recruit request, make one delivery order for the requester, on its team's PC,
 * also when it holds no task and its last turn has ended. A PC that is offline gets the order when it next fetches; a second
 * decision while the first order still waits joins it; Wake again sends an unconfirmed decision when nothing else waits.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { DECISION_NOTICES, TURN_NOTICES } from '../src/connector/connector.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
const REPORT = { platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };
const TOOLS = { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' };
let app: App, base = '', admin: { cookie: string; csrf: string };
let n = 0;
const clients: Client[] = [];

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Order = { id: string; kind: string; payload: { agent_id: string; items?: { notice: string; task?: string }[] } };
/** The PC takes its open orders and, unless told not to, reports each done. */
async function take(key: string, finish = true): Promise<Order[]> {
  const got = (await cn('GET', '/orders', key)).body.orders as Order[];
  if (finish) for (const o of got) await cn('POST', `/orders/${o.id}/result`, key, { state: 'done' });
  return got;
}
/** The decision items of these orders for one agent. */
const decisions = (orders: Order[], agent: string) => orders.filter((o) => o.kind === 'deliver' && o.payload.agent_id === agent)
  .flatMap((o) => (o.payload.items ?? []).filter((i) => DECISION_NOTICES.includes(i.notice)).map((i) => ({ order: o.id, notice: i.notice })));

/** A PC with a current connector, and a running team whose coordinator (the agent that asks) and worker are on it. */
async function world() {
  const pc = (await api('POST', '/pcs', { name: `decision-pc-${++n}` })).body.pc.id as string;
  const key = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
  expect((await cn('POST', '/check-in', key, { ...REPORT, version: '1.0.30' })).status).toBe(200);
  const mk = (label: string) => {
    const a = app.keys.createAgent(`${label} ${n}`, null, sys), k = app.keys.createSessionKey({ agentId: a.id, label, machineId: pc }, sys);
    app.keys.setRules(k.credential.policy_id, [TOOLS], 'test', sys);
    return { id: a.id, secret: k.secret, cred: k.credential.id as string };
  };
  const lead = mk('lead'), dev = mk('dev');
  const r = await api('POST', '/teams', { name: `decisions ${n}`, goal: 'Write the paper', members: [{ agent_id: lead.id, role: 'coordinator' }, { agent_id: dev.id, role: 'worker' }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const team = r.body.team.id as string;
  expect((await api('POST', `/teams/${team}/start`)).status).toBe(200);
  await take(key); // what starting the team sent is taken and done: the agent's turn has ended, and it holds no task
  return { pc, key, team, lead, dev };
}
const ask = (w: Awaited<ReturnType<typeof world>>, folder = 'Papers') =>
  app.access.request({ id: w.lead.cred }, w.lead.id, { actions: ['fs.read'], resource: `path:/vault/${folder}/**`, reason: 'I need the paper folder for the review.' }).id;

/** An agent session from its PC (to confirm notices, as a woken run does). */
async function session(w: { pc: string }, a: { secret: string }) {
  const appKey = app.keys.createAppKey({ machineId: w.pc, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
  const m = new Client({ name: 't', version: '1' });
  clients.push(m);
  await m.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await m.callTool({ name: 'session_login', arguments: { session_key: a.secret } })) as any).structuredContent.session_token as string;
  return async (name: string, args: Record<string, unknown> = {}) => ((await m.callTool({ name, arguments: { session_token: token, ...args } })) as any).structuredContent;
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-decision-wake-'));
  mkdirSync(join(dir, 'vault', 'Papers'), { recursive: true }); mkdirSync(join(dir, 'vault', 'Data'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('a decision on what the agent asked for wakes it', () => {
  it('both decisions are wake notices', () => {
    for (const kind of DECISION_NOTICES) expect(TURN_NOTICES.has(kind), kind).toBe(true);
    expect([...DECISION_NOTICES]).toEqual(['access_decision', 'recruit_decision']);
  });

  it('approving an access request wakes the agent that asked, once, with no task held', async () => {
    const w = await world();
    const id = ask(w);
    expect(decisions(await take(w.key), w.lead.id)).toEqual([]); // asking wakes nobody
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(200);
    const got = decisions(await take(w.key), w.lead.id);
    expect(got.map((d) => d.notice)).toEqual(['access_decision']);
    expect(decisions(await take(w.key), w.dev.id)).toEqual([]); // the worker is not woken
  });

  it('denying an access request wakes the agent that asked, once', async () => {
    const w = await world();
    const id = ask(w);
    expect((await api('POST', `/requests/${id}/deny`, { note: 'Not this folder.' })).status).toBe(200);
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['access_decision']);
    const notices = app.keys.recentNotices(w.lead.id).filter((x) => x.kind === 'access_decision');
    expect(notices[0]!.body).toContain('was denied: Not this folder.');
  });

  it('a decision while the PC is offline waits for it, and arrives when it next fetches its orders', async () => {
    const w = await world();
    const id = ask(w);
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=?').run(Date.now() - 6 * 3600_000, w.pc);
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(200);
    // Nothing was fetched while it was away; the order waits on the hub.
    const waiting = app.db.prepare("SELECT state FROM pc_actions WHERE machine_id=? AND kind='deliver' AND agent_id=? AND state='queued'").all(w.pc, w.lead.id);
    expect(waiting).toHaveLength(1);
    expect((await cn('POST', '/check-in', w.key, { ...REPORT, version: '1.0.30' })).status).toBe(200);
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['access_decision']);
  });

  it('no second wake: a decision while the first wake still waits joins it', async () => {
    const w = await world();
    const a = ask(w, 'Papers'), b = ask(w, 'Data');
    expect((await api('POST', `/requests/${a}/approve`, {})).status).toBe(200);
    expect((await api('POST', `/requests/${b}/deny`, {})).status).toBe(200);
    const got = decisions(await take(w.key), w.lead.id);
    // One order with one item: one turn, in which the agent reads both decisions from its notices.
    expect(got).toHaveLength(1);
    expect(app.keys.recentNotices(w.lead.id).filter((x) => x.kind === 'access_decision' && x.current)).toHaveLength(2);
  });

  it('a recruit request approved or denied wakes the coordinator that asked', async () => {
    const w = await world();
    app.db.prepare("INSERT INTO recruit_requests(id,team_id,requested_by,label,role,purpose,status,created_at) VALUES (?,?,?,?,?,?,'pending',?)").run(`rcr_dw${n}`, w.team, w.lead.id, 'helper', 'worker', 'help', Date.now());
    app.teams.denyRecruit(`rcr_dw${n}`, 'Not now.', sys);
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['recruit_decision']);
  });

  it('Wake again sends an unconfirmed decision when no task or request waits, and refuses once it is confirmed', async () => {
    const w = await world();
    const id = ask(w);
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(200);
    await take(w.key); // that wake was taken, and the run ended without reading it
    const again = app.connector.wakeAgain(w.lead.id, sys);
    expect(again).toMatchObject({ task: null, pc: w.pc });
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['access_decision']);
    const audit = app.db.prepare("SELECT details FROM audit_events WHERE action='connector.wake_again' ORDER BY id DESC").get() as { details: string };
    expect(JSON.parse(audit.details)).toMatchObject({ notice: 'access_decision' });
    // Once the agent confirms the notice, nothing waits on it any more.
    const call = await session(w, w.lead);
    const seq = app.keys.recentNotices(w.lead.id).find((x) => x.kind === 'access_decision')!.seq;
    await call('session_ack', { notice_seq: seq });
    expect(() => app.connector.wakeAgain(w.lead.id, sys)).toThrow(/Nothing waits on this agent/);
  });

  it("Wake again sends the decision to its request's team PC, where the first wake went, not the agent's newest PC", async () => {
    const w = await world();
    const other = (await api('POST', '/pcs', { name: `decision-other-${n}` })).body.pc.id as string;
    const otherKey = app.keys.createAppKey({ machineId: other, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    expect((await cn('POST', '/check-in', otherKey, { ...REPORT, version: '1.0.30' })).status).toBe(200);
    // A newer key on another PC: the agent's default PC is now that one, while its team still works on the first.
    app.keys.createSessionKey({ agentId: w.lead.id, label: 'lead elsewhere', machineId: other }, sys);
    const id = ask(w);
    expect(app.db.prepare('SELECT team_id FROM access_requests WHERE id=?').get(id)).toEqual({ team_id: w.team });
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(200);
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['access_decision']);
    expect(app.connector.wakeAgain(w.lead.id, sys)).toMatchObject({ task: null, pc: w.pc });
    expect(decisions(await take(w.key), w.lead.id).map((d) => d.notice)).toEqual(['access_decision']);
    expect(decisions(await take(otherKey), w.lead.id)).toEqual([]);
    // The notice names the request it answers.
    expect(app.db.prepare("SELECT ref_kind, ref_id FROM agent_notices WHERE agent_id=? AND kind='access_decision'").get(w.lead.id)).toEqual({ ref_kind: 'access_request', ref_id: id });
  });
});
