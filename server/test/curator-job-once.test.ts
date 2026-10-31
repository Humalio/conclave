/**
 * A curator's knowledge jobs reach it once and fit in one tool result (docs/vault.md, the queue; docs/mcp.md, work_next):
 * each note's text appears once in the text a client reads and once in the structured result, never twice in either,
 * and a full batch, with the claims a reindex carries, stays under the item limit by taking fewer jobs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { MAX_ITEM_BYTES } from '../src/graph/graph.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', appKey = '';
type Res = { isError?: boolean; structuredContent?: any; content: { type: string; text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
const TOOLS = [{ effect: 'allow' as const, actions: ['tool.invoke'], resource: 'tool:*' }];

async function mk(label: string, actions: string[], compact = false, resource = 'path:/vault/**') {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  app.keys.setRules(k.credential.policy_id, [...TOOLS, ...(actions.length ? [{ effect: 'allow' as const, actions, resource }] : [])], 'test', sys);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: k.secret, ...(compact ? { compact: true } : {}) } })) as any).structuredContent.session_token as string;
  const call: Call = async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
  return { id: agent.id, call };
}
/** The next knowledge job, confirming notices on the way: the whole tool result. */
const job = async (call: Call): Promise<Res | null> => {
  for (let i = 0; i < 10; i++) {
    const r = await call('work_next', { wait_seconds: 0 });
    const sc = r.structuredContent;
    if (sc.status === 'item' && sc.item.kind === 'knowledge_job') return r;
    if (sc.status !== 'item') return null;
    await call('work_ack', { item_id: sc.item.item_id });
  }
  throw new Error('too many notices');
};
const text = (r: Res) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const times = (s: string, x: string) => s.split(x).length - 1;
const bytes = (r: Res) => Buffer.byteLength(text(r)) + Buffer.byteLength(JSON.stringify(r.structuredContent));
/** A note of about `n` bytes, one marker per section so its copies can be counted. */
const note = (tag: string, n: number) => `# ${tag}\n\n## Part\n\nMarker ${tag}-text. ${'The orchard pear trees flower in April and fruit in September. '.repeat(Math.ceil(n / 64))}\n`;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahkgonce-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { graph: { debounceMs: 0 } }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const pcId = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 100 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('knowledge jobs from work_next', () => {
  let W: Awaited<ReturnType<typeof mk>>, K: Awaited<ReturnType<typeof mk>>, KC: Awaited<ReturnType<typeof mk>>;
  beforeAll(async () => {
    W = await mk('once-writer', ['fs.list', 'fs.read', 'fs.create', 'fs.update']);
    const C = await mk('once-coord', []);
    K = await mk('once-curator', ['fs.list', 'fs.read']);
    KC = await mk('once-curator-compact', ['fs.list', 'fs.read'], true);
    const t = app.teams.create({ name: 'Orchard knowledge', goal: 'Index the orchard notes', members: [{ agent_id: C.id, role: 'coordinator' }, { agent_id: K.id, role: 'curator' }, { agent_id: KC.id, role: 'curator' }] }, sys);
    app.teams.start(t.id, sys);
  });

  it('a batch carries each note once in the text and once in the structured result', async () => {
    for (let i = 0; i < 8; i++) expect((await W.call('file_create', { path: `/vault/Orchard/Tree${i}.md`, content: note(`tree${i}`, 1500) })).isError).toBeFalsy();
    const r = (await job(K.call))!;
    const item = r.structuredContent.item;
    const paths = [item.input.path, ...item.input.batch.map((b: { path: string }) => b.path)];
    expect(paths.length).toBeGreaterThan(1);                                    // a batch, not one note
    for (const p of paths) {
      const tag = p.replace(/^.*\/(Tree\d)\.md$/, '$1').toLowerCase();
      expect(times(text(r), `Marker ${tag}-text.`), `text: ${p}`).toBe(1);
      expect(times(JSON.stringify(r.structuredContent), `Marker ${tag}-text.`), `structured: ${p}`).toBe(1);
    }
    expect(item.content).toBeUndefined();                                         // the framed copy is the text a client reads
    expect(text(r)).toContain('<note_data');
    expect(bytes(r)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
  });

  it('compact replies carry each note once too', async () => {
    for (let i = 0; i < 3; i++) await W.call('file_create', { path: `/vault/Pears/Pear${i}.md`, content: note(`pear${i}`, 1500) });
    const r = (await job(KC.call))!;
    const t = text(r);
    const item = r.structuredContent.item;
    for (const p of [item.input.path, ...item.input.batch.map((b: { path: string }) => b.path)]) {
      const tag = p.replace(/^.*\/((?:Tree|Pear)\d)\.md$/, '$1').toLowerCase();
      expect(times(t, `Marker ${tag}-text.`), p).toBe(1);
    }
  });

  it('a full batch with the claims a reindex carries stays under the limit: fewer jobs, the rest wait', async () => {
    app.db.prepare("UPDATE kg_jobs SET state='done' WHERE state IN ('queued','leased')").run();
    // Notes near the input cap, each section already holding many long claims.
    const big = (tag: string) => `# ${tag}\n\n${Array.from({ length: 12 }, (_, s) => `## Part ${s}\n\nMarker ${tag}-text-${s}. ${'Pear trees need cross pollination from a second variety nearby. '.repeat(30)}\n`).join('\n')}`;
    for (let i = 0; i < 4; i++) await W.call('file_create', { path: `/vault/Big/Note${i}.md`, content: big(`big${i}`) });
    const ids = (app.db.prepare("SELECT id FROM files WHERE path LIKE '%Big/Note%' AND deleted_at IS NULL").all() as { id: string }[]).map((f) => f.id);
    const claim = app.db.prepare("INSERT INTO kg_claims(id,subject_id,predicate,text,src_file,src_anchor,src_rev,quote,quote_hash,recorded_at,status,confidence) VALUES (?,'ent','has',?,?,?,'rev','q','qh',1,'accepted',0.9)");
    for (const f of ids) for (let s = 0; s < 12; s++) for (let c = 0; c < 30; c++) claim.run(`clm_${f}_${s}_${c}`, `Claim ${c} about part ${s}: ${'a long claim text that repeats '.repeat(15)}`, f, `part-${s}`);
    expect(ids).toHaveLength(4);
    const seen = new Set<string>();
    for (let n = 0; n < 8; n++) {
      const r = await job(K.call);
      if (!r) break;
      expect(bytes(r), `item ${n}`).toBeLessThanOrEqual(MAX_ITEM_BYTES);
      const item = r.structuredContent.item;
      for (const id of [item.job_id, ...item.input.batch.map((b: { job_id: string }) => b.job_id)]) { expect(seen.has(id)).toBe(false); seen.add(id); }
      for (const id of [item.job_id, ...item.input.batch.map((b: { job_id: string }) => b.job_id)]) app.db.prepare("UPDATE kg_jobs SET state='done' WHERE id=?").run(id);
    }
    expect(seen.size).toBe(4);                                                    // every note was handed out, none twice
  });

  it('one note with many short sections stays under the limit: each section counts its tags and field names', async () => {
    app.db.prepare("UPDATE kg_jobs SET state='done' WHERE state IN ('queued','leased')").run();
    const many = `# Many\n\n${Array.from({ length: 80 }, (_, s) => `## Short ${s}\n\nMarker many-${s}. ${'Quince '.repeat(55)}\n`).join('\n')}`;
    await W.call('file_create', { path: '/vault/Short/Many.md', content: many });
    const handed: string[] = [];
    for (let n = 0; n < 6; n++) {
      const r = await job(K.call);
      if (!r) break;
      expect(bytes(r), `item ${n}`).toBeLessThanOrEqual(MAX_ITEM_BYTES);
      const item = r.structuredContent.item;
      handed.push(...item.input.sections.map((s: { anchor: string }) => s.anchor));
      await K.call('graph_job_submit', { job_id: item.job_id, payload: {} });
    }
    expect(handed.length).toBeGreaterThan(0);
  });
});

describe('the hourly session cap', () => {
  it('stops a curator at 80 % of the cap for index jobs, so work_next says idle with jobs queued, and frees them when the next hour starts', async () => {
    const C = await mk('cap-coord', []);
    const K = await mk('cap-curator', ['fs.list', 'fs.read']);
    const W = await mk('cap-writer', ['fs.list', 'fs.read', 'fs.create']);
    const t = app.teams.create({ name: 'Cap knowledge', goal: 'Index the cap notes', members: [{ agent_id: C.id, role: 'coordinator' }, { agent_id: K.id, role: 'curator' }] }, sys);
    app.teams.start(t.id, sys);
    app.db.prepare("UPDATE kg_jobs SET state='done' WHERE state IN ('queued','leased')").run();
    await W.call('file_create', { path: '/vault/Cap/Apple.md', content: note('apple', 600) });
    const hour = Math.floor(Date.now() / 3600_000) * 3600_000;
    await K.call('session_whoami');                                               // its own session row exists once the cap is read
    app.graph.budgetRows(K.id, { type: 'index_note' } as never);
    // 47,900 of 60,000 used: index jobs (priority 2, 4 in a burst) may use only 48,000, so nothing fits.
    app.db.prepare("UPDATE kg_budgets SET tokens_cap=60000, used_tokens=47900, window_start=? WHERE scope='session' AND scope_ref=? AND period='hour'").run(hour, K.id);
    expect((await job(K.call))).toBeNull();
    expect(app.db.prepare("SELECT COUNT(*) n FROM kg_jobs WHERE state='queued' AND type='index_note'").get()).toMatchObject({ n: 1 });
    // The idle answer names the cap, its use and when it resets.
    const idle = (await K.call('work_next', { wait_seconds: 0 })).structuredContent;
    const reset = new Date(hour + 3600_000).toISOString().slice(0, 16).replace('T', ' ');
    expect(idle.status).toBe('idle');
    expect(idle.note).toContain("1 knowledge job waits for you, but your session's hourly cap leaves no room: 47,900 of 60,000 tokens used, and this work may use 48,000 (80 %");
    expect(idle.note).toContain(`It resets at ${reset} UTC`);
    // The vault's cap holds other curators' work too: it is named with its reset, never its figures.
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    app.db.prepare("UPDATE kg_budgets SET used_tokens=0 WHERE scope='session' AND scope_ref=? AND period='hour'").run(K.id);
    app.db.prepare("UPDATE kg_budgets SET used_tokens=tokens_cap, window_start=? WHERE scope='vault' AND period='day'").run(day);
    const vault = (await K.call('work_next', { wait_seconds: 0 })).structuredContent.note as string;
    expect(vault).toContain(`1 knowledge job waits for you, but the vault's daily cap leaves no room. It resets at ${new Date(day + 86_400_000).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
    expect(vault).not.toMatch(/200,000|used/);
    app.db.prepare("UPDATE kg_budgets SET used_tokens=0 WHERE scope='vault' AND period='day'").run();
    // The next clock hour: the window resets and the same job is handed out (the hub's wake asks the same question).
    app.db.prepare("UPDATE kg_budgets SET window_start=? WHERE scope='session' AND scope_ref=? AND period='hour'").run(hour - 3600_000, K.id);
    expect((await job(K.call))?.structuredContent.item.input.path).toBe('/vault/Cap/Apple.md');
  });

  it('says when every waiting job is outside the folders the curator may read, and stays plain when nothing waits', async () => {
    const C = await mk('reach-coord', []);
    const K = await mk('reach-curator', ['fs.list', 'fs.read'], false, 'path:/vault/Reach/Mine/**');
    const W = await mk('reach-writer', ['fs.list', 'fs.read', 'fs.create']);
    const t = app.teams.create({ name: 'Reach knowledge', goal: 'Index the reach notes', members: [{ agent_id: C.id, role: 'coordinator' }, { agent_id: K.id, role: 'curator' }] }, sys);
    app.teams.start(t.id, sys);
    app.db.prepare("UPDATE kg_jobs SET state='done' WHERE state IN ('queued','leased')").run();
    const plain = async () => { for (let i = 0; i < 10; i++) { const r = (await K.call('work_next', { wait_seconds: 0 })).structuredContent; if (r.status !== 'item') return r; await K.call('work_ack', { item_id: r.item.item_id }); } throw new Error('too many'); };
    expect((await plain()).note).toBe('Nothing new. Call work_next again.');
    await W.call('file_create', { path: '/vault/Reach/Other/Plum.md', content: note('plum', 600) });
    await W.call('file_create', { path: '/vault/Reach/Other/Quince.md', content: note('quince', 600) });
    const idle = await plain();
    expect(idle.status).toBe('idle');
    expect(idle.note).toContain('Note-indexing jobs wait, but none is in a folder you may read.');
    expect(idle.note).not.toMatch(/\d/);                                          // no count of work in folders it may not read
    // Over its cap, only the job in its own folder is counted, not the two it may not read.
    await W.call('file_create', { path: '/vault/Reach/Mine/Pear.md', content: note('reachpear', 600) });
    app.graph.budgetRows(K.id, { type: 'index_note' } as never);                 // its session row exists once the cap is read
    app.db.prepare("UPDATE kg_budgets SET tokens_cap=60000, used_tokens=60000, window_start=? WHERE scope='session' AND scope_ref=? AND period='hour'").run(Math.floor(Date.now() / 3600_000) * 3600_000, K.id);
    expect((await plain()).note).toContain("1 knowledge job waits for you, but your session's hourly cap leaves no room");
  });
});
