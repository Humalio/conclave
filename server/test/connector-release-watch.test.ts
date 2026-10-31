/**
 * The hub finds new signed connector releases by itself (docs/connector.md, "New signed releases are found by the hub"): a release whose
 * manifest and signature check out against the release keys is approved (or waits when the setting is off), a bad or missing signature
 * raises one alert, a link that is not GitHub makes no request, and 1.0.0 sorts above every 0.10.x.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from './hub.js';
import { ReleaseWatch, githubRepoOf, type Fetch } from '../src/connector/releaseWatch.js';
import { clientDirProblem } from '../src/onboarding/http.js';

const here = dirname(fileURLToPath(import.meta.url));
const sys = { kind: 'system' as const, id: null };
const REPO = 'https://github.com/example/conclave/releases';
let app: App, clientDir = '';
const kp = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519');
const spki = (k: typeof kp) => (k.publicKey.export({ type: 'spki', format: 'der' }) as Buffer);
const keyId = (k: typeof kp) => createHash('sha256').update(spki(k)).digest('hex').slice(0, 16);

const manifest = (version: string, signer = kp) => JSON.stringify({ format: 'conclave-connector-release/1', version, key_id: keyId(signer), platforms: ['win32-x64'], bundle: { name: `conclave-connector-${version}.bundle`, sha256: 'a'.repeat(64), size: 1234 } });
const signed = (text: string, k = kp) => sign(null, Buffer.from(text, 'utf8'), k.privateKey).toString('base64');

interface Rel { version: string; manifest?: string; sig?: string | null; bundle?: boolean }
/** A fake GitHub: the listing (assets as the files the release carries) and the files themselves. */
function github(releases: Rel[], { status = 200, headers = {} as Record<string, string>, repo = 'example/conclave' } = {}) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const list = releases.map((r) => {
    const tag = `connector-v${r.version}`, dl = `https://github.com/${repo}/releases/download/${tag}`;
    const assets: { name: string; id: number; browser_download_url: string }[] = [];
    const add = (name: string, body: string) => { assets.push({ name, id: assets.length + 1, browser_download_url: `${dl}/${name}` }); files.set(`${dl}/${name}`, body); };
    const m = r.manifest ?? manifest(r.version);
    add(`conclave-connector-${r.version}.json`, m);
    if (r.sig !== null) add(`conclave-connector-${r.version}.json.sig`, r.sig ?? signed(m));
    if (r.bundle !== false) add(`conclave-connector-${r.version}.bundle`, 'bundle');
    return { tag_name: tag, draft: false, prerelease: false, assets };
  });
  const fetch: Fetch = async (url) => {
    calls.push(url);
    const h = { get: (n: string) => (headers[n.toLowerCase()] ?? null) };
    if (url.startsWith('https://api.github.com/')) return { status, headers: h, text: async () => JSON.stringify(list) };
    const f = files.get(url);
    return { status: f === undefined ? 404 : 200, headers: h, text: async () => f ?? '' };
  };
  return { fetch, calls, api: () => calls.filter((c) => c.startsWith('https://api.github.com/')).length };
}
const watch = (g: ReturnType<typeof github>, link: string | undefined = REPO) => new ReleaseWatch({ db: app.db, connector: app.connector, audit: app.audit, link, clientDir, fetch: g.fetch });
const status = (v: string) => (app.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(v) as { status: string } | undefined)?.status;
const alerts = (type: string, subject: string) => (app.db.prepare('SELECT COUNT(*) n FROM security_alerts WHERE type=? AND subject=?').get(type, subject) as { n: number }).n;
const reset = () => { for (const t of ['connector_versions', 'security_alerts']) app.db.prepare(`DELETE FROM ${t}`).run(); app.db.prepare("DELETE FROM system_settings WHERE key LIKE 'connector.%'").run(); };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cnrw-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  clientDir = join(dir, 'client'); mkdirSync(join(clientDir, 'connector'), { recursive: true });
  copyFileSync(join(here, '../../deploy/client/connector/release.mjs'), join(clientDir, 'connector', 'release.mjs'));
  writeFileSync(join(clientDir, 'connector', 'release-keys.json'), JSON.stringify({ format: 'conclave-release-keys/1', release_base: 'https://github.com/example/conclave/releases/download', keys: [{ id: keyId(kp), public_key: spki(kp).toString('base64') }] }));
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault') }));
  await app.store.ready;
});
afterAll(async () => { await app.close(); });

describe('the hub approves signed connector releases by itself', () => {
  it('approves a release whose links differ from the configured link only in letter case, and still refuses a changed tag or file name', async () => {
    reset();
    const g = github([{ version: '1.0.0' }], { repo: 'Example/Conclave' });
    const r = await watch(g).check();
    expect(r.approved).toEqual(['1.0.0']);
    expect(status('1.0.0')).toBe('approved');
    expect(g.calls.some((c) => c.includes('/Example/Conclave/releases/download/connector-v1.0.0/'))).toBe(true); // the link GitHub gave is fetched
    reset();
    const other = github([{ version: '1.0.1' }], { repo: 'evil/conclave' });
    const r2 = await watch(other).check();
    expect(r2.approved).toEqual([]);
    expect(r2.rejected).toEqual([{ version: '1.0.1', reason: 'missing_manifest' }]); // another owner is not a case difference
  });

  it('a release that checks out is approved with no click, older approved versions retire, and 1.0.0 is above 0.10.x', async () => {
    reset();
    app.connector.addVersion('0.10.15', sys); app.connector.decideVersion('0.10.15', 'approved', sys);
    const g = github([{ version: '1.0.0' }, { version: '0.10.15' }]);
    const r = await watch(g).check();
    expect(r.approved).toEqual(['1.0.0']);
    expect(status('1.0.0')).toBe('approved');
    expect(status('0.10.15')).toBe('retired');
    expect(app.connector.approvedVersions()).toEqual(['1.0.0']);
    expect(app.connector.versions().find((v) => v.version === '1.0.0')).toMatchObject({ signed: true });
    expect(g.api()).toBe(1);
  });
  it('a release that is already known is never touched again, so a refusal sticks', async () => {
    reset();
    app.connector.addVersion('1.0.0', sys); app.connector.decideVersion('1.0.0', 'refused', sys);
    const r = await watch(github([{ version: '1.0.0' }])).check();
    expect(r.approved).toEqual([]);
    expect(status('1.0.0')).toBe('refused');
  });
  it('an older release than the newest approved one is recorded as retired and never offered', async () => {
    reset();
    app.connector.addVersion('1.0.0', sys); app.connector.decideVersion('1.0.0', 'approved', sys);
    await watch(github([{ version: '0.10.20' }])).check();
    expect(status('0.10.20')).toBe('retired');
    expect(app.connector.approvedVersions()).toEqual(['1.0.0']);
  });
  it('with the setting off, a release that checks out waits with Approve and Refuse, and is marked signed', async () => {
    reset();
    app.connector.setAutoApprove(false, sys);
    const r = await watch(github([{ version: '1.0.0' }])).check();
    expect(r.waiting).toEqual(['1.0.0']);
    expect(status('1.0.0')).toBe('pending');
    expect(app.connector.versions()[0]).toMatchObject({ version: '1.0.0', signed: true });
    app.connector.decideVersion('1.0.0', 'approved', sys);
    expect(status('1.0.0')).toBe('approved');
  });
  it('the setting is on by default and can be turned off and on', () => {
    reset();
    expect(app.connector.autoApprove()).toBe(true);
    app.connector.setAutoApprove(false, sys); expect(app.connector.autoApprove()).toBe(false);
    app.connector.setAutoApprove(true, sys); expect(app.connector.autoApprove()).toBe(true);
  });
});

describe('a release that does not check out is ignored and alerts once', () => {
  it('a bad signature is not approved, and one alert names it', async () => {
    reset();
    const m = manifest('1.0.0');
    const g = github([{ version: '1.0.0', manifest: m, sig: signed(m, other) }]);
    const r = await watch(g).check();
    expect(r.rejected).toEqual([{ version: '1.0.0', reason: 'bad_signature' }]);
    expect(status('1.0.0')).toBeUndefined();
    expect(alerts('connector_release_unverified', '1.0.0')).toBe(1);
    await watch(g).check(); // left as it is: no second alert
    expect(alerts('connector_release_unverified', '1.0.0')).toBe(1);
  });
  it('a manifest signed with a key the connector does not carry is refused as unknown_key', async () => {
    reset();
    const m = manifest('1.0.0', other);
    const r = await watch(github([{ version: '1.0.0', manifest: m, sig: signed(m, other) }])).check();
    expect(r.rejected[0]).toEqual({ version: '1.0.0', reason: 'unknown_key' });
  });
  it('a missing signature is not approved and raises an alert', async () => {
    reset();
    const r = await watch(github([{ version: '1.0.0', sig: null }])).check();
    expect(r.rejected).toEqual([{ version: '1.0.0', reason: 'unsigned' }]);
    expect(status('1.0.0')).toBeUndefined();
    expect(alerts('connector_release_unverified', '1.0.0')).toBe(1);
  });
  it('a manifest for another version than the tag says is refused', async () => {
    reset();
    const m = manifest('1.0.1');
    const r = await watch(github([{ version: '1.0.0', manifest: m, sig: signed(m) }])).check();
    expect(r.rejected[0].reason).toBe('version_mismatch');
  });
  it('a signed release whose bundle is not uploaded yet waits for the next check without an alert', async () => {
    reset();
    const r = await watch(github([{ version: '1.0.0', bundle: false }])).check();
    expect(r).toMatchObject({ approved: [], waiting: [], rejected: [] });
    expect(status('1.0.0')).toBeUndefined();
    expect(alerts('connector_release_unverified', '1.0.0')).toBe(0);
  });
});

describe('the check is polite to GitHub', () => {
  it('a Releases link that is not GitHub makes no request at all', async () => {
    reset();
    const g = github([{ version: '1.0.0' }]);
    const r = await watch(g, 'https://downloads.example.com/releases').check();
    expect(r.skipped).toBe('not_github');
    expect(g.calls).toEqual([]);
  });
  it('with no link set, the page in release-keys.json is used', async () => {
    reset();
    const g = github([{ version: '1.0.0' }]);
    await watch(g, undefined).check();
    expect(g.api()).toBe(1);
    expect(g.calls[0]).toContain('/repos/example/conclave/releases');
  });
  it('one listing call per check, and a rate limit is waited out instead of asked again', async () => {
    reset();
    const g = github([{ version: '1.0.0' }], { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    const w = watch(g);
    expect((await w.check()).skipped).toBe('rate_limited');
    expect((await w.check()).skipped).toBe('rate_limited');
    expect(g.api()).toBe(1);
    expect(status('1.0.0')).toBeUndefined();
  });
  it('githubRepoOf accepts a Releases page, a tag and a download link, and nothing else', () => {
    expect(githubRepoOf('https://github.com/a/b/releases')).toBe('a/b');
    expect(githubRepoOf('https://github.com/a/b/releases/latest')).toBe('a/b');
    expect(githubRepoOf('https://github.com/a/b/releases/download')).toBe('a/b');
    expect(githubRepoOf('https://evil.example/a/b/releases')).toBeNull();
    expect(githubRepoOf('https://github.com.evil.example/a/b/releases')).toBeNull();
    expect(githubRepoOf('http://github.com/a/b/releases')).toBeNull();
    expect(githubRepoOf(undefined)).toBeNull();
  });
});

describe('a version a PC reported first', () => {
  it('is still checked and approved when its signed release is found', async () => {
    reset();
    app.connector.addVersion('1.0.0', sys); // as a PC's report leaves it: pending, never checked
    const r = await watch(github([{ version: '1.0.0' }])).check();
    expect(r.approved).toEqual(['1.0.0']);
    expect(status('1.0.0')).toBe('approved');
  });
});

describe('an unreadable client folder is said once, not left silent', () => {
  it('names the problem when the folder is missing, and says nothing when it is found', () => {
    expect(clientDirProblem(null)).toMatch(/client folder not found or not readable by the hub user/);
    expect(clientDirProblem(clientDir)).toBeNull();
  });
  it('the watcher logs once that it has no keys, however often it checks', async () => {
    const lines: string[] = [];
    const w = new ReleaseWatch({ db: app.db, connector: app.connector, audit: app.audit, link: REPO, clientDir: null, fetch: github([]).fetch, log: (m) => lines.push(m) });
    expect((await w.check()).skipped).toBe('no_keys');
    expect((await w.check()).skipped).toBe('no_keys');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no release keys found/);
  });
});
