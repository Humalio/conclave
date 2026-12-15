/**
 * The knowledge graph explorer's map (designs/kg-explorer.md and its revision 1; Knowledge → Graph). Runs the explorer's own layout code
 * from public/app.js on fixtures shaped like the hub's /api/graph/overview and /api/graph/focus answers: a normal entity, a hub entity
 * with 3,000 neighbours, and one giant community. Checks the 25-node cap, the stable rings, one line per pair and its style, hit-testing,
 * the keyboard order and the address state.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from: string, to: string) => { const i = js.indexOf(from); expect(i, from).toBeGreaterThan(-1); const j = js.indexOf(to, i); expect(j, to).toBeGreaterThan(i); return js.slice(i, j); };
const src = cut('const KGX_TYPES =', '\n/* ---- drawing ---- */');
const K = new Function(`${src}\nreturn { KGX_TYPES, KGX_MAX, kgxType, kgxState, kgxArg, kgxFocusUrl, kgxPack, kgxRings, kgxLine, kgxHit, kgxScene, kgxOrder };`)() as any;

const TYPES = ['paper', 'experiment', 'request', 'folder', 'goal', 'dataset'];
const node = (n: number, extra: object = {}) => ({ id: `ent_${String(n).padStart(4, '0')}`, name: `Entity ${n}`, type: TYPES[n % TYPES.length], ring: 1, claims: 1 + (n % 5), conflicts: n % 7 === 0 ? 1 : 0, ...extra });
const NORMAL = {
  center: { id: 'ent_me', name: 'Ada Example', type: 'Person', links: 48, conflicts: 3, communities: [{ id: 'c1', label: 'Research' }], facts: [] },
  nodes: [...Array.from({ length: 9 }, (_, n) => node(n)), node(20, { ring: 2, via: 'ent_0001' }), node(21, { ring: 2, via: 'ent_0002' })],
  folds: [{ type: 'paper', count: 12 }, { type: 'experiment', count: 31 }],
  pairs: [{ a: 'ent_me', b: 'ent_0001', claims: 4, worst: 'accepted' }, { a: 'ent_me', b: 'ent_0002', claims: 2, worst: 'disputed' },
    { a: 'ent_me', b: 'ent_0003', claims: 1, worst: 'proposed' }, { a: 'ent_me', b: 'ent_0004', claims: 1, worst: 'source_changed' },
    { a: 'ent_0001', b: 'ent_0020', claims: 1, worst: 'accepted' }, { a: 'ent_me', b: 'ent_gone', claims: 3, worst: 'accepted' }],
};
// A hub entity with about 3,000 neighbours: the hub returns its top 25 and folds the rest; the console never draws more than 25 even
// if an answer carried more.
const HUB = { center: { id: 'ent_hub', name: 'Vault root', type: 'folder', links: 3000, conflicts: 0 },
  nodes: Array.from({ length: 3000 }, (_, n) => node(n)), folds: TYPES.map((type) => ({ type, count: 495 })), pairs: Array.from({ length: 3000 }, (_, n) => ({ a: 'ent_hub', b: node(n).id, claims: 1, worst: 'accepted' })) };

describe('the graph explorer map', () => {
  it('keeps the address state: entity, hops, conflicts, project, view, type page and the selected line', () => {
    const s = K.kgxState('graph?e=ent_me&h=2&c=1&p=prj_1&t=papers&o=25&a=ent_me&b=ent_0001');
    expect(s).toEqual({ e: 'ent_me', h: 2, c: true, p: 'prj_1', v: '', t: 'papers', o: 25, a: 'ent_me', b: 'ent_0001' });
    expect(K.kgxArg(s)).toBe('graph?e=ent_me&h=2&c=1&p=prj_1&t=papers&o=25&a=ent_me&b=ent_0001');
    expect(K.kgxArg(K.kgxState('graph'))).toBe('graph');
    // The same explorer on Overview keeps its state in Overview's own address.
    expect(K.kgxArg(K.kgxState('health?e=ent_me&h=2'), 'health')).toBe('health?e=ent_me&h=2');
    expect(K.kgxArg(K.kgxState('health'), 'health')).toBe('health');
    expect(K.kgxState('graph?e=<script>&h=9').e).toBe('');
    expect(K.kgxState('graph?e=x&h=9').h).toBe(1);
    expect(K.kgxFocusUrl(s)).toBe('/graph/focus?entity=ent_me&hops=2&conflicts=1&project=prj_1&type=papers&offset=25'); // the type as the hub stores it: it filters on it exactly
    expect(K.kgxState('graph?e=x&t=<b>').t).toBe('');
    expect(K.kgxType('Experiments')).toBe('experiment');
    expect(K.kgxType('People')).toBe('person');
    expect(K.kgxType('spaceship')).toBe('other');
  });

  it('draws at most 25 nodes around an entity, even for a hub with 3,000 neighbours, and offers the rest as fold chips', () => {
    expect(K.KGX_MAX).toBe(25);
    const scene = K.kgxScene(HUB, { t: '' });
    expect(scene.nodes).toHaveLength(25);
    expect(scene.lines).toHaveLength(25); // a line only where both ends are drawn
    expect(scene.rings[0]).toBeGreaterThan(150); // the ring grows with the node count
    expect(scene.nodes.filter((n: any) => !n.named).length).toBeGreaterThan(0); // a crowded slice names on hover or focus only
    expect(scene.chips.map((c: any) => c.label)).toEqual(expect.arrayContaining(['+495 papers', '+495 experiments']));
    const normal = K.kgxScene(NORMAL, { t: '' });
    expect(normal.nodes).toHaveLength(11);
    expect(normal.lines).toHaveLength(5); // the pair to an entity not on the map is left out
    expect(normal.chips.map((c: any) => c.label)).toEqual(['+12 papers', '+31 experiments']);
  });

  it('puts each entity in its type\'s fixed slice, on its ring, in the same place every time', () => {
    const a = K.kgxRings(NORMAL), b = K.kgxRings({ ...NORMAL, nodes: [...NORMAL.nodes].reverse() });
    for (const n of a.nodes) {
      const m = b.byId.get(n.id);
      expect([m.x, m.y]).toEqual([n.x, n.y]);
      const present = K.KGX_TYPES.filter((t: string) => a.nodes.some((m: any) => m.t === t) || NORMAL.folds.some((f) => f.type === t));
      const slice = (Math.PI * 2) / present.length, i = present.indexOf(n.t);
      expect(i, n.id).toBeGreaterThan(-1);
      const from = -Math.PI / 2 + i * slice, angle = Math.atan2(n.y, n.x);
      const inSlice = ((angle - from) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      expect(inSlice, n.id).toBeLessThanOrEqual(slice);
      expect(Math.abs(Math.hypot(n.x, n.y) - (n.ring === 1 ? 150 : 250)), n.id).toBeLessThanOrEqual(22);
      expect(n.named, n.id).toBe(n.ring === 1); // room for every name here
    }
    expect(a.byId.get('ent_0020').ring).toBe(2);
    expect(a.labels.map((l: any) => l.text)).toEqual(expect.arrayContaining(['REQUESTS', 'FOLDERS', 'GOALS']));
    expect(a.labels.map((l: any) => l.text)).not.toContain('PAPERS'); // named by its fold chip instead
  });

  it('styles a line by its worst status and its claim count', () => {
    expect(K.kgxLine({ worst: 'accepted', claims: 1 })).toEqual({ color: 'line-2', dash: [], width: 2.1 });
    expect(K.kgxLine({ worst: 'accepted', claims: 30 }).width).toBeGreaterThan(K.kgxLine({ worst: 'accepted', claims: 2 }).width);
    expect(K.kgxLine({ worst: 'accepted', claims: 100000 }).width).toBe(6);
    expect(K.kgxLine({ worst: 'proposed', claims: 9 })).toEqual({ color: 'faint', dash: [2, 3], width: 1 });
    expect(K.kgxLine({ worst: 'source_changed', claims: 1 })).toMatchObject({ color: 'warn', dash: [6, 4] });
    expect(K.kgxLine({ worst: 'disputed', claims: 1 })).toMatchObject({ color: 'bad', dash: [6, 4] });
  });

  it('finds the node, fold chip or line under the pointer from the computed positions', () => {
    const scene = K.kgxScene(NORMAL, { t: '' });
    for (const c of scene.chips) c.w = 80; // set by drawing
    const n = scene.byId.get('ent_0002');
    expect(K.kgxHit(scene, n.x + 2, n.y - 2)).toEqual({ kind: 'node', item: n });
    expect(K.kgxHit(scene, 0, 0).item.id).toBe('ent_me');
    const chip = scene.chips[0];
    expect(K.kgxHit(scene, chip.x + 30, chip.y)).toMatchObject({ kind: 'chip', item: { type: 'paper' } });
    const mid = { x: n.x * 0.5, y: n.y * 0.5 };
    expect(K.kgxHit(scene, mid.x + 3, mid.y)).toMatchObject({ kind: 'line', item: { ids: ['ent_me', 'ent_0002'], worst: 'disputed' } });
    expect(K.kgxHit(scene, 900, 900)).toBeNull();
  });

  it('orders the nodes for Tab clockwise from the top', () => {
    const scene = K.kgxScene(NORMAL, { t: '' });
    const order = K.kgxOrder(scene), turn = (p: any) => ((Math.atan2(p.y, p.x) + Math.PI / 2) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    expect(order).toHaveLength(scene.nodes.length);
    for (let i = 1; i < order.length; i++) expect(turn(order[i]) + 1e-9).toBeGreaterThanOrEqual(turn(order[i - 1]));
  });

  it('a type page uses the whole circle for that type', () => {
    const papers = { ...NORMAL, nodes: Array.from({ length: 25 }, (_, n) => node(n * 6)), folds: [{ type: 'paper', count: 40 }] };
    const scene = K.kgxScene(papers, { t: 'Paper' });
    expect(scene.nodes).toHaveLength(25);
    const angles = scene.nodes.map((p: any) => Math.atan2(p.y, p.x));
    expect(Math.max(...angles) - Math.min(...angles)).toBeGreaterThan(Math.PI); // spread around, not squeezed into one slice
    expect(scene.chips).toHaveLength(1);
  });

  it('packs the overview bubbles without overlap, the giant community in the middle, area by entity count', () => {
    const comms = [{ id: 'giant', label: 'Everything', size: 48000, conflicts: 9 }, ...Array.from({ length: 39 }, (_, n) => ({ id: 'c' + n, label: 'Group ' + n, size: 5 + n * 3, conflicts: n % 4 }))];
    const packed = K.kgxPack(comms);
    expect(packed).toHaveLength(40);
    expect(packed[0]).toMatchObject({ id: 'giant', x: 0, y: 0 });
    for (let i = 0; i < packed.length; i++) for (let j = i + 1; j < packed.length; j++) {
      const p = packed[i], q = packed[j];
      expect(Math.hypot(p.x - q.x, p.y - q.y), `${p.id}/${q.id}`).toBeGreaterThanOrEqual(p.r + q.r);
    }
    expect(packed[0].r).toBeGreaterThan(packed.at(-1).r);
    expect(K.kgxPack(comms.slice().reverse()).map((b: any) => [b.id, b.x, b.y])).toEqual(packed.map((b: any) => [b.id, b.x, b.y])); // computed the same way every time
    expect(K.kgxHit({ kind: 'overview', bubbles: packed }, 1, 1)).toMatchObject({ kind: 'bubble', item: { id: 'giant' } });
  });

  it('has one fixed colour per entity type, used by the canvas and the legend', () => {
    for (const t of K.KGX_TYPES) expect(css, t).toMatch(new RegExp(`--kgx-${t}:#[0-9a-f]{6}`));
    expect(js).toContain("c.fillStyle = center ? col('accent') : col('kgx-' + n.t)");
  });

  it('opens a conflict on its review page, has no Accept button, and keeps Knowledge → Graph addressable', () => {
    const panel = cut('const KGX = { cache:', 'async function kgGraph(');
    expect(panel).toContain('data-kgx-flag');
    expect(js).toContain("openD('knowledge', 'flags/' + x.dataset.kgxFlag)");
    expect(cut('async function kgGraph(', '\n/* "also …"')).not.toMatch(/>Accept</);
    expect(js).toContain("/^(graph|health)\\?[A-Za-z0-9_=&%.:~-]{0,600}$/.test(a)");
    expect(js).toContain("if (page === 'health' && entity) return knowledgeView('graph?e=' + encodeURIComponent(entity));");
  });
});
