/**
 * Only known actions (docs/authorization.md, "Only known actions"): an action must be in the catalogue, a namespace wildcard
 * that covers one, or `*`. access_request, an approval, the admin's key rules and access_check refuse anything else with a
 * message naming the nearest real actions; a request or grant stored before that is marked as having no effect.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { createRequestsView, renderPendingRequest } from '../public/requests.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { newId } from '../src/util/ids.js';
import { knownAction, unknownActionMessage, unknownActions } from '../src/policy/catalogue.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', appKey = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string }[];
const mk = (label: string, rules: Rules) => {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }, ...rules], 'test', sys);
  return { agent, secret: k.secret, cred: k.credential };
};
async function login(secret: string) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
  const token = (await call('session_login', { session_key: secret })).structuredContent.session_token as string;
  return (name: string, args: Record<string, unknown> = {}) => call(name, { session_token: token, ...args });
}
/** A request stored before unknown actions were refused (written straight to the table). */
const storedRequest = (credId: string, agentId: string, actions: string[]) => {
  const id = newId.request();
  app.db.prepare("INSERT INTO access_requests(id,credential_id,agent_id,actions,resource,justification,requested_duration_s,created_at,team_id) VALUES (?,?,?,?,?,?,?,?,NULL)")
    .run(id, credId, agentId, JSON.stringify(actions), 'path:/vault/Notes/**', 'test', null, Date.now());
  return id;
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ka-'));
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

describe('the catalogue check', () => {
  it('knows catalogue actions and wildcards that cover one, and nothing else', () => {
    for (const a of ['fs.update', 'fs.create', 'tool.invoke', 'room.read_history', 'fs.*', 'task.*', '*']) expect(knownAction(a), a).toBe(true);
    for (const a of ['fs.write', 'fs.updat', 'files.*', 'nothing.here', 'fs', 'fs.update.*']) expect(knownAction(a), a).toBe(false);
    expect(unknownActions(['fs.read', 'fs.write', 'fs.*'])).toEqual(['fs.write']);
  });
  it('names the nearest real actions', () => {
    expect(unknownActionMessage('fs.write')).toBe('fs.write is not an action; to change files ask for fs.update (and fs.create for new files).');
    expect(unknownActionMessage('fs.updte')).toContain('did you mean fs.update');
    expect(unknownActionMessage('room.speak')).toContain('the room actions are room.join, room.post');
    expect(unknownActionMessage('files.*')).toContain('namespaces are');
  });
});

describe('access requests and approvals', () => {
  it('refuses a request for an unknown action, naming the real one, and accepts wildcards', async () => {
    const a = mk('ka-asker', []);
    const S = await login(a.secret);
    const r = await S('access_request', { actions: ['fs.write'], resource: '/vault/Notes/**', reason: 'edit notes' });
    expect(r.structuredContent.error).toBe('invalid_argument');
    expect(r.content[0]!.text).toContain('fs.write is not an action; to change files ask for fs.update (and fs.create for new files)');
    expect((app.db.prepare('SELECT COUNT(*) n FROM access_requests WHERE credential_id=?').get(a.cred.id) as { n: number }).n).toBe(0);
    expect((await S('access_request', { actions: ['fs.*'], resource: '/vault/Notes/**', reason: 'all file work' })).structuredContent.error).toBeUndefined();
  });

  it('refuses to approve an unknown action, but grants the known ones of a stored request and marks the rest', async () => {
    const a = mk('ka-stored', []);
    const id = storedRequest(a.cred.id, a.agent.id, ['fs.write', 'fs.read']);
    const pending = (await api('GET', '/requests?status=pending')).body.requests.find((r: any) => r.id === id);
    expect(pending.unknown_actions).toEqual(['fs.write']);
    const asked = await api('POST', `/requests/${id}/approve`, {});
    expect(asked.status).toBe(400);
    expect(JSON.stringify(asked.body)).toContain('fs.write is not an action');
    const named = await api('POST', `/requests/${id}/approve`, { actions: ['fs.write'] });
    expect(named.status).toBe(400);
    const known = await api('POST', `/requests/${id}/approve`, { actions: ['fs.read'] });
    expect(known.status).toBe(200);
    const g = (await api('GET', '/grants')).body.grants.find((x: any) => x.access_request_id === id);
    expect(g.actions).toEqual(['fs.read']);
    expect(g.unknown_actions).toEqual([]);
  });

  it('marks a stored grant that holds an unknown action', async () => {
    const a = mk('ka-grant', []);
    const now = Date.now(), by = (app.db.prepare('SELECT granted_by FROM temporary_grants LIMIT 1').get() as { granted_by: string }).granted_by;
    app.db.prepare("INSERT INTO temporary_grants(id,credential_id,actions,resource,resource_kind,not_before,not_after,access_request_id,granted_by,created_at) VALUES (?,?,?,?,'path',?,?,NULL,?,?)")
      .run(newId.grant(), a.cred.id, JSON.stringify(['fs.write']), 'path:/vault/Notes/**', now, now + 3600_000, by, now);
    const g = (await api('GET', '/grants')).body.grants.find((x: any) => x.credential_id === a.cred.id);
    expect(g.unknown_actions).toEqual(['fs.write']);
  });

  it('offers only Deny in Needs you for a stored request with an unknown action', async () => {
    const a = mk('ka-needs', []);
    const id = storedRequest(a.cred.id, a.agent.id, ['fs.write']);
    const items = (await api('GET', '/needs-you')).body.items as any[];
    const it_ = items.find((x) => x.id === `request:${id}`);
    expect(it_.reason).toContain('fs.write is not an action and would have no effect');
    expect(it_.actions.map((x: any) => x.id)).toEqual(['deny']);
  });
});

describe('rules and access_check', () => {
  it('shows only grants inside their time window in login, whoami and access_list', async ({ onTestFinished }) => {
    const a = mk('ka-windows', []);
    const now = Date.now(), by = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => { clock.mockRestore(); });
    const insert = app.db.prepare("INSERT INTO temporary_grants(id,credential_id,actions,resource,resource_kind,not_before,not_after,granted_by,created_at) VALUES (?,?,?,?,'path',?,?,?,?)");
    for (const [name, start, end] of [['future', now + 1, now + 2], ['expired', now - 1, now], ['current', now, now + 1]] as const) {
      insert.run(newId.grant(), a.cred.id, '["fs.read"]', `path:/vault/${name}`, start, end, by, now);
    }
    const effective = await api('GET', `/keys/${a.cred.id}/effective`);
    expect(effective.body.rules.map((r: any) => r.resource)).toContain('path:/vault/current');
    expect(effective.body.rules.map((r: any) => r.resource)).not.toContain('path:/vault/future');
    for (const [name, allowed] of [['current', true], ['future', false], ['expired', false]] as const) {
      const sim = await api('POST', '/simulate', { credential_id: a.cred.id, action: 'fs.read', resource: `/vault/${name}` });
      expect(sim.body.decision.allowed).toBe(allowed);
    }
    const S = await login(a.secret);
    const signedIn = await S('session_login', { session_key: a.secret });
    for (const r of [signedIn, await S('session_whoami'), await S('access_list')]) {
      const shown = JSON.stringify(r.structuredContent.grants);
      expect(shown).toContain('path:/vault/current');
      expect(shown).not.toContain('path:/vault/future');
      expect(shown).not.toContain('path:/vault/expired');
    }
  });

  it('refuses key rules that name an unknown action', async () => {
    const a = mk('ka-rules', []);
    const r = await api('PUT', `/keys/${a.cred.id}/rules`, { rules: [{ effect: 'allow', actions: ['fs.write'], resource: 'path:/vault/**' }] });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('rule 1: fs.write is not an action');
    expect(() => app.keys.setRules(a.cred.policy_id, [{ effect: 'allow', actions: ['fs.write'], resource: 'path:/vault/**' }], 'test', sys)).toThrow(/not an action/);
  });

  it('answers invalid_argument for an unknown action, never allowed', async () => {
    const a = mk('ka-check', [{ effect: 'allow', actions: ['*'], resource: 'path:/vault/**' }]);
    const S = await login(a.secret);
    const bad = await S('access_check', { action: 'fs.write', resource: '/vault/Notes/a.md' });
    expect(bad.structuredContent.error).toBe('invalid_argument');
    expect(bad.content[0]!.text).toContain('fs.update');
    expect(bad.content[0]!.text).not.toContain('allowed');
    expect((await S('access_check', { action: 'fs.update', resource: '/vault/Notes/a.md' })).structuredContent.allowed).toBe(true);
  });
});

describe('the check and the save agree', () => {
  it('lets file_update succeed wherever access_check says fs.update is allowed, and refuses where it says not', async () => {
    const a = mk('ka-agree', [{ effect: 'allow', actions: ['fs.read', 'fs.create', 'fs.update'], resource: 'path:/vault/Notes/**' }]);
    const S = await login(a.secret);
    const inside = '/vault/Notes/agree.md', outside = '/vault/Other/agree.md';
    expect((await S('access_check', { action: 'fs.update', resource: inside })).structuredContent.allowed).toBe(true);
    const made = await S('file_create', { path: inside, content: 'one' });
    expect(made.isError).toBeFalsy();
    const upd = await S('file_update', { path: inside, content: 'two', base_revision: made.structuredContent.revision });
    expect(upd.isError).toBeFalsy();
    expect((await S('access_check', { action: 'fs.update', resource: outside })).structuredContent.allowed).toBe(false);
    expect((await S('file_update', { path: outside, content: 'x', base_revision: 'none' })).isError).toBe(true);
  });
});

describe('the console request card', () => {
  const tools = {esc:String,ic:() => '',ago:() => '1m',fmtD:(s:number) => `${s}s`,trunc:(s:string) => s};
  const card = (request: ReturnType<typeof req>) => renderPendingRequest(request,tools);
  const req = (actions: string[], unknown: string[]) => ({ id: 'r1', agent_label: 'agent', created_at: 0, actions, unknown_actions: unknown, resource: 'path:/vault/**', justification: '', requested_duration_s: null });

  it('marks an unknown action as having no effect and grants only the known ones', () => {
    const h = card(req(['fs.write', 'fs.read'], ['fs.write']));
    expect(h).toContain('fs.write is not an action: no effect. Approve grants only fs.read.');
    expect(h).toContain('Approve grants what was asked: fs.read on');
    expect(h).toContain('data-rqa="ok"');
  });
  it('offers no Approve when nothing in the request is a real action', () => {
    const h = card(req(['fs.write'], ['fs.write']));
    expect(h).toContain('Nothing here can be granted');
    expect(h).not.toContain('data-rqa="ok"');
    expect(h).toContain('data-rqa="no"');
  });
  it('shows a normal request as before', () => {
    const h = card(req(['fs.update'], []));
    expect(h).not.toContain('no effect');
    expect(h).toContain('data-rqa="ok"');
  });
  it('marks an unknown action in a stored temporary grant', async () => {
    const { view } = createRequestsView({ ...tools,
      api: async () => ({grants:[{ id:'g1', credential_id:'c1', resource:'path:/vault/**', actions:['fs.write'], unknown_actions:['fs.write'] }]}),
      pendingCount:() => 0, vtools:String, subTabs:() => '', raw:String, midTrunc:String,
      credential:() => null, actionNames:{}, left:() => '1m', row:({meta}:{meta:string}) => meta,
    });
    expect((await view('grants')).b).toContain('fs.write is not an action: no effect');
  });

  it('keeps the complete resource and decision in each recent request row', async () => {
    const request = { ...req(['fs.read'], []), status: 'approved', agent_label: 'Release manager',
      resource: 'path:/vault/Projects/2026/notes & results.md' };
    const { view } = createRequestsView({ ...tools, api: async () => ({ requests: [request] }),
      pendingCount: () => 0, vtools: String, subTabs: () => '', raw: String, none: String,
      esc: (s: string) => s.replaceAll('&', '&amp;'),
      overline: String, stPill: String,
      row: ({ title, meta, trail }: { title: string; meta: string; trail: string }) => `<div>${title}${meta}${trail}</div>`,
    });
    const html = (await view('req')).b;
    expect(html).toContain('class="pcard rq-recent"');
    expect(html).toContain('title="path:/vault/Projects/2026/notes &amp; results.md"');
    expect(html).toContain('Release manager');
    expect(html).toContain('approved');
  });
});
