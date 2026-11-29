/**
 * The limit of live logins per app key (docs/onboarding.md#the-app-key-and-its-onboarding-capability): a new app key allows 100;
 * the admin sets a limit from 1 to 500 with PUT /api/keys/:id/live-limit, audited with the old and the new value, admin only.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const sys = { kind: 'system' as const, id: null };

describe('the limit on an app key', () => {
  type Who = { cookie: string; csrf: string };
  let app: App, base = '', admin: Who = { cookie: '', csrf: '' };
  const call = async (who: Who, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const api = (method: string, path: string, body?: unknown) => call(admin, method, path, body);
  const audits = (id: string) => (app.db.prepare("SELECT actor_kind, details FROM audit_events WHERE action='key.live_limit' AND target_id=? ORDER BY id").all(id) as { actor_kind: string; details: string }[]);
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'livelim-'));
    mkdirSync(join(dir, 'vault', 'Notes'), { recursive: true });
    app = await buildApp(testConfig(dir));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    admin = await adminLogin(base);
  });
  afterAll(async () => { await app.close(); });

  it('a new app key allows 100 live logins, and one made with a limit keeps it', async () => {
    const pc = (await api('POST', '/pcs', { name: 'limit-pc' })).body.pc;
    const a = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys);
    const b = app.keys.createAppKey({ machineId: pc.id, appName: 'other', maxLiveSessions: 7 }, sys);
    expect(a.credential.max_live_sessions).toBe(100);
    expect(b.credential.max_live_sessions).toBe(7);
  });

  it('the admin sets a limit from 1 to 500; it is saved, audited with from and to, and shown by the key', async () => {
    const pc = (await api('POST', '/pcs', { name: 'limit-pc-2' })).body.pc;
    const k = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys).credential;
    const r = await api('PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 250 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.key.max_live_sessions).toBe(250);
    expect((await api('GET', `/keys/${k.id}`)).body.key.max_live_sessions).toBe(250);
    const rows = audits(k.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_kind).toBe('admin');
    expect(JSON.parse(rows[0]!.details)).toEqual({ from: 100, to: 250 });
    expect((await api('PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 1 })).status).toBe(200);
    expect((await api('PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 500 })).status).toBe(200);
    // The same value again changes and audits nothing.
    expect((await api('PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 500 })).status).toBe(200);
    expect(audits(k.id)).toHaveLength(3);
  });

  it('if the audit write fails, the limit is not saved, and a retry with the same value saves and audits it', async () => {
    const pc = (await api('POST', '/pcs', { name: 'limit-pc-5' })).body.pc;
    const k = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys).credential;
    const audit = (app.keys as unknown as { audit: { event: (...a: unknown[]) => unknown } }).audit;
    const spy = vi.spyOn(audit, 'event').mockImplementationOnce(() => { throw new Error('audit write failed'); });
    expect(() => app.keys.setLiveLimit(k.id, 300, sys)).toThrow('audit write failed');
    spy.mockRestore();
    expect(app.keys.credential(k.id)!.max_live_sessions).toBe(100);
    expect(audits(k.id)).toHaveLength(0);
    expect(app.keys.setLiveLimit(k.id, 300, sys).max_live_sessions).toBe(300);
    expect(audits(k.id).map((r) => JSON.parse(r.details))).toEqual([{ from: 100, to: 300 }]);
  });

  it('a new session key keeps the stored value of 20, also after a rotation; the column default of 100 is for app keys', async () => {
    const agent = app.keys.createAgent('Limit agent 2', null, sys);
    const sk = app.keys.createSessionKey({ agentId: agent.id, label: 'sk2' }, sys).credential;
    expect(sk.max_live_sessions).toBe(20);
    expect((await api('GET', `/keys/${sk.id}`)).body.key.max_live_sessions).toBe(20);
    const r = await api('POST', `/keys/${sk.id}/rotate`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(app.keys.credential(r.body.key.id)!.max_live_sessions).toBe(20);
  });

  it('a limit outside 1 to 500, a fraction, text, a session key and an unknown key are refused and nothing changes', async () => {
    const pc = (await api('POST', '/pcs', { name: 'limit-pc-3' })).body.pc;
    const k = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys).credential;
    for (const bad of [0, -1, 501, 1.5, '100', null]) expect((await api('PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: bad })).status, String(bad)).toBe(400);
    expect((await api('PUT', `/keys/${k.id}/live-limit`, {})).status).toBe(400);
    expect(app.keys.credential(k.id)!.max_live_sessions).toBe(100);
    const agent = app.keys.createAgent('Limit agent', null, sys);
    const sk = app.keys.createSessionKey({ agentId: agent.id, label: 'sk' }, sys).credential;
    expect((await api('PUT', `/keys/${sk.id}/live-limit`, { max_live_sessions: 5 })).status).toBe(409);
    expect((await api('PUT', '/keys/crd_nope/live-limit', { max_live_sessions: 5 })).status).toBe(404);
    expect(audits(k.id)).toHaveLength(0);
  });

  it('a member cannot set the limit and a signed-out caller cannot either', async () => {
    const pc = (await api('POST', '/pcs', { name: 'limit-pc-4' })).body.pc;
    const k = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys).credential;
    if (HAS_ACCOUNT_PROVIDER) {
      const c = await api('POST', '/users', { username: 'lim-member', display_name: 'Lim Member', role: 'member' });
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'lim-member', password: c.body.password }) });
      const m: Who = { cookie: login.headers.get('set-cookie')!.split(';')[0]!, csrf: ((await login.json()) as any).csrf };
      expect([401, 403]).toContain((await call(m, 'PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 5 })).status);
    }
    expect((await call({ cookie: '', csrf: '' }, 'PUT', `/keys/${k.id}/live-limit`, { max_live_sessions: 5 })).status).toBe(401);
    expect(app.keys.credential(k.id)!.max_live_sessions).toBe(100);
  });
});
