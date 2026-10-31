/**
 * Deleting a project that holds nothing (docs/blueprint.md §3, "Deleting a project"; docs/acceptance.md): GET
 * /api/projects/:id/holds says what still holds a project, DELETE /api/projects/:id writes a database backup, deletes an
 * empty project with its keywords and audits it; a project that holds anything is refused with the reason, and a member is
 * refused. A backup that cannot be written deletes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', dir = '';
type S = { cookie: string; csrf: string };
let admin: S, ana: S;
const PW = 'project delete password 1234';
const call = async (who: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
const mkProject = async (key: string, name: string, extra: Record<string, unknown> = {}) => {
  const r = await call(admin, 'POST', '/projects', { key, name, ...extra });
  expect(r.status).toBe(200);
  return r.body.project.id as string;
};
const exists = (id: string) => !!app.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id);
const backups = () => (existsSync(app.config.backupDir!) ? readdirSync(app.config.backupDir!).filter((f) => f.startsWith('project-delete-')) : []);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahpdel-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = { ...testConfig(dir), backupDir: join(dir, 'backups') };
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  if (HAS_ACCOUNT_PROVIDER) {
    const c = await call(admin, 'POST', '/users', { username: 'ana' });
    const first = await adminLogin(base, 'ana', c.body.password);
    expect((await call(first, 'POST', '/me/password', { current: c.body.password, new: PW })).status).toBe(200);
    ana = await adminLogin(base, 'ana', PW);
    (globalThis as any).anaId = c.body.user.id;
  }
});
afterAll(async () => { await app?.close(); });

describe('deleting a project', () => {
  it('deletes an empty project and its keywords after a database backup, and audits it', async () => {
    const id = await mkProject('DSR', "Dana's research", { keywords: ['applications'] });
    expect(app.db.prepare('SELECT COUNT(*) n FROM project_keywords WHERE project_id=?').get(id)).toEqual({ n: 1 });
    expect((await call(admin, 'GET', `/projects/${id}/holds`)).body).toEqual({ deletable: true, holds: [], text: '' });
    const r = await call(admin, 'DELETE', `/projects/${id}`);
    expect(r.status).toBe(200);
    expect(r.body.deleted).toEqual({ id, key: 'DSR', name: "Dana's research" });
    expect(r.body.backup.name).toMatch(/^project-delete-DSR-\d{8}-\d{6}\.db$/);
    expect(backups()).toContain(r.body.backup.name);
    expect(exists(id)).toBe(false);
    expect(app.db.prepare('SELECT COUNT(*) n FROM project_keywords WHERE project_id=?').get(id)).toEqual({ n: 0 });
    const ev = app.db.prepare("SELECT actor_kind, target_kind, details FROM audit_events WHERE action='blueprint.project_delete' AND target_id=?").get(id) as { actor_kind: string; target_kind: string; details: string };
    expect(ev.actor_kind).toBe('admin');
    expect(ev.target_kind).toBe('project');
    expect(JSON.parse(ev.details)).toEqual({ code: 'DSR', name: "Dana's research", backup: r.body.backup.name });
    expect((await call(admin, 'GET', `/projects/${id}/holds`)).status).toBe(404);
  });

  it('refuses a project with 2 teams, saying so, and changes nothing', async () => {
    const id = await mkProject('TWO', 'Two teams');
    for (const n of ['Alpha', 'Beta']) { const t = app.teams.create({ name: n, goal: 'goal', members: [] }, sys); app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(id, t.id); }
    const h = (await call(admin, 'GET', `/projects/${id}/holds`)).body;
    expect(h.deletable).toBe(false);
    expect(h.text).toBe('2 teams');
    expect(h.holds).toEqual([{ what: 'teams', count: 2, label: '2 teams' }]);
    const before = backups().length;
    const r = await call(admin, 'DELETE', `/projects/${id}`);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('invalid_state');
    expect(r.body.message).toBe("Two teams can't be deleted: it holds 2 teams. Close it instead.");
    expect(exists(id)).toBe(true);
    expect(backups().length).toBe(before); // refused before the backup
  });

  it('counts Blueprint items, agents labelled with its name and files in its vault folder', async () => {
    const id = await mkProject('HLD', 'Held');
    app.keys.createAgent('Held worker', 'Held', sys);
    mkdirSync(join(app.config.vaultDir, 'Projects', 'Held', 'notes'), { recursive: true });
    writeFileSync(join(app.config.vaultDir, 'Projects', 'Held', 'notes', 'a.md'), '# a');
    const h = (await call(admin, 'GET', `/projects/${id}/holds`)).body;
    expect(h.text).toBe('1 agent and files in its vault folder');
    expect((await call(admin, 'DELETE', `/projects/${id}`)).status).toBe(409);
    expect(exists(id)).toBe(true);
    // An empty vault folder holds nothing.
    const e = await mkProject('EMP', 'Empty folder');
    mkdirSync(join(app.config.vaultDir, 'Projects', 'Empty folder'), { recursive: true });
    expect((await call(admin, 'GET', `/projects/${e}/holds`)).body.deletable).toBe(true);
  });

  it('counts an agent labelled with its key in any case, and files in Projects/<KEY>/', async () => {
    const id = await mkProject('KYF', 'Key folder');
    expect((await call(admin, 'GET', `/projects/${id}/holds`)).body.deletable).toBe(true);
    app.keys.createAgent('Key worker', ' kyf ', sys);
    app.keys.createAgent('Name worker', 'KEY FOLDER', sys);
    mkdirSync(join(app.config.vaultDir, 'Projects', 'KYF'), { recursive: true });
    writeFileSync(join(app.config.vaultDir, 'Projects', 'KYF', 'plan.md'), '# plan');
    expect((await call(admin, 'GET', `/projects/${id}/holds`)).body.text).toBe('2 agents and files in its vault folder');
  });

  it('counts active rules written for it and rules kept off it; a retired rule of a deleted project says so', async () => {
    const id = await mkProject('RUL', 'Ruled');
    const now = Date.now();
    const rule = (rid: string, scope: string, ref: string | null, status = 'active') => app.db.prepare("INSERT INTO directives(id,title,body,scope_kind,scope_ref,version,status,created_at,updated_at,tags) VALUES (?,?,?,?,?,1,?,?,?,'[]')").run(rid, 'Rule ' + rid, 'Body', scope, ref, status, now, now);
    rule('dir_p1', 'project', id); rule('dir_old', 'project', id, 'retired'); rule('dir_hub', 'hub', null);
    app.db.prepare("INSERT INTO directive_exemptions(id,directive_id,target_kind,target_ref,note,created_by,created_at) VALUES ('dex_1','dir_hub','project',?,'',null,?)").run(id, now);
    let h = (await call(admin, 'GET', `/projects/${id}/holds`)).body;
    expect(h.text).toBe('1 project rule and 1 rule kept off it');
    expect((await call(admin, 'DELETE', `/projects/${id}`)).body.message).toBe("Ruled can't be deleted: it holds 1 project rule and 1 rule kept off it. Close it instead.");
    // Retiring the rule and lifting the exemption frees it; the retired rules then name a deleted project.
    app.db.prepare("UPDATE directives SET status='retired' WHERE id='dir_p1'").run();
    app.db.prepare('UPDATE directive_exemptions SET removed_at=? WHERE id=?').run(now, 'dex_1');
    h = (await call(admin, 'GET', `/projects/${id}/holds`)).body;
    expect(h.deletable).toBe(true);
    expect((await call(admin, 'DELETE', `/projects/${id}`)).status).toBe(200);
    expect(app.directives.scopeLabel({ scope_kind: 'project', scope_ref: id })).toBe('a deleted project');
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)('refuses a member, even with a grant on the project', async () => {
    const id = await mkProject('MEM', 'Member sees it');
    expect((await call(admin, 'PUT', `/users/${(globalThis as any).anaId}/grants`, { grants: [{ project_id: id, components: ['blueprint'] }] })).status).toBe(200);
    const r = await call(ana, 'DELETE', `/projects/${id}`);
    expect(r.status).toBe(403);
    expect((await call(ana, 'GET', `/projects/${id}/holds`)).status).toBe(403);
    expect(exists(id)).toBe(true);
  });

  it('deletes nothing when the backup cannot be written', async () => {
    const id = await mkProject('NBK', 'No backup');
    const keep = app.config.backupDir;
    const blocked = join(dir, 'not-a-folder');
    writeFileSync(blocked, 'a file where the backups folder should be');
    app.config.backupDir = blocked;
    try {
      const r = await call(admin, 'DELETE', `/projects/${id}`);
      expect(r.status).toBe(500);
      expect(r.body.error).toBe('backup_failed');
      expect(exists(id)).toBe(true);
    } finally { app.config.backupDir = keep; }
  });
});
