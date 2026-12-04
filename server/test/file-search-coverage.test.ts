/**
 * file_search says when it did not look everywhere (docs/vault.md): a search that did not cover every file the session may
 * read and search names the reason, and files it may not read never use up a limit.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { SEARCH_LIMITS } from '../src/mcp/fileReadTools.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, appKey: string;
let n = 0;
const original = { ...SEARCH_LIMITS };
afterEach(() => { Object.assign(SEARCH_LIMITS, original); });

const rulesFor = (...paths: string[]) => [
  { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:file_*' },
  ...paths.map((p) => ({ effect: 'allow' as const, actions: ['fs.list', 'fs.read', 'fs.search'], resource: `path:/vault/${p}` })),
];

/** A signed-in session whose rules allow reading and searching the given folders of the vault. */
async function session(...paths: string[]) {
  const agent = app.keys.createAgent(`agent-${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label: `agent-${n}` }, sys);
  app.keys.setRules(k.credential.policy_id, rulesFor(...paths), 'test', sys);
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
  const token = (await call('session_login', { session_key: k.secret })).structuredContent?.session_token as string;
  return { search: (query: string, path_prefix: string, limit?: number) => call('file_search', { session_token: token, query, path_prefix, ...(limit ? { limit } : {}) }), close: () => c.close() };
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-search-'));
  const vaultDir = join(dir, 'vault');
  const put = (p: string, text: string | Buffer) => { mkdirSync(join(vaultDir, p, '..'), { recursive: true }); writeFileSync(join(vaultDir, p), text); };
  for (const f of ['a', 'b', 'c']) put(`Whole/${f}.md`, `${f}: needle`);                              // searched completely
  for (let i = 1; i <= 4; i++) put(`Cap/Mine/m${i}.md`, `mine ${i}: needle`);                         // 4 files a session may read
  for (let i = 1; i <= 30; i++) put(`Cap/Other/o${String(i).padStart(2, '0')}.md`, `other ${i}: needle`); // 30 it may not
  for (let i = 1; i <= 30; i++) put(`Walk/Other/p${String(i).padStart(2, '0')}.md`, `other ${i}`);
  put('Walk/Mine/only.md', 'only: needle');
  put('Big/Open/small.md', 'small: needle');
  put('Big/Open/big.md', Buffer.concat([Buffer.from('big: needle\n'), Buffer.alloc(2 * 1024 * 1024)]));  // over 2 MiB
  put('Big/Locked/huge.md', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));                                  // over 2 MiB, not readable
  for (let i = 1; i <= 6; i++) put(`Budget/f${i}.md`, `file ${i}: ${'x'.repeat(990)}`);                 // 1000 bytes each, no match
  for (let i = 1; i <= 5; i++) put(`Mixed/L${i}.md`, `long ${i}: ${'y'.repeat(300)}`);                         // 300 bytes each
  for (let i = 1; i <= 5; i++) put(`Many/h${i}.md`, `hit ${i}: needle`);
  const config: Config = testConfig(dir, { vaultDir, allowedOrigins: ['http://ok.test'], vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined });
  app = await buildApp(config);
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const pc = app.keys.createMachine('pc-search', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'search' }, sys).secret;
});
afterAll(async () => { await app.close(); });

const gaps = (r: { structuredContent?: any }) => (r.structuredContent.gaps ?? []) as { reason: string; [k: string]: unknown }[];

describe('a search that covered everything says nothing about gaps', () => {
  it('searches a readable exact file as well as a folder', async () => {
    const s = await session('Whole/a.md');
    const r = await s.search('needle', '/vault/Whole/a.md');
    expect(r.structuredContent.hits).toMatchObject([{ path: '/vault/Whole/a.md', snippet: 'a: needle' }]);
    expect(r.structuredContent.scanned).toBe(1);
    expect(r.structuredContent.partial).toBeUndefined();
    await s.close();
  });

  it('distinguishes an unavailable scope from a searched scope with no match', async () => {
    const s = await session('Whole/**');
    const r = await s.search('needle', '/vault/Whole/missing');
    expect(r.structuredContent).toMatchObject({ hits: [], scanned: 0, partial: true, gaps: [{ reason: 'unavailable' }] });
    expect(r.content[0]!.text).toMatch(/could not be opened or read/);
    await s.close();
  });

  it('finds all the files and reports no gap', async () => {
    const s = await session('**');
    const r = await s.search('needle', '/vault/Whole');
    expect(r.structuredContent.hits).toHaveLength(3);
    expect(r.structuredContent.partial).toBeUndefined();
    expect(r.structuredContent.gaps).toBeUndefined();
    expect(r.content[0]!.text).not.toMatch(/did not reach|not searched|reading budget/);
    await s.close();
  });
  it('stopping at the number of hits asked for is not a gap', async () => {
    const s = await session('**');
    const r = await s.search('needle', '/vault/Many', 2);
    expect(r.structuredContent.hits).toHaveLength(2);
    expect(r.structuredContent.gaps).toBeUndefined();
    await s.close();
  });
});

describe('the entry cap', () => {
  it('names the cap when more readable files exist than the search looks at, even when it found something', async () => {
    Object.assign(SEARCH_LIMITS, { entries: 5 });
    const s = await session('**');
    const r = await s.search('needle', '/vault/Cap');
    expect(r.structuredContent.hits.length).toBeGreaterThan(0);
    expect(r.structuredContent.partial).toBe(true);
    expect(gaps(r)).toMatchObject([{ reason: 'entry_cap', limit: 5 }]);
    expect(r.content[0]!.text).toMatch(/looked at the first 5 files you may read and did not reach the rest.*Narrow it with path_prefix/s);
    await s.close();
  });
  it('and says so instead of "No matches" when it found nothing', async () => {
    Object.assign(SEARCH_LIMITS, { entries: 2 });
    const s = await session('**');
    const r = await s.search('absent-word', '/vault/Whole');
    expect(r.structuredContent.hits).toEqual([]);
    expect(gaps(r).map((g) => g.reason)).toEqual(['entry_cap']);
    expect(r.content[0]!.text).toMatch(/^No matches in the files that were searched\./);
    await s.close();
  });
  it('does not count files the session may not read: 4 readable files among 30 others fit a cap of 5', async () => {
    Object.assign(SEARCH_LIMITS, { entries: 5 });
    const s = await session('Cap/Mine/**');
    const r = await s.search('needle', '/vault/Cap');
    expect(r.structuredContent.hits.map((h: any) => h.path).sort()).toEqual(['/vault/Cap/Mine/m1.md', '/vault/Cap/Mine/m2.md', '/vault/Cap/Mine/m3.md', '/vault/Cap/Mine/m4.md']);
    expect(r.structuredContent.gaps).toBeUndefined();
    expect(r.structuredContent.hidden_by_permissions).toBe(true); // the files it may not read are still reported as such
    await s.close();
  });
  it('gives up on a folder it may not read at all, and says so', async () => {
    Object.assign(SEARCH_LIMITS, { examined: 10 });
    const s = await session('Walk/Mine/**');
    const r = await s.search('needle', '/vault/Walk');
    expect(gaps(r)).toMatchObject([{ reason: 'entry_cap', limit: 10 }]);
    expect(r.content[0]!.text).toMatch(/gave up after looking at 10 entries/);
    await s.close();
  });
});

describe('the size skip', () => {
  it('names a readable file over 2 MiB, and not one the session may not read', async () => {
    const s = await session('Big/Open/**');
    const r = await s.search('needle', '/vault/Big');
    expect(r.structuredContent.hits.map((h: any) => h.path)).toEqual(['/vault/Big/Open/small.md']);
    expect(r.structuredContent.partial).toBe(true);
    expect(gaps(r)).toEqual([expect.objectContaining({ reason: 'size_skip', files: 1, limit_bytes: 2 * 1024 * 1024, examples: ['/vault/Big/Open/big.md'] })]);
    const text = r.content[0]!.text;
    expect(text).toMatch(/1 file you may read is over 2 MiB and was not searched \(\/vault\/Big\/Open\/big\.md\); read it with `file_read`/);
    expect(text).not.toContain('Locked');
    expect(text).not.toMatch(/Narrow it with path_prefix/); // narrowing would not help
    await s.close();
  });
  it('counts them all and lists a few', async () => {
    Object.assign(SEARCH_LIMITS, { fileBytes: 5 });
    const s = await session('**');
    const r = await s.search('needle', '/vault/Many');
    const g = gaps(r)[0]!;
    expect(g).toMatchObject({ reason: 'size_skip', files: 5 });
    expect((g.examples as string[]).length).toBe(5);
    await s.close();
  });
});

describe('the reading budget', () => {
  it('names the number of files when that is what stopped it', async () => {
    Object.assign(SEARCH_LIMITS, { files: 3 });
    const s = await session('**');
    const r = await s.search('absent-word', '/vault/Budget');
    expect(r.structuredContent.scanned).toBe(3);
    expect(gaps(r)).toMatchObject([{ reason: 'budget', limit: 'files', files_read: 3 }]);
    expect(r.content[0]!.text).toMatch(/reading budget \(3 files\) after reading 3 files and did not reach the rest/);
    await s.close();
  });
  it('names the bytes when that is what stopped it', async () => {
    Object.assign(SEARCH_LIMITS, { bytes: 2500 });
    const s = await session('**');
    const r = await s.search('absent-word', '/vault/Budget');
    expect(r.structuredContent.scanned).toBe(2);
    expect(gaps(r)).toMatchObject([{ reason: 'budget', limit: 'bytes', files_read: 2, bytes_read: 1996 }]); // 998 bytes each
    expect(r.content[0]!.text).toMatch(/reading budget \(2500 bytes\) after reading 2 files/);
    await s.close();
  });
  it('is not reported when the files left fit the budget exactly', async () => {
    Object.assign(SEARCH_LIMITS, { files: 6 });
    const s = await session('**');
    const r = await s.search('absent-word', '/vault/Budget');
    expect(r.structuredContent.scanned).toBe(6);
    expect(r.structuredContent.gaps).toBeUndefined();
    await s.close();
  });
});

describe('more than one reason at once', () => {
  it('lists each: five readable files over the size limit, of which the search looks at four', async () => {
    Object.assign(SEARCH_LIMITS, { fileBytes: 100, entries: 4 });
    const s = await session('**');
    const r = await s.search('needle', '/vault/Mixed');
    expect(gaps(r).map((g) => g.reason)).toEqual(['entry_cap', 'size_skip']);
    expect(gaps(r)[1]).toMatchObject({ files: 4 });
    expect(r.content[0]!.text).toMatch(/looked at the first 4 files.*4 files you may read are over 100 bytes/s);
    await s.close();
  });
});
