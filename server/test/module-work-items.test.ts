/**
 * A module's own work item kind (migration 0236): a module registers the kind's payload in Teams.itemKinds and queues
 * items with Teams.enqueue; work_next hands them out like core's, and drops one whose payload says it went stale.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-moditems-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
});
afterAll(async () => { await app.close(); });

const who = (agentId: string) => ({ agentId, credId: 'cred-x', tokenHash: `tok-${agentId}`, rules: [], cap: null }) as never;

describe('a module work item kind', () => {
  it('is handed out by work_next with its payload, until it is confirmed or goes stale', async () => {
    const agent = app.keys.createAgent('Module worker', null, sys).id;
    const live = new Set(['r1', 'r2']);
    app.teams.itemKinds.set('sample_request', (ref) => (live.has(ref) ? { content: `Sample request ${ref}.`, source: { from: 'operator' } } : null));
    app.teams.enqueue(agent, 'sample_request', 'r1', 2, 'L1');
    app.teams.enqueue(agent, 'sample_request', 'r2', 2, 'L1');
    const first = await app.teams.workNext(who(agent), 0);
    expect(first.item).toMatchObject({ kind: 'sample_request', trust: 'L1', content: 'Sample request r1.' });
    app.teams.workAck(who(agent), first.item!.item_id as string);
    // r2 ended before it was handed out: dropped silently, and nothing is left.
    live.delete('r2');
    expect((await app.teams.workNext(who(agent), 0)).status).toBe('idle');
    expect(app.db.prepare("SELECT COUNT(*) n FROM work_items WHERE kind='sample_request' AND acked_at IS NULL").get()).toEqual({ n: 0 });
  });

  it('refuses a kind with no registered payload, and a name the table does not take', () => {
    const agent = app.keys.createAgent('Module worker 2', null, sys).id;
    expect(() => app.teams.enqueue(agent, 'unregistered_kind', 'x', 2, 'L1')).toThrow('no registered payload');
    app.teams.itemKinds.set('Bad-Kind', () => ({ content: 'x' }));
    expect(() => app.teams.enqueue(agent, 'Bad-Kind', 'x', 2, 'L1')).toThrow(/CHECK constraint/);
  });
});
