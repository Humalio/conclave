import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { sha256Hex } from '../src/util/crypto.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

it('keeps old identities and sessions in storage and authorizes only the bound operator', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'operator-seat-'));
  const config = testConfig(directory, { modulesDir: undefined });
  mkdirSync(config.vaultDir);
  let app = await buildApp(config);
  try {
    expect(app.db.prepare('SELECT COUNT(*) n FROM admin_users').get()).toEqual({ n: 1 });
    const legacySession = 'synthetic-old-console-session';
    app.db.prepare(`INSERT INTO admin_users(id,username,password_hash,role,created_at)
      SELECT 'old_admin','other-admin',password_hash,'admin',1 FROM admin_users WHERE username=?`).run(ADMIN_USERNAME);
    app.db.prepare(`INSERT INTO admin_sessions(id_hash,admin_id,csrf_token,created_at,last_seen_at,expires_at)
      VALUES (?,'old_admin','synthetic-csrf',1,1,?)`).run(Buffer.from(sha256Hex(legacySession), 'hex'), Date.now() + 60_000);
    await app.close();
    // A second administrator cannot sign in without the account module, so the hub says so instead of starting.
    await expect(buildApp({ ...config, adminUsername: undefined })).rejects.toThrow(/data of module users \(Users\), which is not loaded/);
    app = await buildApp({ ...config, adminUsername: undefined, withoutModules: ['users'] });
    const operator = app.db.prepare('SELECT id FROM admin_users WHERE username=?').get(ADMIN_USERNAME) as { id: string };
    expect(() => app.keys.checkOwner(operator.id)).not.toThrow();
    expect(() => app.keys.checkOwner('old_admin')).toThrow('Only the operator account is available.');
    const login = (username: string) => app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username, password: ADMIN_PASSWORD } });
    expect((await login(ADMIN_USERNAME)).statusCode).toBe(200);
    expect((await login('other-admin')).statusCode).toBe(401);
    const headers = { cookie: 'ah_admin=' + legacySession };
    expect((await app.fastify.inject({ url: '/api/session', headers })).json()).toEqual({ signed_in: false });
    expect((await app.fastify.inject({ url: '/api/me', headers })).statusCode).toBe(401);
    expect(app.db.prepare("SELECT id FROM admin_users WHERE id='old_admin'").get()).toEqual({ id: 'old_admin' });
    expect(app.db.prepare("SELECT 1 n FROM admin_sessions WHERE admin_id='old_admin'").get()).toEqual({ n: 1 });
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
