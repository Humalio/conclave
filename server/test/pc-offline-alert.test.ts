/**
 * A PC offline while its agents have work (docs/connector.md, "A PC offline with work"): one warning for each PC whose
 * connector has not checked in for more than 10 minutes while a turn of a running team waits on one of its agents. It
 * closes when the PC checks in or the work no longer waits, and stays closed for that outage once the operator closes it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { OFFLINE_ALERT_MS } from '../src/connector/offlineWork.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, base = '', cookie = '', csrf = '';
const ok = (r: Res) => { if (r.isError) throw new Error((r.content ?? []).map((c) => c.text).join('\n')); return r.structuredContent; };
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
let n = 0;
/** A running team whose worker and reviewer each run on a PC of their own, both checked in. */
async function team() {
  const name = `PO${++n}`;
  const pc = async (who: string) => {
    const id = (await api('POST', '/pcs', { name: `${name.toLowerCase()}-${who}` })).body.pc.id as string;
    return { id, appKey: app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret };
  };
  const [lead, work, review] = [await pc('lead'), await pc('work'), await pc('review')];
  const agent = async (label: string, on: { id: string; appKey: string }) => {
    const a = app.keys.createAgent(`${name}-${label}`, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label, machineId: on.id }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    const c = new Client({ name: 'test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${on.appKey}` } } }));
    const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret } })) as Res).structuredContent.session_token;
    const call: Call = async (tool, args = {}) => (await c.callTool({ name: tool, arguments: { session_token: token, ...args } })) as Res;
    return { id: a.id, cred: k.credential.id, label: `${name}-${label}`, call };
  };
  const [c, w, r] = [await agent('coord', lead), await agent('worker', work), await agent('rev', review)];
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred },
    { agent_id: r.id, role: 'reviewer', credential_id: r.cred }] }, sys).id;
  app.teams.start(id, sys);
  for (const p of [lead, work, review]) await checkIn(p);
  return { id, c, w, r, pcs: { lead, work, review } };
}
type T = Awaited<ReturnType<typeof team>>;
const checkIn = async (pc: { appKey: string }) => {
  const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${pc.appKey}` }, body: JSON.stringify({ version: '1.4.0' }) });
  expect(r.status).toBe(200);
};
const assigned = async (X: T) => {
  const t = ok(await X.c.call('task_create', { team_id: X.id, title: `Task ${++n}`, reviewer: X.r.id })).task;
  ok(await X.c.call('task_assign', { task_id: t.id, agent_id: X.w.id }));
  return t.id as string;
};
/** As if the PC's connector had last checked in `ms` ago. */
const silent = (pc: { id: string }, ms = OFFLINE_ALERT_MS + 60_000) => app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=?').run(Date.now() - ms, pc.id);
const alerts = (pc: { id: string }) => (app.db.prepare("SELECT id, severity, status, details FROM security_alerts WHERE type='pc_offline_with_work' AND subject=? ORDER BY created_at, rowid").all(pc.id) as { id: string; severity: string; status: string; details: string }[])
  .map((a) => ({ ...a, details: JSON.parse(a.details) as { pc_name: string; tasks: number; agents: string[]; since: number; message: string } }));
const states = (pc: { id: string }) => alerts(pc).map((a) => a.status);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahpcoff-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long', maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  app.connector.upSince = 0; // as a hub that has been up for a long time
});
afterAll(async () => { await app?.close(); });

describe('a PC offline while its agents have work', () => {
  it('raises one warning after 10 minutes, shown for that PC, and closes it when the PC checks in', async () => {
    const X = await team(), pc = X.pcs.work;
    await assigned(X);
    await assigned(X);
    silent(pc, OFFLINE_ALERT_MS - 60_000);
    app.connector.tick();
    expect(alerts(pc)).toEqual([]); // not yet 10 minutes
    silent(pc);
    app.connector.tick();
    app.connector.tick();
    expect(alerts(pc)).toHaveLength(1);
    expect(alerts(pc)[0]).toMatchObject({ severity: 'warning', status: 'open', details: { pc_name: expect.stringContaining('-work'), tasks: 2, agents: [X.w.label] } });
    expect(alerts(pc)[0]!.details.message).toContain('"conclave start" starts it');
    const shown = (await api('GET', `/alerts?credential=${pc.id}`)).body.alerts as { type: string; status: string }[];
    expect(shown.filter((a) => a.type === 'pc_offline_with_work')).toMatchObject([{ status: 'open' }]);
    // The other PCs of the team are online, or have nothing waiting: no alert.
    silent(X.pcs.lead);
    app.connector.tick();
    expect([alerts(X.pcs.lead), alerts(X.pcs.review)]).toEqual([[], []]);
    await checkIn(pc);
    expect(states(pc)).toEqual(['closed']); // at the check-in itself, before any tick
  });

  it('counts a waiting review for the reviewer\'s PC, not the finished work of the assignee\'s', async () => {
    const X = await team();
    const task = await assigned(X);
    ok(await X.w.call('task_start', { task_id: task }));
    ok(await X.w.call('task_submit', { task_id: task, summary: 'done' }));
    silent(X.pcs.work);
    silent(X.pcs.review);
    app.connector.tick();
    expect(alerts(X.pcs.work)).toEqual([]);
    expect(alerts(X.pcs.review)).toMatchObject([{ status: 'open', details: { tasks: 1, agents: [X.r.label] } }]);
  });

  it('closes while the work waits on nobody (a paused team) and raises again when it waits once more', async () => {
    const X = await team(), pc = X.pcs.work;
    await assigned(X);
    silent(pc);
    app.connector.tick();
    expect((await api('POST', `/teams/${X.id}/pause`)).status).toBe(200);
    app.connector.tick();
    app.connector.tick();
    expect(states(pc)).toEqual(['closed']);
    expect((await api('POST', `/teams/${X.id}/resume`)).status).toBe(200);
    app.connector.tick();
    expect(states(pc)).toEqual(['closed', 'open']);
  });

  it('stays closed for that outage once the operator closes it, and a later outage raises a new one', async () => {
    const X = await team(), pc = X.pcs.work;
    await assigned(X);
    silent(pc);
    app.connector.tick();
    expect((await api('POST', `/alerts/${alerts(pc)[0]!.id}/close`)).status).toBe(200);
    app.connector.tick();
    expect(states(pc)).toEqual(['closed']);
    // Later: the PC was back after that alert, and went silent again.
    app.db.prepare('UPDATE security_alerts SET created_at=created_at-? WHERE subject=?').run(3 * OFFLINE_ALERT_MS, pc.id);
    silent(pc);
    app.connector.tick();
    expect(states(pc)).toEqual(['closed', 'open']);
  });

  it('stays quiet for a suspended PC, and right after the hub started', async () => {
    const X = await team(), pc = X.pcs.work;
    await assigned(X);
    silent(pc);
    app.connector.upSince = Date.now() - 60_000; // the hub was down or has just started: check-ins could not arrive
    app.connector.tick();
    expect(alerts(pc)).toEqual([]);
    app.connector.upSince = 0;
    expect((await api('POST', `/pcs/${pc.id}/suspend`)).status).toBe(200);
    app.connector.tick();
    expect(alerts(pc)).toEqual([]);
    expect((await api('POST', `/pcs/${pc.id}/reactivate`)).status).toBe(200);
    app.connector.tick();
    expect(states(pc)).toEqual(['open']);
  });
});
