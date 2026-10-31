/**
 * The key scan stays fast however large the call (docs/threat-model.md, "The key scan"): every candidate is gathered
 * first and checked against the hub once per kind, so a call full of key-shaped text costs a few queries, and every
 * real key is still found, in every form, among any number of decoys.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hmacHex } from '../src/util/crypto.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const b32 = (n: number) => Array.from(randomBytes(n), (x) => B32[x & 31]).join('');
const b64 = (s: string) => Buffer.from(s).toString('base64');
const hex = (s: string) => Buffer.from(s).toString('hex');
/** The best of three runs, so one slow moment on the test machine does not decide. */
const best = (f: () => unknown) => Math.min(...[0, 1, 2].map(() => { const t = performance.now(); f(); return performance.now() - t; }));
const MB = 1_500_000;

let app: App;
const secrets: Record<string, string> = {};
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahkeyscan-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  const pc = app.keys.createMachine('scan-pc', null, sys);
  const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code', maxLiveSessions: 10 }, sys);
  const agent = app.keys.createAgent('scan-agent', null, sys);
  const ses = app.keys.createSessionKey({ agentId: agent.id, label: 'scan' }, sys).secret;
  secrets.app = appKey.secret;
  secrets.session = ses;
  secrets.token = app.keys.login(appKey.credential, ses).token;
  secrets.pairing = app.onboarding.addPc('scan-pc-2', null, sys).code;
});
afterAll(async () => { await app.close(); });

/** Many distinct key-shaped strings the hub never issued. */
const decoys = (n: number) => Array.from({ length: n }, () => `ahses${b32(44)}`).join(' ');

describe('every issued key is still found, in every form', () => {
  const forms: [string, (k: string) => unknown][] = [
    ['plain', (k) => ({ text: `the key is ${k}` })],
    ['spaced', (k) => ({ text: k.split('').join(' ') })],
    ['upper case', (k) => ({ text: k.toUpperCase() })],
    ['base64', (k) => ({ text: b64(`key: ${k}`) })],
    ['base64url, glued to a word', (k) => ({ text: `xyz${Buffer.from(`key: ${k}`).toString('base64url')}` })],
    ['hex', (k) => ({ text: hex(`key: ${k}`) })],
    ['base64 of base64', (k) => ({ text: b64(b64(k)) })],
    ['split across two fields', (k) => ({ a: k.slice(0, 15), b: k.slice(15) })],
    ['after 20,000 decoys', (k) => ({ noise: decoys(20_000), text: k })],
    ['among decoys in one text', (k) => ({ text: `${decoys(10_000)} ${k} ${decoys(10_000)}` })],
  ];
  for (const kind of ['app', 'session', 'token', 'pairing']) {
    for (const [name, form] of forms) {
      it(`a ${kind} key, ${name}`, () => {
        expect(app.guard.scan(form(secrets[kind]!))).toMatchObject({ issued: true });
      });
    }
  }
  it('a text read on its own (scanString) finds it too', () => {
    for (const k of Object.values(secrets)) expect(app.guard.scanString(`${decoys(5_000)} ${b64(k)}`, 'file')).toMatchObject({ issued: true, kind: 'encoded_key' });
  });
  it('the field that held it is named', () => {
    expect(app.guard.scan({ a: 'nothing here', b: { c: [decoys(100), `x ${secrets.app}`] } })).toEqual({ field: 'b.c[1]', kind: 'key_pattern', issued: true });
  });
  it('decoys alone are key-shaped but not issued, and a known key id with a wrong secret is not issued', () => {
    expect(app.guard.scan({ text: decoys(20_000) })).toMatchObject({ issued: false });
    const id = secrets.app!.slice(7, 19);
    expect(app.guard.scan({ text: `ah_app_${id}${b32(32)}` })).toMatchObject({ issued: false });
  });
});

describe('the batch check reads every table the single check reads', () => {
  // Rows with known verifiers, one per table, so each kind of key is found through the batch query.
  const v = (s: string) => hmacHex(app.config.pepper, s);
  const now = Date.now();
  const mint = () => ({ id: b32(12), sec: b32(32) });
  it('setup keys, bridge keys, relays, disconnect receipts and removed keys are found; a wrong secret is not', () => {
    const pc = app.keys.createMachine('tables-pc', null, sys);
    const set = mint(), brg = mint(), dsc = mint(), gone = mint(), goneBrg = mint();
    app.db.prepare('INSERT INTO setup_keys(id, machine_id, key_id, verifier, created_at, expires_at) VALUES (?,?,?,?,?,?)').run('sk_t1', pc.id, set.id, v(set.sec), now, now + 60_000);
    app.db.prepare('INSERT INTO bridge_keys(id, machine_id, key_id, verifier, created_at) VALUES (?,?,?,?,?)').run('bk_t1', pc.id, brg.id, v(brg.sec), now);
    app.db.prepare("INSERT INTO pc_actions(id, machine_id, kind, state, created_at, expires_at, receipt_key_id, receipt_verifier) VALUES (?,?,'disconnect','done',?,?,?,?)").run('pa_t1', pc.id, now, now + 60_000, dsc.id, v(dsc.sec));
    app.db.prepare("INSERT INTO key_tombstones(key_id, kind, verifier, credential_id, removed_at) VALUES (?,'app_key',?,'cr_t1',?)").run(gone.id, v(gone.sec), now);
    app.db.prepare("INSERT INTO key_tombstones(key_id, kind, verifier, credential_id, removed_at) VALUES (?,'bridge_key',?,'cr_t2',?)").run(goneBrg.id, v(goneBrg.sec), now);
    const relay = app.relays.create({ name: 'scan-relay', origin: 'https://relay.test', caSha256: 'a'.repeat(64) }, sys).secret;
    const keys: [string, string][] = [['set', `ah_set_${set.id}${set.sec}`], ['brg', `ah_brg_${brg.id}${brg.sec}`], ['dsc', `ah_dsc_${dsc.id}${dsc.sec}`],
      ['removed app key', `ah_app_${gone.id}${gone.sec}`], ['removed session key', `ah_ses_${gone.id}${gone.sec}`], ['removed bridge key', `ah_brg_${goneBrg.id}${goneBrg.sec}`], ['relay', relay]];
    for (const [name, k] of keys) {
      expect(app.guard.scan({ text: `${decoys(1_000)} ${k}` }), name).toMatchObject({ issued: true });
      expect(app.guard.scan({ text: `${k.slice(0, -4)}${b32(4)}` }), `${name}, wrong secret`).toMatchObject({ issued: false });
    }
    // A removed app key is not a bridge key, and the other way round, as in the single check.
    expect(app.guard.scan({ text: `ah_brg_${gone.id}${gone.sec}` })).toMatchObject({ issued: false });
    expect(app.guard.scan({ text: `ah_app_${goneBrg.id}${goneBrg.sec}` })).toMatchObject({ issued: false });
  });
  it('a retired receipt matches nothing, and a live key wins over a tombstone with the same id', () => {
    const pc = app.keys.createMachine('tables-pc-2', null, sys);
    const dsc = mint(), other = mint();
    app.db.prepare("INSERT INTO pc_actions(id, machine_id, kind, state, created_at, expires_at, receipt_key_id, receipt_verifier) VALUES (?,?,'disconnect','done',?,?,?,NULL)").run('pa_t2', pc.id, now, now + 60_000, dsc.id);
    expect(app.guard.scan({ text: `ah_dsc_${dsc.id}${dsc.sec}` })).toMatchObject({ issued: false });
    const liveId = secrets.app!.slice(7, 19);
    app.db.prepare("INSERT INTO key_tombstones(key_id, kind, verifier, credential_id, removed_at) VALUES (?,'app_key',?,'cr_t3',?)").run(liveId, v(other.sec), now);
    expect(app.guard.scan({ text: `ah_app_${liveId}${other.sec}` })).toMatchObject({ issued: false });
    expect(app.guard.scan({ text: secrets.app })).toMatchObject({ issued: true });
    app.db.prepare("DELETE FROM key_tombstones WHERE credential_id='cr_t3'").run();
  });
});

describe('at the shortest length that can be decoded', () => {
  // A pairing code compacts to 33 characters, the shortest the scan finds: 44 base64 or 66 hex characters.
  const compact = () => secrets.pairing!.replace(/-/g, '');
  it('a 44-character base64 run is decoded, at every alignment', () => {
    const run = b64(compact());
    expect(run).toHaveLength(44);
    for (const glue of ['', 'x', 'xy', 'xyz']) expect(app.guard.scan({ text: `${glue}${run}` }), glue).toMatchObject({ issued: true, kind: 'encoded_key' });
  });
  it('a 66-character hex run is decoded, at both alignments', () => {
    const run = hex(compact());
    expect(run).toHaveLength(66);
    for (const glue of ['', 'f']) expect(app.guard.scan({ text: `${glue}${run}` }), glue).toMatchObject({ issued: true, kind: 'encoded_key' });
  });
});

describe('the scan stays fast however large the call', () => {
  it('a packed 1.5 MB call, a skill package of text and an image, is scanned in well under 100 ms', () => {
    const files = [
      ...Array.from({ length: 30 }, (_, i) => ({ path: `docs/page-${i}.md`, content: b64(`# Page ${i}\n\nYeah, settings for the deployment of the app are kept per session. `.repeat(400)) })),
      { path: 'images/logo.png', content: randomBytes(220_000).toString('base64') },
    ];
    const call = { name: 'sample', files };
    expect(JSON.stringify(call).length).toBeGreaterThan(MB * 0.95);
    expect(app.guard.scan(call)).toBeNull();
    expect(best(() => app.guard.scan(call))).toBeLessThan(100);
  });
  it('one prefix repeated to 1.5 MB, once 300,000 lookups and over 4 seconds, is one candidate now, a few hundred times faster', () => {
    const text = 'ahapp'.repeat(1_572_864 / 5);
    expect(app.guard.scan({ text })?.issued).not.toBe(true);
    expect(best(() => app.guard.scan({ text }))).toBeLessThan(500);
  });
  it('a 1.5 MB call of 30,000 distinct key shapes takes a few queries, not 30,000 lookups, and its real key is found', () => {
    const call = { text: `${decoys(30_000)} ${secrets.session}` };
    expect(JSON.stringify(call).length).toBeGreaterThan(MB);
    expect(app.guard.scan(call)).toMatchObject({ issued: true });
    expect(best(() => app.guard.scan(call))).toBeLessThan(1000);
  });
  it('a real key id with many different wrong secrets reads its verifier once, and the real key after them is found', () => {
    const id = secrets.app!.slice(7, 19);
    // Plain: one wrong secret after another. Packed: each next candidate starts inside the last one's secret.
    const plain = Array.from({ length: MB / 50 }, () => `ah_app_${id}${b32(32)}`).join(' ');
    const packed = Array.from({ length: MB / 20 }, () => `ahapp${id}${b32(3)}`).join('');
    for (const text of [plain, packed]) {
      expect(text.length).toBeGreaterThan(MB * 0.95);
      expect(app.guard.scan({ text })).toMatchObject({ issued: false });
      expect(app.guard.scan({ text: `${text} ${secrets.app}` })).toMatchObject({ issued: true });
      expect(best(() => app.guard.scan({ text }))).toBeLessThan(1000);
    }
  });
  it('the worst crafted call, a distinct token or pairing candidate every few characters, stays bounded', () => {
    for (const text of [Array.from({ length: MB / 10 }, () => `ahtok${b32(5)}`).join(''), Array.from({ length: MB / 12 }, () => `cncpair${b32(5)}`).join('')]) {
      expect(app.guard.scan({ text })).toMatchObject({ issued: false });
      expect(app.guard.scan({ text: `${text} ${secrets.token} ${secrets.pairing}` })).toMatchObject({ issued: true });
      expect(best(() => app.guard.scan({ text }))).toBeLessThan(1500);
    }
  });
});
