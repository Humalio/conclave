import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig } from './hub.js';
import { totp } from '../src/util/crypto.js';

const PASSWORD = 'correct horse battery';
let app: App, base = '', secret = '';

/** A sign-in from one client address (the hub trusts X-Forwarded-For from loopback, as behind its proxy). */
const login = async (ip: string, password: string, code?: string, username = 'admin') => {
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ username, password, ...(code ? { totp: code } : {}) }) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const clear = () => app.db.prepare("DELETE FROM usage_counters WHERE metric LIKE 'admin_login_fail%'").run();
const alerts = () => (app.db.prepare("SELECT COUNT(*) n FROM security_alerts WHERE type='admin_login_attack'").get() as { n: number }).n;
/** The current code. A code works once, so the last used step is forgotten first (the use-once rule has its own tests). */
const code = () => { app.db.prepare('UPDATE admin_users SET totp_last_step=NULL').run(); return totp(secret, Date.now()); };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahlock-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = testConfig(dir, { adminPassword: PASSWORD });
  app = await buildApp(config);
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  // The admin enrols two-factor, so a good sign-in is password and code.
  const first = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PASSWORD }) });
  const cookie = first.headers.get('set-cookie')!.split(';')[0]!, csrf = ((await first.json()) as { csrf: string }).csrf;
  const h = { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf };
  secret = ((await (await fetch(`${base}/api/totp/enroll`, { method: 'POST', headers: h, body: '{}' })).json()) as { secret: string }).secret;
  const ok = await fetch(`${base}/api/totp/confirm`, { method: 'POST', headers: h, body: JSON.stringify({ code: totp(secret, Date.now()) }) });
  expect(ok.status).toBe(200);
});
afterAll(async () => { await app.close(); });

describe('console sign-in limits', () => {
  it('wrong passwords for admin from many changing addresses do not lock the admin out', async () => {
    clear();
    for (let i = 0; i < 40; i++) expect((await login(`203.0.113.${i + 1}`, `guess ${i}`)).status).toBe(401);
    // Forty failures from forty addresses: the old per-name count would have refused everyone from the tenth.
    const good = await login('198.51.100.9', PASSWORD, code());
    expect(good.status).toBe(200);
    expect(good.body.username).toBe('admin');
  });

  it('one address is limited, and so is one address against one name', async () => {
    clear();
    for (let i = 0; i < 10; i++) expect((await login('192.0.2.1', `guess ${i}`, undefined, `nobody${i % 2}`)).status).toBe(401);
    expect((await login('192.0.2.1', 'again', undefined, 'nobody0')).status).toBe(429);
    // The limit is the address's: another address is unaffected.
    expect((await login('192.0.2.2', 'again', undefined, 'nobody0')).status).toBe(401);
    // A pair that reached its own limit is refused although the address as a whole has room (other names, fewer failures).
    clear();
    for (let i = 0; i < 10; i++) expect((await login('192.0.2.3', `g${i}`)).status).toBe(401);
    expect((await login('192.0.2.3', PASSWORD, code())).status).toBe(429);
  });

  it('while a name is under attack each address has a stricter budget for it, and a good sign-in from a new address still works', async () => {
    clear();
    for (let i = 0; i < 10; i++) expect((await login(`100.64.0.${i + 1}`, `guess ${i}`)).status).toBe(401);
    // The name is under attack now: a new address gets three wrong tries, then none.
    for (let i = 0; i < 3; i++) expect((await login('100.64.1.1', `more ${i}`)).status).toBe(401);
    expect((await login('100.64.1.1', 'one more')).status).toBe(429);
    // Even the right password and code are refused from that address while it is spent...
    expect((await login('100.64.1.1', PASSWORD, code())).status).toBe(429);
    // ...but the owner, from an address that has not failed, signs in.
    const good = await login('100.64.2.2', PASSWORD, code());
    expect(good.status).toBe(200);
    // Wrong two-factor codes from an address count against its budget too.
    for (let i = 0; i < 3; i++) expect((await login('100.64.3.3', PASSWORD, '000000')).status).toBe(401);
    expect((await login('100.64.3.3', PASSWORD, code())).status).toBe(429);
  });

  it('raises one alert to the operator when a name goes under attack', async () => {
    clear();
    app.db.prepare("DELETE FROM security_alerts WHERE type='admin_login_attack'").run();
    for (let i = 0; i < 9; i++) await login(`172.16.0.${i + 1}`, `guess ${i}`);
    expect(alerts()).toBe(0);
    for (let i = 9; i < 14; i++) await login(`172.16.0.${i + 1}`, `guess ${i}`);
    expect(alerts()).toBe(1);
    const a = app.db.prepare("SELECT severity, subject, details FROM security_alerts WHERE type='admin_login_attack'").get() as { severity: string; subject: string; details: string };
    expect([a.severity, a.subject]).toEqual(['warning', 'admin']);
    expect(JSON.parse(a.details)).toMatchObject({ count: 10, addresses: 10 });
  });
});
