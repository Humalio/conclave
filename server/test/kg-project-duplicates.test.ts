/**
 * The knowledge graph's duplicate checks stay inside one project (feedback: "Duplicate checks keep pairing action numbers
 * from different projects"). A note belongs to the project whose vault folder holds it (Graph.projectOf): its vault roots,
 * Projects/<name>/ or Projects/<KEY>/. Two projects that each have an "Action 3" get no merge job, no near-duplicate signal
 * and no contradiction between them; the same cases inside one project are still found.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { otherProjects } from '../src/graph/kg2.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', appKey = '';
type Call = (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[] }>;
type Rules = { effect: 'allow' | 'deny'; actions: string[]; resource: string }[];
const TOOLS: Rules = [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }];
const RW: Rules = [{ effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.search', 'fs.create', 'fs.update', 'fs.history'], resource: 'path:/vault/**' }];
const RO: Rules = [{ effect: 'allow', actions: ['fs.list', 'fs.read'], resource: 'path:/vault/**' }];

async function mk(label: string, rules: Rules, modelLabel?: string) {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, [...TOOLS, ...rules], 'test', sys);
  if (modelLabel) app.keys.describeSelf(agent.id, { model_label: modelLabel });
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret } })) as any).structuredContent.session_token as string;
  const call: Call = async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
  return { id: agent.id, cred: k.credential.id, call };
}
type S = Awaited<ReturnType<typeof mk>>;
let W: S, K: S, harbor = '', quarry = '', H = '', Q = '';
const write = async (path: string, content: string) => {
  const r = await W.call('file_create', { path, content });
  if (r.isError) throw new Error(JSON.stringify(r.structuredContent));
};
const upsert = async (path: string, entity: string, predicate: string, value: string, quote: string, anchor: string, type?: string) => {
  const r = await K.call('graph_upsert', { path, payload: { entities: [{ name: entity, ...(type ? { type } : {}) }], claims: [{ subject: entity, predicate, object_text: value, text: `${entity} ${predicate} ${value}.`, anchor, quote, confidence: 0.9 }] } });
  if (r.isError) throw new Error(JSON.stringify(r.structuredContent));
  expect(r.structuredContent.accepted_claims, JSON.stringify(r.structuredContent.rejected)).toBe(1);
};
const entity = (name: string) => (app.db.prepare('SELECT entity_id FROM kg_aliases WHERE alias=?').get(name.toLowerCase()) as { entity_id: string }).entity_id;
const mergeJobs = () => (app.db.prepare("SELECT scope_ref FROM kg_jobs WHERE type='entity_merge'").all() as { scope_ref: string }[])
  .map((j) => j.scope_ref.split('|').map((id) => (app.db.prepare('SELECT name FROM kg_entities WHERE id=?').get(id) as { name: string }).name).sort().join(' + '));
const fileId = (path: string) => app.store.fileByPath(path.replace(/^\/vault\//, ''))!.id;
const nearDup = (a: string, b: string) => !!app.db.prepare("SELECT 1 FROM kg_signals WHERE kind='near_dup' AND src_file=? AND dst_file=?").get(fileId(a), fileId(b));
const claimStatus = (path: string) => (app.db.prepare('SELECT status FROM kg_claims WHERE src_file=?').all(fileId(path)) as { status: string }[]).map((c) => c.status);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahkgdup-'));
  const vaultDir = join(dir, 'vault');
  mkdirSync(vaultDir, { recursive: true });
  const config: Config = testConfig(dir, { vaultDir, graph: { debounceMs: 0, verifyRate: 0 } });
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const pcId = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
  app.graph.setTier('strong-*', 'strong');
  const C = await mk('coord', []), R = await mk('reviewer', RO);
  K = await mk('curator', RO, 'strong-1');
  W = await mk('writer', RW);
  const t = app.teams.create({ name: 'Knowledge', goal: 'Curate the vault', members: [{ agent_id: C.id, role: 'coordinator' }, { agent_id: K.id, role: 'curator' }, { agent_id: R.id, role: 'reviewer' }, { agent_id: W.id, role: 'worker' }] }, sys);
  app.teams.start(t.id, sys);
  // Two projects: Harbor Works by its default folder, Quarry by a vault root of its own.
  const team = (name: string) => app.teams.create({ name, goal: 'g', members: [] }, sys).id;
  harbor = app.blueprint.ensureTeamProject(team('Harbor Works')).id;
  quarry = app.blueprint.ensureTeamProject(team('Quarry Crew')).id;
  app.db.prepare('UPDATE projects SET vault_roots=? WHERE id=?').run(JSON.stringify(['/Clients/Quarry/']), quarry);
  const name = (id: string) => (app.db.prepare('SELECT name FROM projects WHERE id=?').get(id) as { name: string }).name;
  H = `/vault/Projects/${name(harbor)}`;
  Q = '/vault/Clients/Quarry';
});
afterAll(async () => { await app?.close(); });

describe('duplicate checks stay inside one project', () => {
  it('knows a note\'s project from its folder', () => {
    expect(app.graph.projectOf(`${H.slice('/vault/'.length)}/Minutes.md`)).toBe(harbor);
    expect(app.graph.projectOf(`${H.slice('/vault/'.length).toLowerCase()}/deep/Minutes.md`)).toBe(harbor);
    expect(app.graph.projectOf('Clients/Quarry/Minutes.md')).toBe(quarry);
    expect(app.graph.projectOf('Clients/Quarryside/Minutes.md')).toBeNull();
    expect(app.graph.projectOf('Notes/Minutes.md')).toBeNull();
    expect(otherProjects(harbor, quarry)).toBe(true);
    expect(otherProjects(harbor, harbor)).toBe(false);
    expect(otherProjects(harbor, null)).toBe(false);
  });

  it('never offers two projects\' action items as a merge, and still does inside one project', async () => {
    app.db.prepare("DELETE FROM kg_jobs WHERE type='entity_merge'").run();
    await write(`${H}/Actions.md`, '# Actions\n\nAction 3: Ines books the harbour crane for Tuesday.\n');
    await write(`${Q}/Actions.md`, '# Actions\n\nAction No 3: Ines orders the blasting permit.\n');
    await upsert(`${H}/Actions.md`, 'Action 3', 'owner', 'Ines', 'Ines books the harbour crane', 'actions');
    await upsert(`${Q}/Actions.md`, 'Action No 3', 'owner', 'Ines', 'Ines orders the blasting permit', 'actions');
    expect(mergeJobs()).toEqual([]);
    // Inside Harbor Works, a near name is still offered.
    await write(`${H}/Followups.md`, '# Follow-ups\n\nAction Item 3: the crane booking is confirmed.\n');
    await upsert(`${H}/Followups.md`, 'Action Item 3', 'status', 'confirmed', 'the crane booking is confirmed', 'follow-ups');
    expect(mergeJobs()).toEqual(['Action 3 + Action Item 3']);
    expect(entity('Action 3')).not.toBe(entity('Action No 3'));
  });

  it('never flags two projects\' different values as a contradiction, and still does inside one project', async () => {
    await write(`${H}/Status.md`, '# Status\n\nThe crane task, action 7, is open this week.\n');
    await write(`${Q}/Status.md`, '# Status\n\nThe permit task, action 7, is done already.\n');
    await upsert(`${H}/Status.md`, 'Action 7', 'status', 'open', 'action 7, is open', 'status');
    await upsert(`${Q}/Status.md`, 'Action 7', 'status', 'done', 'action 7, is done', 'status');
    expect(claimStatus(`${H}/Status.md`)).toEqual(['accepted']);
    expect(claimStatus(`${Q}/Status.md`)).toEqual(['accepted']);
    await write(`${H}/Review.md`, '# Review\n\nAt the review, action 7 is blocked on the weather.\n');
    await upsert(`${H}/Review.md`, 'Action 7', 'status', 'blocked', 'action 7 is blocked', 'review');
    expect(claimStatus(`${H}/Review.md`)).toEqual(['disputed']);
    expect(claimStatus(`${H}/Status.md`)).toEqual(['disputed']);
    expect(claimStatus(`${Q}/Status.md`)).toEqual(['accepted']);
  });

  it('skips short action codes in separate unregistered lists, including old queued jobs', async () => {
    app.db.prepare('DELETE FROM kg_jobs').run();
    const one = '/vault/Unfiled/Actions.md', two = '/vault/Archive/Actions.md';
    await write(one, '# Actions\n\nAction A-006 sets up the tent.\n');
    await write(two, '# Actions\n\nA-006 books the ferry.\n');
    await upsert(one, 'Action A-006', 'work', 'tent', 'sets up the tent', 'actions', 'action');
    await upsert(two, 'A-006', 'work', 'ferry', 'books the ferry', 'actions', 'action');
    expect(mergeJobs()).toEqual([]);
    // The pair is a valid alias candidate when both names are actually in the same list.
    await upsert(one, 'Action Item A-006', 'work', 'tent', 'sets up the tent', 'actions', 'action');
    expect(mergeJobs()).toEqual(['Action A-006 + Action Item A-006']);
    const [a, b] = [entity('Action A-006'), entity('A-006')].sort();
    const now = Date.now();
    app.db.prepare('DELETE FROM kg_jobs').run();
    app.db.prepare("INSERT INTO kg_jobs(id,type,priority,tier,scope_ref,dedupe_key,state,created_at,updated_at,not_before) VALUES ('kj_old_action','entity_merge',3,'light',?,'old-action','queued',?,?,?)").run(`${a}|${b}`, now, now, now);
    app.db.prepare("INSERT INTO kg_jobs(id,type,priority,tier,scope_ref,dedupe_key,state,leased_by,lease_until,created_at,updated_at,not_before) VALUES ('kj_leased_action','entity_merge',3,'light',?,'leased-action','leased',?,?,?,?,?)").run(`${a}|${b}`, K.id, now + 60_000, now, now, now);
    const item = app.teams.jobSource!({ agentId: K.id, credId: K.cred, tokenHash: 'fixture', rules: RO, cap: [] });
    expect(item?.job_id).not.toBe('kj_old_action');
    expect(app.db.prepare("SELECT state FROM kg_jobs WHERE id IN ('kj_old_action','kj_leased_action')").all()).toEqual([{ state: 'done' }, { state: 'done' }]);
  });

  it('never marks two projects\' notes as near duplicates, and still does inside one project', async () => {
    const body = '# Weekly actions\n\nAction 3 is owned by the site lead, due on Friday, and reported at the weekly meeting with the client, together with the open risks and the budget.\n';
    await write(`${H}/Weekly.md`, body);
    await write(`${Q}/Weekly.md`, body);
    await write(`${H}/Weekly copy.md`, body);
    expect(nearDup(`${H}/Weekly copy.md`, `${H}/Weekly.md`)).toBe(true);
    expect(nearDup(`${Q}/Weekly.md`, `${H}/Weekly.md`)).toBe(false);
    expect(nearDup(`${H}/Weekly.md`, `${Q}/Weekly.md`)).toBe(false);
    expect(nearDup(`${H}/Weekly copy.md`, `${Q}/Weekly.md`)).toBe(false);
  });
});
