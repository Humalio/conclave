/**
 * The knowledge graph explorer's hub routes (design kg-explorer, revision 1): GET /api/graph/overview, /focus and /pair.
 * Admin only and read-only; active entities only, a merged id opens the entity it was merged into; invalidated claims never
 * count; conflicts are disputed or source_changed claims. Scale: a uniform 5,000-entity graph, a hub entity with 3,000
 * neighbours and one giant community keep the 25-node cap, the 200-candidate rule, 50 KB and a bounded time.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildApp, type App } from '../src/app.js';
import { firstSentence } from '../src/graph/explorer.js';
import { adminLogin, testConfig } from './hub.js';

let app: App, base = '', cookie = '';
const timings: string[] = [];

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'ah-kg-explorer-')), vaultDir = join(root, 'vault'); mkdirSync(vaultDir);
  app = await buildApp(testConfig(root, { vaultDir, graph: { debounceMs: 0, verifyRate: 0 } }));
  await app.store.ready; await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie } = await adminLogin(base));
});
afterAll(async () => {
  if (timings.length) console.log(`kg explorer timings (this PC):\n  ${timings.join('\n  ')}`);
  await app?.close();
});

const get = async (url: string, label?: string) => {
  const t = performance.now();
  const r = await app.fastify.inject({ method: 'GET', url, headers: { cookie } });
  const ms = performance.now() - t;
  if (label) timings.push(`${label}: ${ms.toFixed(0)} ms, ${(r.body.length / 1024).toFixed(1)} KB`);
  expect(r.statusCode, r.body).toBe(200);
  return { body: r.json() as any, bytes: r.body.length, ms };
};

function reset(): void {
  for (const t of ['kg_claims', 'kg_relations', 'kg_entities', 'kg_communities', 'kg_community_members', 'kg_community_links', 'kg_summaries', 'kg_flags', 'files', 'projects'])
    app.db.prepare(`DELETE FROM ${t}`).run();
}
let at = 1;
const ent = (id: string, name: string, type: string | null = 'idea', status = 'active', merged: string | null = null) =>
  app.db.prepare('INSERT INTO kg_entities(id,name,type,status,merged_into,created_at) VALUES (?,?,?,?,?,0)').run(id, name, type, status, merged);
const claim = (id: string, s: string, o: string | null, status = 'accepted', o2: { file?: string; quote?: string; text?: string; objectText?: string; at?: number } = {}) =>
  app.db.prepare(`INSERT INTO kg_claims(id,subject_id,object_id,object_text,predicate,text,src_file,src_anchor,src_rev,quote,quote_hash,recorded_at,status,confidence)
    VALUES (?,?,?,?,'relates to',?,?,'#a','rev1',?,'qh',?,?,0.8)`).run(id, s, o, o2.objectText ?? null, o2.text ?? `${s} relates to ${o ?? o2.objectText}`, o2.file ?? 'fil_a', o2.quote ?? `quote ${id}`, o2.at ?? at++, status);
const rel = (id: string, a: string, b: string) => app.db.prepare('INSERT INTO kg_relations(id,src_entity,dst_entity,kind) VALUES (?,?,?,?)').run(id, a, b, 'relates_to');
const bulk = (f: () => void) => { app.db.exec('BEGIN'); try { f(); app.db.exec('COMMIT'); } catch (e) { app.db.exec('ROLLBACK'); throw e; } };

describe('the explorer routes on a small graph', () => {
  beforeAll(() => {
    reset();
    // Two invented clusters, each from its own note, with one relation between them.
    ent('e-ada', 'Ada Quill', 'person'); ent('e-eng', 'Difference Loom', 'machine'); ent('e-note', 'Notes on the Loom', 'paper');
    ent('e-old', 'A. Quill', 'person', 'merged', 'e-ada'); ent('e-gone', 'Retired idea', 'idea', 'rejected');
    ent('e-x1', 'Tide Clock', 'machine'); ent('e-x2', 'Harbour Survey', 'paper'); ent('e-x3', 'Mira Vos', 'person');
    claim('c1', 'e-ada', 'e-eng'); claim('c2', 'e-eng', 'e-ada');
    claim('c3', 'e-ada', 'e-note', 'disputed');
    claim('c4', 'e-note', 'e-eng', 'source_changed');
    for (const id of ['c5', 'c6', 'c7']) claim(id, 'e-ada', 'e-eng', 'invalidated');
    claim('c8', 'e-ada', null, 'accepted', { objectText: 'born in a port town' });
    claim('c9', 'e-ada', 'e-gone');
    claim('c10', 'e-x1', 'e-x2', 'accepted', { file: 'fil_b' }); claim('c11', 'e-x2', 'e-x3', 'accepted', { file: 'fil_b' }); claim('c12', 'e-x3', 'e-x1', 'accepted', { file: 'fil_b' });
    rel('r1', 'e-ada', 'e-eng'); rel('r2', 'e-ada', 'e-note'); rel('r3', 'e-note', 'e-eng');
    rel('r4', 'e-x1', 'e-x2'); rel('r5', 'e-x2', 'e-x3'); rel('r6', 'e-x3', 'e-x1'); rel('r7', 'e-eng', 'e-x1');
    app.db.prepare("INSERT INTO kg_flags(id,file_id,cause_file,cause_rev,kind,status,evidence_claims,created_at) VALUES ('flg_1','fil_a','fil_a','rev1','contradiction','open','[\"c3\"]',1)").run();
    app.graph.ext.refresh(Date.now());
  });

  it('are admin only', async () => {
    for (const url of ['/api/graph/overview', '/api/graph/focus?entity=e-ada', '/api/graph/pair?a=e-ada&b=e-eng'])
      expect((await app.fastify.inject({ method: 'GET', url })).statusCode, url).toBe(401);
  });

  it('builds the community map in the same refresh as the communities', () => {
    const members = app.db.prepare('SELECT entity_id, community_id FROM kg_community_members ORDER BY entity_id').all() as { entity_id: string; community_id: string }[];
    const communities = app.db.prepare('SELECT id, entity_ids FROM kg_communities').all() as { id: string; entity_ids: string }[];
    expect(members.length).toBe(communities.reduce((n, c) => n + JSON.parse(c.entity_ids).length, 0));
    for (const c of communities) for (const e of JSON.parse(c.entity_ids)) expect(members.find((m) => m.entity_id === e)?.community_id).toBe(c.id);
    expect(app.db.prepare('SELECT weight FROM kg_community_links').all()).toEqual([{ weight: 1 }]);
  });

  it('overview: communities with a label, size, conflicts and the entity a bubble opens on, and the relations between them', async () => {
    const { body } = await get('/api/graph/overview');
    expect(body.other).toBeNull();
    expect(body.communities).toHaveLength(2);
    const loom = body.communities.find((c: any) => c.entity === 'e-ada');
    expect(loom).toMatchObject({ label: 'Ada Quill, Difference Loom', size: 3, conflicts: 2 });
    expect(Object.keys(loom).sort()).toEqual(['conflicts', 'entity', 'id', 'label', 'size']);
    expect(body.links).toEqual([{ a: expect.any(String), b: expect.any(String), weight: 1 }]);
    // A current summary's first sentence wins, cut at 60 characters.
    app.db.prepare("INSERT INTO kg_summaries(id,scope,scope_ref,text,source_revs_hash,status,created_at) VALUES ('sum_1','community',?,?,'h','current',1)")
      .run(loom.id, '# Early mechanical computing and the people who described it in their notebooks. More.');
    const again = (await get('/api/graph/overview')).body.communities.find((c: any) => c.id === loom.id);
    expect(again.label).toBe('Early mechanical computing and the people who described it…');
    expect(again.label.length).toBeLessThanOrEqual(60);
  });

  it('focus: a merged id opens its entity; ranked by conflicts then claims; inactive entities and invalidated claims left out', async () => {
    const { body } = await get('/api/graph/focus?entity=e-old');
    expect(body.center).toMatchObject({ id: 'e-ada', name: 'Ada Quill', type: 'person', resolved_from: 'e-old', links: 2, claims: 4, conflicts: 1 });
    expect(body.center.facts).toEqual([expect.objectContaining({ id: 'c8', object_text: 'born in a port town', status: 'accepted' })]);
    expect(body.center.communities).toEqual([{ id: expect.any(String), label: expect.any(String) }]);
    expect(body.nodes).toEqual([
      { id: 'e-note', name: 'Notes on the Loom', type: 'paper', ring: 1, via: null, claims: 1, conflicts: 1 },
      { id: 'e-eng', name: 'Difference Loom', type: 'machine', ring: 1, via: null, claims: 2, conflicts: 0 },
    ]);
    expect(body.pairs).toEqual([{ a: 'e-ada', b: 'e-note', claims: 1, worst: 'disputed' }, { a: 'e-ada', b: 'e-eng', claims: 2, worst: 'accepted' }]);
    expect(body.folds).toEqual([]);
    expect((await get('/api/graph/focus?entity=e-ada&conflicts=1')).body.nodes.map((n: any) => n.id)).toEqual(['e-note']);
  });

  it('focus with 2 hops draws ring 2 through the ring-1 node it came from', async () => {
    const { body } = await get('/api/graph/focus?entity=e-ada&hops=2');
    // e-x1 is linked to the Loom by a relation only, not by a claim: rings follow claims, so ring 2 is empty here.
    expect(body.nodes.filter((n: any) => n.ring === 2)).toEqual([]);
    app.db.prepare("INSERT INTO kg_claims(id,subject_id,object_id,predicate,text,src_file,src_anchor,src_rev,quote,quote_hash,recorded_at,status,confidence) VALUES ('c13','e-eng','e-x1','drives','t','fil_b','#a','r','q','qh',99,'proposed',0.5)").run();
    const two = (await get('/api/graph/focus?entity=e-ada&hops=2')).body;
    expect(two.nodes.find((n: any) => n.ring === 2)).toEqual({ id: 'e-x1', name: 'Tide Clock', type: 'machine', ring: 2, via: 'e-eng', claims: 1, conflicts: 0 });
    expect(two.pairs).toContainEqual({ a: 'e-eng', b: 'e-x1', claims: 1, worst: 'proposed' });
    app.db.prepare("DELETE FROM kg_claims WHERE id='c13'").run();
  });

  it('pair: both directions, newest first, invalidated left out, with the flag to open for a conflict', async () => {
    const { body } = await get('/api/graph/pair?a=e-eng&b=e-old');
    expect(body.a).toEqual({ id: 'e-eng', name: 'Difference Loom', type: 'machine' });
    expect(body.b.id).toBe('e-ada');
    expect(body.claims.map((c: any) => c.id)).toEqual(['c2', 'c1']);
    expect(body.more).toBe(false);
    expect(Object.keys(body.claims[0]).sort()).toEqual(['at', 'by', 'confidence', 'flag', 'id', 'object', 'object_id', 'predicate', 'quote', 'src', 'status', 'subject', 'subject_id', 'text', 'valid_from', 'valid_to']);
    expect(body.claims[0]).toMatchObject({ subject: 'Difference Loom', subject_id: 'e-eng', predicate: 'relates to', object: 'Ada Quill', object_id: 'e-ada', flag: null });
    expect(body.claims[0].src).toEqual({ path: null, anchor: '#a', rev: 'rev1' });
    expect((await get('/api/graph/pair?a=e-ada&b=e-note')).body.claims[0]).toMatchObject({ id: 'c3', status: 'disputed', flag: 'flg_1' });
  });

  it('entity mode (no b): every live claim of the entity, text objects by their text, inactive ends and invalidated claims left out', async () => {
    const { body } = await get('/api/graph/pair?a=e-old');
    expect(body.a.id).toBe('e-ada');
    expect(body.b).toBeNull();
    expect(body.claims.map((c: any) => c.id).sort()).toEqual(['c1', 'c2', 'c3', 'c8']);
    expect(body.claims.find((c: any) => c.id === 'c8')).toMatchObject({ subject: 'Ada Quill', object: 'born in a port town', object_id: null, flag: null });
    expect(body.claims.find((c: any) => c.id === 'c3')).toMatchObject({ object: 'Notes on the Loom', status: 'disputed', flag: 'flg_1' });
    expect(body.more).toBe(false);
  });

  it('a project filter keeps only claims from that project\'s notes', async () => {
    app.db.prepare("INSERT INTO projects(id,key,name,kind,created_by_kind,created_at,updated_at) VALUES ('prj_loom','LOOM','Loom','research','operator',1,1)").run();
    app.db.prepare("INSERT INTO files(id,path,created_at,updated_at) VALUES ('fil_p','Projects/Loom/notes.md',1,1),('fil_a','Other/a.md',1,1)").run();
    app.db.prepare("INSERT INTO kg_claims(id,subject_id,object_id,predicate,text,src_file,src_anchor,src_rev,quote,quote_hash,recorded_at,status,confidence) VALUES ('c14','e-ada','e-eng','built','t','fil_p','#a','r','q','qh',100,'accepted',0.9)").run();
    const focus = (await get('/api/graph/focus?entity=e-ada&project=prj_loom')).body;
    expect(focus.nodes).toEqual([expect.objectContaining({ id: 'e-eng', claims: 1 })]);
    const pair = (await get('/api/graph/pair?a=e-ada&b=e-eng&project=prj_loom')).body;
    expect(pair.claims.map((c: any) => c.id)).toEqual(['c14']);
    expect(pair.claims[0].src.path).toMatch(/Projects\/Loom\/notes\.md$/);
    expect((await app.fastify.inject({ method: 'GET', url: '/api/graph/focus?entity=e-ada&project=prj_none', headers: { cookie } })).statusCode).toBe(404);
  });

  it('an unknown or inactive entity is not found, and the routes take no unknown parameters', async () => {
    for (const url of ['/api/graph/focus?entity=e-none', '/api/graph/focus?entity=e-gone', '/api/graph/pair?a=e-ada&b=e-gone'])
      expect((await app.fastify.inject({ method: 'GET', url, headers: { cookie } })).statusCode, url).toBe(404);
    expect((await app.fastify.inject({ method: 'GET', url: '/api/graph/focus?entity=e-ada&hops=3', headers: { cookie } })).statusCode).toBe(400);
  });

  it('takes a community label from the first sentence of a summary', () => {
    expect(firstSentence('## Tide work\nSecond line.')).toBe('Tide work');
    expect(firstSentence('- The harbour group. It also surveys.')).toBe('The harbour group.');
  });
});

describe('the explorer at scale', () => {
  const TYPES = ['person', 'paper', 'machine', 'place'];

  it('a uniform 5,000-entity graph: overview and focus stay capped, small and fast', async () => {
    reset();
    bulk(() => {
      for (let i = 0; i < 5000; i++) ent(`u${i}`, `Uniform ${i}`, TYPES[i % 4]);
      for (let i = 0; i < 5000; i++) for (const step of [1, 7, 31]) {
        const j = (i + step) % 5000;
        claim(`uc${i}-${step}`, `u${i}`, `u${j}`, (i + step) % 97 === 0 ? 'disputed' : 'accepted', { file: `fil_u${Math.floor(i / 25)}` });
        rel(`ur${i}-${step}`, `u${i}`, `u${j}`);
      }
    });
    const t = performance.now();
    app.graph.ext.refresh(Date.now());
    timings.push(`refresh with the community map, 5,000 entities: ${(performance.now() - t).toFixed(0)} ms`);
    const overview = await get('/api/graph/overview', 'overview, 5,000 entities');
    expect(overview.body.communities.length).toBeLessThanOrEqual(40);
    expect(overview.bytes).toBeLessThan(50_000);
    expect(overview.ms).toBeLessThan(3000);
    const one = await get('/api/graph/focus?entity=u0', 'focus 1 hop, 5,000 entities');
    expect(one.body.nodes).toHaveLength(6);
    const two = await get('/api/graph/focus?entity=u0&hops=2', 'focus 2 hops, 5,000 entities');
    expect(two.body.nodes.length).toBeLessThanOrEqual(25);
    expect(two.body.nodes.filter((n: any) => n.ring === 2).every((n: any) => two.body.nodes.some((m: any) => m.ring === 1 && m.id === n.via))).toBe(true);
    expect(two.bytes).toBeLessThan(50_000);
    expect(two.ms).toBeLessThan(3000);
  }, 120_000);

  it('a hub with 3,000 neighbours: 25 nodes, the rest folded per type, and ring 2 grown only from the top-ranked ring-1 nodes', async () => {
    reset();
    bulk(() => {
      ent('hub', 'Central Archive', 'place');
      for (let i = 0; i < 3000; i++) { ent(`h${i}`, `Neighbour ${String(i).padStart(4, '0')}`, TYPES[i % 4]); claim(`hc${i}`, 'hub', `h${i}`); }
      // h0, h1 and h2 rank first by conflicts (3, 2, 1). h0 and h1 have 150 leaves each, so the 200 candidates are h0's 150 and
      // h1's first 50; h2's leaves have more claims and would outrank them, but are never candidates.
      for (const [h, n] of [['h0', 3], ['h1', 2], ['h2', 1]] as const) for (let k = 0; k < n; k++) claim(`hx${h}-${k}`, h, 'hub', 'disputed');
      for (const [h, claims] of [['h0', 1], ['h1', 2], ['h2', 5]] as const) for (let k = 0; k < 150; k++) {
        ent(`${h}-l${k}`, `Leaf ${h} ${String(k).padStart(3, '0')}`, 'paper');
        for (let c = 0; c < claims; c++) claim(`${h}-lc${k}-${c}`, h, `${h}-l${k}`);
      }
      for (let k = 0; k < 60; k++) claim(`hp${k}`, 'hub', 'h0', 'accepted', { quote: 'q'.repeat(1000), text: 't'.repeat(1000) });
    });
    const one = await get('/api/graph/focus?entity=hub', 'focus 1 hop, hub with 3,000 neighbours');
    expect(one.body.nodes).toHaveLength(25);
    expect(one.body.nodes.slice(0, 3).map((n: any) => n.id)).toEqual(['h0', 'h1', 'h2']);
    expect(one.body.folds.reduce((n: number, f: any) => n + f.count, 0)).toBe(2975);
    expect(one.body.folds.map((f: any) => f.type).sort()).toEqual([...TYPES].sort());
    expect(one.bytes).toBeLessThan(50_000);
    expect(one.ms).toBeLessThan(3000);

    const two = await get('/api/graph/focus?entity=hub&hops=2', 'focus 2 hops, hub with 3,000 neighbours');
    const ring1 = two.body.nodes.filter((n: any) => n.ring === 1), ring2 = two.body.nodes.filter((n: any) => n.ring === 2);
    expect(ring1).toHaveLength(15);
    expect(ring2).toHaveLength(10);
    expect(new Set(ring2.map((n: any) => n.via))).toEqual(new Set(['h1']));        // h1's leaves (2 claims) outrank h0's (1)
    expect(ring2.map((n: any) => n.id)).toEqual(Array.from({ length: 10 }, (_, k) => `h1-l${149 - k}`)); // ties: newest first
    expect(two.body.nodes.some((n: any) => String(n.id).startsWith('h2-'))).toBe(false); // past the 200 candidates
    expect(two.bytes).toBeLessThan(50_000);
    expect(two.ms).toBeLessThan(3000);

    const page = (await get('/api/graph/focus?entity=hub&type=machine&offset=25')).body;
    expect(page.nodes).toHaveLength(25);
    expect(page.nodes.every((n: any) => n.type === 'machine' && n.ring === 1)).toBe(true);
    expect(page.folds).toEqual([{ type: 'machine', count: 750 - 50 }]);

    const pair = await get('/api/graph/pair?a=hub&b=h0', 'pair with 61 claims and 1,000-character quotes');
    expect(pair.body.claims).toHaveLength(50);
    expect(pair.body.more).toBe(true);
    expect(pair.body.claims[0].quote).toHaveLength(400);
    expect(pair.body.claims[0].quote.endsWith('…')).toBe(true);
    expect(pair.body.claims[0].text).toHaveLength(250);
    expect(pair.bytes).toBeLessThan(50_000);
  }, 120_000);

  it('past 40 communities the rest fold into other: groups, entities and conflicts', async () => {
    reset();
    bulk(() => {
      for (let c = 0; c < 42; c++) for (let k = 0; k < (c < 40 ? 4 : 2); k++) {
        ent(`m${c}-${k}`, `Member ${c} ${k}`);
        app.db.prepare('INSERT INTO kg_community_members(entity_id, community_id) VALUES (?, ?)').run(`m${c}-${k}`, `com_${String(c).padStart(2, '0')}`);
      }
      claim('mc1', 'm40-0', 'm40-1', 'disputed'); claim('mc2', 'm41-0', 'm41-1', 'source_changed'); claim('mc3', 'm41-1', 'm41-0');
    });
    const { body } = await get('/api/graph/overview');
    expect(body.communities).toHaveLength(40);
    expect(body.communities.every((c: any) => c.size === 4)).toBe(true);
    expect(body.other).toEqual({ groups: 2, entities: 4, conflicts: 2 });
  });

  it('one giant community: the overview reads the precomputed map', async () => {
    reset();
    bulk(() => {
      for (let i = 0; i < 3000; i++) {
        ent(`g${i}`, `Giant ${i}`, TYPES[i % 4]);
        app.db.prepare("INSERT INTO kg_community_members(entity_id, community_id) VALUES (?, 'com_giant')").run(`g${i}`);
        if (i) claim(`gc${i}`, `g${i}`, 'g0', i % 50 === 0 ? 'source_changed' : 'accepted');
      }
    });
    const overview = await get('/api/graph/overview', 'overview, one community of 3,000');
    expect(overview.body.communities).toEqual([{ id: 'com_giant', label: 'Giant 0, Giant 1', size: 3000, conflicts: 59, entity: 'g0' }]);
    expect(overview.ms).toBeLessThan(3000);
    const focus = await get('/api/graph/focus?entity=g0&hops=2', 'focus 2 hops on the giant community\'s centre');
    expect(focus.body.nodes).toHaveLength(25);
    expect(focus.body.nodes.slice(0, 3).every((n: any) => n.conflicts === 1)).toBe(true);
    expect(focus.ms).toBeLessThan(3000);
  }, 120_000);
});
