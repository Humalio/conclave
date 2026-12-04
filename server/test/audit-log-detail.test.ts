/**
 * Auditing's paged lists (docs/dashboard-ux.md, Auditing workspace): the filters of each tab narrow the rows and the
 * counts alike, a search finds rows by the names the console shows, and the file rows carry what the console needs to
 * name and open them.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { readLog } from '../src/audit/list.js';
import { AuditRollup } from '../src/audit/rollup.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

let root: string, app: Awaited<ReturnType<typeof buildApp>>, cookie: string, now: number;

interface Entry { value: Record<string, unknown>; count: number; run?: string; more: boolean }
const get = async (url: string) => {
  const reply = await app.fastify.inject({ url, headers: { cookie } });
  expect(reply.statusCode, reply.body).toBe(200);
  return reply.json() as Record<string, unknown> & { rows: Entry[]; next: string | null };
};
/** The window every list request asks for, as the console sends it. */
const win = () => 'from=' + (now - 3_600_000) + '&to=' + now;
const ids = (rows: Entry[]) => rows.map((r) => r.value.id);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audit-log-detail-'));
  const config = testConfig(root);
  mkdirSync(config.vaultDir);
  app = await buildApp(config);
  const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
  now = Date.now() - 1_000;
  const db = app.db;
  db.exec('PRAGMA foreign_keys=OFF'); // the rows under test name agents and keys only by id and name
  db.prepare("INSERT INTO agents(id,label,status,created_at) VALUES ('agent-one','Release Manager','active',1),('agent-two','Scribe','active',1)").run();

  // Calls: key A × 3, then key B × 2, same tool and result, no agent. Then Scribe's error and denial.
  const call = db.prepare('INSERT INTO tool_invocations(id,agent_id,credential_id,tool,result,duration_ms,created_at) VALUES (?,?,?,?,?,1,?)');
  call.run('b2', null, 'crd_b', 'file_read', 'ok', now - 50_000);
  call.run('b1', null, 'crd_b', 'file_read', 'ok', now - 40_000);
  call.run('a3', null, 'crd_a', 'file_read', 'ok', now - 30_000);
  call.run('a2', null, 'crd_a', 'file_read', 'ok', now - 20_000);
  call.run('a1', null, 'crd_a', 'file_read', 'ok', now - 10_000);
  call.run('denied', 'agent-two', null, 'file_update', 'denied', now - 60_000);
  call.run('failed', 'agent-two', null, 'file_update', 'error', now - 70_000);

  // Files: two outside changes between agent edits, an admin's delete and a refused read.
  db.prepare("INSERT INTO files(id,path,created_at,updated_at) VALUES ('fil_1','notes/plan.md',1,1)").run();
  const rev = db.prepare(`INSERT INTO file_revisions(id,file_id,revision,parent_revision,path_at_revision,op,origin,agent_id,admin_id,size,created_at)
    VALUES (?,'fil_1',?,?,'notes/plan.md',?,?,?,?,?,?)`);
  rev.run('r-edit-old', 'sha256:a', 'sha256:z', 'update', 'platform', 'agent-one', null, 10, now - 300_000);
  rev.run('r-out-2', 'sha256:b', 'sha256:a', 'update', 'external_observed', null, null, 20, now - 250_000);
  rev.run('r-out-1', 'sha256:c', 'sha256:b', 'update', 'external_observed', null, null, 30, now - 240_000);
  rev.run('r-edit-2', 'sha256:d', 'sha256:c', 'patch', 'platform', 'agent-one', null, 40, now - 200_000);
  rev.run('r-edit-1', 'sha256:e', 'sha256:d', 'patch', 'platform', 'agent-one', null, 50, now - 190_000);
  rev.run('r-delete', 'tombstone', 'sha256:e', 'delete', 'platform', null, 'adm_x', null, now - 100_000);
  db.prepare(`INSERT INTO resource_access_events(id,agent_id,path,action,decision,created_at) VALUES ('x-deny','agent-two','/vault/private/a.md','fs.read','deny',?)`).run(now - 90_000);

  const event = db.prepare('INSERT INTO audit_events(actor_kind,actor_id,action,target_kind,target_id,details,created_at) VALUES (?,?,?,?,?,?,?)');
  event.run('admin', 'adm_x', 'key.revoke', 'credential', 'crd_a', null, now - 80_000);
  event.run('agent', 'agent-one', 'team.create', 'team', 'team_1', null, now - 75_000);
  event.run('agent', 'agent-two', 'policy.update', 'agent', 'agent-two', '{"on_behalf_of":"operator"}', now - 65_000);
  const rollup = new AuditRollup(db);
  while (rollup.upkeep()) { /* until every row is counted */ }
});

afterAll(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe('the filters', () => {
  it('narrows calls to every result that is neither ok nor denied, and counts the same', async () => {
    expect(ids((await get('/api/invocations?' + win() + '&result=failed')).rows)).toEqual(['failed']);
    expect(await get('/api/invocations/summary?' + win() + '&result=failed')).toMatchObject({ total: 1 });
  });

  it('offers the tools called in the window', async () => {
    expect((await get('/api/invocations/summary?' + win())).tools).toEqual(['file_read', 'file_update']);
    expect((await get('/api/invocations/summary?' + win() + '&q=plan')).tools).toEqual(['file_read', 'file_update']);
  });

  it.each([
    ['change=edit', ['r-edit-1', 'r-edit-2', 'r-edit-old']],
    ['change=delete', ['r-delete']],
    ['change=outside', ['r-out-1', 'r-out-2']],
    ['who=outside', ['r-out-1', 'r-out-2']],
    ['who=admin', ['r-delete']],
    ['change=create', []],
  ])('narrows file records by %s, and counts the same', async (filter, expected) => {
    expect(ids((await get('/api/vault/activity?' + win() + '&fold=0&' + filter)).rows)).toEqual(expected);
    expect(await get('/api/vault/activity/summary?' + win() + '&' + filter)).toMatchObject({ total: expected.length });
  });

  it('narrows the audit by category and to the Assistant, and counts the same', async () => {
    const actions = async (filter: string) => (await get('/api/audit?' + win() + '&' + filter)).rows.map((r) => r.value.action);
    expect(await actions('category=agents')).toEqual(['team.create']);
    expect(await get('/api/audit/summary?' + win() + '&category=agents')).toMatchObject({ total: 1 });
    expect(await actions('category=permissions|agents')).toEqual(expect.arrayContaining(['team.create', 'policy.update']));
    // A link from an older console names action families: it still matches by name.
    expect(await actions('category=agent|link|team')).toEqual(['team.create']);
    expect(await get('/api/audit/summary?' + win() + '&category=agent|link|team')).toMatchObject({ total: 1 });
    expect(await actions('actor=assistant')).toEqual(['policy.update']);
    expect(await get('/api/audit/summary?' + win() + '&actor=assistant')).toMatchObject({ total: 1 });
    expect(await actions('category=@member')).toEqual([]);
    expect((await get('/api/audit/summary?' + win() + '&category=@member')).unavailable).toBeTruthy();
  });

  it('exports only the Assistant\'s acts when the list shows only those', async () => {
    const file = await get('/api/audit/export?paged=1&fold=0&format=json&actor=assistant&' + win());
    expect((file.rows as unknown as Record<string, unknown>[]).map((r) => r.action)).toEqual(['policy.update']);
  });

  it('refuses a category that is not a list of action families', async () => {
    const reply = await app.fastify.inject({ url: '/api/audit?' + win() + "&category=key'%20OR%201", headers: { cookie } });
    expect(reply.statusCode).toBe(400);
  });
});

describe('a search', () => {
  it('finds calls, file records and audit events by an agent\'s name', async () => {
    expect(ids((await get('/api/invocations?' + win() + '&q=scribe')).rows)).toEqual(['denied', 'failed']);
    expect(ids((await get('/api/vault/activity?' + win() + '&fold=0&q=release+manager')).rows)).toEqual(['r-edit-1', 'r-edit-2', 'r-edit-old']);
    expect((await get('/api/audit?' + win() + '&q=scribe')).rows.map((r) => r.value.action)).toEqual(['policy.update']);
  });
});

describe('a member\'s search of the file records', () => {
  it('finds rows by agent and collaborator names only, never by the operator or a key', async () => {
    const db = app.db, at = now - 7_200_000; // before the window the other tests ask for
    const user = db.prepare("INSERT INTO admin_users(id,username,password_hash,display_name,created_at) VALUES (?,?,'x',?,1)");
    user.run('adm_x', 'olivia', 'Olivia Owner');
    user.run('usr_c', 'colin', 'Colin Guest');
    db.prepare("INSERT INTO credentials(id,kind,agent_id,label,key_id,verifier,policy_id,created_at) VALUES ('crd_n','session_key','agent-one','Night runner','k','v','p',1)").run();
    const rev = db.prepare(`INSERT INTO file_revisions(id,file_id,revision,path_at_revision,op,origin,agent_id,credential_id,admin_id,author_kind,user_id,created_at)
      VALUES (?,'fil_1',?,'notes/plan.md','update','platform',?,?,?,?,?,?)`);
    rev.run('m-operator', 'sha256:m1', null, null, 'adm_x', 'operator', 'adm_x', at);
    rev.run('m-guest', 'sha256:m2', null, null, null, 'collaborator', 'usr_c', at - 1);
    rev.run('m-agent', 'sha256:m3', 'agent-one', 'crd_n', null, null, null, at - 2);
    const found = async (q: string, member: boolean) =>
      (await readLog(db, 'files', { from: at - 60_000, to: at, fold: '0', q }, { member })).rows.map((r) => r.value.id);
    expect(await found('olivia', false)).toEqual(['m-operator']);
    expect(await found('night runner', false)).toEqual(['m-agent']);
    expect(await found('olivia', true)).toEqual([]);
    expect(await found('night runner', true)).toEqual([]);
    expect(await found('colin', true)).toEqual(['m-guest']);
    expect(await found('release manager', true)).toEqual(['m-agent']);
  });
});

describe('the file records', () => {
  it('carry the vault address, the names and what Diff and the size need', async () => {
    const page = await get('/api/vault/activity?' + win() + '&fold=0');
    const row = (id: string) => page.rows.find((r) => r.value.id === id)!.value;
    expect(row('r-edit-1')).toMatchObject({ path: '/vault/notes/plan.md', agent_label: 'Release Manager', file_id: 'fil_1', parent_revision: 'sha256:d', revision: 'sha256:e', size: 50 });
    expect(row('x-deny')).toMatchObject({ path: '/vault/private/a.md', agent_label: 'Scribe', decision: 'deny' });
  });
});
