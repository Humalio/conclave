/**
 * Operator console, Blueprint lists on wide screens: the insights rail beside the list (docs/blueprint.md §9). The selected row's
 * preview, where the listed items stand, a bar per area that filters on click, and what needs attention; nothing for a card that
 * would be empty. Below 1200 px the rail is hidden and rows open as before.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const cut = (from: string, to: string) => { const i = js.indexOf(from), j = js.indexOf(to, i); expect(i, from).toBeGreaterThan(-1); expect(j, to).toBeGreaterThan(i); return js.slice(i, j); };
const fn = (head: string) => cut(head, '\n}\n') + '\n}\n';

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const stubs = {
  esc, plural: (n: number, w: string) => `${n} ${n === 1 ? w : w + 's'}`, cap: (s: string) => s.charAt(0).toUpperCase() + s.slice(1),
  pill: (k: string, tone: string) => `<span class="pill ${tone}">${esc(k)}</span>`, mdText: (t: string) => esc(t), mdPlain: (t: string) => t,
  bpItemArg: (p: string, k: string) => `${p}|${k}`, bpWho: (s: string) => (s === 'operator:x' ? 'You' : 'Coordinator'),
  bpAgo: () => '3 days ago', row: ({ title, meta }: { title: string; meta: string }) => `<div class="lrow">${esc(title)} · ${esc(meta)}</div>`,
};
const BP_ST = cut('const BP_ST = {', '\nconst bpSt = ') + '\n';
const src = BP_ST + `const bpSt = (s) => s ? pill(BP_ST[s][0], BP_ST[s][1]) : '';\nconst bpLabel = (s) => (BP_ST[s] || [s])[0];\n`
  + fn('function bpLaSet(') + fn('function bpStTo(') + cut('const BP_RAIL_MQ = ', '/* Wires the rail on a list');
const { bpRail, bpRailSel } = new Function(...Object.keys(stubs), `${src}\nreturn { bpRail, bpRailSel };`)(...Object.values(stubs)) as {
  bpRail: (ins: unknown, f: unknown, st: string, goF: (f: any, st: string) => string, la: boolean) => string;
  bpRailSel: (pid: string, d: unknown) => string;
};
// A route the rail's links go to, as goF writes it: the filters and the status, in plain JSON.
const goF = (f: any, st: string) => JSON.stringify({ f: f.f, gap: f.gap || '', s: f.s || '', sel: f.sel || '', st });
const f0 = { f: [] as string[], sel: 'open', q: '', kind: '', gap: '', at: '' };
const ins = {
  total: 17,
  status: [{ value: 'draft', label: 'Draft', count: 8 }, { value: 'agreed', label: 'Agreed', count: 1 }, { value: 'built', label: 'Built', count: 7 }, { value: 'verified', label: 'Verified', count: 1 }],
  areas: [
    { value: 'REL', label: 'REL Release', total: 4, done: 0, status: [{ value: 'draft', count: 3 }, { value: 'agreed', count: 1 }] },
    { value: 'EVAL', label: 'EVAL Evaluation', total: 4, done: 4, status: [{ value: 'built', count: 4 }] },
  ],
  stale: { items: [{ key: 'FR-REL-03', title: 'Release checklist', days: 12 }], count: 1 },
  no_task: { items: [{ key: 'FR-REL-01', title: 'Agree the <thresholds>' }], count: 4 },
  built: 7,
};
const attr = (html: string, name: string) => [...html.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map((m) => m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

describe('console: Blueprint insights rail', () => {
  it('asks the hub for the insights of the whole filtered list and draws the rail beside the list', () => {
    expect(js).toContain('limit: 25, cursor: f.at, ins: 1 })');
    expect(js).toContain('const rail = lst.items.length ? bpRail(lst.insights, f, stx, goF, la) : \'\';');
    expect(js).toContain('body = tools + (rail ? `<div class="bp-rl"><div class="bp-rl-main">${rest}</div>${rail}</div>` : rest);');
    expect(js).toContain("const rl = $('#dB .bp-rl'); if (rl) bpRailWire(pid, tab, rl);");
  });

  it('counts what the hub sent for the filter: the status bar furthest along first, with no zero', () => {
    const h = bpRail({ ...ins, status: [...ins.status, { value: 'dropped', label: 'Dropped', count: 0 }] }, f0, '', goF, true);
    expect(h).toContain('Where they stand<span class="sp"></span><span class="meta">17</span>');
    const leg = [...h.matchAll(/<\/i>([A-Z][a-z]+ \d+)<\/span>/g)].map((m) => m[1]);
    expect(leg).toEqual(['Verified 1', 'Built 7', 'Agreed 1', 'Draft 8']);
    expect(h).not.toContain('Dropped');
    // The colours are the status chips' own tones.
    expect(h).toContain('flex:1 1 0;background:var(--ok)');
    expect(h).toContain('flex:7 1 0;background:var(--info)');
    expect(h).toContain('flex:8 1 0;background:var(--idle)');
  });

  it('filters by area on click, keeping the other filters, and marks the area in force', () => {
    const f = { ...f0, f: ['priority:must', 'area:EVAL'] };
    const h = bpRail(ins, f, 'built', goF, true);
    expect(h).toContain('<b>REL</b>');
    expect(h).toContain('0 of 4');
    expect(h).toContain('4 of 4');
    const go = attr(h, 'data-bpv').map((s) => JSON.parse(s));
    expect(go[0]).toEqual({ f: ['priority:must', 'area:REL'], gap: '', s: '', sel: 'open', st: 'built' });
    expect(attr(h, 'aria-pressed')).toEqual(['false', 'true']);
    expect(h).toContain('Click an area to filter.');
    // Without the list analysis an area cannot be a filter: the bars stay, as plain rows.
    const plain = bpRail(ins, f0, '', goF, false);
    expect(plain).not.toContain('class="bp-rarea" data-bpv');
    expect(plain).not.toContain('Click an area');
  });

  it('lists what needs attention: entries select their item, the rest filter the list', () => {
    const h = bpRail(ins, f0, '', goF, true);
    expect(h).toContain('Needs attention<span class="sp"></span><span class="pill warn">12</span>');
    expect(attr(h, 'data-bp-rsel')).toEqual(['FR-REL-03', 'FR-REL-01']);
    expect(h).toContain('Draft 12 days');
    expect(h).toContain('Agree the &lt;thresholds&gt;');
    const go = attr(h, 'data-bpv').map((s) => JSON.parse(s)).slice(2);
    // 3 more with no task open the No task gap; the built line opens the Built requirements (a status clears Open).
    expect(go).toEqual([{ f: [], gap: 'no_task', s: '', sel: 'open', st: '' }, { f: [], gap: '', s: '', sel: '', st: 'built' }]);
    expect(h).toContain('3 more with no task');
    expect(h).toContain('7 requirements wait for a check');
  });

  it('draws no empty card and no zero row, and nothing for an empty list', () => {
    expect(bpRail({ ...ins, total: 0 }, f0, '', goF, true)).toBe('');
    const h = bpRail({ total: 3, status: [{ value: 'open', label: 'Open', count: 3 }], areas: null, stale: { items: [], count: 0 }, no_task: null, built: 0 }, f0, '', goF, true);
    expect(h).toContain('Where they stand');
    expect(h).not.toContain('By area');
    expect(h).not.toContain('Needs attention');
    // The Selected card waits, hidden, for a row.
    expect(h).toContain('<section class="bp-rc bp-rsel" id="bpRailSel" aria-live="polite" hidden></section>');
  });

  it('previews the selected requirement: title, key, area, the change, the status, its criteria and Create task', () => {
    const d = {
      item: { key: 'FR-REL-02', kind: 'fr', parent: 'REL', title: 'Supported pairs are **tested**', status: 'draft', fields: {}, updated_at: 1, updated_by: 'agent:a' },
      children: [{ key: 'FR-REL-02/AC1', kind: 'ac', title: 'Given a pair, when listed, then a run exists.' }, { key: 'FR-REL-02/AC2', kind: 'ac', title: 'Given an unsupported pair, the app says so.' }],
      tasks: { items: [] },
    };
    const h = bpRailSel('prj_x', d);
    expect(h).toContain('<span class="pill idle">Draft</span>');
    expect(h).toContain('data-bp="prj_x|FR-REL-02" aria-label="Open FR-REL-02">Open ›</button>');
    expect(h).toContain('Supported pairs are **tested**');
    expect(h).toContain('FR-REL-02 · REL · changed 3 days ago by Coordinator');
    expect(h).toContain('<li>Given a pair, when listed, then a run exists.</li><li>Given an unsupported pair, the app says so.</li>');
    expect(h).toContain('<span class="pill warn">No task yet</span>');
    expect(h).toContain('id="bpRailTask">Create task</button>');
    // With a task it lists the task instead; an NFR's area is its category.
    const t = bpRailSel('prj_x', { ...d, item: { ...d.item, kind: 'nfr', fields: { category: 'security' } }, tasks: { items: [{ id: 'task_1', team_id: 'team_1', title: 'Build the pairs', status: 'in_progress' }] } });
    expect(t).toContain('FR-REL-02 · Security · changed');
    expect(t).toContain('Build the pairs · In progress');
    expect(t).not.toContain('No task yet');
    // A kind with no tasks of its own (a milestone) says nothing about tasks.
    expect(bpRailSel('prj_x', { ...d, item: { ...d.item, kind: 'milestone' }, children: [] })).not.toContain('task');
  });

  it('selects a row on a wide screen instead of opening it; Enter still opens it', () => {
    const w = cut('function bpRailWire(', '\n}\n');
    expect(w).toContain("if (!r || !wide() || e.detail === 0) return;");
    expect(w).toContain("e.preventDefault(); e.stopPropagation();");
    expect(js).toContain("const BP_RAIL_MQ = '(min-width: 1200px)';");
    expect(w).toContain("r.classList.toggle('bp-on', s)");
    // A selection is kept while the same list's filters change, and dropped on another list.
    expect(w).toContain('if (BP_RSEL && BP_RSEL.at !== at) BP_RSEL = null;');
    expect(w).toContain('if (BP_RSEL) select(BP_RSEL.key);');
  });

  it('is a sticky 420 px column from 1200 px, and hidden below', () => {
    expect(css).toContain('.bp-rl{display:grid;grid-template-columns:minmax(0,1fr) 420px;');
    expect(css).toMatch(/\.bp-rail\{[^}]*position:sticky;top:var\(--s4\)/);
    expect(css).toContain('@media (max-width:1199.98px){.bp-rl{display:block}.bp-rail{display:none}}');
    expect(css).toContain('.bp-flist .lrow.bp-on{background:var(--accent-soft);');
  });
});
