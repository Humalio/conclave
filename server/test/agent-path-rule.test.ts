/**
 * PUT /api/agents/:id/path-rule (admin/vaultPathRule.ts): one folder's access set on every active session key of an agent
 * in one transaction, with the checks of the per-key route.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';

const call = async (method: string, path: string, body?: unknown, auth = true) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { cookie, 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const READER = ['fs.list', 'fs.read', 'fs.search', 'fs.history'];
const OTHER = { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' };
const rulesOf = (policyId: string) => app.keys.rules(policyId, false).map(({ effect, actions, resource }) => ({ effect, actions, resource }));
const agentWithKeys = (label: string, n: number) => {
  const agent = app.keys.createAgent(label, null, sys);
  const creds = Array.from({ length: n }, (_, i) => {
    const k = app.keys.createSessionKey({ agentId: agent.id, label: `${label}-${i}` }, sys);
    app.keys.setRules(k.credential.policy_id, [OTHER], 'test', sys);
    return k.credential;
  });
  return { agent, creds };
};
const set = (agentId: string, path: string, level: string, auth = true) => call('PUT', `/agents/${agentId}/path-rule`, { path, level }, auth);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apr-'));
  const vaultDir = join(dir, 'vault');
  for (const p of ['02 Projects/Alpha', 'Notes/Sub']) mkdirSync(join(vaultDir, p), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('the agent path-rule route', () => {
  it('sets the rule on every active key, with one policy audit row per key', async () => {
    const a = agentWithKeys('apr-two', 2);
    const r = await set(a.agent.id, '/vault/02 Projects', 'read');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ level: 'read', changed_keys: 2, unchanged: false });
    expect(r.body.keys).toHaveLength(2);
    for (const c of a.creds) {
      expect(rulesOf(c.policy_id)).toEqual([OTHER, { effect: 'allow', actions: READER, resource: 'path:/vault/02 Projects/**' }]);
      expect((app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='policy.update' AND target_id=?").get(c.policy_id) as { n: number }).n).toBeGreaterThanOrEqual(2);
    }
    // The same call again changes nothing; a key made later does not inherit the rule.
    expect((await set(a.agent.id, '/vault/02 Projects', 'read')).body).toMatchObject({ changed_keys: 0, unchanged: true });
    const later = app.keys.createSessionKey({ agentId: a.agent.id, label: 'later' }, sys).credential;
    expect(rulesOf(later.policy_id).some((x) => x.resource.includes('02 Projects'))).toBe(false);
  });

  it('brings keys that disagree to the chosen level', async () => {
    const a = agentWithKeys('apr-mixed', 2);
    expect((await call('PUT', `/keys/${a.creds[0]!.id}/path-rule`, { path: '/vault/Notes', level: 'write' })).status).toBe(200);
    const r = await set(a.agent.id, '/vault/Notes', 'none');
    expect(r.status).toBe(200);
    expect(r.body.keys.map((k: any) => k.effective_level)).toEqual(['none', 'none']);
    expect(r.body.changed_keys).toBe(1);
  });

  it('leaves a revoked or suspended key alone', async () => {
    const a = agentWithKeys('apr-dead', 3);
    app.keys.setStatus(a.creds[1]!.id, 'suspended', 'test', sys);
    app.keys.setStatus(a.creds[2]!.id, 'revoked', 'test', sys);
    const v1 = app.keys.policyVersion(a.creds[1]!.policy_id), v2 = app.keys.policyVersion(a.creds[2]!.policy_id);
    const r = await set(a.agent.id, '/vault/Notes', 'read');
    expect(r.status).toBe(200);
    expect(r.body.keys).toHaveLength(1);
    expect(rulesOf(a.creds[0]!.policy_id)).toHaveLength(2);
    expect(app.keys.policyVersion(a.creds[1]!.policy_id)).toBe(v1);
    expect(app.keys.policyVersion(a.creds[2]!.policy_id)).toBe(v2);
  });

  it('refuses all keys when one key refuses (a deny rule), and changes nothing', async () => {
    const a = agentWithKeys('apr-atomic', 2);
    app.keys.setRules(a.creds[1]!.policy_id, [OTHER, { effect: 'deny', actions: ['fs.*'], resource: 'path:/vault/Notes/**' }], 'test', sys);
    const v0 = app.keys.policyVersion(a.creds[0]!.policy_id);
    const r = await set(a.agent.id, '/vault/Notes/Sub', 'read');
    expect(r.status).toBe(409);
    expect(app.keys.policyVersion(a.creds[0]!.policy_id)).toBe(v0);
  });

  it('refuses Write when one key is a vault reader, and changes nothing', async () => {
    const pc = (await call('POST', '/pcs', { name: 'apr-reader-pc' })).body.pc.id as string;
    app.keys.createAppKey({ machineId: pc, appName: 'claude-code' }, sys);
    const made = await call('POST', '/vault-readers', { name: 'Notes mirror apr', pc_id: pc, owner: null, scope: [{ effect: 'allow', resource: 'path:/vault/Notes/**' }] });
    expect(made.status).toBe(200);
    const row = app.db.prepare('SELECT c.agent_id a, c.policy_id p FROM vault_readers v JOIN credentials c ON c.id=v.credential_id WHERE v.id=?').get(made.body.reader.id) as { a: string; p: string };
    const v0 = app.keys.policyVersion(row.p);
    const w = await set(row.a, '/vault/02 Projects', 'write');
    expect(w.status).toBe(400);
    expect(w.body.message).toContain('never Write');
    expect(app.keys.policyVersion(row.p)).toBe(v0);
    expect((await set(row.a, '/vault/02 Projects', 'read')).status).toBe(200);
  });

  it('refuses a caller who is not the operator, an unknown agent and an agent without an active key', async () => {
    const a = agentWithKeys('apr-auth', 1);
    expect([401, 403]).toContain((await set(a.agent.id, '/vault/Notes', 'read', false)).status);
    expect((await set('agent-nope', '/vault/Notes', 'read')).status).toBe(404);
    const none = agentWithKeys('apr-none', 1);
    app.keys.setStatus(none.creds[0]!.id, 'revoked', 'test', sys);
    expect((await set(none.agent.id, '/vault/Notes', 'read')).status).toBe(409);
  });
});
