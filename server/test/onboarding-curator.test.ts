/**
 * A curator set up from a PC (docs/roles.md#a-curator): a team request may name a role with team_role "curator". One approval
 * makes it a member with the curator role and playbook, and work_next offers it a knowledge job for a note it may read. A curator
 * role without a folder is refused by the PC's check and by the hub with the same words, and the schema says what a curator does.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error: a plain ES module without types
import { validateRequest, SCHEMA } from '../../deploy/client/connector/request.mjs';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', ip = 1, seq = 0;
type Call = (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: any }>;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ob = async (method: string, path: string, o: { key?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-for': `10.8.3.${ip}` };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  const r = await fetch(`${base}/onboard${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const enrol = async (name: string) => {
  const add = await api('POST', '/pcs/add', { name });
  const n = `n${Math.random().toString(36).slice(2)}`.padEnd(22, 'x');
  ip++;
  const e = await ob('POST', '/enrol', { body: { code: add.body.code, nonce: n } });
  expect(e.status, JSON.stringify(e.body)).toBe(200);
  expect((await ob('POST', '/enrol/confirm', { body: { nonce: n } })).status).toBe(200);
  return e.body.app_key as string;
};
async function loginWith(appKey: string, secret: string): Promise<Call> {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as any).structuredContent.session_token as string;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
}
const request = (curator: Record<string, unknown>) => ({
  kind: 'new_team', project: { name: `Orchard ${++seq}`, existing: false, kind: 'implementation' }, team: { name: `Orchard notes ${seq}`, goal: 'Keep the orchard notes indexed.' },
  roles: [
    { name: 'coordinator', team_role: 'coordinator', count: 1, job: 'Plans and assigns.' },
    { name: 'curator', team_role: 'curator', count: 1, job: 'Indexes the orchard notes.', ...curator },
  ],
  source: { from: 'operator' }, prompt: 'a team with a curator for the orchard notes',
});

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahobcurator-'));
  mkdirSync(join(dir, 'vault', 'Orchard'), { recursive: true });
  app = await buildApp(testConfig(dir, { publicUrl: 'https://hub.test', graph: { debounceMs: 0 } }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app?.close(); });

describe('a curator in a setup request', () => {
  it('the schema names curator with one line on what it does', () => {
    expect(SCHEMA.roles).toContain('"curator"');
    expect(SCHEMA.roles).toMatch(/curator indexes the vault notes it may read into the knowledge graph/);
  });

  it('without a folder is refused by the PC and by the hub: a curator needs read access to the notes it indexes', async () => {
    const bad = request({});
    const pc = validateRequest(bad);
    expect(pc).toContainEqual({ field: 'roles[1].folders', rule: expect.stringContaining('a curator needs read access to the notes it indexes') });
    const key = await enrol('curator-bad-pc');
    const f = await ob('POST', '/requests', { key, body: bad });
    expect(f.status).toBe(400);
    expect(JSON.stringify(f.body)).toContain('roles[1].folders');
    expect(JSON.stringify(f.body)).toContain('a curator needs read access to the notes it indexes');
    expect(validateRequest(request({ folders: [{ path: '/vault/Orchard', access: 'read' }] }))).toEqual([]);
  });

  it('one approval makes a curator member with the curator playbook, and work_next offers it a knowledge job', async () => {
    const key = await enrol('curator-pc');
    const f = await ob('POST', '/requests', { key, body: request({ folders: [{ path: '/vault/Orchard', access: 'read' }] }) });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
    const p = await ob('POST', '/pickup', { key, body: { request_id: f.body.request_id } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const cur = p.body.agents.find((a: { role: string }) => a.role === 'curator');
    expect(cur.team_role).toBe('curator');
    expect(cur.instructions).toContain('You are the knowledge curator');
    const c = await ob('POST', '/pickup/confirm', { key, body: { pickup_id: p.body.pickup_id, written: p.body.agents.map((a: { session_var: string }) => a.session_var), transport: 'https' } });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(app.teams.team(c.body.team_id)!.status).toBe('running');
    expect(app.teams.members(c.body.team_id).find((m) => m.agent_id === cur.agent_id)?.role).toBe('curator');

    // A note in its folder: the curator is offered the job to index it.
    const w = app.keys.createAgent('orchard-writer', null, sys);
    const wk = app.keys.createSessionKey({ agentId: w.id, label: 'orchard-writer' }, sys);
    app.keys.setRules(wk.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }, { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.create'], resource: 'path:/vault/**' }], 'test', sys);
    const W = await loginWith(key, wk.secret);
    const made = await W('file_create', { path: '/vault/Orchard/Pears.md', content: '# Pears\n\nThe pear trees flower in April.\n' });
    expect(made.isError, JSON.stringify(made)).toBeFalsy();
    const K = await loginWith(key, cur.secret);
    let item: any = null;
    for (let i = 0; i < 20 && !item; i++) {
      const r = (await K('work_next', { wait_seconds: 0 })).structuredContent;
      if (r.status === 'item' && r.item.kind === 'knowledge_job') item = r.item;
      else if (r.status === 'item') await K('work_ack', { item_id: r.item.item_id });
      else break;
    }
    expect(item?.input.path).toBe('/vault/Orchard/Pears.md');
  });
});
