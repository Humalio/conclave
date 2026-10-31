/**
 * Only the newest approved connector version is supported (docs/connector.md, "Connector versions"): approving one retires every
 * older approved version (one audit event naming them), a retired version is never offered, a PC still running one keeps working
 * and is flagged Update needed and in Needs you, and the hub upgrade retires what is already there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (path: string, key: string, body: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  return r.status;
};
const report = { version: '1.4.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };
const approve = async (v: string) => { await api('POST', '/connector/versions', { version: v }); return api('POST', `/connector/versions/${v}/approve`); };
const status = (v: string) => (app.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(v) as { status: string }).status;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cnret-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault') }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('retired connector versions', () => {
  it('approving a version retires every older approved one in one audit event, and keeps the rows', async () => {
    await approve('3.0.0'); await approve('3.1.0');
    expect(status('3.0.0')).toBe('retired');
    await approve('3.2.0');
    expect(status('3.1.0')).toBe('retired');
    expect(status('3.2.0')).toBe('approved');
    const ev = app.db.prepare("SELECT details AS detail FROM audit_events WHERE action='connector.version_retire' ORDER BY rowid DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(ev.detail)).toMatchObject({ versions: ['3.1.0'], current: '3.2.0' });
    const list = (await api('GET', '/connector/versions')).body.versions;
    expect(list.map((v: any) => v.version)).toEqual(expect.arrayContaining(['3.0.0', '3.1.0', '3.2.0']));
    expect(app.connector!.approvedVersions().at(-1)).toBe('3.2.0');
    expect(app.connector!.approvedVersions().filter((v) => v.startsWith('3.'))).toEqual(['3.2.0']);
  });
  it('never offers a retired version, and a PC on one keeps working but needs the update', async () => {
    const id = (await api('POST', '/pcs', { name: 'cnret-pc' })).body.pc.id as string;
    const key = app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
    expect(await cn('/check-in', key, { ...report, version: '3.1.0' })).toBe(200);
    const pc = (await api('GET', '/pcs')).body.pcs.find((p: any) => p.id === id);
    expect(pc.connector).toMatchObject({ version: '3.1.0', version_status: 'retired', update_needed: true, update_available: '3.2.0' });
    expect((await api('POST', `/pcs/${id}/actions`, { kind: 'update', version: '3.1.0' })).status).toBeGreaterThanOrEqual(400);
    expect((await api('POST', `/pcs/${id}/actions`, { kind: 'update', version: '3.2.0' })).status).toBe(200);
    expect(app.connector!.pcsOnOldVersion()).toEqual([expect.objectContaining({ machine_id: id, name: 'cnret-pc', version: '3.1.0', auto_update: true })]);
    const ny = (await api('GET', '/needs-you')).body;
    expect(JSON.stringify(ny)).toContain('cnret-pc runs an old connector');
    const list = (await api('GET', '/connector/versions')).body.versions;
    expect(list.find((v: any) => v.version === '3.1.0')).toMatchObject({ status: 'retired', pcs: 1 });
    await cn('/check-in', key, { ...report, version: '3.2.0' });
    expect(app.connector!.pcsOnOldVersion()).toEqual([]);
  });
  it('retires the older approved versions already there when the hub starts', () => {
    app.db.prepare("UPDATE connector_versions SET status='approved' WHERE version='3.0.0'").run();
    expect(app.connector!.retireOlder(sys)).toEqual(['3.0.0']);
    expect(status('3.0.0')).toBe('retired');
    expect(app.connector!.retireOlder(sys)).toEqual([]);
  });
});
