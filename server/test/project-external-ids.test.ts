import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { projectExternalIds } from '../src/blueprint/projectExternalIds.js';
import { adminLogin, testConfig } from './hub.js';

it('stores project integration IDs and resolves them in either direction', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'project-ids-')));
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  try {
    const base = await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    const { cookie, csrf } = await adminLogin(base);
    const actor = { kind: 'operator' as const, id: null };
    const a = app.blueprint.createProject({ key: 'LINK', name: 'First project' }, actor);
    const b = app.blueprint.createProject({ key: 'SECOND', name: 'Second project' }, actor);
    const request = (method: 'GET' | 'PATCH', project: string, payload?: object) => app.fastify.inject({
      method, url: `/api/projects/${project}${method === 'GET' ? '/external-ids' : ''}`, payload,
      headers: { cookie, 'x-csrf-token': csrf },
    });
    expect((await app.fastify.inject({ method: 'GET', url: `/api/projects/${a.id}/external-ids` })).statusCode).toBe(401);
    expect((await request('GET', 'missing')).statusCode).toBe(404);
    const empty = (await request('GET', a.id)).json();
    expect(empty.refs).toEqual([]);
    const finance = { system: 'finance', id: '00052' };
    const git = { system: 'gitlab', id: 'research/repo' };
    const otherGit = { system: 'gitlab', id: 'research/tools' };
    const save = await request('PATCH', a.id, { external_ids: { ...empty, refs: [git, { ...finance, id: ' 00052 ' }, otherGit] } });
    expect(save.statusCode, save.body).toBe(200);
    const stored = (await request('GET', a.id)).json();
    expect(stored.refs).toEqual([finance, git, otherGit]);
    expect((await request('GET', b.id)).json().refs).toEqual([]);

    const registry = projectExternalIds(app.db);
    expect(registry.list(a.id, 'gitlab')).toEqual([git, otherGit]);
    expect(registry.findProjects('finance', '00052')).toEqual([a.id]);
    const shared = await request('PATCH', b.id, { external_ids: { ...empty, refs: [git] } });
    expect(shared.statusCode, shared.body).toBe(200);
    expect(registry.findProjects('gitlab', git.id)).toEqual([a.id, b.id].sort());

    expect((await request('PATCH', a.id, { external_ids: empty })).statusCode).toBe(409);
    expect((await request('PATCH', a.id, { external_ids: { ...stored, refs: [git, git] } })).statusCode).toBe(400);
    expect((await request('PATCH', a.id, { name: '', external_ids: { ...stored, refs: [] } })).statusCode).toBe(400);
    expect(registry.list(a.id)).toEqual([finance, git, otherGit]);
    expect((await request('PATCH', a.id, { external_ids: { ...stored, refs: [finance] } })).statusCode).toBe(200);
    expect(registry.findProjects('gitlab', git.id)).toEqual([b.id]);
    app.db.prepare('DELETE FROM projects WHERE id=?').run(b.id);
    expect(registry.findProjects('gitlab', git.id)).toEqual([]);
  } finally { await app.close(); }
});
