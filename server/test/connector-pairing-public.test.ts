/**
 * Pairing with a hub that has no CA_CERT_FILE (docs/connector.md, "Certificates"): Public mode. Add PC issues a prompt without
 * --ca; the PC's pair call says "public" and nothing else; a pinned fingerprint is a wrong hub, and "public" is a wrong hub for
 * a hub with a CA. The mode is the hub's own, never the PC's choice.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error plain JS test helper
import { testCa } from './test-ca.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const ORIGIN = 'https://hub.test';
let ipSeq = 1;
const freshIp = () => `10.8.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

async function boot(withCa: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'ahpub-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const over: Record<string, unknown> = { publicUrl: ORIGIN, maintenanceSeconds: undefined };
  if (withCa) { writeFileSync(join(dir, 'ca.pem'), testCa().caPem); over.caCertFile = join(dir, 'ca.pem'); }
  const app: App = await buildApp(testConfig(dir, over as never));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const pair = async (code: string, sha: string) => {
    const r = await fetch(`${base}/connector/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': freshIp(), 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ pairing_code: code, hub_origin: ORIGIN, hub_ca_sha256: sha, platform: 'win32-x64', version: '1.0.0' }) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  return { app, api, pair };
}

describe('a hub with no CA (Public mode)', () => {
  let h: Awaited<ReturnType<typeof boot>>;
  beforeAll(async () => { h = await boot(false); });
  afterAll(async () => { await h.app.close(); });

  it('issues a prompt without --ca and says Public', async () => {
    const r = (await h.api('POST', '/pcs/add', { name: 'pub-add' })).body;
    expect(r.pairing).toMatchObject({ ca_check: null, trust: 'public' });
    expect(r.connector_prompt).toContain(`--pair - --hub ${ORIGIN}`);
    expect(r.connector_prompt).not.toContain('--ca');
  });
  it('pairs when the PC says "public"', async () => {
    const r = (await h.api('POST', '/pcs/add', { name: 'pub-ok' })).body;
    const ok = await h.pair(r.code, 'public');
    expect(ok.status).toBe(200);
    expect(ok.body.app_key).toMatch(/\S{20,}/);
  });
  it('refuses a pinned fingerprint, and the refusal voids the code', async () => {
    const r = (await h.api('POST', '/pcs/add', { name: 'pub-pin' })).body;
    expect((await h.pair(r.code, 'ab'.repeat(32))).status).toBe(401);
    expect((await h.pair(r.code, 'public')).status).toBe(401);
  });
});

describe('a hub with a CA (Private mode)', () => {
  let h: Awaited<ReturnType<typeof boot>>;
  beforeAll(async () => { h = await boot(true); });
  afterAll(async () => { await h.app.close(); });

  it('refuses "public" and voids the code', async () => {
    const r = (await h.api('POST', '/pcs/add', { name: 'priv-pub' })).body;
    expect(r.pairing.ca_check).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    expect(r.connector_prompt).toContain('--ca ');
    expect((await h.pair(r.code, 'public')).status).toBe(401);
  });
});

describe('the certificate warning in For awareness', () => {
  it('shows for the admin when the certificate is untrusted or ends within 14 days, and not otherwise', async () => {
    const h = await boot(false);
    try {
      await h.app.hubCertificate.refresh(); // the boot-time check is over before the state is set by hand
      const cert = h.app.hubCertificate as unknown as { last: unknown };
      const aware = async () => ((await h.api('GET', '/needs-you')).body.awareness?.items ?? []).filter((r: any) => r.kind === 'hub_certificate');
      cert.last = { mode: 'untrusted', checked_at: Date.now(), valid_to: null, note: null };
      expect((await aware()).map((r: any) => r.title)).toEqual(["The hub's certificate is not trusted"]);
      cert.last = { mode: 'public', checked_at: Date.now(), valid_to: Date.now() + 5 * 86_400_000, note: null };
      expect((await aware())[0].title).toMatch(/ends in [45] days/);
      cert.last = { mode: 'public', checked_at: Date.now(), valid_to: Date.now() + 40 * 86_400_000, note: null };
      expect(await aware()).toEqual([]);
      cert.last = { mode: 'unverified', checked_at: Date.now(), valid_to: null, note: 'x' };
      expect(await aware()).toEqual([]);
    } finally { await h.app.close(); }
  });
});
