import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from './hub.js';

const system = { kind: 'system', id: null } as const;
let app: App;

beforeAll(async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'conclave-skill-usage-')));
  mkdirSync(config.vaultDir);
  app = await buildApp(config);
});
afterAll(async () => { await app?.close(); });

it('stores a day\'s skill calls per agent and skill, replaces them on a repeated report, and refuses unbound agents and bad names', async () => {
  const pc = app.keys.createMachine('skill-usage-pc', null, system);
  const active = app.keys.createAgent('Skill seat', null, system);
  const unbound = app.keys.createAgent('Unbound seat', null, system);
  app.keys.createSessionKey({ agentId: active.id, label: 'Worker', machineId: pc.id }, system);
  const key = app.keys.createAppKey({ machineId: pc.id, appName: 'conclave-connector', maxLiveSessions: 10 }, system).secret;
  app.connector.checkIn(pc.id, { version: '1.0.16', usage_opt_in: true });
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const send = (skills: unknown[]) => app.fastify.inject({
    method: 'POST', url: '/connector/v1/usage', headers: { authorization: 'Bearer ' + key },
    payload: { day, rows: [], skills },
  });
  const stored = () => app.db.prepare('SELECT agent_id, skill, calls FROM connector_skill_usage WHERE machine_id=? AND day=? ORDER BY skill').all(pc.id, day);

  const first = await send([
    { agent_id: active.id, skill: 'meeting-transcribe', calls: 2 },
    { agent_id: unbound.id, skill: 'meeting-transcribe', calls: 9 },
    { agent_id: active.id, skill: '../secret plan', calls: 4 },
  ]);
  expect(first.statusCode).toBe(200);
  expect(stored()).toEqual([{ agent_id: active.id, skill: 'meeting-transcribe', calls: 2 }]);

  // A repeated report of the same day replaces the counts: the later count is the day's total, not added on.
  const again = await send([{ agent_id: active.id, skill: 'meeting-transcribe', calls: 3 }]);
  expect(again.statusCode).toBe(200);
  expect(stored()).toEqual([{ agent_id: active.id, skill: 'meeting-transcribe', calls: 3 }]);
});
