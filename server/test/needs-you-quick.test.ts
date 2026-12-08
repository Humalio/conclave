/**
 * Needs you quick actions (docs/dashboard-ux.md, Needs you actions): every row kind has its main action in the QUICK table (or says why it keeps
 * Open), an old connector's row carries Update now for the newest approved version and the time since that version was retired (not "0s ago"),
 * and one click through POST /api/needs-you/act sends the existing update order.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { ALL_QUICK as QUICK, ALL_TIER as TIER } from './builtins.js';
import { testConfig, adminLogin } from './hub.js';

let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (path: string, key: string, body: unknown) => (await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
const report = { version: '1.4.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [{ client: 'claude_code', version: '2.0.31' }], auto_update: true, remote_cleanup: true };
const approve = async (v: string) => { await api('POST', '/connector/versions', { version: v }); return api('POST', `/connector/versions/${v}/approve`); };
const sys = { kind: 'system' as const, id: null };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nyq-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault') }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('the QUICK table', () => {
  it('has an entry for every row kind with a tier, and an Open-only kind says why', () => {
    expect(Object.keys(TIER).filter((k) => !(k in QUICK))).toEqual([]);
    expect(Object.keys(QUICK).filter((k) => !(k in TIER))).toEqual([]);
    for (const [k, v] of Object.entries(QUICK)) {
      if (typeof v === 'string') expect(v, k).toMatch(/^[a-z_]+$/);
      else expect(v.open.length, k).toBeGreaterThan(10);
    }
    expect(QUICK).toMatchObject({ connector_old: 'update', backlog: { open: 'Drafts & Backlog' }, question: 'answer', unblock: 'unblock', access_request: 'approve', paired: 'keep' });
  });
  it('names every action it points at in the rows the hub builds', () => {
    // Core builds its rows in needsYou.ts, and a module in its own contribution file.
    const src = ['admin/needsYou.ts'].map((f) => readFileSync(join(__dirname, '../src', f), 'utf8')).join('\n');
    for (const [k, v] of Object.entries(QUICK)) if (typeof v === 'string') expect(src, `${k} → ${v}`).toContain(`id: '${v}'`);
  });
});

describe('an old connector: Update now', () => {
  let pc = '', key = '';
  const row = async () => ((await api('GET', '/needs-you')).body.items as any[]).find((r) => r.kind === 'connector_old');
  it('carries the update for the newest approved version, how long it has waited, and what the click does', async () => {
    await approve('3.0.0'); await approve('3.1.0');
    pc = (await api('POST', '/pcs', { name: 'quick-pc' })).body.pc.id as string;
    key = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
    expect(await cn('/check-in', key, { ...report, version: '3.0.0' })).toBe(200);
    // 3.0.0 was retired when 3.1.0 was approved; make that a day ago, so the row's age is the wait since then.
    app.db.prepare("UPDATE connector_versions SET decided_at=? WHERE version='3.0.0'").run(Date.now() - 86_400_000);
    const r = await row();
    expect(r.quick).toBe('update');
    expect(r.actions).toEqual([expect.objectContaining({ id: 'update', label: 'Update now', path: `/api/pcs/${pc}/actions`, body: { kind: 'update', version: '3.1.0' }, confirm: 'Update quick-pc to 3.1.0?' })]);
    expect(Date.now() - r.at).toBeGreaterThan(86_000_000);
    expect(r.summary).toMatch(/^Update to 3\.1\.0/);
  });
  it('one click sends the existing order, once; the row then shows nothing new until the PC reports', async () => {
    const r = await row();
    const out = await api('POST', '/needs-you/act', { id: r.id, version: r.source.version, action: 'update' });
    expect(out.status).toBe(200);
    expect(out.body.result.action).toMatchObject({ kind: 'update', state: 'queued', payload: { version: '3.1.0' } });
    // The order is the PC's page's own: a second click is refused with its reason.
    const again = await api('POST', '/needs-you/act', { id: r.id, version: r.source.version, action: 'update' });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('open update order');
    const orders = (await api('GET', `/pcs/${pc}/actions`)).body.actions as any[];
    expect(orders.filter((a) => a.kind === 'update')).toHaveLength(1);
  });
  it('the order is followed through its states, and the row leaves once the PC runs the new version', async () => {
    const aid = ((await api('GET', `/pcs/${pc}/actions`)).body.actions as any[])[0].id;
    expect(['queued', 'fetched']).toContain(((await api('GET', `/pcs/${pc}/actions`)).body.actions as any[]).find((a) => a.id === aid).state);
    expect(await cn('/check-in', key, { ...report, version: '3.1.0' })).toBe(200);
    expect(await row()).toBeUndefined();
    expect(((await api('GET', `/pcs/${pc}/actions`)).body.actions as any[]).find((a) => a.id === aid).state).toBe('done');
  });
  it('with auto-update off on the PC the row says so', async () => {
    const pc2 = (await api('POST', '/pcs', { name: 'manual-pc' })).body.pc.id as string;
    const k2 = app.keys.createAppKey({ machineId: pc2, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
    await approve('3.2.0');
    expect(await cn('/check-in', k2, { ...report, version: '3.1.0', auto_update: false })).toBe(200);
    const r = ((await api('GET', '/needs-you')).body.items as any[]).find((x) => x.id === `connector_old:${pc2}`);
    expect(r.summary).toContain('Auto-update is off');
    expect(r.actions).toEqual([]);
    expect((await api('POST', `/pcs/${pc2}/actions`, { kind: 'update', version: '3.2.0' })).status).toBe(409);
  });
});

describe('actions that grant access or trust ask once', () => {
  const src = readFileSync(join(__dirname, '../src/admin/needsYou.ts'), 'utf8');
  // Every one-click Approve (an access request, a checkpoint, a PC pairing) carries a confirm text and a done toast; one with `input` opens its own screen.
  const grants = src.split('\n').filter((l) => /id: '(approve|approve_pc)'/.test(l));
  it('finds the grants, and each has confirm and done unless it opens its own screen', () => {
    expect(grants.length).toBeGreaterThanOrEqual(3);
    for (const l of grants) {
      const own = /id: 'approve'.*?input: true/.test(l);
      if (!own) { expect(l, l.trim().slice(0, 90)).toContain('confirm:'); expect(l, l.trim().slice(0, 90)).toContain('done:'); }
    }
  });
  it('the console arms them with the same button as Update now and shows the done text when the row leaves', () => {
    const js = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
    expect(js).toContain("toast(done || 'Done')");
    expect(js).toContain('toast(q.done ||');
  });
});
