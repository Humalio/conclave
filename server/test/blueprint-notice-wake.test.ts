/**
 * Blueprint notices wake an agent only when they ask it to act (docs/connector.md, "Delivery orders"; docs/blueprint.md,
 * Notices). Each kind has a twin: `replan_requested` (a re-plan to rewrite and submit, or a submission sent back) wakes, and
 * `replan_update` (a re-plan applied or cancelled) waits; `bp_proposal_action` (a proposal to act on) wakes, and `bp_proposal`
 * (a proposal filed, applied or rejected) waits. A waking notice makes one delivery order on its team's PC.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { BLUEPRINT_TURN_NOTICES, NOTICE_WIRE, TURN_NOTICES } from '../src/connector/connector.js';
import { CORE_NOTICES } from '../src/modules/loader.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
const REPORT = { platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };
const TOOLS = { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' };
let app: App, base = '', admin: { cookie: string; csrf: string }, adminId = '';
let n = 0;

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Order = { id: string; kind: string; payload: { agent_id: string; items?: { notice: string }[] } };
/** The PC takes its open orders and reports each done. */
async function take(key: string): Promise<Order[]> {
  const got = (await cn('GET', '/orders', key)).body.orders as Order[];
  for (const o of got) await cn('POST', `/orders/${o.id}/result`, key, { state: 'done' });
  return got;
}
/** The notices this agent was woken for by these orders. */
const woken = (orders: Order[], agent: string) => orders.filter((o) => o.kind === 'deliver' && o.payload.agent_id === agent).flatMap((o) => (o.payload.items ?? []).map((i) => i.notice));

/** A PC with a current connector, and a running team whose coordinator is on it; what starting sent is taken. */
async function world() {
  const pc = (await api('POST', '/pcs', { name: `bp-wake-pc-${++n}` })).body.pc.id as string;
  const key = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
  expect((await cn('POST', '/check-in', key, { ...REPORT, version: '1.0.30' })).status).toBe(200);
  const mk = (label: string) => {
    const a = app.keys.createAgent(`${label} ${n}`, null, sys), k = app.keys.createSessionKey({ agentId: a.id, label, machineId: pc }, sys);
    app.keys.setRules(k.credential.policy_id, [TOOLS], 'test', sys);
    return { id: a.id };
  };
  const lead = mk('lead'), dev = mk('dev');
  const r = await api('POST', '/teams', { name: `bp wake ${n}`, goal: 'Map the field', members: [{ agent_id: lead.id, role: 'coordinator' }, { agent_id: dev.id, role: 'worker' }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const team = r.body.team.id as string;
  expect((await api('POST', `/teams/${team}/start`)).status).toBe(200);
  await take(key);
  const P = app.blueprint.ensureTeamProject(team).id;
  const v = () => app.blueprint.project(P)!.version;
  app.blueprint.write(P, { version: v(), ops: [
    { op: 'upsert', kind: 'module', key: 'FLD', title: 'Field model', team_id: team },
    { op: 'upsert', kind: 'fr', key: 'FR-FLD-01', parent_key: 'FLD', title: 'Fold the field', status: 'agreed' },
  ] }, { kind: 'operator', id: adminId });
  return { pc, key, team, lead, P };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-bp-wake-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;
});
afterAll(async () => { await app.close(); });

describe('Blueprint notices wake the agent only when it must act', () => {
  it('the two kinds that ask for action wake, their information-only twins do not, and older connectors get the first as a plan request', () => {
    expect([...BLUEPRINT_TURN_NOTICES]).toEqual(['replan_requested', 'bp_proposal_action']);
    for (const kind of BLUEPRINT_TURN_NOTICES) {
      expect(TURN_NOTICES.has(kind), kind).toBe(true);
      expect(NOTICE_WIRE[kind], kind).toBe('plan_request');
    }
    for (const kind of ['replan_update', 'bp_proposal']) expect(TURN_NOTICES.has(kind), kind).toBe(false);
    for (const kind of ['replan_requested', 'replan_update', 'bp_proposal', 'bp_proposal_action']) expect(CORE_NOTICES).toContain(kind);
  });

  it('starting a re-plan wakes the coordinator once on its team PC; cancelling it only informs', async () => {
    const w = await world();
    const r = await api('POST', `/projects/${w.P}/replan`, { team_id: w.team, note: 'Rebuild the field' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(woken(await take(w.key), w.lead.id)).toEqual(['replan_requested']);
    expect((await api('POST', `/replans/${r.body.replan.id}/cancel`, { note: 'Not now' })).status).toBe(200);
    expect(app.db.prepare("SELECT kind FROM agent_notices WHERE agent_id=? ORDER BY seq DESC LIMIT 1").get(w.lead.id)).toEqual({ kind: 'replan_update' });
    expect(woken(await take(w.key), w.lead.id)).toEqual([]);
  });

  it('a proposal to act on wakes the agent once on the team PC; a proposal for information does not', async () => {
    const w = await world();
    app.keys.notify(w.lead.id, 'bp_proposal', 'A proposal was applied.', undefined, w.team);
    expect(woken(await take(w.key), w.lead.id)).toEqual([]);
    app.keys.notify(w.lead.id, 'bp_proposal_action', 'A proposal needs a fresh copy.', undefined, w.team);
    expect(woken(await take(w.key), w.lead.id)).toEqual(['bp_proposal_action']);
    expect(woken(await take(w.key), w.lead.id)).toEqual([]); // once
  });
});
