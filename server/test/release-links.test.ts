/**
 * The release addresses in a setup prompt when the hub holds no release files (docs/connector.md, "The download in the prompt"):
 * CONNECTOR_RELEASE_DIR unset, and CONNECTOR_RELEASE_URL either pointing at the hub's own release route or unset too. The prompt, direct or through a
 * relay, never names the hub's route, which would answer 404, and falls back to the GitHub release in release-keys.json, naming
 * each file's full address.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error plain JS test helper
import { testCa } from './test-ca.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HUB = 'https://hub.test', V = '4.5.6';
const BASE = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'deploy', 'client', 'connector', 'release-keys.json'), 'utf8')) as { release_base: string }).release_base;
interface Hub { app: App; base: string; cookie: string; csrf: string; dir: string }
const files = (p: string) => [...p.matchAll(/https:\/\/[^\s`"]+/g)].map((m) => m[0].replace(/[.,]$/, '')).filter((u) => /\.(mjs|json|bundle|sig)$|SHA256SUMS$/.test(u));
const relayCa = testCa().caSha256;

/** A hub with no release folder, and the given release link (undefined: none set either). */
const start = async (link: string | undefined): Promise<Hub> => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrellinks-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const ca = testCa();
  writeFileSync(join(dir, 'ca.pem'), ca.caPem);
  const config: Config = testConfig(dir, { publicUrl: HUB, caCertFile: join(dir, 'ca.pem'), ...(link ? { connectorReleaseUrl: link } : {}), maintenanceSeconds: undefined });
  expect(config.connectorReleaseDir).toBeUndefined();
  const app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const h: Hub = { app, base, dir, ...(await adminLogin(base)) };
  expect((await api(h, 'POST', '/connector/versions', { version: V })).status).toBeLessThan(300);
  expect((await api(h, 'POST', `/connector/versions/${V}/approve`)).status).toBe(200);
  return h;
};
const api = async (h: Hub, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${h.base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: h.cookie, 'x-csrf-token': h.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

it('release-keys.json names a GitHub release', () => {
  expect(BASE).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download$/);
});

for (const [name, link] of [["the release link set to the hub's own route", `${HUB}/connector/v1/release`], ['no release link and no release folder', undefined]] as const) {
  describe(`a hub with ${name}`, () => {
    let h: Hub;
    beforeAll(async () => { h = await start(link); });
    afterAll(async () => { await h.app.close(); rmSync(h.dir, { recursive: true, force: true }); });
    it('a direct prompt names the GitHub release files of release-keys.json by their full address, and no hub address', async () => {
      const p = (await api(h, 'POST', '/pcs/add', { name: 'links-direct' })).body.connector_prompt as string;
      expect(p).toContain(`from ${BASE}/connector-v${V}/conclave-install-${V}.mjs`);
      expect(files(p)).toEqual([`${BASE}/connector-v${V}/conclave-install-${V}.mjs`, `${BASE}/connector-v${V}/SHA256SUMS`]);
      expect(p).not.toContain('/connector/v1/release');
      expect(p).not.toMatch(/curl -k|-k is for| --from \./);
      expect(p).not.toContain('ask the operator where they are');
    });
    it('a prompt through a relay does the same: the relay holds nothing to download', async () => {
      const r = (await api(h, 'POST', '/relays', { name: 'links-relay', origin: 'https://10.0.0.31:8443', ca_sha256: relayCa })).body;
      const p = (await api(h, 'POST', '/pcs/add', { name: 'links-relay-pc', relay_id: r.relay.id })).body.connector_prompt as string;
      expect(p).toContain('--hub https://10.0.0.31:8443');
      expect(files(p)).toEqual([`${BASE}/connector-v${V}/conclave-install-${V}.mjs`, `${BASE}/connector-v${V}/SHA256SUMS`]);
      expect(p).not.toContain('/connector/v1/release');
      expect(p).not.toMatch(/curl -k| --from \./);
    });
  });
}
