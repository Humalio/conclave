/**
 * Every team member can ask for access with access_request, whatever its key grants, and a "yes" puts the access in
 * force with no manual step (docs/authorization.md, "Asking for access"). team_ask points access questions there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', appKey = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arm-'));
  const vaultDir = join(dir, 'vault');
  mkdirSync(join(vaultDir, 'Notes'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pcId = (await api('POST', '/pcs', { name: 'pc' })).body.pc.id;
  appKey = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await app.close(); });

describe('access_request for every member', () => {
  it('is listed and works for a session whose key grants no tool at all, and an approval puts the access in force', async () => {
    const agent = app.keys.createAgent('arm-worker', null, sys);
    const k = app.keys.createSessionKey({ agentId: agent.id, label: 'arm' }, sys);
    app.keys.setRules(k.credential.policy_id, [], 'test', sys);
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as { structuredContent?: any };
    const token = (await call('session_login', { session_key: k.secret })).structuredContent.session_token as string;
    const S = (name: string, args: Record<string, unknown> = {}) => call(name, { session_token: token, ...args });

    const r = await S('access_request', { actions: ['fs.read'], resource: '/vault/Notes/**', reason: 'read the notes for my task' });
    expect(r.structuredContent.error).toBeUndefined();
    const id = r.structuredContent.request_id as string;
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(200);
    const st = await S('access_status', { request_id: id });
    expect(st.structuredContent.requests[0].status).toBe('approved');
    expect(app.keys.activeGrants(k.credential.id).some((g) => g.access_request_id === id)).toBe(true);
  });

  it('team_ask sends access questions to access_request', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(join(__dirname, '../src/mcp/teamTools.ts'), 'utf8')).toMatch(/team_ask'[^\n]*access_request/);
  });
});
