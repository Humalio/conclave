import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';

// A team's coordinator may close feedback reports (tool:feedback_resolve) with no rule added by hand, in a new team and in one built before.
const sys = { kind: 'system' as const, id: null };
let app: App, base: string, appKey: string;
const clients: Client[] = [];

async function agent(label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = (await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } })).structuredContent!.session_token;
  return { id: a.id, call: async (name: string, args: Record<string, unknown> = {}) => { const r = await client.callTool({ name, arguments: { session_token: token, ...args } }); return { error: r.isError, data: r.structuredContent as Record<string, any> }; } };
}
async function team(name: string) {
  const [coord, worker, reviewer] = await Promise.all(['coordinator', 'worker', 'reviewer'].map(agent));
  const t = app.teams.create({ name, goal: 'Close feedback', grant_messaging: true, members: [
    { agent_id: coord!.id, role: 'coordinator' }, { agent_id: worker!.id, role: 'worker' }, { agent_id: reviewer!.id, role: 'reviewer' }] }, sys);
  app.teams.start(t.id, sys);
  return { t, coord: coord!, worker: worker!, reviewer: reviewer! };
}
const mayResolve = async (a: { call: (n: string, x?: Record<string, unknown>) => Promise<{ data: Record<string, any> }> }) =>
  (await a.call('access_check', { action: 'tool.invoke', resource: 'tool:feedback_resolve' })).data.allowed as boolean;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-coord-feedback-'));
  const vaultDir = join(dir, 'vault'); mkdirSync(vaultDir);
  app = await buildApp({ dataDir: join(dir, 'data'), dbFile: join(dir, 'data', 'test.db'), vaultDir, vaultAlias: 'vault', host: '127.0.0.1', port: 0,
    pepper: 'test', publicUrl: 'http://fixture.test', production: false, adminUsername: 'admin', adminPassword: 'fixture password',
    publicDir: join(process.cwd(), 'public'), logLevel: 'silent', allowedOrigins: [], vaultScanSeconds: 0, vaultWatch: false, maintenanceSeconds: 0 });
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });

describe('the coordinator may close feedback reports', () => {
  it('a new team: its coordinator is allowed tool:feedback_resolve, a worker and a reviewer are not', async () => {
    const f = await team('Feedback grants');
    expect(await mayResolve(f.coord)).toBe(true);
    expect(await mayResolve(f.worker)).toBe(false);
    expect(await mayResolve(f.reviewer)).toBe(false);
  });
  it('a team built before the grant gets it when the hub starts, in place', async () => {
    const f = await team('Feedback upgrade');
    app.db.prepare("DELETE FROM permission_rules WHERE team_id=? AND resource='tool:feedback_resolve'").run(f.t.id);
    expect(await mayResolve(f.coord)).toBe(false);
    expect(app.teams.refreshGrants()).toBeGreaterThanOrEqual(1);
    expect(await mayResolve(f.coord)).toBe(true);
    expect(await mayResolve(f.worker)).toBe(false);
  });
});
