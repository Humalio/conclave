/**
 * Operator console, Blueprint status chips (docs/design-guidelines.md, Blueprint status chips): one chip per status in view with
 * the hub's count, then All; a click shows only that status, Ctrl or Cmd-click adds one, All clears them. One status is the
 * route's status, several are f status:<s>; the last choice is kept per browser and comes back on a bare address.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
type F = { q: string; kind: string; sel: string; at: string; f: string[]; gap: string; x: string; g: string; s: string };
type Lst = { status_counts?: { value: string; label: string; count: number }[] };
const store = new Map<string, string>();
const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
const lib = new Function('localStorage', `const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const BP_ST = { open: ['Open'], passing: ['Passing'], failing: ['Failing'] };
const bpLabel = (s) => (BP_ST[s] || [String(s || '').replace(/_/g, ' ')])[0];
${line('const BP_FK = ')}\n${line('const bpFilt = ')}\n${line('const bpFiltStr = ')}\n${line('const bpLaFacet = ')}
${line('const bpStSet = ')}\n${fn('function bpStTo(')}\n${line('const bpStKey = ')}\n${line('const bpStKept = ')}\n${line('const bpStKeep = ')}\n${fn('function bpStRow(')}
return { bpFilt, bpFiltStr, bpStSet, bpStTo, bpStKept, bpStKeep, bpStRow };`)(localStorage) as {
  bpFilt: (s: string) => F; bpFiltStr: (f: Partial<F>) => string; bpStSet: (f: F, st: string) => string[]; bpStTo: (f: F, S: string[]) => [F, string];
  bpStKept: (pid: string, tab: string) => string[]; bpStKeep: (pid: string, tab: string, S: string[]) => void; bpStRow: (lst: Lst, f: F, st: string) => string;
};
// The click as the screen wires it: only that status, Ctrl or Cmd adds or takes it away, All ('') clears.
const click = (f: F, st: string, v: string, ctrl = false) => { const S0 = lib.bpStSet(f, st); return lib.bpStTo(f, !v ? [] : ctrl ? (S0.includes(v) ? S0.filter((x) => x !== v) : [...S0, v]) : [v]); };
const handler = (() => { const i = js.indexOf("$$('[data-bp-stc]'"); expect(i).toBeGreaterThan(-1); return js.slice(i, js.indexOf('}));', i)); })();
const lst: Lst = { status_counts: [{ value: 'open', label: 'Open', count: 2 }, { value: 'passing', label: 'Passing', count: 39 }] };
const pressed = (h: string) => [...h.matchAll(/data-bp-stc="([^"]*)" data-bp-fk="[^"]*" aria-pressed="true"/g)].map((m) => m[1]);

describe('console: Blueprint status chips', () => {
  it('draws All and one chip per status, each with the hub\'s count, square like every filter chip', () => {
    const h = lib.bpStRow(lst, lib.bpFilt(''), '');
    expect(h).toContain('role="group" aria-label="Status"');
    // All carries no count: an item without a status is in no chip, so a sum would not be what All lists.
    expect(h).toMatch(/data-bp-stc=""[^>]*>All<\/button>/);
    expect(h).toMatch(/data-bp-stc="open"[^>]*>Open <span class="bp-stn">2<\/span>/);
    expect(h).toMatch(/data-bp-stc="passing"[^>]*>Passing <span class="bp-stn">39<\/span>/);
    expect(pressed(h)).toEqual(['']);
    expect(h.match(/class="bp-chip/g)).toHaveLength(3);
    expect(lib.bpStRow({}, lib.bpFilt(''), '')).toBe('');
    // The counts are the hub's status_counts, which ignore the selection, from the section read too.
    expect(js).toContain('status_counts: r.browse?.status_counts || [] };');
    expect(css).toMatch(/\.bp-chip\{[^}]*border-radius:var\(--r-chip\)/);
    expect(css).toContain('.bp-strow{');
  });

  it('a click shows only that status: the route\'s one status, and the list asks the hub for it', () => {
    const [nf, st] = click({ ...lib.bpFilt('sel=all&f=area:AAA'), at: 'c2' }, '', 'open');
    expect(st).toBe('open');
    expect(nf.f).toEqual(['area:AAA']);
    expect(nf.at).toBe('');
    // A status is narrower than the selection, so choosing one clears it.
    expect(nf.sel).toBe('');
    expect(pressed(lib.bpStRow(lst, nf, st))).toEqual(['open']);
    // Another plain click replaces it.
    expect(click(nf, st, 'passing')[1]).toBe('passing');
    // The list's query carries it, and "Matching" is the hub's total for it.
    expect(js).toContain('status: stx, sel: f.sel');
    expect(fn('function bpLaHead(')).toContain("xOn ? String(lst.total) : { html: bpLaShow(lst) }");
  });

  it('Ctrl or Cmd-click adds states as status filters the hub, the route and a saved view all keep; again takes one away', () => {
    const [a, s1] = click(lib.bpFilt('f=area:AAA'), '', 'open');
    const [b, s2] = click(a, s1, 'passing', true);
    expect(s2).toBe('');
    expect(b.f).toEqual(['area:AAA', 'status:open', 'status:passing']);
    expect(lib.bpFiltStr(b)).toBe('f=area:AAA,status:open,status:passing');
    expect(lib.bpFilt(lib.bpFiltStr(b)).f).toEqual(b.f);
    expect(pressed(lib.bpStRow(lst, b, s2))).toEqual(['open', 'passing']);
    const [c, s3] = click(b, s2, 'open', true);
    expect([c.f, s3]).toEqual([['area:AAA'], 'passing']);
    expect(handler).toContain('e.ctrlKey || e.metaKey');
    // Every section sends them; only the list analysis sends the other dimensions.
    expect(js).toContain("{ f: f.f.filter((x) => x.startsWith('status:')).join(',') }");
    // A saved view keeps the one status in status and the rest in f, which the hub's view schema takes.
    expect(js).toContain('state: { q: f.q, kind: f.kind, sel: f.sel, status: stx, f: f.f,');
  });

  it('from the default Open view the row offers Passing, and choosing it lists the Passing items, not Open ones', () => {
    // Product requirements opens on Open: the screen fills in sel=open when the address is bare.
    const f = { ...lib.bpFilt(''), sel: 'open' };
    expect(js).toContain("const f = stN || f0.q || f0.kind || f0.sel || f0.at || !BP_OPEN_TABS.includes(tab) ? f0 : { ...f0, sel: 'open' };");
    expect(lib.bpStRow(lst, f, '')).toMatch(/data-bp-stc="passing"[^>]*>Passing <span class="bp-stn">39<\/span>/);
    const [nf, st] = click(f, '', 'passing');
    expect([st, nf.sel]).toEqual(['passing', '']);
    // The address carries the status alone, so the list the hub sends is every Passing item.
    expect(lib.bpFiltStr(nf)).toBe('');
    // Ctrl-click adds Open to it, still with no selection.
    const [nf2, st2] = click(nf, st, 'open', true);
    expect([nf2.f, st2, nf2.sel]).toEqual([['status:passing', 'status:open'], '', '']);
  });

  it('All clears every status and keeps the other filters', () => {
    const f = lib.bpFilt('sel=all&f=area:AAA,status:open,status:passing');
    const [nf, st] = click(f, 'failing', '');
    expect([nf.f, st, nf.sel]).toEqual([['area:AAA'], '', 'all']);
    expect(pressed(lib.bpStRow(lst, nf, st))).toEqual(['']);
  });

  it('keeps the last choice per browser, per project and section, and gives it back on a bare address', () => {
    store.clear();
    lib.bpStKeep('prj_a', '2', ['open', 'passing']);
    expect(lib.bpStKept('prj_a', '2')).toEqual(['open', 'passing']);
    expect(lib.bpStKept('prj_a', '4')).toEqual([]);
    expect(lib.bpStTo(lib.bpFilt(''), lib.bpStKept('prj_a', '2'))[0].f).toEqual(['status:open', 'status:passing']);
    lib.bpStKeep('prj_a', '2', []);
    expect(store.size).toBe(0);
    store.set('bp-st:prj_a:2', '["open","<b>",7]');
    expect(lib.bpStKept('prj_a', '2')).toEqual(['open']);
    store.set('bp-st:prj_a:2', '{');
    expect(lib.bpStKept('prj_a', '2')).toEqual([]);
    // Restored only when the section is entered from another screen; within the list an empty address is the choice.
    expect(js).toContain('const kept = !here && !status && !filt0 ? bpStKept(pid, tab) : [];');
    expect(handler).toContain('bpStKeep(pid, tab, S);');
    // What comes back is written into the address in place, so a redraw (now within the list) or a reload keeps it.
    expect(js).toContain("if (kept) { const was = DR.arg; queueMicrotask(() => { if (DR.type === 'blueprint' && DR.arg === was) { DR.arg = goF(f, stx); setRoute(DR.type, DR.arg, false); } }); }");
  });
});
