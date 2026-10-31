/**
 * PUT /api/keys/:id/path-rule (admin/vaultPathRule.ts): one folder's access (None, Read, Write) on one key, with every
 * other rule kept, a new version recorded, the audit written and the agent told.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string; note?: string | null }[];
const READER = ['fs.list', 'fs.read', 'fs.search', 'fs.history'], WRITER = [...READER, 'fs.create', 'fs.update'];
const mk = (label: string, rules: Rules) => {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, rules, 'test', sys);
  return { agent, cred: k.credential };
};
const rulesOf = (policyId: string) => app.keys.rules(policyId, false).map(({ effect, actions, resource }) => ({ effect, actions, resource }));
const set = (credId: string, path: string, level: string, extra: object = {}) => api('PUT', `/keys/${credId}/path-rule`, { path, level, ...extra });
const OTHER = { effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vpr-'));
  const vaultDir = join(dir, 'vault');
  for (const p of ['02 Projects/Alpha', 'Notes/Sub']) mkdirSync(join(vaultDir, p), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('the one-path rule route', () => {
  it('sets one folder to Read and changes nothing else, with a new version, an audit row and a notice', async () => {
    const other = { effect: 'allow' as const, actions: ['fs.read'], resource: 'path:/vault/Notes/**' };
    const a = mk('vpr-read', [OTHER, other]);
    const v0 = app.keys.policyVersion(a.cred.policy_id);
    const r = await set(a.cred.id, '/vault/02 Projects', 'read');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ level: 'read', effective_level: 'read', unchanged: false, version: v0 + 1 });
    expect(rulesOf(a.cred.policy_id)).toEqual([OTHER, other, { effect: 'allow', actions: READER, resource: 'path:/vault/02 Projects/**' }]);
    expect((app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='policy.update' AND target_id=?").get(a.cred.policy_id) as { n: number }).n).toBeGreaterThanOrEqual(2);
    const row = app.db.prepare('SELECT change_note, rules FROM policy_versions WHERE policy_id=? AND version=?').get(a.cred.policy_id, v0 + 1) as { change_note: string; rules: string };
    expect(row.change_note).toContain('/vault/02 Projects');
    expect(JSON.parse(row.rules)).toHaveLength(3);
    expect((app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind='permissions_changed'").get(a.agent.id) as { n: number }).n).toBeGreaterThan(0);
  });

  it('moves a folder between Read, Write and None, keeping its other actions', async () => {
    const a = mk('vpr-levels', [OTHER, { effect: 'allow', actions: ['fs.read', 'fs.delete'], resource: 'path:/vault/Notes/**' }]);
    expect((await set(a.cred.id, '/vault/Notes', 'write')).body.effective_level).toBe('write');
    expect(rulesOf(a.cred.policy_id)).toEqual([OTHER, { effect: 'allow', actions: WRITER, resource: 'path:/vault/Notes/**' }, { effect: 'allow', actions: ['fs.delete'], resource: 'path:/vault/Notes/**' }]);
    expect((await set(a.cred.id, '/vault/Notes', 'read')).body.level).toBe('read');
    expect(rulesOf(a.cred.policy_id)[1]).toEqual({ effect: 'allow', actions: READER, resource: 'path:/vault/Notes/**' });
    const none = await set(a.cred.id, '/vault/Notes', 'none');
    expect(none.body.effective_level).toBe('none');
    expect(rulesOf(a.cred.policy_id)).toEqual([OTHER, { effect: 'allow', actions: ['fs.delete'], resource: 'path:/vault/Notes/**' }]);
    expect(rulesOf(a.cred.policy_id).some((r) => r.effect === 'deny')).toBe(false);
  });

  it('records no version when nothing changes', async () => {
    const a = mk('vpr-same', [OTHER, { effect: 'allow', actions: READER, resource: 'path:/vault/Notes/**' }]);
    const v0 = app.keys.policyVersion(a.cred.policy_id);
    const r = await set(a.cred.id, '/vault/Notes', 'read');
    expect(r.body).toMatchObject({ unchanged: true, version: v0 });
    expect(app.keys.policyVersion(a.cred.policy_id)).toBe(v0);
  });

  it('refuses a level a parent deny blocks, naming the rule', async () => {
    const a = mk('vpr-deny', [OTHER, { effect: 'deny', actions: ['fs.*'], resource: 'path:/vault/Notes/**' }]);
    const v0 = app.keys.policyVersion(a.cred.policy_id);
    const r = await set(a.cred.id, '/vault/Notes/Sub', 'read');
    expect(r.status).toBe(409);
    expect(r.body.message).toContain('deny fs.* on /vault/Notes/**');
    expect(r.body.rule_id).toMatch(/^rul/);
    expect(app.keys.policyVersion(a.cred.policy_id)).toBe(v0);
    expect((await set(a.cred.id, '/vault/Notes/Sub', 'none')).status).toBe(200);
  });

  it('says when a parent folder still grants access after None', async () => {
    const a = mk('vpr-inherit', [OTHER, { effect: 'allow', actions: READER, resource: 'path:/vault/02 Projects/**' }]);
    const r = await set(a.cred.id, '/vault/02 Projects/Alpha', 'none');
    expect(r.body).toMatchObject({ effective_level: 'read', inherited_from: { folder: '/vault/02 Projects' }, unchanged: true });
  });

  it('refuses a conflicting base version, a wildcard rule, a bad path and an app key', async () => {
    const a = mk('vpr-misc', [OTHER, { effect: 'allow', actions: ['fs.*'], resource: 'path:/vault/Notes/**' }]);
    const v0 = app.keys.policyVersion(a.cred.policy_id);
    expect((await set(a.cred.id, '/vault/02 Projects', 'read', { base_version: v0 - 1 })).status).toBe(409);
    const wild = await set(a.cred.id, '/vault/Notes', 'read');
    expect(wild.status).toBe(400);
    expect(wild.body.message).toContain('wildcard');
    expect((await set(a.cred.id, '/vault/Nowhere', 'read')).status).toBe(404);
    expect((await set(a.cred.id, '/vault/*', 'read')).status).toBe(400);
    const pc = (await api('POST', '/pcs', { name: 'vpr-pc' })).body.pc.id;
    const appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code' }, sys).credential;
    expect((await set(appKey.id, '/vault/Notes', 'read')).status).toBe(400);
  });

  it('leaves team rules alone', async () => {
    const a = mk('vpr-team', [OTHER, { effect: 'allow', actions: READER, resource: 'path:/vault/Notes/**' }]);
    app.db.prepare("INSERT INTO permission_rules(id,policy_id,position,effect,actions,resource,created_at,team_id) VALUES ('rul_vprteam',?,99,'allow','[\"fs.read\"]','path:/vault/Notes/**',?,NULL)").run(a.cred.policy_id, Date.now());
    const team = app.db.prepare('SELECT id FROM teams LIMIT 1').get() as { id: string } | undefined;
    if (team) app.db.prepare("UPDATE permission_rules SET team_id=? WHERE id='rul_vprteam'").run(team.id);
    await set(a.cred.id, '/vault/Notes', 'none');
    if (team) expect(app.keys.rules(a.cred.policy_id).some((r) => r.team_id === team.id)).toBe(true);
    expect(rulesOf(a.cred.policy_id)).toEqual([OTHER]);
  });
});

describe('vault reader keys', () => {
  it('never get Write, but can be set to Read or None', async () => {
    const pc = (await api('POST', '/pcs', { name: 'vpr-reader-pc' })).body.pc.id as string;
    app.keys.createAppKey({ machineId: pc, appName: 'claude-code' }, sys);
    const made = await api('POST', '/vault-readers', { name: 'Notes mirror', pc_id: pc, owner: null, scope: [{ effect: 'allow', resource: 'path:/vault/Notes/**' }] });
    expect(made.status).toBe(200);
    const credId = (app.db.prepare('SELECT credential_id c FROM vault_readers WHERE id=?').get(made.body.reader.id) as { c: string }).c;
    const w = await set(credId, '/vault/02 Projects', 'write');
    expect(w.status).toBe(400);
    expect(w.body.message).toContain('never Write');
    expect((await set(credId, '/vault/02 Projects', 'read')).status).toBe(200);
    expect((await set(credId, '/vault/02 Projects', 'none')).status).toBe(200);
  });
});
