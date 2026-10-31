import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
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
