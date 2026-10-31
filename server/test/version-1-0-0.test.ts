/**
 * Release 1.0.0 is newer than every 0.x release: the hub's own comparison, the connector's update choice (approving 1.0.0 retires
 * 0.10.x and a PC on 0.10.x is told to update to it), and the minimum version an order kind needs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { HUB_VERSION, compareVersions } from '../src/version.js';
import { ORDER_MIN_VERSION } from '../src/connector/connector.js';
import { testConfig, adminLogin } from './hub.js';

let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const approve = async (v: string) => { await api('POST', '/connector/versions', { version: v }); return api('POST', `/connector/versions/${v}/approve`); };
const status = (v: string) => (app.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(v) as { status: string }).status;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v100-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault') }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('1.0.0 sorts above the 0.x releases', () => {
  it('the hub reports 1.0.0 and compares it as newer than 0.10.x', () => {
    expect(compareVersions(HUB_VERSION, '1.0.0')).toBeGreaterThanOrEqual(0);
    expect(compareVersions('1.0.0', '0.10.17')).toBe(1);
    expect(compareVersions('0.10.17', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1);
  });
  it('approving 1.0.0 retires the 0.10.x versions and offers it to a PC still on one', async () => {
    await approve('0.10.9'); await approve('0.10.16');
    expect(status('0.10.9')).toBe('retired');
    await approve('1.0.0');
    expect(status('0.10.16')).toBe('retired');
    expect(status('1.0.0')).toBe('approved');
    expect(app.connector!.approvedVersions().at(-1)).toBe('1.0.0');
  });
  it('1.0.0 meets the minimum version of every order kind it shipped with; every transfer order (release, the transfer key and pack) 1.0.6', () => {
    const { release, transfer_key, pack, ...older } = ORDER_MIN_VERSION;
    for (const min of Object.values(older)) expect(compareVersions('1.0.0', min)).toBe(1);
    expect(release).toBe('1.0.6');
    expect(compareVersions('1.0.0', release!)).toBe(-1);
    expect([transfer_key, pack]).toEqual(['1.0.6', '1.0.6']);
  });
});
