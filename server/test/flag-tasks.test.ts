import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

// An open knowledge flag keeps a live task (docs/vault.md): the hub's upkeep raises a new one when its task is discarded
// or cancelled, or when its team ends.

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', appKey = '';
const upkeepRounds: (() => void)[] = [];
/** One upkeep round, as the hub's 30 second timer runs it. */
const upkeep = () => { for (const round of upkeepRounds) round(); };

type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string }[];
const TOOLS: Rules = [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }];
const READ: Rules = [{ effect: 'allow', actions: ['fs.list', 'fs.read'], resource: 'path:/vault/**' }];
const WRITE: Rules = [{ effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.create', 'fs.update'], resource: 'path:/vault/**' }];

const agent = (label: string, rules: Rules = []) => {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  app.keys.setRules(key.credential.policy_id, [...TOOLS, ...rules], 'test', sys);
  return { id: a.id, secret: key.secret };
};
const team = (name: string, members: [string, 'coordinator' | 'curator' | 'reviewer' | 'worker'][]) => {
  const t = app.teams.create({ name, goal: 'Curate the vault', members: members.map(([agent_id, role]) => ({ agent_id, role })) }, sys);
  app.teams.start(t.id, sys);
  return t.id;
};
const fileId = (path: string) => app.db.prepare('SELECT id, current_revision rev FROM files WHERE path=?').get(path.replace('/vault/', '')) as { id: string; rev: string };
/** The hub raises a flag on `note` because of `cause`. */
const raise = (note: string, cause: string, raisedBy: string, kind: 'stale' | 'contradiction' = 'contradiction', anchor = 'plan') =>
  app.graph.ext.raiseFlag({ fileId: fileId(note).id, anchor, causeFile: fileId(cause).id, causeRev: fileId(cause).rev, kind, reason: 'The two notes disagree.', raisedBy })!;
const taskOf = (flag: string) => (app.db.prepare('SELECT task_id t FROM kg_flags WHERE id=?').get(flag) as { t: string | null }).t!;
const task = (id: string) => app.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as { id: string; team_id: string; status: string; title: string; description: string };
const taskCount = () => (app.db.prepare('SELECT COUNT(*) n FROM tasks').get() as { n: number }).n;
const operator = async (teamId: string, taskId: string, action: 'demote' | 'discard' | 'cancel') => {
  const r = await fetch(`${base}/api/teams/${teamId}/tasks/${taskId}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: '{}' });
  expect(r.status, await r.text()).toBe(200);
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahflag-'));
  const vaultDir = join(dir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const timers = vi.spyOn(globalThis, 'setInterval');
  app = await buildApp(testConfig(dir, { vaultDir }));
  for (const [fn, ms] of timers.mock.calls) if (ms === 30_000) upkeepRounds.push(fn as () => void);
  timers.mockRestore();
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  const pc = (await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as { pc: { id: string } };
  appKey = app.keys.createAppKey({ machineId: pc.pc.id, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
});
afterAll(async () => { await app.close(); });

/** Notes written through the file tools, so they have a last writer. */
async function writeNotes(secret: string, paths: string[]) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const login = (await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as { structuredContent?: { session_token: string } };
  for (const path of paths) {
    const r = await c.callTool({ name: 'file_create', arguments: { session_token: login.structuredContent!.session_token, path, content: `# Note\n\n## Plan\n\nThis is ${path}.\n` } });
    expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
  }
  await c.close();
}

describe('open knowledge flags keep a live task', () => {
  it('raises a new task after a discard, a cancel, and when the curator or the team changes', async () => {
    const writer = agent('writer', WRITE), curator = agent('curator', READ), spare = agent('spare', []);
    await writeNotes(writer.secret, ['/vault/Flags/A.md', '/vault/Flags/B.md']);
    const first = team('First', [[agent('c1').id, 'coordinator'], [curator.id, 'curator'], [agent('r1').id, 'reviewer'], [writer.id, 'worker']]);
    const a = raise('/vault/Flags/A.md', '/vault/Flags/B.md', curator.id);
    const b = raise('/vault/Flags/B.md', '/vault/Flags/A.md', curator.id);
    const t1 = taskOf(a);
    expect(taskOf(b)).toBe(t1);
    let count = taskCount();
    upkeep();
    expect(taskCount(), 'a flag with a live task is left alone').toBe(count);

    // Discard: the operator moves it to the backlog (still live), then discards it.
    await operator(first, t1, 'demote');
    upkeep();
    expect(taskCount(), 'a backlog task is still the flags’ task').toBe(count);
    await operator(first, t1, 'discard');
    upkeep();
    const t2 = taskOf(a);
    expect(t2).not.toBe(t1);
    expect(taskOf(b), 'the two flags of the conflict share it').toBe(t2);
    expect(taskCount()).toBe(++count);
    expect(task(t2)).toMatchObject({ team_id: first, status: 'assigned', title: 'Review knowledge flag: contradiction' });
    for (const id of [a, b, t1]) expect(task(t2).description).toContain(id);
    upkeep();
    expect(taskCount(), 'one new task, not one a round').toBe(count);

    // Cancel. A flag raised before the next round takes a new task, never the cancelled one, and the older flags join it.
    await operator(first, t2, 'cancel');
    const c = raise('/vault/Flags/A.md', '/vault/Flags/B.md', curator.id, 'contradiction', 'cost');
    const t3 = taskOf(c);
    expect(t3).not.toBe(t2);
    expect(task(t3).status).toBe('assigned');
    upkeep();
    expect([taskOf(a), taskOf(b)]).toEqual([t3, t3]);
    expect(taskCount()).toBe(++count);

    // The curator moved to another team: the new task is raised there.
    app.teams.removeMember(first, curator.id, sys);
    const second = team('Second', [[agent('c2').id, 'coordinator'], [curator.id, 'curator'], [agent('r2').id, 'reviewer']]);
    upkeep();
    expect(taskOf(a), 'a live task stays where it is').toBe(t3);
    await operator(first, t3, 'cancel');
    upkeep();
    const t4 = taskOf(a);
    expect(task(t4)).toMatchObject({ team_id: second, status: 'open' });
    expect([taskOf(b), taskOf(c)]).toEqual([t4, t4]);

    // A stopped team leaves its task behind. While no curator who can read the note is in a running team, the flags wait.
    app.teams.stop(second, sys);
    const blind = team('Blind', [[agent('c3').id, 'coordinator'], [spare.id, 'curator'], [agent('r3').id, 'reviewer']]);
    count = taskCount();
    upkeep();
    expect(taskCount()).toBe(count);
    expect(taskOf(a)).toBe(t4);
    app.teams.stop(blind, sys);
    const third = team('Third', [[agent('c4').id, 'coordinator'], [curator.id, 'curator'], [agent('r4').id, 'reviewer']]);
    upkeep();
    const t5 = taskOf(a);
    expect(task(t5).team_id).toBe(third);
    expect([taskOf(b), taskOf(c)]).toEqual([t5, t5]);
    expect(taskCount()).toBe(count + 1);

    // A dismissed flag has ended: its untouched task is cancelled with the last one, and nothing is raised for it again.
    for (const id of [a, b, c]) app.graph.ext.resolveFlag(id, 'operator', 'dismissed');
    expect(task(t5).status).toBe('cancelled');
    count = taskCount();
    upkeep();
    expect(taskCount()).toBe(count);
  });
});
