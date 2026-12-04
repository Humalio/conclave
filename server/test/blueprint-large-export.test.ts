/**
 * A large Blueprint exports and restores in full (docs/blueprint.md §4.2, §7): 20,000 generated items (the most a project
 * may hold) with bodies of
 * about 1,000 characters make a JSON export far over the old 1.9 million character cap. It exports whole, and the same
 * file restores through the API into an empty project with identical items. Over the export bound, the error says what
 * to do.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { BlueprintViews, EXPORT_JSON_MAX } from '../src/blueprint/views.js';
import { MAX_PROPOSE_RESTORE_TEXT, MAX_RESTORE_BODY, MAX_RESTORE_TEXT } from '../src/blueprint/restore.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

// 100 modules with 199 requirements each (198 under the last) and a milestone that carries the links: 20,000 items,
// items_per_project at its ceiling.
const MODULES = 100, FRS = 199, TOTAL = 20_000;
const frsOf = (m: number) => (m === MODULES - 1 ? FRS - 1 : FRS);
let app: App, base = '', cookie = '', csrf = '', dir = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const raw = await r.text();
  return { status: r.status, raw, body: (() => { try { return JSON.parse(raw); } catch { return null; } })() as any };
};
/** Restore `text` into a project the way the operator does: the check, then apply at the version it returned. */
const restore = async (project: string, text: string) => {
  const check = await api('POST', `/projects/${project}/restore`, { text, check: true });
  expect(check.status, check.raw.slice(0, 300)).toBe(200);
  const done = await api('POST', `/projects/${project}/restore`, { text, version: check.body.plan.base_version });
  expect(done.status, done.raw.slice(0, 300)).toBe(200);
  expect(done.body.status).toBe('applied');
  return done.body;
};
const code = (i: number) => `M${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`;
const para = (n: number) => `Requirement ${n} keeps the field folded while the operator reviews it, and says so in plain words. `.repeat(10).slice(0, 1000);

/** A generated `conclave-blueprint` file: MODULES modules, each with FRS requirements whose bodies are about 1,000 characters. */
function generated(): string {
  const items: unknown[] = [];
  for (let m = 0; m < MODULES; m++) {
    items.push({ key: code(m), kind: 'module', parent_key: null, title: `Module ${m}`, body: null, status: null, fields: {}, position: m, team_id: null });
    for (let f = 1; f <= frsOf(m); f++) items.push({ key: `FR-${code(m)}-${String(f).padStart(3, '0')}`, kind: 'fr', parent_key: code(m), title: `Requirement ${m}.${f}`, body: para(m * 1000 + f), status: 'agreed', fields: {}, position: f, team_id: null });
  }
  items.push({ key: 'M1', kind: 'milestone', parent_key: null, title: 'First release', body: null, status: 'planned', fields: {}, position: 0, team_id: null });
  const links = Array.from({ length: MODULES }, (_, m) => ({ from: 'M1', to: `FR-${code(m)}-001`, rel: 'delivers' }));
  return JSON.stringify({ format: 'conclave-blueprint', version: 1, project: { key: 'GEN', name: 'Generated', kind: 'implementation', version: 1 }, generated_at: new Date().toISOString(), items, links });
}
const shape = (text: string) => {
  const d = JSON.parse(text) as { items: { key: string; kind: string; parent_key: string | null; title: string; body: string | null; status: string | null }[]; links: { from: string; to: string; rel: string }[] };
  return {
    items: d.items.map((i) => `${i.key}|${i.kind}|${i.parent_key}|${i.title}|${i.status}|${i.body}`).sort(),
    links: d.links.map((l) => `${l.from} ${l.rel} ${l.to}`).sort(),
  };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahbplarge-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', ADMIN_PASSWORD));
  expect((await api('PUT', '/settings/blueprint', { limits: { items_per_project: 20_000, items_per_team: 20_000 } })).status).toBe(200);
});
afterAll(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }); });

describe('a Blueprint of 20,000 items', () => {
  it('exports in full and restores into an empty project with the same items and links', async () => {
    const src = (await api('POST', '/projects', { key: 'BIG', name: 'Big' })).body.project.id as string;
    const dst = (await api('POST', '/projects', { key: 'COPY', name: 'Copy' })).body.project.id as string;
    const file = generated();
    expect(file.length).toBeGreaterThan(1_900_000);
    await restore(src, file);

    const out = await api('GET', `/projects/${src}/export.json`);
    expect(out.status).toBe(200);
    expect(out.raw.length).toBeGreaterThan(1_900_000); // over the old cap, which refused it
    expect(out.raw.length).toBeLessThan(EXPORT_JSON_MAX);
    const before = shape(out.raw);
    expect(before.items).toHaveLength(TOTAL);
    expect(before.links).toHaveLength(MODULES);
    expect(before).toEqual(shape(file));

    // The same export, through the API, into an empty project.
    expect(JSON.parse((await api('GET', `/projects/${dst}/export.json`)).raw).items).toHaveLength(0);
    const done = await restore(dst, out.raw);
    expect(done.plan.added).toHaveLength(TOTAL);
    const after = shape((await api('GET', `/projects/${dst}/export.json`)).raw);
    expect(after).toEqual(before);
  }, 600_000);

  it('reads back whatever the hub exports, and an agent proposal stays within a tool call', () => {
    expect(MAX_RESTORE_TEXT).toBe(EXPORT_JSON_MAX);
    expect(EXPORT_JSON_MAX).toBeGreaterThanOrEqual(30_000_000);
    expect(MAX_PROPOSE_RESTORE_TEXT).toBeLessThan(2 * 1024 * 1024);
    const sample = '漢'.repeat(1000);
    const bytesPerCharacter = Buffer.byteLength(JSON.stringify(sample).slice(1, -1)) / sample.length;
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ text: '', team_id: 'team-long', check: true }));
    expect(MAX_RESTORE_BODY).toBeGreaterThanOrEqual(MAX_RESTORE_TEXT * bytesPerCharacter + envelopeBytes);
  });

  it('over the bound, the export is refused with what to do', async () => {
    const p = (await api('POST', '/projects', { key: 'SMALL', name: 'Small' })).body.project.id as string;
    expect(() => new BlueprintViews(app.db, app.blueprint).exportJson(p, Date.now(), 10)).toThrow(/over the 10 an export may hold\. Delete items the project no longer needs, or download the Markdown export/);
  });
});
