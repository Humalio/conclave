import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';

const captured = vi.hoisted(() => ({ chunks: [] as string[] }));
vi.mock('fastify', async (original) => {
  const mod = await original<typeof import('fastify')>();
  const { Writable } = await import('node:stream');
  const wrap = ((...args: Parameters<typeof mod.default>) => {
    const options = args[0];
    if (!options?.logger || typeof options.logger !== 'object') return mod.default(...args);
    const stream = new Writable({ write(chunk, _encoding, done) { captured.chunks.push(String(chunk)); done(); } });
    return mod.default({ ...options, logger: { ...options.logger, stream } });
  }) as typeof mod.default;
  return { ...mod, default: wrap };
});

it('keeps a real request and tool-call marker out of routine diagnostics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-access-log-test-'));
  const marker = 'synthetic-invoice-brief-marker';
  const config = testConfig(root, { logLevel: 'info' });
  mkdirSync(config.vaultDir);
  const hub = await buildApp(config);
  const client = new Client({ name: 'diagnostic-privacy-test', version: '1' });
  try {
    const origin = await hub.fastify.listen({ port: 0, host: '127.0.0.1' });
    const { cookie, csrf } = await adminLogin(origin);
    const actor = { kind: 'system' as const, id: null };
    const pc = hub.keys.createMachine('test-pc', null, actor);
    const key = hub.keys.createAppKey({ machineId: pc.id, appName: 'diagnostics-test' }, actor);
    const coordinator = hub.keys.createAgent('test-coordinator', null, actor);
    const session = hub.keys.createSessionKey({ agentId: coordinator.id, label: 'Coordinator' }, actor);
    hub.keys.setRules(session.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', actor);
    const team = hub.teams.create({ name: 'Test team', goal: 'Prepare a report',
      members: [{ agent_id: coordinator.id, role: 'coordinator', credential_id: session.credential.id }] }, actor);
    hub.teams.start(team.id, actor);
    const ask = await fetch(origin + '/api/asks', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ team_id: team.id, text: `Prepare a report for ${marker}.` }) });
    expect(ask.status).toBe(200);
    const { request } = await ask.json() as { request: { id: string; text: string } };
    expect(request.text).toContain(marker);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin),
      { requestInit: { headers: { Authorization: `Bearer ${key.secret}` } } }));
    const login = await client.callTool({ name: 'session_login', arguments: { session_key: session.secret } });
    expect(login.isError).not.toBe(true);
    const call = await client.callTool({ name: 'task_create', arguments: { session_token: login.structuredContent?.session_token,
      team_id: team.id, request_id: request.id, title: 'Build the report', description: request.text,
      operator_request: { source: 'Requests', start_now: true } } });
    expect(call.isError, JSON.stringify(call.content)).not.toBe(true);

    const get = (path: string) => fetch(origin + path, { headers: { cookie } });
    const query = `?paged=1&fold=0&agent=${coordinator.id}&q=${marker}`;
    const detail = await get('/api/invocations' + query);
    expect(detail.status).toBe(200);
    expect(await detail.text()).toContain(marker);
    const exportPath = '/api/invocations/export' + query;
    const defaultExport = await get(exportPath);
    expect(defaultExport.status).toBe(200);
    const metadata = await defaultExport.text();
    expect(metadata).toContain('task_create');
    expect(metadata).not.toContain(marker);
    const full = await get(exportPath + '&include=content');
    expect(full.status).toBe(200);
    expect(await full.text()).toContain(marker);
    const signedOut = await fetch(origin + exportPath + '&include=content');
    expect(signedOut.status).toBe(401);
    expect(await signedOut.text()).not.toContain(marker);
    const audit = await get('/api/audit/export');
    expect(audit.status).toBe(200);
    const auditBody = await audit.text();
    expect(auditBody).not.toContain(marker);
    const { events } = JSON.parse(auditBody) as { events: { action: string; details: string | null }[] };
    expect(events.some(({ action }) => action === 'request.create')).toBe(true);
    expect(events.filter(({ action }) => action === 'audit.export').map(({ details }) => JSON.parse(details!)))
      .toEqual([expect.objectContaining({ log: 'calls', content_included: false }), expect.objectContaining({ log: 'calls', content_included: true })]);

    const output = captured.chunks.join('');
    expect(output).not.toContain(marker);
    const rows = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const access = rows.find((row) => row.req?.url === '/api/invocations');
    expect(access).toMatchObject({ req: { method: 'GET', url: '/api/invocations' } });
    expect(rows.some((row) => row.reqId === access.reqId && row.res?.statusCode === 200)).toBe(true);
  } finally {
    await client.close();
    await hub.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
