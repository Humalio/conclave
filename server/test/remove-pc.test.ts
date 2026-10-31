import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin } from './hub.js';
import { hmacHex } from '../src/util/crypto.js';

// Remove PC (docs/operations.md, "Remove a PC"): the Stale rule for one PC, with its refusals and tombstones.
const sys = { kind: 'system' as const, id: null };
const op = { kind: 'admin' as const, id: 'admin' };
const PASSWORD = 'correct horse battery';
const HOUR = 3600_000;
let app: App, base: string, cookie = '', csrf = '', dir = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const health = () => app.maintenance.health!;
const has = (t: string, id: string) => !!app.db.prepare(`SELECT 1 x FROM ${t} WHERE id=?`).get(id);
/** Logins an hour ago, so the PC no longer counts as connected. */
const quiet = () => app.db.prepare('UPDATE session_tokens SET last_used_at=?, created_at=?').run(Date.now() - HOUR, Date.now() - HOUR);

/** A PC with an app key, an unused bound agent, a bound agent that wrote something, and a visitor that also works elsewhere. */
function world() {
  const pc = app.keys.createMachine('pc-gone', null, sys), other = app.keys.createMachine('pc-other', null, sys);
  const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'claude' }, sys);
  const otherApp = app.keys.createAppKey({ machineId: other.id, appName: 'claude' }, sys);
  const idle = app.keys.createAgent('Idle', null, sys), wrote = app.keys.createAgent('Wrote', null, sys), visitor = app.keys.createAgent('Visitor', null, sys);
  const idleKey = app.keys.createSessionKey({ agentId: idle.id, label: 'idle', machineId: pc.id }, sys);
  const wroteKey = app.keys.createSessionKey({ agentId: wrote.id, label: 'wrote', machineId: pc.id }, sys);
  const visitorKey = app.keys.createSessionKey({ agentId: visitor.id, label: 'visitor' }, sys);
  app.keys.login(appKey.credential, idleKey.secret);
  app.keys.login(appKey.credential, visitorKey.secret);
  app.keys.login(otherApp.credential, visitorKey.secret);
  app.db.prepare("INSERT INTO directive_reports(id,agent_id,title,summary,created_at) VALUES ('drp_1',?,'t','s',?)").run(wrote.id, Date.now());
  for (const a of [idle, wrote]) app.db.prepare('INSERT INTO agent_context_history(agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model) VALUES (?,?,?,?,?,?,?)').run(a.id, pc.id, Date.now() - HOUR, 1000, 200000, 0, 'm');
  quiet();
  app.keys.setMachineStatus(pc.id, 'suspended', sys);
  return { pc, other, appKey, otherApp, idle, wrote, visitor, idleKey, wroteKey, visitorKey };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahrpc-'));
  const vaultDir = join(dir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const config: Config = testConfig(dir, { vaultDir, adminPassword: PASSWORD, vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: 0 });
  app = await buildApp(config);
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', PASSWORD));
});
afterEach(async () => { await app.close(); });

describe('Remove PC', () => {
  it('removes a suspended PC, its unused agent and keys; archives the agent that wrote; detaches the visitor', async () => {
    const w = world();
    const auditBefore = (app.db.prepare('SELECT COUNT(*) n FROM audit_events').get() as { n: number }).n;
    const p = health().pcPreview(w.pc.id);
    expect(p.refusals).toEqual([]);
    expect(p.pc).toMatchObject({ name: 'pc-gone', status: 'suspended' });
    expect(Object.fromEntries(p.agents.map((a) => [a.label, a.outcome]))).toEqual({ Idle: 'removed', Wrote: 'kept', Visitor: 'detached' });
    // The preview changes nothing.
    expect(app.keys.credential(w.appKey.credential.id)!.status).toBe('active');
    expect(app.keys.agent(w.idle.id)!.status).not.toBe('archived');

    const r = await health().removePc(w.pc.id, op, { previewTotal: p.total });
    expect(r.total).toBe(p.total);
    expect(r.difference).toBe(0);
    expect(r.backup).toMatch(/\.db$/);
    expect(has('machines', w.pc.id)).toBe(false);
    expect(has('agents', w.idle.id)).toBe(false);
    expect(has('credentials', w.appKey.credential.id)).toBe(false);
    expect(has('credentials', w.idleKey.credential.id)).toBe(false);
    // The agent that wrote stays, archived, with its record; its key is revoked and no longer names the PC.
    expect(app.keys.agent(w.wrote.id)!.status).toBe('archived');
    expect(has('directive_reports', 'drp_1')).toBe(true);
    // The context readings that came from this PC go with it, for the agent that stays too.
    expect((app.db.prepare('SELECT COUNT(*) n FROM agent_context_history').get() as { n: number }).n).toBe(0);
    // The visitor keeps its key and its other PC; only its logins through this PC go.
    expect(app.keys.agent(w.visitor.id)!.status).not.toBe('archived');
    expect(app.keys.credential(w.visitorKey.credential.id)!.status).toBe('active');
    expect(has('machines', w.other.id)).toBe(true);
    expect(app.keys.credential(w.otherApp.credential.id)!.status).toBe('active');
    expect((app.db.prepare('SELECT COUNT(*) n FROM session_tokens WHERE app_credential_id=?').get(w.otherApp.credential.id) as { n: number }).n).toBe(1);
    expect(app.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Tombstones: the removed keys answer revoked, never unknown.
    expect(() => app.keys.verifyKey(w.appKey.secret, 'app_key')).toThrow(expect.objectContaining({ code: 'revoked' }));
    expect(() => app.keys.verifyKey(w.idleKey.secret, 'session_key')).toThrow(expect.objectContaining({ code: 'revoked' }));

    // The audit trail only grew, with the operator's revokes, archives, retire and pc.remove.
    const auditAfter = (app.db.prepare('SELECT COUNT(*) n FROM audit_events').get() as { n: number }).n;
    expect(auditAfter).toBeGreaterThan(auditBefore);
    const ev = app.db.prepare("SELECT actor_id, details FROM audit_events WHERE action='pc.remove' AND target_id=?").get(w.pc.id) as { actor_id: string; details: string };
    expect(ev.actor_id).toBe('admin');
    const d = JSON.parse(ev.details);
    expect(d).toMatchObject({ name: 'pc-gone', status: 'suspended', rows: r.total, agents_removed: [w.idle.id], agents_archived: [w.wrote.id], agents_detached: [w.visitor.id] });
    for (const a of ['key.revoke', 'agent.archive', 'pc.retire']) expect(app.db.prepare('SELECT 1 x FROM audit_events WHERE action=?').get(a)).toBeTruthy();
    const run = health().runs(5).find((x: any) => x.kind === 'remove_pc') as any;
    expect(run).toBeTruthy();
    expect(run.ok).toBeTruthy();
  });

  it('refuses an active PC, a connected one, an open alert and the only coordinator of a running team', async () => {
    const pc = app.keys.createMachine('pc-busy', null, sys);
    const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'claude' }, sys);
    const coord = app.keys.createAgent('Coord', null, sys);
    const k = app.keys.createSessionKey({ agentId: coord.id, label: 'c', machineId: pc.id }, sys);
    app.keys.login(appKey.credential, k.secret); // a login now: connected
    app.teams.create({ name: 'Running team', goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }] }, sys);
    app.audit.alert('warning', 'test_alert', appKey.credential.id, {});
    const p = health().pcPreview(pc.id);
    const all = p.refusals.join('\n');
    expect(all).toMatch(/pc-busy is active/);
    expect(all).toMatch(/still connected/);
    expect(all).toMatch(/open security alert/);
    expect(all).toMatch(/Coord is the only coordinator of Running team/);
    expect(p.agents.find((a) => a.label === 'Coord')!.blocks).toBe(true);
    await expect(health().removePc(pc.id, op)).rejects.toMatchObject({ code: 'refused' });
    // A refused run changes nothing and is recorded.
    expect(has('machines', pc.id)).toBe(true);
    expect(app.keys.credential(appKey.credential.id)!.status).toBe('active');
    expect(app.keys.agent(coord.id)!.status).not.toBe('archived');
    const run = health().runs(5).find((x: any) => x.kind === 'remove_pc') as any;
    expect(run.ok).toBeFalsy();
  });

  it('refuses a suspended PC whose connector checked in within 90 seconds, and allows it once quiet', async () => {
    const w = world();
    expect(health().pcPreview(w.pc.id).refusals).toEqual([]);
    app.db.prepare('INSERT INTO connector_reports(machine_id,first_check_in_at,last_check_in_at) VALUES (?,?,?)').run(w.pc.id, Date.now() - HOUR, Date.now());
    expect(health().pcPreview(w.pc.id).refusals.join('\n')).toMatch(/still connected/);
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=?').run(Date.now() - HOUR, w.pc.id);
    expect(health().pcPreview(w.pc.id).refusals).toEqual([]);
  });

  it('tombstones the PC\'s bridge key, so the connector is refused as revoked, not unknown', async () => {
    const w = world(), keyId = 'brgkeyidabcd', secret = 'a'.repeat(32);
    app.db.prepare("INSERT INTO bridge_keys(id,machine_id,key_id,verifier,created_at,last_seen_at) VALUES ('brk_t',?,?,?,?,?)")
      .run(w.pc.id, keyId, hmacHex(app.config.pepper, secret), Date.now() - HOUR, Date.now() - HOUR);
    await health().removePc(w.pc.id, op);
    expect(has('bridge_keys', 'brk_t')).toBe(false);
    expect(() => app.setup.verifyBridgeKey(`ah_brg_${keyId}_${secret}`)).toThrow(expect.objectContaining({ code: 'revoked' }));
    expect(() => app.setup.verifyBridgeKey(`ah_brg_${keyId}_${'b'.repeat(32)}`)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('only detaches an agent bound here that also logged in from another PC: only its bound-here key goes', async () => {
    const w = world();
    const roamer = app.keys.createAgent('Roamer', null, sys);
    const here = app.keys.createSessionKey({ agentId: roamer.id, label: 'here', machineId: w.pc.id }, sys);
    const away = app.keys.createSessionKey({ agentId: roamer.id, label: 'away' }, sys);
    app.keys.setMachineStatus(w.pc.id, 'active', sys);
    app.keys.login(w.appKey.credential, here.secret);
    app.keys.login(w.otherApp.credential, away.secret);
    quiet();
    app.keys.setMachineStatus(w.pc.id, 'suspended', sys);
    const p = health().pcPreview(w.pc.id);
    expect(p.agents.find((a) => a.label === 'Roamer')!.outcome).toBe('detached');
    await health().removePc(w.pc.id, op);
    expect(app.keys.agent(roamer.id)!.status).not.toBe('archived');
    expect(has('credentials', here.credential.id)).toBe(false);
    expect(app.keys.credential(away.credential.id)!.status).toBe('active');
  });

  it('a refusal inside the removal undoes the revokes, archives and retire, and records a failed run', async () => {
    const w = world();
    const h = health() as unknown as { pcConnected: (id: string, now: number) => boolean };
    const real = h.pcConnected.bind(h);
    let calls = 0;
    vi.spyOn(h, 'pcConnected').mockImplementation((id, now) => (++calls > 1 ? true : real(id, now))); // the preview passes, the transaction sees a call
    await expect(health().removePc(w.pc.id, op)).rejects.toMatchObject({ code: 'refused' });
    expect(has('machines', w.pc.id)).toBe(true);
    expect(app.keys.machine(w.pc.id)!.status).toBe('suspended');
    expect(app.keys.credential(w.appKey.credential.id)!.status).not.toBe('revoked');
    expect(app.keys.agent(w.idle.id)!.status).not.toBe('archived');
    expect(app.db.prepare("SELECT 1 x FROM audit_events WHERE action IN ('key.revoke','agent.archive','pc.retire','pc.remove')").get()).toBeUndefined();
    const run = health().runs(5).find((x: any) => x.kind === 'remove_pc') as any;
    expect(run.ok).toBe(false);
    expect(run.details.refused[0]).toMatch(/called the hub during the removal/);
  });

  it('a suspended PC\'s refused check-in leaves its check-in time alone, so it can still be removed', async () => {
    const w = world();
    const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.appKey.secret}` }, body: JSON.stringify({ version: '1.0.0' }) });
    expect(r.status).toBe(401);
    expect(app.db.prepare('SELECT 1 x FROM connector_reports WHERE machine_id=?').get(w.pc.id)).toBeUndefined();
    expect(health().pcPreview(w.pc.id).refusals).toEqual([]);
  });

  it('the API asks for the PC name and the password', async () => {
    const w = world();
    expect((await api('GET', `/pcs/${w.pc.id}/remove`)).body.preview.pc.name).toBe('pc-gone');
    expect((await api('GET', '/pcs/pc_nope/remove')).status).toBe(404);
    const wrongName = await api('POST', `/pcs/${w.pc.id}/remove`, { confirm: 'pc-other', password: PASSWORD });
    expect(wrongName.status).toBe(400);
    expect(has('machines', w.pc.id)).toBe(true);
    const wrongPassword = await api('POST', `/pcs/${w.pc.id}/remove`, { confirm: 'pc-gone', password: 'nope' });
    expect(wrongPassword.status).toBeGreaterThanOrEqual(400);
    expect(has('machines', w.pc.id)).toBe(true);
    const ok = await api('POST', `/pcs/${w.pc.id}/remove`, { confirm: 'pc-gone', password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.result.pc.name).toBe('pc-gone');
    expect(has('machines', w.pc.id)).toBe(false);
  });
});
