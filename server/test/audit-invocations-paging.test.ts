import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { toBars } from '../src/audit/list.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

it('keeps old call consumers working while bounded pages apply whole-window filters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'audit-invocation-route-'));
  const config = testConfig(root);
  mkdirSync(config.vaultDir);
  const app = await buildApp(config);
  try {
    const login = await app.fastify.inject({ method: 'POST', url: '/api/login',
      payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
    const now = Date.now();
    const add = app.db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at,args_summary)
      VALUES (?,?,'sample','error',1,?,?)`);
    add.run('older', 'agent_a', now - 21 * 86_400_000, '{"text":"needle"}');
    add.run('newer', 'agent_a', now - 2 * 86_400_000, '{"text":"needle"}');
    add.run('other', 'agent_b', now - 1 * 86_400_000, '{"text":"needle"}');
    const legacy = await app.fastify.inject({ url: '/api/invocations?limit=200', headers: { cookie } });
    expect(legacy.json().invocations.map((row: { id: string }) => row.id)).toEqual(['other','newer','older']);
    const url = '/api/invocations?limit=1&agent=agent_a&q=needle&from=' + (now - 30 * 86_400_000);
    const first = await app.fastify.inject({ url, headers: { cookie } });
    expect(first.statusCode).toBe(200);
    expect(first.json().invocations.map((row: { id: string }) => row.id)).toEqual(['newer']);
    const second = await app.fastify.inject({ url: url + '&cursor=' + first.json().next, headers: { cookie } });
    expect(second.statusCode).toBe(200);
    expect(second.json().invocations.map((row: { id: string }) => row.id)).toEqual(['older']);
    expect(second.json().next).toBeNull();
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('caps the old list forms at 100 rows until they are removed (D6.9)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'audit-old-limit-'));
  const config = testConfig(root);
  mkdirSync(config.vaultDir);
  const app = await buildApp(config);
  try {
    const login = await app.fastify.inject({ method: 'POST', url: '/api/login',
      payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
    const cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
    const now = Date.now();
    const add = app.db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at,args_summary)
      VALUES (?,'agent_a','sample','ok',1,?,'{}')`);
    const event = app.db.prepare(`INSERT INTO audit_events(actor_kind,actor_id,action,target_id,details,created_at)
      VALUES ('system','sys','test.event',NULL,'{}',?)`);
    for (let i = 0; i < 150; i++) { add.run('call-' + i, now - i * 1000); event.run(now - i * 1000); }
    const calls = await app.fastify.inject({ url: '/api/invocations?limit=2000', headers: { cookie } });
    expect(calls.json().invocations).toHaveLength(100);
    const audit = await app.fastify.inject({ url: '/api/audit?limit=200', headers: { cookie } });
    expect(audit.json().events).toHaveLength(100);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('folds hours into the viewer\'s own days for day bars (D6.9)', () => {
  const HOUR = 3_600_000, tz = 'America/New_York';
  // 1 Mar 2026 05:00 UTC is midnight in New York (UTC-5); 30 hours from there cover two New York days.
  const start = Date.UTC(2026, 2, 1, 5);
  const hours = Array.from({ length: 30 }, (_, i) => ({ at: start + i * HOUR, total: 1, problems: i % 2 }));
  const fmt = new Intl.DateTimeFormat('en', { timeZone: tz, month: 'short', day: 'numeric' });
  const bars = toBars(hours, 24 * HOUR, tz, fmt);
  expect(bars.map((b) => [b.at, b.total, b.label])).toEqual([[start, 24, 'Mar 1'], [start + 24 * HOUR, 6, 'Mar 2']]);
  expect(bars[0]!.problems).toBe(12);
  // Hour bars stay as they are, with no UTC suffix on any label.
  expect(toBars(hours.slice(0, 2), HOUR, tz, fmt).map((b) => b.at)).toEqual([start, start + HOUR]);
  expect(bars.every((b) => !b.label.includes('UTC'))).toBe(true);
});
