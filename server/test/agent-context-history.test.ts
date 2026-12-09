/**
 * Context readings over time (design "telemetry insights", part 1): one row per check-in that reports an agent's context, at most
 * a minute apart, only under the PC's usage opt-in; deleted with the PC's data; read by the operator only.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (key: string, body: unknown) => {
  const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  return r.status;
};
const newPc = async (name: string) => {
  const id = (await api('POST', '/pcs', { name })).body.pc.id as string;
  return { id, key: app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 50 }, sys).secret };
};
const agentOn = (pcId: string, label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pcId }, sys);
  return a.id;
};
const base0 = { version: '1.4.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }] };
const ctx = (agent_id: string, tokens: number) => ({ agent_id, source: 'connector', client: 'claude_code', model: 'claude-sonnet-4-5', context_tokens: tokens, window: 200_000, percent: 0, turn_tokens: 1000, compacted_at: null, compacts: 1, at: Date.now() });
const rows = (agentId: string) => app.db.prepare('SELECT * FROM agent_context_history WHERE agent_id=? ORDER BY reported_at').all(agentId) as any[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahctxh-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('context history', () => {
  it('keeps a row per check-in a minute apart under the opt-in, and none without it', async () => {
    const on = await newPc('ch-on'), off = await newPc('ch-off'), a = agentOn(on.id, 'ch-a'), b = agentOn(off.id, 'ch-b');
    let t = Date.now();
    const clock = vi.spyOn(app.connector as any, 'now').mockImplementation(() => t);
    for (let i = 0; i < 3; i++) { t += 61_000; expect(await cn(on.key, { ...base0, usage_opt_in: true, context: [ctx(a, 40_000 + i * 10_000)] })).toBe(200); }
    expect(rows(a).map((r) => r.context_tokens)).toEqual([40_000, 50_000, 60_000]);
    t += 5_000; await cn(on.key, { ...base0, usage_opt_in: true, context: [ctx(a, 70_000)] }); // inside the minute
    expect(rows(a)).toHaveLength(3);
    for (let i = 0; i < 3; i++) { t += 61_000; await cn(off.key, { ...base0, usage_opt_in: false, context: [ctx(b, 40_000)] }); }
    expect(rows(b)).toHaveLength(0);
    clock.mockRestore();
  });

  it('is read by the operator, as numbers only, and says not shared once the PC opts out', async () => {
    const pc = await newPc('ch-read'), a = agentOn(pc.id, 'ch-r');
    expect(await cn(pc.key, { ...base0, usage_opt_in: true, context: [ctx(a, 100_000)] })).toBe(200);
    const h = (await api('GET', `/agents/${a}/context/history?days=7`)).body;
    expect(h).toMatchObject({ shared: true, days: 7 });
    expect(h.points).toHaveLength(1);
    expect(h.points[0]).toMatchObject({ context_tokens: 100_000, window: 200_000, percent: 50, compacts: 1, model: 'claude-sonnet-4-5' });
    expect((await api('GET', `/agents/${a}/context/history?days=0`)).status).toBe(400);
    await cn(pc.key, { ...base0, usage_opt_in: false });
    expect((await api('GET', `/agents/${a}/context/history`)).body).toMatchObject({ shared: false, why: 'not_shared' });
  });

  it('is cut after the usage retention days and goes with the PC', async () => {
    const pc = await newPc('ch-ret'), a = agentOn(pc.id, 'ch-t');
    await cn(pc.key, { ...base0, usage_opt_in: true, context: [ctx(a, 1)] });
    const old = Date.now() - 401 * 86_400_000;
    app.db.prepare('INSERT INTO agent_context_history(agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model,compacts) VALUES (?,?,?,?,?,?,?,?)').run(a, pc.id, old, 5, 100, 1, 'm', 0);
    expect(rows(a)).toHaveLength(2);
    await app.maintenance.run();
    expect(rows(a)).toHaveLength(1);
    expect(rows(a)[0].context_tokens).toBe(1);
  });

  it('Compact keeps hourly context statistics, the last real sample, and recent detail', async () => {
    const pc = await newPc('ch-compact'), a = agentOn(pc.id, 'ch-c');
    await cn(pc.key, { ...base0, usage_opt_in: true, context: [ctx(a, 100_000)] });
    const hour = 3_600_000;
    const older = Math.floor(Date.now() / hour) * hour - 60 * hour;
    const seed = app.db.prepare(`INSERT INTO agent_context_history
      (agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model,compacts)
      VALUES (?,?,?,?,?,1,?,?)`);
    seed.run(a, pc.id, older + 120_000, 30, 100, 'first', 2);
    seed.run(a, pc.id, older + 60_000, 90, 100, 'first', 8);
    seed.run(a, pc.id, older, 10, 100, 'first', 1);
    seed.run(a, pc.id, older + 180_000, 20, 200, 'first', 0);
    seed.run(a, pc.id, older + 240_000, 40, 100, 'second', 0);
    seed.run(a, pc.id, older + 300_000, 50, null, 'second', 0);
    seed.run(a, pc.id, older + 360_000, 60, null, 'second', 2);
    const snapshot = () => app.connector.insightsOf([a], 7)[a];
    const before = snapshot();
    expect(before).toMatchObject({ readings: 8, fill_pct: 38, compacts: 8, compacts_24h: 0 });

    const health = app.maintenance.health!;
    expect((await health.compact(sys)).context_rows_removed).toBe(0);
    expect(rows(a)).toHaveLength(8);
    const compact = await api('POST', '/db-health/compact', { password: ADMIN_PASSWORD, summarize_context: true });
    expect(compact.status).toBe(200);
    expect(compact.body.compact.context_rows_removed).toBe(3);
    expect(snapshot()).toEqual(before);
    const history = (await api('GET', `/agents/${a}/context/history?days=7`)).body.points;
    expect(history).toHaveLength(5);
    expect(history[0]).toMatchObject({ at: older + 120_000, percent: 30, model: 'first', compacts: 2,
      summary: { samples: 3, average_percent: 130 / 3, min_percent: 10, max_percent: 90, min_compacts: 1, max_compacts: 8 } });
    expect(history[3]).toMatchObject({ percent: null, summary: { samples: 2, average_percent: null, min_percent: null, max_percent: null } });
    expect(history[4]).not.toHaveProperty('summary');
    expect((await health.compact(sys, true)).context_rows_removed).toBe(0);
    expect(snapshot()).toEqual(before);
  });
});
