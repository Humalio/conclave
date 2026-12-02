import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { buildApp } from '../src/app.js';
import { ProjectDelete } from '../src/blueprint/projectDelete.js';
import { ADMIN_USERNAME, ADMIN_PASSWORD, testConfig } from './hub.js';

const optional = new Set(['hardware', 'ideas', 'skills']);

it('serves core routes and builds its tools without the three optional modules registered', async () => {
  const { dir, config } = fixture();
  const app = await buildApp(config);
  try {
    expect(app.modules.views().filter(({ id }) => optional.has(id))).toEqual([]);
    for (const route of ['/api/sample-module', '/connector/v1/sample-module']) {
      expect((await app.fastify.inject({ url: route, method: route.startsWith('/connector/') ? 'POST' : 'GET' })).statusCode).toBe(404);
    }
    for (const id of optional) expect((await app.fastify.inject('/modules/' + id + '/console.js')).statusCode).toBe(404);
    expect(ownedTables(app.db)).toEqual([]);
    expect(tables(app.db)).toContain('machines');
    expect(app.connector.measureOnly('pc_missing')).toBe(false);
    // No module adds a check-in field or a channel target, so the check-in and channels are core's alone.
    expect(app.modules.contributions.checkInFields.size).toBe(0);
    expect(app.modules.contributions.channelTargets.size).toBe(0);
    expect(app.channels.moduleTarget('idea_attach')).toBeNull();
    const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
    for (const route of ['/api/me', '/api/pcs', '/api/needs-you', '/api/modules']) {
      expect((await app.fastify.inject({ url: route, headers: { cookie } })).statusCode).toBe(200);
    }
    const project = app.blueprint.createProject({ key: 'CORE', name: 'Core project' }, { kind: 'system', id: null });
    expect(new ProjectDelete(app.db).holds(project.id).holds).toEqual([]);
    await expect(app.maintenance.gcBlobs(Date.now())).resolves.toBe(0);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps references in retained tables when no provider is registered', async () => {
  const { dir, config } = fixture();
  let app = await buildApp(config);
  try {
    const pc = app.keys.createMachine('retained-pc', null, { kind: 'system', id: null });
    app.db.exec(`CREATE TABLE optional_retained_pc (
      machine_id TEXT PRIMARY KEY REFERENCES machines(id), check_from_pc_id TEXT
    ); CREATE TABLE optional_retained_blob (blob_hash TEXT NOT NULL);`);
    app.db.prepare('INSERT INTO optional_retained_pc (machine_id) VALUES (?)').run(pc.id);
    const kept = await app.store.putBlob(Buffer.from('retained payload'));
    const unused = await app.store.putBlob(Buffer.from('unreferenced payload'));
    app.db.prepare('INSERT INTO optional_retained_blob VALUES (?)').run(kept.hash);
    await app.close();
    app = await buildApp(config);
    expect(app.connector.measureOnly(pc.id)).toBe(true);
    expect(await app.maintenance.gcBlobs(Date.now() + 1000)).toBe(1);
    expect(app.db.prepare('SELECT hash FROM blobs WHERE hash IN (?,?)').all(kept.hash, unused.hash)).toEqual([{ hash: kept.hash }]);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'conclave-core-'));
  const config = testConfig(dir, { modulesDir: undefined });
  mkdirSync(config.vaultDir);
  mkdirSync(config.dataDir);
  return { dir, config };
}

const tables = (db: Db) => (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => name);
const ownedTables = (db: Db) => tables(db).filter((name) => /^(hw_|idea(?:s$|_)|skill(?:s$|_))/.test(name));
