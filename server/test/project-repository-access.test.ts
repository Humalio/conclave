import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ProjectRepositories } from '../src/repository/repositories.js';
import { StatusError } from '../src/keys/keys.js';

describe('repository attachment permissions', () => {
  it('requires current human, project, machine and folder authorization for both shared and private data', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      "CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE machines(id TEXT PRIMARY KEY); CREATE TABLE admin_users(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p'); INSERT INTO machines VALUES('a'),('b'); INSERT INTO admin_users VALUES('admin'),('alice'),('bob');"
    );
    for (const migration of ['0291_project_repositories.sql', '0292_repository_status.sql']) {
      db.exec(readFileSync(new URL('../src/db/migrations/' + migration, import.meta.url), 'utf8'));
    }
    const approval = 'a'.repeat(32);
    let exportAllowed = true,
      folderApproval = approval,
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
    const pcs = ['a', 'b'].map((id) => ({ id, name: id, status: 'active' }));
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
        status: () => ({ destinations: [{ id: 'dst_approved', label: 'Folder', repository_approval: folderApproval }] })
      } as never,
      pcOwner: (id) => (id === 'a' ? linked : 'bob'),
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
        ]
      ] as const) {
        change();
        expect((await get('a', wire)).json().attachments).toEqual([]);
        expect((await get('a', wire + '/' + a + '/shared')).statusCode).toBe(404);
        restore();
      }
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
});
