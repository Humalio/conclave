/**
 * The effective vault access of an agent (admin/vaultAccess.ts): GET /api/agents/:id/access answers None, Read or Write
 * per folder with the source of each right, from the same engine every tool call uses.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { newId } from '../src/util/ids.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', pcId = '', adminId = '';
let appCred: { policy_id: string; id: string };

const api = async (method: string, path: string) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { cookie, 'x-csrf-token': csrf } });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string }[];
const WRITER = ['fs.list', 'fs.read', 'fs.search', 'fs.history', 'fs.create', 'fs.update'], READER = ['fs.list', 'fs.read', 'fs.search', 'fs.history'];
/** An agent with one session key running on the test PC. */
const mk = (label: string, rules: Rules) => {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, rules, 'test', sys);
  app.db.prepare('UPDATE credentials SET bound_machine_id=? WHERE id=?').run(pcId, k.credential.id);
  return { agent, cred: k.credential };
};
const grant = (credId: string, actions: string[], resource: string, ms: number) => {
  const now = Date.now();
  app.db.prepare("INSERT INTO temporary_grants(id,credential_id,actions,resource,resource_kind,not_before,not_after,access_request_id,granted_by,created_at) VALUES (?,?,?,?,'path',?,?,NULL,?,?)")
    .run(newId.grant(), credId, JSON.stringify(actions), resource, now - 1000, now + ms, adminId, now);
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vea-'));
  const vaultDir = join(dir, 'vault');
  for (const p of ['02 Projects/Alpha', '02 Projects/Beta', 'Notes']) mkdirSync(join(vaultDir, p), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  pcId = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id;
  appCred = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 100 }, sys).credential;
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;
});
afterAll(async () => { await app.close(); });

describe('GET /api/agents/:id/access', () => {
  it('says Write from the key\'s own rule, Read from a parent folder, and None with no rule', async () => {
    const a = mk('vea-rules', [{ effect: 'allow', actions: WRITER, resource: 'path:/vault/Notes/**' }, { effect: 'allow', actions: READER, resource: 'path:/vault/02 Projects/**' }]);
    const own = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/Notes')}`)).body;
    expect(own.level).toBe('write');
    expect(own.source).toMatchObject({ kind: 'own_rule', folder: '/vault/Notes' });
    const sub = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/02 Projects/Alpha')}`)).body;
    expect(sub.level).toBe('read');
    expect(sub.source).toMatchObject({ kind: 'parent_folder', folder: '/vault/02 Projects' });
    expect(sub.blocked.kind).toBe('no_rule');
    const root = (await api('GET', `/agents/${a.agent.id}/access?path=/vault`)).body;
    expect(root.level).toBe('none');
    expect(root.source.kind).toBe('no_rule');
    expect(root.single_key_id).toBe(a.cred.id);
  });

  it('lists the children of a folder with their own answers', async () => {
    const a = mk('vea-children', [{ effect: 'allow', actions: READER, resource: 'path:/vault/02 Projects/**' }, { effect: 'allow', actions: WRITER, resource: 'path:/vault/02 Projects/Beta/**' }]);
    const r = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/02 Projects')}&children=1`)).body;
    const by = Object.fromEntries(r.children.map((c: any) => [c.name, c.level]));
    expect(by).toEqual({ Alpha: 'read', Beta: 'write' });
    expect(r.children_truncated).toBe(false);
  });

  it('says Read from a temporary grant on a parent folder, with its expiry', async () => {
    const a = mk('vea-temp', []);
    const before = Date.now();
    grant(a.cred.id, READER, 'path:/vault/02 Projects/**', 3600_000);
    const r = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/02 Projects/Alpha')}`)).body;
    expect(r.level).toBe('read');
    expect(r.source).toMatchObject({ kind: 'temporary_grant', folder: '/vault/02 Projects' });
    expect(r.source.expires_at).toBeGreaterThan(before + 3000_000);
  });

  it('says Read, capped by the app key, when the cap removes write', async () => {
    const a = mk('vea-cap', [{ effect: 'allow', actions: WRITER, resource: 'path:/vault/Notes/**' }]);
    app.keys.setRules(appCred.policy_id, [{ effect: 'allow', actions: ['tool.invoke', ...READER], resource: 'path:/vault/**' }, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'cap', sys);
    try {
      const r = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/Notes')}`)).body;
      expect(r.level).toBe('read');
      expect(r.blocked).toMatchObject({ kind: 'app_key_cap' });
    } finally { app.keys.setRules(appCred.policy_id, [], 'cap off', sys); }
  });

  it('lets a deny win over an allow, and names it', async () => {
    const a = mk('vea-deny', [{ effect: 'allow', actions: WRITER, resource: 'path:/vault/**' }, { effect: 'deny', actions: ['fs.*'], resource: 'path:/vault/Notes/**' }]);
    const r = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/Notes')}`)).body;
    expect(r.level).toBe('none');
    expect(r.source).toMatchObject({ kind: 'deny_rule', folder: '/vault/Notes' });
    expect((await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/02 Projects')}`)).body.level).toBe('write');
  });

  it('reports every session key, and only a single active key is switchable', async () => {
    const a = mk('vea-two', [{ effect: 'allow', actions: READER, resource: 'path:/vault/**' }]);
    const k2 = app.keys.createSessionKey({ agentId: a.agent.id, label: 'second' }, sys);
    app.keys.setRules(k2.credential.policy_id, [{ effect: 'allow', actions: WRITER, resource: 'path:/vault/Notes/**' }], 'test', sys);
    const r = (await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/Notes')}`)).body;
    expect(r.session_keys).toHaveLength(2);
    expect(r.active_keys).toBe(2);
    expect(r.single_key_id).toBeNull();
    expect(r.level).toBe('write');
    expect(r.keys.map((k: any) => k.level).sort()).toEqual(['read', 'write']);
  });

  it('answers 404 for an unknown agent or folder', async () => {
    const a = mk('vea-404', []);
    expect((await api('GET', '/agents/agent-nope/access')).status).toBe(404);
    expect((await api('GET', `/agents/${a.agent.id}/access?path=${encodeURIComponent('/vault/Nowhere')}`)).status).toBe(404);
  });
});
