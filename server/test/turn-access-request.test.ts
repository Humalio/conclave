/**
 * Asking from a turn (docs/authorization.md, "Asking from a turn"; docs/connector.md, the turn token): an agent run by the
 * connector may ask for access with its turn token, never change it. The request records the turn (PC, run, task) for the
 * decider, an agent may have 5 pending and send 20 a day, and asking alone grants nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { MAX_PER_DAY } from '../src/access/access.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const rpcRaw = async (token: string, method: string, params: unknown) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-agent-hub-session': token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return (await r.json().catch(() => ({}))) as any;
};
const call = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpcRaw(token, 'tools/call', { name, arguments: args })).result as { structuredContent?: any; content: { text: string }[] };

/** An agent of a PC, its key allowed to read Notes only, and a turn token the PC's connector got for it. */
async function turnAgent(label: string) {
  const pc = (await api('POST', '/pcs', { name: `${label}-pc` })).body.pc as { id: string; name: string };
  const appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc.id }, sys);
  app.keys.setRules(k.credential.policy_id, [
    { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' },
    { effect: 'allow', actions: ['fs.list', 'fs.read'], resource: 'path:/vault/Notes/**' },
  ], 'test', sys);
  const t = await fetch(`${base}/connector/v1/turn-tokens`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${appKey}` }, body: JSON.stringify({ session_key: k.secret, run: `run-${label}` }) });
  const token = ((await t.json()) as { token: string }).token;
  expect(token).toBeTruthy();
  return { pc, agent: a, cred: k.credential, token };
}
const ask = (token: string, extra: Record<string, unknown> = {}) => call(token, 'access_request', { actions: ['fs.update'], resource: '/vault/Notes/**', reason: 'edit the notes', ...extra });
const grantsOf = (credId: string) => (app.db.prepare('SELECT COUNT(*) n FROM temporary_grants WHERE credential_id=?').get(credId) as { n: number }).n;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tar-'));
  mkdirSync(join(dir, 'vault', 'Notes'), { recursive: true });
  writeFileSync(join(dir, 'vault', 'Notes', 'a.md'), 'a note\n');
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('asking for access from a connector turn', () => {
  it('lists access_request for a turn token and accepts a request, recording the turn for the decider', async () => {
    const w = await turnAgent('asker');
    const names = ((await rpcRaw(w.token, 'tools/list', {})).result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain('access_request');
    for (const n of ['session_login', 'setup_pc', 'setup_status']) expect(names).not.toContain(n);

    const r = await ask(w.token, { task_ref: 'task_garden' });
    expect(r.structuredContent.error).toBeUndefined();
    const id = r.structuredContent.request_id as string;
    const row = (await api('GET', '/requests?status=pending')).body.requests.find((x: any) => x.id === id);
    expect(row).toMatchObject({ asked_via: 'turn', machine_id: w.pc.id, machine_name: w.pc.name, run_ref: 'run-asker', task_ref: 'task_garden' });
    const ev = app.db.prepare("SELECT details FROM audit_events WHERE action='access.request' AND target_id=?").get(id) as { details: string };
    expect(JSON.parse(ev.details)).toMatchObject({ via: 'turn', pc: w.pc.id, run: 'run-asker', task_ref: 'task_garden' });
  });

  it('grants nothing by asking: the action stays refused until the request is approved', async () => {
    const w = await turnAgent('waiter');
    const r = await ask(w.token);
    expect(r.structuredContent.request_id).toBeTruthy();
    expect(grantsOf(w.cred.id)).toBe(0);
    expect(app.keys.rules(w.cred.policy_id).some((x) => x.actions.includes('fs.update'))).toBe(false);
    expect((await call(w.token, 'access_check', { action: 'fs.update', resource: '/vault/Notes/a.md' })).structuredContent.allowed).toBe(false);
    const write = await call(w.token, 'file_update', { path: '/vault/Notes/a.md', content: 'changed\n', base_revision: 'x' });
    expect(write.structuredContent.error).toBeTruthy();
    // A turn token cannot approve its own request: there is no MCP tool for it, and the admin routes need the console.
    const names = ((await rpcRaw(w.token, 'tools/list', {})).result.tools as { name: string }[]).map((t) => t.name);
    expect(names.filter((n) => /approve|grant/.test(n))).toEqual([]);
    expect((await fetch(`${base}/api/requests/${r.structuredContent.request_id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-hub-session': w.token }, body: '{}' })).status).toBeGreaterThanOrEqual(400);
    expect(grantsOf(w.cred.id)).toBe(0);

    // Only the decider's approval grants it, and then exactly what was asked.
    expect((await api('POST', `/requests/${r.structuredContent.request_id}/approve`, {})).status).toBe(200);
    expect(grantsOf(w.cred.id)).toBe(1);
    expect((await call(w.token, 'access_check', { action: 'fs.update', resource: '/vault/Notes/a.md' })).structuredContent.allowed).toBe(true);
    expect((await call(w.token, 'access_check', { action: 'fs.delete', resource: '/vault/Notes/a.md' })).structuredContent.allowed).toBe(false);
  });

  it('warns an admin about a missing exact read target and allows the pending grant once it is synced', async () => {
    const w = await turnAgent('read-grant');
    const path = '/vault/GrantFiles/draft.md';
    const r = await ask(w.token, { actions: ['fs.read'], resource: path, reason: 'read the draft' });
    const id = r.structuredContent.request_id;
    const listed = async () => (await api('GET', '/requests?status=pending')).body.requests.find((row: any) => row.id === id);
    expect((await listed()).resource_warning).toContain('cannot open this exact vault path');
    expect((await call(w.token, 'access_status', { request_id: id })).structuredContent.requests[0]).not.toHaveProperty('resource_warning');
    expect((await api('POST', `/requests/${id}/approve`, {})).status).toBe(400);
    expect((await listed()).status).toBe('pending');
    expect(grantsOf(w.cred.id)).toBe(0);

    const dir = join(app.vault.root, 'GrantFiles');
    mkdirSync(dir);
    writeFileSync(join(dir, 'draft.md'), 'ready\n');
    expect((await listed()).resource_warning).toBeUndefined();
    const approvals = await Promise.all([api('POST', `/requests/${id}/approve`, {}), api('POST', `/requests/${id}/approve`, {})]);
    expect(approvals.filter((r) => r.status === 200)).toHaveLength(1);
    expect(grantsOf(w.cred.id)).toBe(1);
    expect((await call(w.token, 'file_read', { path })).structuredContent.content).toBe('ready\n');
    expect((await call(w.token, 'file_stat', { path })).structuredContent).toMatchObject({ path, type: 'file' });
  });

  it('checks a narrowed read target without treating a pattern or a creation grant as a missing file', async () => {
    const w = await turnAgent('narrow-grant');
    const r = await ask(w.token, { actions: ['fs.read'], resource: '/vault/Notes/**', reason: 'read more notes' });
    const id = r.structuredContent.request_id;
    const pending = (await api('GET', '/requests?status=pending')).body.requests;
    expect(pending.find((row: any) => row.id === id).resource_warning).toBeUndefined();
    expect((await api('POST', `/requests/${id}/approve`, { narrowed_resource: '/vault/Notes/absent.md' })).status).toBe(400);
    expect(grantsOf(w.cred.id)).toBe(0);
    expect((await api('POST', `/requests/${id}/approve`, { narrowed_resource: '/vault/Notes/a.md' })).status).toBe(200);
    const create = await ask(w.token, { actions: ['fs.read', 'fs.create'], resource: '/vault/Notes/future.md', reason: 'write and read a new note' });
    expect((await api('POST', `/requests/${create.structuredContent.request_id}/approve`, {})).status).toBe(200);
  });

  it('refuses a sixth pending request and the twenty-first of a day, plainly', async () => {
    const w = await turnAgent('busy');
    for (let i = 0; i < 5; i++) expect((await ask(w.token)).structuredContent.error).toBeUndefined();
    const sixth = await ask(w.token);
    expect(sixth.structuredContent.error).toBe('rate_limited');
    expect(sixth.content[0]!.text).toContain('5 pending requests');
    // Decided ones still count for the day.
    app.db.prepare("UPDATE access_requests SET status='denied', decided_at=? WHERE agent_id=?").run(Date.now(), w.agent.id);
    for (let i = 5; i < MAX_PER_DAY; i++) {
      expect((await ask(w.token)).structuredContent.error, `request ${i + 1}`).toBeUndefined();
      app.db.prepare("UPDATE access_requests SET status='denied', decided_at=? WHERE agent_id=? AND status='pending'").run(Date.now(), w.agent.id);
    }
    const over = await ask(w.token);
    expect(over.structuredContent.error).toBe('rate_limited');
    expect(over.content[0]!.text).toContain(`You sent ${MAX_PER_DAY} access requests in the last 24 hours`);
    expect(grantsOf(w.cred.id)).toBe(0);
  });

  it('still refuses the other three tools to a turn token', async () => {
    const w = await turnAgent('kept-out');
    const r = await call(w.token, 'session_login', { session_key: 'ah_ses_aaaaaaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    expect(JSON.stringify(r)).toMatch(/turn token cannot use this tool/);
  });
});

describe('the console', () => {
  it('shows the decider where a request was asked from', () => {
    const js = readFileSync(join(process.cwd(), 'public', 'requests.js'), 'utf8').replace(/\r\n/g, '\n');
    const src = js.slice(js.indexOf('const reqFrom = '), js.indexOf('\n', js.indexOf('const reqFrom = ')));
    const reqFrom = new Function(`${src}\nreturn reqFrom;`)() as (r: unknown) => string;
    expect(reqFrom({ asked_via: 'turn', machine_name: 'desk-pc', task_ref: 'task_garden' })).toBe('Asked from a connector turn on desk-pc · for task_garden');
    expect(reqFrom({ asked_via: 'login', task_ref: null })).toBe('');
    expect(js).toContain("${reqFrom(r) ? `<p class=\"meta rq-from\">${esc(reqFrom(r))}</p>` : ''}");
  });
});
