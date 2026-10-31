/**
 * Sign-in input (POST /api/login): the username, password and 2FA code are bounded, so a junk sign-in is refused before any
 * password hashing and never becomes a huge rate-limit key; a right sign-in still works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, ADMIN_USERNAME, ADMIN_PASSWORD } from './hub.js';

describe('sign-in input limits', () => {
  let app: App, base = '';
  const login = async (b: unknown) => {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'loginlim-'));
    mkdirSync(join(dir, 'vault', 'Notes'), { recursive: true });
    app = await buildApp(testConfig(dir));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  });
  afterAll(async () => { await app.close(); });

  it('refuses an over-long username, password or code as a bad request, and a right sign-in still works', async () => {
    expect((await login({ username: 'a'.repeat(201), password: 'x' })).status).toBe(400);
    expect((await login({ username: ADMIN_USERNAME, password: 'x'.repeat(1025) })).status).toBe(400);
    expect((await login({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD, totp: '1'.repeat(21) })).status).toBe(400);
    const ok = await login({ username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.username).toBe(ADMIN_USERNAME);
  });
});
