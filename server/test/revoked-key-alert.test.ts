/**
 * A revoked key presented again raises one alert (docs/onboarding.md, "Revoked key used again"): app, agent and connector
 * keys alike, one alert per key with a repeat count within the hour, naming the key's label, its PC and the address of the
 * call, never the key. An unknown or merely suspended key raises none.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base = '';

const mcp = async (appKey: string, method: string, params: Record<string, unknown>) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const login = (appKey: string, sessionKey: string) => mcp(appKey, 'tools/call', { name: 'session_login', arguments: { session_key: sessionKey } });
const alerts = (credentialId?: string) => app.db.prepare("SELECT id, subject, status, details FROM security_alerts WHERE type='revoked_key_used'" + (credentialId ? ' AND subject=?' : '') + ' ORDER BY created_at').all(...(credentialId ? [credentialId] : [])) as { id: string; subject: string; status: string; details: string }[];
const audits = (credentialId: string) => app.db.prepare("SELECT details FROM audit_events WHERE action='key.revoked_used' AND target_id=?").all(credentialId) as { details: string }[];

/** A PC with an active app key and an agent with a session key bound to it. */
let n = 0;
function world() {
  n++;
  const pc = app.keys.createMachine(`revoke-pc-${n}`, null, sys);
  const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code', maxLiveSessions: 5 }, sys);
  const agent = app.keys.createAgent(`Revoke agent ${n}`, null, sys);
  const ses = app.keys.createSessionKey({ agentId: agent.id, label: `Revoke key ${n}`, machineId: pc.id }, sys);
  return { pc, appKey, ses };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrev-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }) as Config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
});
afterAll(async () => { await app?.close(); });

describe('a revoked key presented again', () => {
  it('an app key raises one alert naming its label, PC and source address, never the key, and it is audited', async () => {
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    const r = await mcp(w.appKey.secret, 'tools/list', {});
    expect(r.status).toBe(401);
    const rows = alerts(w.appKey.credential.id);
    expect(rows).toHaveLength(1);
    const d = JSON.parse(rows[0]!.details);
    expect(d).toMatchObject({ label: w.appKey.credential.label, kind: 'app_key', pc: { id: w.pc.id, name: w.pc.name }, removed: false });
    expect(d.source).toMatch(/127\.0\.0\.1|::1/);
    expect(JSON.stringify(rows)).not.toContain(w.appKey.secret);
    expect(JSON.stringify(rows)).not.toContain(w.appKey.secret.split('_')[3]!);
    expect(audits(w.appKey.credential.id)).toHaveLength(1);
  });

  it('a repeat joins the same alert (a count), and the audit entry is written once', async () => {
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    for (let i = 0; i < 4; i++) await mcp(w.appKey.secret, 'tools/list', {});
    const rows = alerts(w.appKey.credential.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details).repeats).toBe(4);
    expect(audits(w.appKey.credential.id)).toHaveLength(1);
  });

  it('another key gets its own alert; the same key after an hour of quiet gets a new one', async () => {
    const a = world(), b = world();
    for (const w of [a, b]) app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    await mcp(a.appKey.secret, 'tools/list', {});
    await mcp(b.appKey.secret, 'tools/list', {});
    expect(alerts(a.appKey.credential.id)).toHaveLength(1);
    expect(alerts(b.appKey.credential.id)).toHaveLength(1);
    app.db.prepare('UPDATE security_alerts SET updated_at=? WHERE subject=?').run(Date.now() - 2 * 3600_000, a.appKey.credential.id);
    await mcp(a.appKey.secret, 'tools/list', {});
    expect(alerts(a.appKey.credential.id)).toHaveLength(2);
  });

  it('an agent (session) key used at login raises the alert, naming the PC it is bound to', async () => {
    const w = world();
    app.keys.setStatus(w.ses.credential.id, 'revoked', 'admin', sys);
    await login(w.appKey.secret, w.ses.secret);
    const rows = alerts(w.ses.credential.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details)).toMatchObject({ label: w.ses.credential.label, kind: 'session_key', pc: { id: w.pc.id } });
  });

  it('a connector call with a revoked app key raises the alert too', async () => {
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.appKey.secret}` }, body: '{}' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(alerts(w.appKey.credential.id)).toHaveLength(1);
  });

  it('behind a registered relay the alert names the user\'s address from the relay\'s header, not the relay', async () => {
    const rly = app.relays.create({ name: 'rev-relay', origin: 'https://10.9.9.9:8443', caSha256: 'a'.repeat(64) }, sys);
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${w.appKey.secret}`, 'x-conclave-relay-secret': rly.secret, 'x-conclave-relay-client': '203.0.113.9' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(r.status).toBe(401);
    expect(JSON.parse(alerts(w.appKey.credential.id)[0]!.details).source).toBe('203.0.113.9');
  });

  it('a revoked bridge key raises the alert too (kind bridge_key), naming its PC', async () => {
    const pc = app.keys.createMachine(`revoke-brg-${++n}`, null, sys);
    const sk = app.setup.createSetupKey(pc.id, sys);
    const code = app.setup.setupPc(app.setup.verifySetupKey(sk.secret, pc.id), { os: 'windows', proposedFolders: [], part: 0 }).pairing_code!;
    const brg = app.setup.pair(code, 'win32', '0.2.0').bridgeKey;
    const row = app.db.prepare("SELECT id FROM bridge_keys WHERE machine_id=? AND status='active'").get(pc.id) as { id: string };
    app.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=? WHERE id=?").run(Date.now() - 20 * 60_000, row.id);
    const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${brg}` }, body: '{}' });
    expect(r.status).toBe(401);
    const rows = alerts(row.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details)).toMatchObject({ kind: 'bridge_key', pc: { id: pc.id, name: pc.name } });
    expect(JSON.stringify(rows)).not.toContain(brg.split('_')[3]!);
  });

  it('an unknown key or a suspended one raises no such alert', async () => {
    const w = world();
    const before = alerts().length;
    await mcp('ah_app_aaaaaaaaaaaa_' + 'x'.repeat(30), 'tools/list', {});
    app.keys.setStatus(w.appKey.credential.id, 'suspended', 'admin', sys);
    await mcp(w.appKey.secret, 'tools/list', {});
    expect(alerts()).toHaveLength(before);
  });

  it('the alert shows with the others, open', async () => {
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'admin', sys);
    await mcp(w.appKey.secret, 'tools/list', {});
    expect(alerts(w.appKey.credential.id)[0]!.status).toBe('open');
  });
});

describe('a key a normal action just ended', () => {
  const minutesAgo = (id: string, m: number) => app.db.prepare('UPDATE credentials SET revoked_at=? WHERE id=?').run(Date.now() - m * 60_000, id);
  const quietAudits = (id: string) => app.db.prepare("SELECT details FROM audit_events WHERE action='key.revoked_used' AND target_id=?").all(id).length;

  it('rotated, archived, superseded or removed within 15 minutes: audited, once, and no alert', async () => {
    for (const reason of ['rotated', 'archived', 'superseded', 'PC removed']) {
      const w = world();
      app.db.prepare("UPDATE credentials SET status='revoked', status_reason=?, revoked_at=? WHERE id=?").run(reason, Date.now(), w.appKey.credential.id);
      await mcp(w.appKey.secret, 'tools/list', {});
      await mcp(w.appKey.secret, 'tools/list', {});
      expect(alerts(w.appKey.credential.id)).toHaveLength(0);
      expect(quietAudits(w.appKey.credential.id)).toBe(1);
    }
  });
  it('the same key after 15 minutes alerts', async () => {
    const w = world();
    app.db.prepare("UPDATE credentials SET status='revoked', status_reason='rotated' WHERE id=?").run(w.appKey.credential.id);
    minutesAgo(w.appKey.credential.id, 16);
    await mcp(w.appKey.secret, 'tools/list', {});
    expect(alerts(w.appKey.credential.id)).toHaveLength(1);
  });
  it('a key an operator revoked alerts at once, and so does a revoke with another reason', async () => {
    const w = world();
    app.keys.setStatus(w.appKey.credential.id, 'revoked', 'copied to a laptop', sys);
    await mcp(w.appKey.secret, 'tools/list', {});
    expect(alerts(w.appKey.credential.id)).toHaveLength(1);
  });
  it('a bridge key ended by Disconnect or a new pairing: no alert in 15 minutes, an alert after', async () => {
    const pc = app.keys.createMachine(`revoke-brg-${++n}`, null, sys);
    const sk = app.setup.createSetupKey(pc.id, sys);
    const code = app.setup.setupPc(app.setup.verifySetupKey(sk.secret, pc.id), { os: 'windows', proposedFolders: [], part: 0 }).pairing_code!;
    const brg = app.setup.pair(code, 'win32', '0.2.0').bridgeKey;
    const row = app.db.prepare("SELECT id FROM bridge_keys WHERE machine_id=? AND status='active'").get(pc.id) as { id: string };
    app.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=? WHERE id=?").run(Date.now(), row.id);
    const call = () => fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${brg}` }, body: '{}' });
    expect((await call()).status).toBe(401);
    expect(alerts(row.id)).toHaveLength(0);
    expect(quietAudits(row.id)).toBe(1);
    app.db.prepare('UPDATE bridge_keys SET revoked_at=? WHERE id=?').run(Date.now() - 16 * 60_000, row.id);
    await call();
    expect(alerts(row.id)).toHaveLength(1);
  });

  it('a bridge key removed with its PC (tombstone): no alert within 15 minutes of the removal, an alert after, naming the PC', async () => {
    const pc = app.keys.createMachine(`revoke-brg-${++n}`, null, sys);
    const sk = app.setup.createSetupKey(pc.id, sys);
    const code = app.setup.setupPc(app.setup.verifySetupKey(sk.secret, pc.id), { os: 'windows', proposedFolders: [], part: 0 }).pairing_code!;
    const brg = app.setup.pair(code, 'win32', '0.2.0').bridgeKey;
    const row = app.db.prepare('SELECT id, key_id, verifier FROM bridge_keys WHERE machine_id=?').get(pc.id) as { id: string; key_id: string; verifier: string };
    const tomb = (at: number) => { app.db.prepare('DELETE FROM key_tombstones WHERE key_id=?').run(row.key_id); app.db.prepare('INSERT INTO key_tombstones(key_id,kind,verifier,credential_id,machine_id,label,status_reason,revoked_at,removed_at) VALUES (?,?,?,?,?,?,?,?,?)').run(row.key_id, 'bridge_key', row.verifier, row.id, pc.id, null, 'PC removed', at, at); };
    app.db.prepare('DELETE FROM bridge_keys WHERE id=?').run(row.id);
    const call = () => fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${brg}` }, body: '{}' });
    tomb(Date.now());
    expect((await call()).status).toBe(401);
    expect(alerts(row.id)).toHaveLength(0);
    tomb(Date.now() - 20 * 60_000);
    await call();
    const rows = alerts(row.id);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details)).toMatchObject({ kind: 'bridge_key', removed: true, pc: { id: pc.id } });
  });
});

describe('a rotation for a suspected leak', () => {
  it('a key rotated as a suspected leak, used again at once, raises the alert; a routine rotation does not', async () => {
    const leak = world(), routine = world();
    const l = app.keys.rotate(leak.ses.credential.id, sys, { reason: 'suspected_leak' });
    app.keys.rotate(routine.ses.credential.id, sys, { reason: 'routine' });
    await login(leak.appKey.secret, leak.ses.secret);
    await login(routine.appKey.secret, routine.ses.secret);
    expect(l.credential.id).not.toBe(leak.ses.credential.id);
    expect(alerts(leak.ses.credential.id)).toHaveLength(1);
    expect(alerts(routine.ses.credential.id)).toHaveLength(0);
  });
});
