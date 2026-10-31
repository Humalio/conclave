/**
 * The hub fetches the approved connector release itself (docs/connector.md, "The hub fetches the release itself"): on first ask it
 * downloads the four files from the GitHub release, checks them as the connector does, keeps them for the approved version only and
 * serves them with a SHA256SUMS it makes; a file that fails a check is neither served nor kept and raises one alert; GitHub out of
 * reach is a 503 and is not asked again for a minute. A prompt through a relay names the hub's copy once it holds it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateKeyPairSync, sign, createHash, randomBytes } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { ReleaseCache, type BinFetch } from '../src/connector/releaseCache.js';
// @ts-expect-error plain JS test helper
import { testCa } from './test-ca.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const sys = { kind: 'system' as const, id: null };
const HUB = 'https://hub.test', GH = 'https://github.com/example/conclave/releases/download';
const kp = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const spki = (k: typeof kp) => (k.publicKey.export({ type: 'spki', format: 'der' }) as Buffer);
const keyOf = (k: typeof kp) => ({ id: createHash('sha256').update(spki(k)).digest('hex').slice(0, 16), public_key: spki(k).toString('base64') });
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
let buildInstaller: (t: string, o: { version: string; release_base: string; keys: { id: string; public_key: string }[] }) => string;
const template = readFileSync(join(here, '../../deploy/client/install.mjs'), 'utf8');

/** A fake GitHub holding release files by their full address; `down` makes every request fail. */
const gh = { files: new Map<string, Buffer>(), calls: [] as string[], down: false };
const fakeFetch: BinFetch = async (url) => {
  gh.calls.push(url);
  if (gh.down) throw new Error('getaddrinfo ENOTFOUND github.com');
  const b = gh.files.get(url);
  return { status: b ? 200 : 404, headers: { get: () => null }, arrayBuffer: async () => (b ? b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer : new ArrayBuffer(0)) };
};
/** Puts release v on the fake GitHub; each option spoils one check. */
// signedInstaller: the manifest signs the installer's hash, as the release script now does ('wrong': another hash).
function publish(v: string, o: { badSignature?: boolean; badBundle?: boolean; foreignKey?: boolean; signedInstaller?: 'match' | 'wrong' } = {}) {
  const bundle = randomBytes(2000);
  const installer = buildInstaller(template, { version: v, release_base: GH, keys: [keyOf(o.foreignKey ? other : kp)] });
  const signedInst = o.signedInstaller ? { installer: { name: `conclave-install-${v}.mjs`, sha256: o.signedInstaller === 'wrong' ? sha('another installer') : sha(installer), size: Buffer.byteLength(installer) } } : {};
  const manifest = JSON.stringify({ format: 'conclave-connector-release/1', version: v, key_id: keyOf(kp).id, platforms: ['win32-x64'], bundle: { name: `conclave-connector-${v}.bundle`, sha256: sha(bundle), size: bundle.length }, ...signedInst });
  const sig = sign(null, Buffer.from(o.badSignature ? `${manifest} ` : manifest), kp.privateKey).toString('base64');
  const at = (n: string) => `${GH}/connector-v${v}/${n}`;
  gh.files.set(at(`conclave-connector-${v}.json`), Buffer.from(manifest));
  gh.files.set(at(`conclave-connector-${v}.json.sig`), Buffer.from(sig));
  gh.files.set(at(`conclave-connector-${v}.bundle`), o.badBundle ? Buffer.concat([bundle.subarray(1), Buffer.from('x')]) : bundle);
  gh.files.set(at(`conclave-install-${v}.mjs`), Buffer.from(installer));
  return { installer, bundle };
}
const approve = (v: string, installerSha?: string) => { app.connector.addVersion(v, sys); app.connector.decideVersion(v, 'approved', sys, installerSha); };
const alerts = (v: string) => (app.db.prepare("SELECT details FROM security_alerts WHERE type='connector_release_fetch_failed' AND subject=?").all(v) as { details: string }[]).map((r) => r.details);
const kept = () => (existsSync(join(dir, 'data', 'connector-release')) ? readdirSync(join(dir, 'data', 'connector-release')) : []);

let app: App, dir = '', clientDir = '', base = '', cookie = '', csrf = '';
const get = (v: string, name: string, tag = `connector-v${v}`) => fetch(`${base}/connector/v1/release/${tag}/${name}`);
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return (await r.json().catch(() => ({}))) as any;
};

beforeAll(async () => {
  ({ buildInstaller } = (await import(pathToFileURL(join(here, '../../deploy/client/connector/release.mjs')).href)) as { buildInstaller: typeof buildInstaller });
  dir = mkdtempSync(join(tmpdir(), 'ahrelcache-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  clientDir = join(dir, 'client'); mkdirSync(join(clientDir, 'connector'), { recursive: true });
  copyFileSync(join(here, '../../deploy/client/connector/release.mjs'), join(clientDir, 'connector', 'release.mjs'));
  writeFileSync(join(clientDir, 'restore-prompt.md'), 'test'); // the hub takes a client folder only with its restore prompt
  writeFileSync(join(clientDir, 'connector', 'release-keys.json'), JSON.stringify({ format: 'conclave-release-keys/1', release_base: GH, keys: [keyOf(kp)] }));
  const ca = testCa();
  writeFileSync(join(dir, 'ca.pem'), ca.caPem);
  app = await buildApp(testConfig(dir, { publicUrl: HUB, caCertFile: join(dir, 'ca.pem'), clientDir, connectorReleaseFetch: true }), { releaseFetch: fakeFetch });
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }); });

describe('the hub fetches the approved release itself', () => {
  it('downloads and checks the four files on first ask, serves them and a SHA256SUMS, and asks GitHub nothing more', async () => {
    const { installer, bundle } = publish('1.1.0'); approve('1.1.0'); gh.calls.length = 0;
    const r = await get('1.1.0', 'conclave-install-1.1.0.mjs');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(installer);
    expect(gh.calls).toHaveLength(4);
    expect(gh.calls.every((c) => c.startsWith(`${GH}/connector-v1.1.0/`))).toBe(true);
    expect(Buffer.from(await (await get('1.1.0', 'conclave-connector-1.1.0.bundle')).arrayBuffer()).equals(bundle)).toBe(true);
    const sums = await (await get('1.1.0', 'SHA256SUMS')).text();
    expect(sums).toContain(`${sha(installer)}  conclave-install-1.1.0.mjs`);
    expect(sums).toContain(`${sha(bundle)}  conclave-connector-1.1.0.bundle`);
    expect(gh.calls).toHaveLength(4);
    expect(kept()).toEqual(['connector-v1.1.0']);
    // Another version's tag, or a name that is not a release file, is not served.
    expect((await get('1.0.0', 'conclave-install-1.0.0.mjs')).status).toBe(404);
    expect((await get('1.1.0', 'release-keys.json')).status).toBe(404);
  });

  it("a prompt through a relay names the hub's copy with the installer's SHA-256, and a direct prompt with its own CA still names GitHub", async () => {
    const r = await api('POST', '/relays', { name: 'cache-relay', origin: 'https://10.0.0.41:8443', ca_sha256: testCa().caSha256 });
    const held = readFileSync(join(dir, 'data', 'connector-release', 'connector-v1.1.0', 'conclave-install-1.1.0.mjs'));
    const p = (await api('POST', '/pcs/add', { name: 'cache-relay-pc', relay_id: r.relay.id })).connector_prompt as string;
    expect(p).toContain('https://10.0.0.41:8443/connector/v1/release/connector-v1.1.0/conclave-install-1.1.0.mjs');
    expect(p).toContain(`It must print ${sha(held)}`);
    expect(p).toContain(' --from .');
    const d = (await api('POST', '/pcs/add', { name: 'cache-direct-pc' })).connector_prompt as string;
    expect(d).toContain(`${GH}/connector-v1.1.0/conclave-install-1.1.0.mjs`);
    expect(d).not.toContain('/connector/v1/release');
  });

  for (const [v, spoil, reason] of [
    ['1.2.0', { badSignature: true }, 'bad_signature'],
    ['1.3.0', { badBundle: true }, 'bundle_mismatch'],
    ['1.4.0', { foreignKey: true }, 'installer_invalid'],
  ] as const) {
    it(`refuses a release that fails a check (${reason}): nothing served or kept, one alert, no new download within the minute`, async () => {
      publish(v, spoil); approve(v); gh.calls.length = 0;
      const r = await get(v, `conclave-install-${v}.mjs`);
      expect(r.status).toBe(503);
      expect(await r.json()).toMatchObject({ error: 'release_refused', message: `The hub checked connector release ${v} from GitHub and refused it, so it does not serve it. The hub's alert says why.` });
      const n = gh.calls.length;
      expect(n).toBeGreaterThan(0);
      expect((await get(v, 'SHA256SUMS')).status).toBe(503);
      expect(gh.calls).toHaveLength(n);
      expect(kept()).not.toContain(`connector-v${v}`);
      expect(alerts(v)).toHaveLength(1);
      expect(alerts(v)[0]).toContain(reason);
    });
  }

  it('a refused release is named in no prompt, not even on GitHub: the prompt says the hub refused it and stops', async () => {
    const relays = await api('GET', '/relays');
    for (const p of [(await api('POST', '/pcs/add', { name: 'cache-refused-relay', relay_id: relays.relays[0].id })).connector_prompt as string, (await api('POST', '/pcs/add', { name: 'cache-refused-direct' })).connector_prompt as string]) {
      expect(p).toContain('The hub checked connector release 1.4.0 from GitHub and refused it, so there is nothing to install yet.');
      expect(p).not.toMatch(/https:\/\/[^\s]*\.(mjs|bundle|sig)|SHA256SUMS|curl|--pair/);
    }
  });

  it('refuses an installer that does not match the SHA-256 recorded at approval', async () => {
    publish('1.5.0'); approve('1.5.0', 'b'.repeat(64));
    expect((await get('1.5.0', 'conclave-install-1.5.0.mjs')).status).toBe(503);
    expect(alerts('1.5.0')[0]).toContain('installer_sha_mismatch');
  });

  it('keeps the approved version only: a newer approval removes the older folder', async () => {
    expect(kept()).toEqual(['connector-v1.1.0']);
    const { installer } = publish('1.6.0'); approve('1.6.0', sha(installer));
    expect((await get('1.6.0', 'conclave-install-1.6.0.mjs')).status).toBe(200);
    expect(kept()).toEqual(['connector-v1.6.0']);
  });

  it('GitHub out of reach: no copy, the version is named unavailable, no new try for a minute, then it fetches', async () => {
    let t = 1_000_000;
    const data = mkdtempSync(join(tmpdir(), 'ahrelcache-u-'));
    const c = new ReleaseCache({ dataDir: data, connector: app.connector, audit: app.audit, link: `${GH.replace(/\/download$/, '')}`, clientDir, fetch: fakeFetch, now: () => t });
    gh.down = true; gh.calls.length = 0;
    expect(await c.ensure()).toBeNull();
    expect(c.unavailable()).toBe('1.6.0');
    const n = gh.calls.length;
    t += 30_000;
    expect(await c.ensure()).toBeNull();
    expect(gh.calls).toHaveLength(n);
    gh.down = false; t += 31_000;
    expect((await c.ensure())?.version).toBe('1.6.0');
    expect(c.unavailable()).toBeNull();
    expect(alerts('1.6.0')).toHaveLength(0);
    rmSync(data, { recursive: true, force: true });
  });

  it('a copy the hub cannot write is not kept and leaves no temporary folder; the log blames the hub, not GitHub', async () => {
    const data = mkdtempSync(join(tmpdir(), 'ahrelcache-w-'));
    // A half-written folder of the same version (from a crash) is replaced, not served.
    mkdirSync(join(data, 'connector-release', 'connector-v1.6.0', 'SHA256SUMS'), { recursive: true });
    writeFileSync(join(data, 'connector-release', 'connector-v1.6.0', 'SHA256SUMS', 'x'), 'x');
    const logs: string[] = [];
    const c = new ReleaseCache({ dataDir: data, connector: app.connector, audit: app.audit, clientDir, fetch: fakeFetch, log: (m) => logs.push(m) });
    // The write fails: the data folder is a file.
    const file = join(data, 'not-a-folder'); writeFileSync(file, 'x');
    const c2 = new ReleaseCache({ dataDir: file, connector: app.connector, audit: app.audit, clientDir, fetch: fakeFetch, log: (m) => logs.push(m) });
    expect(await c2.ensure()).toBeNull();
    expect(c2.unavailable()).toBe('1.6.0');
    expect(c2.refused()).toBeNull();
    expect(logs.at(-1)).toMatch(/fetched and checked, but the hub could not keep it \(write_failed/);
    expect(readdirSync(data).sort()).toEqual(['connector-release', 'not-a-folder']);
    expect((await c.ensure())?.version).toBe('1.6.0'); // the same release written where the hub can: no leftover folders
    expect(readdirSync(join(data, 'connector-release'))).toEqual(['connector-v1.6.0']);
    expect(alerts('1.6.0')).toHaveLength(0);
    rmSync(data, { recursive: true, force: true });
  });

  it('an installer SHA-256 recorded after the copy was kept: a copy that does not match is neither served nor named', async () => {
    expect(kept()).toEqual(['connector-v1.6.0']);
    app.connector.decideVersion('1.6.0', 'approved', sys, 'c'.repeat(64));
    const r = await get('1.6.0', 'conclave-install-1.6.0.mjs');
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe('release_refused');
    expect(kept()).toEqual([]);
    expect(alerts('1.6.0')[0]).toContain('installer_sha_mismatch');
    const p = (await api('POST', '/pcs/add', { name: 'cache-sha-later' })).connector_prompt as string;
    expect(p).toContain('refused it, so there is nothing to install yet');
  });

  it('GitHub out of reach (not a refusal): a prompt names the GitHub files and says the hub could not get them', async () => {
    approve('1.7.0'); // nothing published: GitHub answers 404, which is no check failing
    const r = await get('1.7.0', 'conclave-install-1.7.0.mjs');
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe('release_unavailable');
    const relays = await api('GET', '/relays');
    const p = (await api('POST', '/pcs/add', { name: 'cache-unreachable-pc', relay_id: relays.relays[0].id })).connector_prompt as string;
    expect(p).toContain(`${GH}/connector-v1.7.0/conclave-install-1.7.0.mjs`);
    expect(p).toContain('The hub could not get this release from GitHub just now');
    expect(p).not.toMatch(/curl -k| --from \./);
    expect(alerts('1.7.0')).toHaveLength(0);
  });

  it('a refusal stays when the retry a minute later cannot reach GitHub: still refused, never named unavailable', async () => {
    let t = 2_000_000;
    const data = mkdtempSync(join(tmpdir(), 'ahrelcache-r-'));
    const c = new ReleaseCache({ dataDir: data, connector: app.connector, audit: app.audit, link: `${GH.replace(/\/download$/, '')}`, clientDir, fetch: fakeFetch, now: () => t });
    publish('1.7.5', { foreignKey: true }); approve('1.7.5');
    expect(await c.ensure()).toBeNull();
    expect(c.refused()).toBe('1.7.5');
    gh.down = true; gh.calls.length = 0; t += 61_000;
    expect(await c.ensure()).toBeNull();
    expect(gh.calls.length).toBeGreaterThan(0); // it did try again
    expect(c.refused()).toBe('1.7.5'); // the route answers release_refused and the prompt stops
    expect(c.unavailable()).toBeNull(); // so no prompt falls back to the GitHub files
    gh.down = false;
    rmSync(data, { recursive: true, force: true });
  });

  it('a manifest that signs the installer: a matching installer is served, and one that differs is refused and not kept', async () => {
    const { installer } = publish('1.8.0', { signedInstaller: 'match' }); approve('1.8.0');
    const r = await get('1.8.0', 'conclave-install-1.8.0.mjs');
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(installer);
    expect(kept()).toEqual(['connector-v1.8.0']);
    publish('1.9.0', { signedInstaller: 'wrong' }); approve('1.9.0');
    const w = await get('1.9.0', 'conclave-install-1.9.0.mjs');
    expect(w.status).toBe(503);
    expect((await w.json()).error).toBe('release_refused');
    expect(kept()).not.toContain('connector-v1.9.0');
    expect(alerts('1.9.0')).toHaveLength(1);
    expect(alerts('1.9.0')[0]).toContain('installer_mismatch');
  });
});

describe('a hub with a public certificate', () => {
  /** A hub with no CA file (Public mode), the fetch on, or a release folder instead. */
  const boot = async (o: { folder?: boolean }) => {
    const d = mkdtempSync(join(tmpdir(), 'ahrelcache-p-'));
    mkdirSync(join(d, 'vault'), { recursive: true });
    let releaseDir: string | undefined;
    if (o.folder) {
      releaseDir = join(d, 'release'); mkdirSync(releaseDir);
      const n = (x: string) => `${GH}/connector-v2.0.0/${x}`;
      for (const x of ['conclave-install-2.0.0.mjs', 'conclave-connector-2.0.0.json', 'conclave-connector-2.0.0.json.sig', 'conclave-connector-2.0.0.bundle']) writeFileSync(join(releaseDir, x), gh.files.get(n(x))!);
    }
    const a = await buildApp(testConfig(d, { publicUrl: HUB, clientDir, connectorReleaseFetch: !o.folder, ...(releaseDir ? { connectorReleaseDir: releaseDir } : {}), maintenanceSeconds: undefined }), { releaseFetch: fakeFetch });
    await a.store.ready;
    await a.fastify.listen({ port: 0, host: '127.0.0.1' });
    const b = `http://127.0.0.1:${(a.fastify.server.address() as { port: number }).port}`;
    const login = await adminLogin(b);
    a.connector.addVersion('2.0.0', sys); a.connector.decideVersion('2.0.0', 'approved', sys);
    const add = async (name: string) => ((await (await fetch(`${b}/api/pcs/add`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: login.cookie, 'x-csrf-token': login.csrf }, body: JSON.stringify({ name }) })).json()) as any).connector_prompt as string;
    return { a, d, add };
  };
  beforeAll(() => { publish('2.0.0'); });
  for (const [name, folder] of [['the copy it fetched', false], ['a release folder (CONNECTOR_RELEASE_DIR), with no Releases link to the hub', true]] as const) {
    it(`a direct prompt names the hub's own copy from ${name}, with plain curl and no certificate skip`, async () => {
      const h = await boot({ folder });
      try {
        const p = await h.add(`public-${folder ? 'folder' : 'fetch'}`);
        expect(p).toContain(`${HUB}/connector/v1/release/connector-v2.0.0/conclave-install-2.0.0.mjs`);
        expect(p).toContain('each with `curl -O <address>`');
        expect(p).toContain(`--hub ${HUB} --from .`);
        expect(p).not.toMatch(/curl -k|-k is for| --ca /);
        expect(p).not.toContain(GH);
      } finally { await h.a.close(); rmSync(h.d, { recursive: true, force: true }); }
    });
  }
});
