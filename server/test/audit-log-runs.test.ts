/**
 * Auditing's folded runs (docs/dashboard-ux.md, Auditing workspace): a run opens to exactly its own rows, however alike
 * its neighbours are.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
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
  root = mkdtempSync(join(tmpdir(), 'audit-log-runs-'));
  const config = testConfig(root);
  mkdirSync(config.vaultDir);
  app = await buildApp(config);
  const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
  cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
  now = Date.now() - 1_000;
  const db = app.db;
  db.exec('PRAGMA foreign_keys=OFF'); // the rows under test name agents and keys only by id

  // Calls: key A × 3, then key B × 2, same tool and result, no agent.
  const call = db.prepare('INSERT INTO tool_invocations(id,agent_id,credential_id,tool,result,duration_ms,created_at) VALUES (?,?,?,?,?,1,?)');
  call.run('b2', null, 'crd_b', 'file_read', 'ok', now - 50_000);
  call.run('b1', null, 'crd_b', 'file_read', 'ok', now - 40_000);
  call.run('a3', null, 'crd_a', 'file_read', 'ok', now - 30_000);
  call.run('a2', null, 'crd_a', 'file_read', 'ok', now - 20_000);
  call.run('a1', null, 'crd_a', 'file_read', 'ok', now - 10_000);

  // Files: two outside changes between an agent's edits.
  db.prepare("INSERT INTO files(id,path,created_at,updated_at) VALUES ('fil_1','notes/plan.md',1,1)").run();
  const rev = db.prepare(`INSERT INTO file_revisions(id,file_id,revision,parent_revision,path_at_revision,op,origin,agent_id,admin_id,size,created_at)
    VALUES (?,'fil_1',?,?,'notes/plan.md',?,?,?,?,?,?)`);
  rev.run('r-out-2', 'sha256:b', 'sha256:a', 'update', 'external_observed', null, null, 20, now - 250_000);
  rev.run('r-out-1', 'sha256:c', 'sha256:b', 'update', 'external_observed', null, null, 30, now - 240_000);
  rev.run('r-edit-2', 'sha256:d', 'sha256:c', 'patch', 'platform', 'agent-one', null, 40, now - 200_000);
  rev.run('r-edit-1', 'sha256:e', 'sha256:d', 'patch', 'platform', 'agent-one', null, 50, now - 190_000);
});

afterAll(async () => {
  await app.close();
  rmSync(root, { recursive: true, force: true });
});

describe('a folded run', () => {
  it('opens to its own rows only, though a neighbouring run has the same tool and result under another key', async () => {
    const page = await get('/api/invocations?' + win() + '&tool=file_read');
    expect(page.rows.map((r) => [r.value.id, r.count])).toEqual([['a1', 3], ['b1', 2]]);
    const open = (r: Entry, extra = '') => get('/api/invocations?' + win() + '&tool=file_read&fold=0&run=' + r.run + extra);
    expect(ids((await open(page.rows[0]!)).rows)).toEqual(['a1', 'a2', 'a3']);
    const b = await open(page.rows[1]!);
    expect(ids(b.rows)).toEqual(['b1', 'b2']);
    expect(b.next).toBeNull();
  });

  it('pages within the run and stops at its last row', async () => {
    const page = await get('/api/invocations?' + win() + '&tool=file_read');
    const url = '/api/invocations?' + win() + '&tool=file_read&fold=0&limit=2&run=' + page.rows[0]!.run;
    const first = await get(url);
    expect(ids(first.rows)).toEqual(['a1', 'a2']);
    const rest = await get(url + '&cursor=' + first.next);
    expect(ids(rest.rows)).toEqual(['a3']);
    expect(rest.next).toBeNull();
  });

  it('keeps file changes apart by who and where they came from', async () => {
    const page = await get('/api/vault/activity?' + win() + '&problems=0');
    const runs = page.rows.filter((r) => r.count > 1);
    expect(runs.map((r) => [r.value.id, r.count])).toEqual([['r-edit-1', 2], ['r-out-1', 2]]);
    for (const [i, expected] of [['r-edit-1', 'r-edit-2'], ['r-out-1', 'r-out-2']].entries()) {
      expect(ids((await get('/api/vault/activity?' + win() + '&problems=0&fold=0&run=' + runs[i]!.run)).rows)).toEqual(expected);
    }
  });

  it('refuses a run it did not write', async () => {
    const reply = await app.fastify.inject({ url: '/api/invocations?' + win() + '&run=bm9wZQ', headers: { cookie } });
    expect(reply.statusCode).toBe(400);
  });
});
