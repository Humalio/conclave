/**
 * The graph explorer's Claims view (designs/kg-explorer.md, View 3, with revision 1): the map's selection as a real table. Runs the
 * explorer's own code from public/app.js: rows from both hub answers (an entity's claims and one link's claims), invalidated claims
 * left out, object_text shown as the object, Only conflicts, sorting with aria-sort, the shared address and the phone default.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from: string, to: string) => { const i = js.indexOf(from); expect(i, from).toBeGreaterThan(-1); const j = js.indexOf(to, i); expect(j, to).toBeGreaterThan(i); return js.slice(i, j); };
const state = cut('const KGX_TYPES =', '\n/** Circle packing');
const panel = cut('const KGX_STATUS =', '\n/** "This entity"');
const claims = cut('/* ---- Claims view', '\n/** Knowledge → Graph:');
const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const K = new Function('esc', 'pill', 'cap', 'vlHref', 'agLabel', 'ago', 'fmt', 'overline', 'none', 'ic', 'api',
  `const KGX = { cache: new Map(), trail: [] }; const kgxGet = (p) => api(p);\n${state}\n${panel}\n${claims}\nreturn { KGX_SORT, kgxState, kgxArg, kgxRow, kgxRows, kgxTable, kgxClaimsView };`)(
  esc, (l: string, tone: string) => `<span class="pill ${tone}">${l}</span>`, (t: string) => t.charAt(0).toUpperCase() + t.slice(1),
  (p: string, a: string) => `#vault/${p}${a ? '#' + a : ''}`, (id: string) => id, () => '2 d', String, (t: string, n?: number) => `<h4>${t}${n === undefined ? '' : ' · ' + n}</h4>`,
  (_i: string, t: string) => `<p>${t}</p>`, () => '', async (p: string) => { CALLS.push(p); return /[?&]b=/.test(p) ? PAIR : HOOD; }) as any;
const CALLS: string[] = [];

// /graph/pair?a= (entity mode): an entity's claims. Older neighborhood-shaped rows still map; one object_text fact, one invalidated claim.
const HOOD = { entity: { id: 'ent_me', name: 'Ada Example' }, claims: [
  { id: 'c1', predicate: 'works_on', status: 'accepted', subject_id: 'ent_me', subject_name: 'Ada Example', object_id: 'ent_pa', object_name: 'Paper A', path: '/vault/Notes/Paper A.md', anchor: 'scope' },
  { id: 'c2', predicate: 'retains', status: 'disputed', subject_id: 'ent_me', subject_name: 'Ada Example', object_id: 'ent_et', object_name: 'ET-A13', path: '/vault/Notes/Retention.md', anchor: '' },
  { id: 'c3', predicate: 'based_in', status: 'proposed', subject_id: 'ent_me', subject_name: 'Ada Example', object_id: null, object_name: null, object_text: 'Donostia', path: null },
  { id: 'c4', predicate: 'old_fact', status: 'invalidated', subject_id: 'ent_me', subject_name: 'Ada Example', object_name: 'Gone' },
] };
// /graph/pair: one link's claims, in the design's shape.
const PAIR = { more: true, claims: [
  { id: 'p1', text: 'Results stay', subject: 'Ada Example', predicate: 'retains', object: 'ET-A13', status: 'disputed', confidence: 0.62, src: { path: '/vault/Notes/Register.md', anchor: 'retention' },
    valid_from: '2026-03-01T00:00:00Z', valid_to: null, by: 'Curator', at: 1, flag: 'flg_1' },
  { id: 'p2', text: 'Prune after 30 days', predicate: 'prunes', status: 'source_changed', confidence: 0.91, src: { path: '/vault/Notes/Retention.md', anchor: '' }, by: 'Curator', at: 2 },
] };
const DATA = { center: { id: 'ent_me', name: 'Ada Example' }, nodes: [{ id: 'ent_et', name: 'ET-A13' }] };

describe('the graph explorer Claims view', () => {
  it('shares the address with the map, and a phone opens on Claims', () => {
    expect(K.kgxState('graph?e=ent_me&v=claims').v).toBe('claims');
    expect(K.kgxState('graph?e=ent_me').v).toBe(''); // the screen size decides
    expect(K.kgxArg({ ...K.kgxState('graph?e=ent_me&a=ent_me&b=ent_et'), v: 'claims' })).toBe('graph?e=ent_me&v=claims&a=ent_me&b=ent_et');
    expect(js).toContain("if (!s.v) s = { ...s, v: matchMedia('(max-width: 767.98px)').matches ? 'claims' : 'graph' };");
    expect(js).toContain("seg('kgxView', 'View', [['graph', 'Graph'], ['claims', 'Claims']], s.v)"); // Timeline stays hidden for now
    expect(js).not.toMatch(/\['timeline', 'Timeline'\]/);
  });

  it('builds rows from both hub answers: object_text as the object, a link\'s ends when the claim has none', () => {
    const name = (id: string) => ({ ent_me: 'Ada Example', ent_et: 'ET-A13' } as Record<string, string>)[id] || id;
    const fact = K.kgxRow(HOOD.claims[2]);
    expect(fact).toMatchObject({ subject: 'Ada Example', predicate: 'based in', object: 'Donostia', status: 'proposed', confidence: null, src: null });
    expect(K.kgxRow(HOOD.claims[0]).src).toEqual({ path: '/vault/Notes/Paper A.md', anchor: 'scope' });
    const p2 = K.kgxRow(PAIR.claims[1], name, ['ent_me', 'ent_et']);
    expect(p2).toMatchObject({ subject: 'Ada Example', object: 'ET-A13', confidence: 0.91 });
  });

  it('leaves out invalidated claims, keeps only conflicts on request, and sorts by any column', () => {
    const rows = HOOD.claims.map((c) => K.kgxRow(c));
    expect(K.kgxRows(rows, { c: false }).map((r: any) => r.id)).toEqual(['c2', 'c3', 'c1']); // worst status first by default
    expect(K.kgxRows(rows, { c: true }).map((r: any) => r.id)).toEqual(['c2']);
    expect(K.kgxRows(rows, { c: false }, { k: 'object', up: true }).map((r: any) => r.object)).toEqual(['Donostia', 'ET-A13', 'Paper A']);
    expect(K.kgxRows(rows, { c: false }, { k: 'object', up: false }).map((r: any) => r.object)).toEqual(['Paper A', 'ET-A13', 'Donostia']);
  });

  it('is a real table: header scopes, sortable headers as buttons with aria-sort, a conflict opens its review', async () => {
    const html = await K.kgxClaimsView(DATA, { e: 'ent_me', a: 'ent_me', b: 'ent_et', c: false, p: '' });
    expect(html).toContain('<table class="kgx-table"><caption class="sr">Claims, sorted by status</caption>');
    expect(html.match(/<th scope="col"/g)).toHaveLength(8);
    expect(html).toContain('<th scope="col" aria-sort="descending"><button type="button" class="kgx-sort on" data-kgx-sort="status">Status');
    expect(html.match(/aria-sort=/g)).toHaveLength(1);
    expect(html).toContain('<th scope="row">Ada Example</th>');
    expect(html).toContain('data-kgx-flag="flg_1">Open the conflict</button>');
    expect(html).toContain('2026-03-01 – now');
    expect(html).toContain('href="#vault//vault/Notes/Register.md#retention"');
    expect(html).toContain('Ada Example → ET-A13'); // the selected link, with a way back to all the entity's claims
    expect(html).toContain('id="kgxAll"');
    expect(html).toContain('Showing the newest claims only.');
    expect(html).not.toMatch(/>Accept</);
    expect(html).not.toContain('—');
  });

  it('lists the entity\'s claims without a selected link, and the groups on the overview', async () => {
    const html = await K.kgxClaimsView(DATA, { e: 'ent_me', a: '', b: '', c: true, p: '' });
    expect(html).toContain('Claims of Ada Example · 1');
    expect(CALLS.at(-1)).toBe('/graph/pair?a=ent_me'); // the hub's entity mode, not /neighborhood
    // Only what happened: no placeholders, and columns empty in every row are left out.
    const all = await K.kgxClaimsView(DATA, { e: 'ent_me', a: '', b: '', c: false, p: 'prj_1' });
    expect(CALLS.at(-1)).toBe('/graph/pair?a=ent_me&project=prj_1');
    expect(all).not.toContain('—');
    expect(all.match(/<th scope="col"/g)).toHaveLength(5);
    for (const gone of ['Confidence', 'Valid', 'Who']) expect(all).not.toContain('>' + gone);
    expect(all).toContain('<td></td>'); // the text fact has no source note: its cell stays empty
    expect(html).not.toContain('Gone');
    const groups = await K.kgxClaimsView({ communities: [{ id: 'g1', label: 'Research', size: 388, conflicts: 5, entity: 'ent_me' }, { id: 'g2', label: 'Quiet', size: 3, conflicts: 0, entity: null }] }, { e: '' });
    expect(groups).toContain('<button type="button" class="kgx-link" data-kgx-go="ent_me">Research</button>');
    expect(groups).toContain('<th scope="col">Open conflicts</th>');
    expect(groups).toContain('<th scope="row">Quiet</th><td>3</td><td></td>');
  });
});
