/**
 * Files, All (docs/dashboard-ux.md, Auditing workspace): one row per change. An agent's change is its revision, so the
 * record that it was allowed to write is not listed beside it. The list, the folded counts, the summary and the export
 * follow the same rule, over records made by real tool calls.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { AuditRollup } from '../src/audit/rollup.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let root: string, app: App, client: Client, cookie: string, agentId: string, window: string;

type Row = Record<string, unknown>;
interface Page { rows: { value: Row; count: number }[] }
interface Summary { total: number; problems: number; denied: number; bars: { total: number; problems: number }[]; top: { value: string; count: number; filter: string }[][] }
const raw = async (url: string) => {
  const reply = await app.fastify.inject({ url, headers: { cookie } });
  expect(reply.statusCode, reply.body).toBe(200);
  return reply;
};
const list = async (query: string) => ((await raw('/api/vault/activity?' + window + '&' + query)).json() as Page).rows;
const summary = async (query: string) => (await raw('/api/vault/activity/summary?' + window + '&' + query)).json() as Summary;
const exported = async (query: string, format: 'json' | 'csv') => raw('/api/vault/activity/export?' + window + '&format=' + format + '&' + query);
/** A change by its operation, any other record by what was asked and the answer. */
const name = (row: Row) => (typeof row.op === 'string' ? row.op : row.action + ' ' + row.decision);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audit-files-one-row-'));
  const config = testConfig(root);
  mkdirSync(config.vaultDir);
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + (app.fastify.server.address() as { port: number }).port;
  const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ');
  const started = Date.now() - 60_000;

  const pc = app.keys.createMachine('writer-pc', null, sys);
  const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys).secret;
  client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + appKey } } }));
  agentId = app.keys.createAgent('Writer', null, sys).id;
  const key = app.keys.createSessionKey({ agentId, label: 'Writer' }, sys);
  app.keys.setRules(key.credential.policy_id, [
    { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' },
    { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.history', 'fs.create', 'fs.update', 'fs.rename', 'fs.delete', 'fs.restore'], resource: 'path:/vault/Notes/**' },
  ], 'test', sys);
  const login2 = await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } });
  const token = (login2.structuredContent as { session_token: string }).session_token;
  const call = async (tool: string, args: Row) => {
    const result = await client.callTool({ name: tool, arguments: { session_token: token, ...args } });
    return { refused: result.isError === true, data: result.structuredContent as Row };
  };
  const done = async (tool: string, args: Row) => {
    const result = await call(tool, args);
    expect(result.refused, tool + ' ' + JSON.stringify(result.data)).toBe(false);
    return result.data;
  };

  const first = (await done('file_create', { path: '/vault/Notes/a.md', content: 'one\n' })).revision as string;
  const second = (await done('file_update', { path: '/vault/Notes/a.md', content: 'two\n', base_revision: first })).revision as string;
  const third = (await done('file_patch', { path: '/vault/Notes/a.md', base_revision: second, edits: [{ old: 'two', new: 'three' }] })).revision as string;
  await done('file_read', { path: '/vault/Notes/a.md' });
  const moved = (await done('file_rename', { from: '/vault/Notes/a.md', to: '/vault/Notes/b.md', base_revision: third })).revision as string;
  await done('file_delete', { path: '/vault/Notes/b.md', base_revision: moved });
  await done('file_restore', { path: '/vault/Notes/b.md', revision: third, base_revision: 'absent' });
  // Allowed, but nothing changed: no row in Files (the failed call is in Calls).
  expect((await call('file_create', { path: '/vault/Notes/b.md', content: 'again\n' })).refused).toBe(true);
  // Refused: its row stays.
  expect((await call('file_create', { path: '/vault/Private/c.md', content: 'no\n' })).refused).toBe(true);

  window = 'from=' + started + '&to=' + Date.now();
  const rollup = new AuditRollup(app.db);
  while (rollup.upkeep()) { /* until every row is counted */ }
});

afterAll(async () => {
  await client?.close();
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

const EXPECTED = ['create', 'delete', 'fs.create deny', 'fs.read allow', 'patch', 'rename', 'restore', 'update'];

describe('Files, All', () => {
  it('had a permission record for every allowed write, so the rule is what leaves them out', () => {
    const allowed = app.db.prepare("SELECT action FROM resource_access_events WHERE decision='allow' AND action<>'fs.read' ORDER BY action").all() as { action: string }[];
    expect(allowed.map((r) => r.action)).toEqual(['fs.create', 'fs.create', 'fs.delete', 'fs.rename', 'fs.rename', 'fs.restore', 'fs.update', 'fs.update']);
  });

  it('lists each change once, with the reads and the refusals', async () => {
    expect((await list('fold=0')).map((r) => name(r.value)).sort()).toEqual(EXPECTED);
  });

  it.each(['problems=0', 'agent=AGENT'])('keeps the list, the counts and the export together (%s)', async (filter) => {
    const query = filter.replace('AGENT', agentId);
    const rows = await list(query + '&fold=0');
    const ids = rows.map((r) => r.value.id);
    expect(rows.map((r) => name(r.value)).sort()).toEqual(EXPECTED);
    expect((await list(query)).reduce((n, r) => n + r.count, 0)).toBe(rows.length);

    const counts = await summary(query);
    expect(counts).toMatchObject({ total: rows.length, denied: 1, problems: 2 }); // the delete and the refusal
    expect(counts.bars.reduce((n, bar) => n + bar.total, 0)).toBe(rows.length);
    const actions = Object.fromEntries(counts.top[0]!.map((entry) => [entry.value, entry.count]));
    for (const [action, count] of Object.entries(actions)) expect(rows.filter((r) => (r.value.op ?? r.value.action) === action)).toHaveLength(count);

    const json = (await exported(query, 'json')).json() as { rows: Row[] };
    expect(json.rows.map((r) => r.id)).toEqual(ids);
    // The last line is the export's trailer (capped, next part), not a record.
    const csv = (await exported(query, 'csv')).body.trim().split('\n').slice(1).filter((line) => !line.startsWith('# capped'));
    expect(csv.map((line) => line.split('","')[0]!.slice(1))).toEqual(ids);
  });

  it('counts the problems the Problems list shows', async () => {
    const rows = await list('problems=1&fold=0');
    expect(rows.map((r) => name(r.value)).sort()).toEqual(['delete', 'fs.create deny']);
    expect(await summary('problems=1')).toMatchObject({ problems: rows.length });
    expect(((await exported('problems=1', 'json')).json() as { rows: Row[] }).rows.map((r) => r.id)).toEqual(rows.map((r) => r.value.id));
  });

  it('keeps a refused write when the list is narrowed to that action, and nothing of the allowed ones', async () => {
    const rows = await list('fold=0&action=fs.create');
    expect(rows.map((r) => name(r.value))).toEqual(['fs.create deny']);
    expect(await summary('action=fs.create')).toMatchObject({ total: 1, denied: 1 });
  });
});
