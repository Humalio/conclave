/**
 * The hub reports one release version, read from package.json: /health, /api/health, /api/me (the Account page), the MCP handshake
 * and the version feedback marks use are the same number, and it is a release number (1.0.0 is the first public release).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { HUB_VERSION } from '../src/version.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', appKey = '';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-version-'));
  const vaultDir = join(dir, 'vault'); mkdirSync(vaultDir);
  app = await buildApp(testConfig(dir, { dbFile: join(dir, 'data', 'test.db'), vaultDir, pepper: 'test', publicUrl: 'http://fixture.test', adminPassword: 'fixture password' }));
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie } = await adminLogin(base, 'admin', 'fixture password'));
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await app.close(); });

describe('one release version', () => {
  it('is the number in package.json and a release number from the first public release on', () => {
    expect(HUB_VERSION).toBe(pkg.version);
    expect(HUB_VERSION).toMatch(/^[1-9]\d*\.\d+\.\d+$/);
  });
  it('is what /health and /api/health answer, and /api/health needs no sign-in', async () => {
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ ok: true, version: HUB_VERSION });
    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true, version: HUB_VERSION });
  });
  it('is shown to a signed-in person for the console Account page', async () => {
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { hub_version: string };
    expect(me.hub_version).toBe(HUB_VERSION);
  });
  it('is the server version of the MCP handshake', async () => {
    const client = new Client({ name: 'v', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
    expect(client.getServerVersion()).toMatchObject({ name: 'conclave', version: HUB_VERSION });
    await client.close();
  });
});
