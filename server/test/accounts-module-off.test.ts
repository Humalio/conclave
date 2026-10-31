/**
 * A hub with the account module switched off (docs/modules.md#account-provider): the console keeps it on while the hub has
 * another account, a database that holds it off still starts, and work another person's agent handed over gets no rights.
 * The account module here is a test one on core's operator-only accounts.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { OperatorAccounts } from '../src/admin/operatorAccounts.js';
import { Audit } from '../src/audit/audit.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { ModuleRegistry, defineModule, type ModuleManifest } from '../src/modules/registry.js';
import { ModuleSwitch } from '../src/modules/switch.js';
import { OwnerScope } from '../src/policy/ownerScope.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const USERS = 'users' as ModuleManifest['id'];
const ACCOUNTS = defineModule({
  id: USERS, name: 'Users', summary: 'A test account module.', version: '1', moduleApi: 1, dependsOn: [], settings: {},
  tables: [], tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], jobs: [], migrations: [],
  accounts: ({ db, audit }) => new OperatorAccounts(db, audit),
});

function hubDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ahacc-hub-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  return dir;
}
async function start(dir: string, o: { on?: boolean; over?: Partial<Config> } = {}) {
  const all = [...BUILTIN_MODULES, ACCOUNTS];
  const modules = new ModuleRegistry(all, o.on === false ? all.map((m) => m.id).filter((id) => id !== USERS) : undefined);
  const app = await buildApp(testConfig(dir, { modulesDir: undefined, ...o.over }), { modules });
  await app.store.ready;
  return { app, modules };
}
const account = (app: App, id: string, role: 'admin' | 'member', external = 0) =>
  app.db.prepare("INSERT INTO admin_users(id,username,password_hash,created_at,role,external) VALUES (?,?,'x',0,?,?)").run(id, id, role, external);
const operatorId = (app: App) => (app.db.prepare('SELECT id FROM admin_users ORDER BY created_at DESC LIMIT 1').get() as { id: string }).id;

describe('the account module switched off', () => {
  it('stays on while the hub has an account besides the operator’s', async () => {
    const { app, modules } = await start(hubDir());
    try {
      const sw = new ModuleSwitch({ db: app.db, audit: new Audit(app.db), modules, notify: () => {} });
      expect(sw.preview(USERS, false)).toMatchObject({ allowed: true, refusal: null });
      for (const [id, role, external] of [['usr_member', 'member', 0], ['adm_second', 'admin', 0], ['adm_external', 'admin', 1]] as const) {
        account(app, id, role, external);
        expect(sw.preview(USERS, false), id).toMatchObject({ allowed: false, refusal: expect.stringContaining("Users can't go off while the hub has accounts besides the operator's") });
        expect(() => sw.set(USERS, false, { kind: 'system', id: null }), id).toThrow('could no longer sign in');
        expect(modules.isOn(USERS)).toBe(true);
        app.db.prepare('DELETE FROM admin_users WHERE id=?').run(id);
      }
      sw.set(USERS, false, { kind: 'system', id: null });
      expect(modules.isOn(USERS)).toBe(false);
    } finally { await app.close(); }
  });

  // A database may hold it switched off with other accounts: the switch did not refuse before, and the start must not.
  it('lets the hub start with it off and other accounts, which only the operator can then sign in beside', async () => {
    const dir = hubDir();
    const first = await start(dir);
    for (const [id, role] of [['usr_member', 'member'], ['adm_second', 'admin']] as const) {
      first.app.db.prepare('INSERT INTO admin_users(id,username,password_hash,created_at,role) SELECT ?,?,password_hash,1,? FROM admin_users WHERE username=?')
        .run(id, id, role, ADMIN_USERNAME);
    }
    await first.app.close();
    const { app } = await start(dir, { on: false });
    try {
      const login = async (username: string) => (await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username, password: ADMIN_PASSWORD } })).statusCode;
      expect(await login(ADMIN_USERNAME)).toBe(200);
      expect(await login('usr_member')).toBe(401);
      expect(await login('adm_second')).toBe(401);
      expect(app.db.prepare("SELECT 1 FROM audit_events WHERE action='module.start_without'").all()).toEqual([]);
    } finally { await app.close(); }
  });

  it('gives work another person handed over no rights', async () => {
    const { app } = await start(hubDir(), { on: false });
    try {
      const operator = operatorId(app);
      account(app, 'usr_member', 'member');
      const agent = (id: string, owner: string | null) => app.db.prepare('INSERT INTO agents(id,label,created_at,owner_user_id) VALUES (?,?,1,?)').run(id, id, owner);
      agent('unowned', null); agent('mine', operator); agent('peer', operator); agent('theirs', 'usr_member');
      app.db.prepare("INSERT INTO teams(id,name,goal,created_at,updated_at) VALUES ('team','Team','Goal',1,1)").run();
      const task = (id: string, status: string, assignee: string, reviewer: string | null, origin: string) =>
        app.db.prepare("INSERT INTO tasks(id,team_id,title,status,assignee_agent_id,reviewer_agent_id,origin_owner_id,created_at,updated_at) VALUES (?,'team',?,?,?,?,?,1,1)").run(id, id, status, assignee, reviewer, origin);
      task('from_member', 'assigned', 'unowned', null, 'usr_member');
      task('their_submission', 'in_review', 'theirs', 'mine', operator);
      task('from_operator', 'in_progress', 'peer', null, operator);
      task('ended', 'done', 'peer', null, 'usr_member');

      const scope = new OwnerScope(app.db, 'vault', () => false);
      const limit = { owner: 'usr_member', label: 'Unavailable account', basis: 'task', rules: [] };
      expect(scope.layers('unowned')).toEqual([{ ...limit, task: 'from_member', via: 'origin' }]);
      expect(scope.layers('mine')).toEqual([{ ...limit, task: 'their_submission', via: 'assignee' }]);
      expect(scope.layers('peer')).toBeNull();
    } finally { await app.close(); }
  });
});
