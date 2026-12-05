import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const system = { kind: 'system', id: null } as const;
let app: App;
let cookie: string;

const row = (agent_id: string, input_tokens: number, turns: number | null = 1) => ({
  agent_id, client: 'claude_code', model: 'model-a', input_tokens, output_tokens: 0,
  cache_read_tokens: 0, cache_write_tokens: 0, sessions: 1, turns,
});
const usage = (pc: string, days = 30) => app.fastify.inject({ url: '/api/pcs/' + pc + '/usage?days=' + days, headers: { cookie } });

beforeAll(async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'conclave-usage-batch-')));
  mkdirSync(config.vaultDir);
  app = await buildApp(config);
  const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
});
afterAll(async () => { await app?.close(); });

it('keeps valid and attributable historical usage despite malformed or unrelated rows', async () => {
  const pc = app.keys.createMachine('usage-test-pc', null, system);
  const otherPc = app.keys.createMachine('separate-test-pc', null, system);
  const active = app.keys.createAgent('Current usage seat', null, system);
  const moved = app.keys.createAgent('Previously registered usage seat', null, system);
  const unrelated = app.keys.createAgent('Unrelated usage seat', null, system);
  app.keys.createSessionKey({ agentId: active.id, label: 'Worker', machineId: pc.id }, system);
  const old = app.keys.createSessionKey({ agentId: moved.id, label: 'Former Worker', machineId: pc.id }, system).credential;
  app.keys.setStatus(old.id, 'revoked', 'Fixture seat moved', system);
  app.keys.createSessionKey({ agentId: moved.id, label: 'Moved Worker', machineId: otherPc.id }, system);
  app.keys.createSessionKey({ agentId: unrelated.id, label: 'Other Worker', machineId: otherPc.id }, system);
  const key = app.keys.createAppKey({ machineId: pc.id, appName: 'conclave-connector', maxLiveSessions: 10 }, system).secret;
  const send = (day: string, rows: unknown[]) => app.fastify.inject({
    method: 'POST', url: '/connector/v1/usage', headers: { authorization: 'Bearer ' + key }, payload: { day, rows },
  });
  app.connector.checkIn(pc.id, { version: '1.0.16', usage_opt_in: true });
  expect((await usage(pc.id)).json()).toMatchObject({ opted_in: true, reported: false, days: [] });
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const start = Date.parse(day + 'T00:00:00Z');
  // Place the recorded former binding wholly in the fixture day, so the test is independent of midnight and wall time.
  app.db.prepare('UPDATE credentials SET created_at=?, revoked_at=? WHERE id=?').run(start + 60_000, start + 120_000, old.id);

  const seed = await send(day, [row(active.id, 5), { ...row(active.id, 7), model: 'earlier-model' }]);
  expect(seed.statusCode).toBe(200);
  const batch = [row(active.id, 16), row(unrelated.id, 90), row(moved.id, 25, null), row(active.id, -1), row(active.id, 4)];
  for (let replay = 0; replay < 2; replay++) {
    const saved = await send(day, batch);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ ok: true, accepted: 3, rejected: [{ index: 1, reason: 'agent_not_bound' }, { index: 3, reason: 'invalid_row' }] });
    const current = (await usage(pc.id)).json();
    expect(current).toMatchObject({ reported: true, total: { input_tokens: 52, turns: null } });
    expect(current.days).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent_id: active.id, model: 'earlier-model', input_tokens: 7 }),
      expect.objectContaining({ agent_id: active.id, model: 'model-a', input_tokens: 20, turns: 2 }),
      expect.objectContaining({ agent_id: moved.id, input_tokens: 25, turns: null }),
    ]));
    expect(current.days).toHaveLength(3);
  }

  const nextDay = new Date(start + 86_400_000).toISOString().slice(0, 10);
  expect((await send(nextDay, [row(moved.id, 100)])).statusCode).toBe(400);
  expect((await send(day, [row(unrelated.id, 9), row(active.id, -4)])).statusCode).toBe(400);
  expect((await send(day, Array.from({ length: 501 }, () => row(active.id, 1)))).statusCode).toBe(400);
  expect((await usage(pc.id)).json().total.input_tokens).toBe(52);

  // A later complete report for current seats may replace their rows, while older usage stays attributed to the old PC.
  expect((await send(day, [row(active.id, 8)])).statusCode).toBe(200);
  const complete = (await usage(pc.id)).json();
  expect(complete.total.input_tokens).toBe(33);
  expect(complete.days).toHaveLength(2);
  expect(complete.days).toContainEqual(expect.objectContaining({ agent_id: moved.id, input_tokens: 25 }));

  const otherKey = app.keys.createAppKey({ machineId: otherPc.id, appName: 'conclave-connector', maxLiveSessions: 10 }, system).secret;
  app.connector.checkIn(otherPc.id, { version: '1.0.16', usage_opt_in: true });
  const newReport = await app.fastify.inject({
    method: 'POST', url: '/connector/v1/usage', headers: { authorization: 'Bearer ' + otherKey },
    payload: { day: nextDay, rows: [row(moved.id, 12)] },
  });
  expect(newReport.statusCode).toBe(200);
  const agentUsage = await app.fastify.inject({ url: '/api/agents/' + moved.id + '/usage', headers: { cookie } });
  expect(agentUsage.json()).toMatchObject({ reported: true, total: { input_tokens: 37, turns: null } });
  expect(agentUsage.json().by).toEqual(expect.arrayContaining([
    expect.objectContaining({ pc_id: pc.id, input_tokens: 25 }), expect.objectContaining({ pc_id: otherPc.id, input_tokens: 12 }),
  ]));
  expect(app.connector.weekCostOf([moved.id])).toMatchObject({ [moved.id]: { reported: true, tokens: { input: 37 } } });
});
