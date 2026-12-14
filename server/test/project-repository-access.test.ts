import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectRepositories } from '../src/repository/repositories.js';
import { StatusError } from '../src/keys/keys.js';

describe('repository attachment permissions', () => {
  it('requires current human, project, machine and folder authorization for both shared and private data', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      "CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE machines(id TEXT PRIMARY KEY); CREATE TABLE admin_users(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p'),('q'); INSERT INTO machines VALUES('a'),('b'),('c'); INSERT INTO admin_users VALUES('admin'),('alice'),('bob');"
    );
    for (const migration of ['0291_project_repositories.sql', '0292_repository_status.sql']) {
      db.exec(readFileSync(new URL('../src/db/migrations/' + migration, import.meta.url), 'utf8'));
    }
    const approval = 'a'.repeat(32);
    let exportAllowed = true,
      folderApproval = approval,
      folderProject: string | undefined = 'p',
      linked = 'alice',
      expired = false;
    const people = {
      row: (id: string) => ({ id, role: id === 'admin' ? 'admin' : 'member', status: 'active' }),
      isExpired: () => expired,
      ready: () => true,
      projectPeople: () => [],
      memberScope: () => ({
        grants: new Map([['p', { components: new Set(['blueprint']), may_export: exportAllowed, collab: 'teammate' }]])
      })
    };
    const pcs = ['a', 'b', 'c'].map((id) => ({ id, name: id, status: 'active' }));
    const service = new ProjectRepositories({
      db,
      users: people as never,
      keys: {
        machine: (id: string) => pcs.find((p) => p.id === id),
        machines: () => pcs,
        verifyKey: (key: string) => ({ machine_id: pcs.find((p) => p.id === key)?.id })
      } as never,
      connector: {
        disconnected: () => false,
        measureOnly: () => false,
        isLocked: () => false,
        status: () => ({
          destinations: [
            { id: 'dst_approved', label: 'Folder', repository_approval: folderApproval, repository_project: folderProject }
          ]
        })
      } as never,
      pcOwner: (id) => (id === 'a' ? linked : id === 'b' ? 'bob' : null),
      additionalAccounts: () => true,
      dataDir: '.',
      audit: { event: () => {} } as never
    });
    const hub = Fastify();
    hub.setErrorHandler((e, req, reply) => {
      if (e instanceof StatusError) return reply.code(e.status).send({ error: e.code });
      throw e;
    });
    hub.addHook('onRequest', async (req) => {
      req.admin = { id: String(req.headers['test-account']) } as never;
    });
    service.registerAdmin(hub);
    service.registerPc(hub);
    const path = '/api/projects/p/repository',
      wire = '/connector/v1/project-repositories';
    const admin = (method: 'GET' | 'PUT' | 'POST', url: string, user: string, body?: object) =>
      hub.inject({ method, url, headers: { 'test-account': user }, payload: body });
    const get = (pc: string, url: string) => hub.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + pc } });
    try {
      expect((await admin('GET', path, 'alice')).statusCode).toBe(404);
      expect((await admin('PUT', path, 'admin', { enabled: true, repository_members: ['alice', 'bob'] })).statusCode).toBe(
        200
      );
      const attach = (user: string, machine: string) =>
        admin('POST', path + '/attachments', user, { machine_id: machine, destination_id: 'dst_approved' });
      expect((await attach('bob', 'a')).statusCode).toBe(404);
      const a = (await attach('alice', 'a')).json().id,
        b = (await attach('bob', 'b')).json().id;
      expect(a).toBeTruthy();
      expect(b).toBeTruthy();
      const put = db.prepare("INSERT INTO repository_bundles VALUES('p','main',?,?,?)");
      for (const [owner, value] of [
        ['', 'shared'],
        ['alice', 'private-a'],
        ['bob', 'private-b']
      ])
        put.run(owner!, '0'.repeat(40), Buffer.from(value!));
      expect((await get('a', wire + '/' + a + '/checkpoint')).json().bundle).toBe(
        Buffer.from('private-a').toString('base64')
      );
      expect((await get('b', wire + '/' + b + '/checkpoint')).json().bundle).toBe(
        Buffer.from('private-b').toString('base64')
      );
      expect((await get('b', wire + '/' + a + '/checkpoint')).statusCode).toBe(404);
      expect((await get('x', wire)).statusCode).toBe(401);
      for (const [change, restore] of [
        [
          () => {
            exportAllowed = false;
          },
          () => {
            exportAllowed = true;
          }
        ],
        [
          () => {
            expired = true;
          },
          () => {
            expired = false;
          }
        ],
        [
          () => {
            linked = 'bob';
          },
          () => {
            linked = 'alice';
          }
        ],
        [
          () => {
            folderApproval = 'b'.repeat(32);
          },
          () => {
            folderApproval = approval;
          }
        ],
        [
          () => {
            folderProject = 'q';
          },
          () => {
            folderProject = 'p';
          }
        ],
        [
          () => {
            folderProject = undefined;
          },
          () => {
            folderProject = 'p';
          }
        ]
      ] as const) {
        change();
        expect((await get('a', wire)).json().attachments).toEqual([]);
        expect((await get('a', wire + '/' + a + '/shared')).statusCode).toBe(404);
        restore();
      }
      // The PC user approved the folder for project p: no account attaches it to another project, linked owner or admin.
      const other = '/api/projects/q/repository';
      expect((await admin('PUT', other, 'admin', { enabled: true })).statusCode).toBe(200);
      expect((await admin('GET', other, 'admin')).json().eligible_pcs).toEqual([]);
      expect(
        (await admin('POST', other + '/attachments', 'admin', { machine_id: 'c', destination_id: 'dst_approved' })).statusCode
      ).toBe(404);
      // A PC with no linked owner: only an admin attaches its folder, and only to the approved project.
      expect((await attach('alice', 'c')).statusCode).toBe(404);
      expect(
        (await admin('GET', path, 'admin')).json().eligible_pcs.map((pc: { id: string }) => pc.id)
      ).toEqual(['c']);
      const c = (await attach('admin', 'c')).json().id;
      expect(c).toBeTruthy();
      expect((await get('c', wire)).json().attachments.map((x: { project_id: string }) => x.project_id)).toEqual(['p']);
      // A PC with a linked owner: an admin who is not that owner can't attach its folder.
      expect((await attach('admin', 'a')).statusCode).toBe(404);
      // An approval from a connector that names no project is offered to no project, and its attachment stops.
      folderProject = undefined;
      expect((await admin('GET', path, 'admin')).json().eligible_pcs).toEqual([]);
      expect((await get('c', wire)).json().attachments).toEqual([]);
      folderProject = 'p';
      expect((await admin('PUT', path, 'admin', { enabled: false })).statusCode).toBe(200);
      expect((await get('a', wire + '/' + a + '/shared')).statusCode).toBe(404);
      expect((await admin('PUT', path, 'admin', { enabled: true, repository_members: ['bob'] })).statusCode).toBe(200);
      expect((await get('a', wire)).json().attachments).toEqual([]);
      expect((await get('b', wire + '/' + b + '/shared')).statusCode).toBe(200);
    } finally {
      await hub.close();
      db.close();
    }
  });

  it('records each repository action under the folder owner\'s real role: an admin as admin, a member as member', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      "CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE machines(id TEXT PRIMARY KEY); CREATE TABLE admin_users(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p'); INSERT INTO machines VALUES('a'),('c'); INSERT INTO admin_users VALUES('admin'),('alice');"
    );
    for (const migration of ['0291_project_repositories.sql', '0292_repository_status.sql'])
      db.exec(readFileSync(new URL('../src/db/migrations/' + migration, import.meta.url), 'utf8'));
    const dir = mkdtempSync(join(tmpdir(), 'repo-audit-role-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
    const events: { actor: { kind: string; id: string | null; role?: string }; action: string }[] = [];
    // Alice is a member, the admin is the admin; each owns one PC with an approved folder.
    const pcs = ['a', 'c'].map((id) => ({ id, name: id, status: 'active' }));
    const service = new ProjectRepositories({
      db,
      users: {
        row: (id: string) => ({ id, role: id === 'admin' ? 'admin' : 'member', status: 'active' }),
        isExpired: () => false,
        ready: () => true,
        projectPeople: () => [],
        memberScope: () => ({ grants: new Map([['p', { components: new Set(['blueprint']), may_export: true, collab: 'teammate' }]]) })
      } as never,
      keys: {
        machine: (id: string) => pcs.find((p) => p.id === id),
        machines: () => pcs,
        verifyKey: (key: string) => ({ machine_id: pcs.find((p) => p.id === key)?.id })
      } as never,
      connector: {
        disconnected: () => false,
        measureOnly: () => false,
        isLocked: () => false,
        status: () => ({ destinations: [{ id: 'dst_approved', label: 'Folder', repository_approval: 'a'.repeat(32), repository_project: 'p' }] })
      } as never,
      pcOwner: (id) => (id === 'a' ? 'alice' : 'admin'),
      additionalAccounts: () => true,
      dataDir: dir,
      audit: { event: (actor: never, action: string) => events.push({ actor, action }) } as never
    });
    const hub = Fastify();
    hub.setErrorHandler((e, req, reply) => {
      if (e instanceof StatusError) return reply.code(e.status).send({ error: e.code });
      throw e;
    });
    hub.addHook('onRequest', async (req) => {
      req.admin = { id: String(req.headers['test-account']) } as never;
    });
    service.registerAdmin(hub);
    service.registerPc(hub);
    const path = '/api/projects/p/repository',
      wire = '/connector/v1/project-repositories';
    const as = (user: string, method: 'PUT' | 'POST' | 'DELETE', url: string, body?: object) =>
      hub.inject({ method, url, headers: { 'test-account': user }, payload: body });
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@test.invalid');
      expect((await as('admin', 'PUT', path, { enabled: true, repository_members: ['alice'] })).statusCode).toBe(200);
      let base: string | null = null;
      for (const [owner, pc] of [['admin', 'c'], ['alice', 'a']] as const) {
        const id = (await as(owner, 'POST', path + '/attachments', { machine_id: pc, destination_id: 'dst_approved' })).json().id;
        expect(id).toBeTruthy();
        // Shared history from this owner's PC.
        git('commit', '-q', '--allow-empty', '-m', 'From ' + owner);
        const head = git('rev-parse', 'HEAD');
        git('branch', '-f', 'snapshot', 'HEAD');
        git('bundle', 'create', '-q', 'shared.bundle', 'refs/heads/snapshot');
        const bundle = readFileSync(join(dir, 'shared.bundle')).toString('base64');
        const up = await hub.inject({ method: 'PUT', url: wire + '/' + id + '/shared', headers: { authorization: 'Bearer ' + pc }, payload: { head, base, bundle } });
        expect(up.statusCode, up.body).toBe(200);
        base = head;
        // A private checkpoint to resume from, then the resume and the detach.
        db.prepare("INSERT INTO repository_bundles VALUES('p','main',?,?,?)").run(owner, head, Buffer.from('checkpoint'));
        expect((await as(owner, 'POST', path + '/attachments/' + id + '/resume', {})).statusCode).toBe(200);
        expect((await as(owner, 'DELETE', path + '/attachments/' + id)).statusCode).toBe(200);
      }
      const repo = events.filter((e) => e.action.startsWith('repository.'));
      expect(repo.map((e) => [e.action, e.actor.id, e.actor.role])).toEqual([
        ['repository.configure', 'admin', 'admin'],
        ['repository.attach', 'admin', 'admin'],
        ['repository.upload', 'admin', 'admin'],
        ['repository.resume', 'admin', 'admin'],
        ['repository.detach', 'admin', 'admin'],
        ['repository.attach', 'alice', 'member'],
        ['repository.upload', 'alice', 'member'],
        ['repository.resume', 'alice', 'member'],
        ['repository.detach', 'alice', 'member']
      ]);
      expect(repo.every((e) => e.actor.kind === 'admin')).toBe(true);
    } finally {
      await hub.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
  it('keeps a private checkpoint only while its owner has a folder on that branch, and clears old ones on upgrade', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(
      "CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE machines(id TEXT PRIMARY KEY); CREATE TABLE admin_users(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p'); INSERT INTO machines VALUES('a'),('b'); INSERT INTO admin_users VALUES('alice'),('bob'),('carol');"
    );
    const apply = (name: string) =>
      db.exec(readFileSync(new URL('../src/db/migrations/' + name, import.meta.url), 'utf8'));
    apply('0291_project_repositories.sql');
    apply('0292_repository_status.sql');
    db.exec("INSERT INTO project_repositories(project_id,enabled) VALUES('p',1)");
    const attach = db.prepare(
      "INSERT INTO repository_attachments(id,project_id,owner,machine_id,machine_label,destination_id,destination_label,approval,branch) VALUES(?,'p',?,?,'PC',?,'Folder','x',?)"
    );
    attach.run('r1', 'alice', 'a', 'd1', 'main');
    attach.run('r2', 'alice', 'b', 'd2', 'main');
    attach.run('r3', 'bob', 'a', 'd3', 'main');
    const bundle = db.prepare("INSERT INTO repository_bundles VALUES('p',?,?,?,?)");
    for (const [branch, owner] of [
      ['main', ''],
      ['main', 'alice'],
      ['main', 'bob'],
      ['main', 'carol'],
      ['old', 'alice']
    ])
      bundle.run(branch!, owner!, '0'.repeat(40), Buffer.from('x'));
    const left = () =>
      (db.prepare('SELECT branch, owner FROM repository_bundles ORDER BY branch, owner').all() as { branch: string; owner: string }[]).map(
        (r) => r.branch + ':' + r.owner
      );
    // On upgrade: checkpoints with no folder of their owner on that branch are deleted; shared history and live ones stay.
    apply('0296_repository_checkpoint_lifetime.sql');
    expect(left()).toEqual(['main:', 'main:alice', 'main:bob']);
    // Detaching one of two folders keeps the checkpoint; detaching the last removes it.
    db.exec("DELETE FROM repository_attachments WHERE id='r1'");
    expect(left()).toEqual(['main:', 'main:alice', 'main:bob']);
    db.exec("DELETE FROM repository_attachments WHERE id='r2'");
    expect(left()).toEqual(['main:', 'main:bob']);
    // A person who goes takes their attachments, and with them their checkpoints.
    db.exec("DELETE FROM admin_users WHERE id='bob'");
    expect(left()).toEqual(['main:']);
    db.close();
  });
});
