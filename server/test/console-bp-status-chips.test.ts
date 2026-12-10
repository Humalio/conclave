/**
 * Operator console, Blueprint Status select (docs/design-guidelines.md, Blueprint): one button in the search row, after Show,
 * named All, the one status picked, or "n picked". Its sheet lists every status in view with the hub's count and a checkbox; All
 * clears the picks, and several statuses can be ticked. One status is the route's status, several are f status:<s>, so a saved view
 * and a link keep them; the last choice is kept per browser and comes back on a bare address.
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
const lib = new Function('localStorage', `const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BP_ST = { open: ['Open'], verified: ['Verified'], passing: ['Passing'], failing: ['Failing'] };
const bpLabel = (s) => (BP_ST[s] || [String(s || '').replace(/_/g, ' ')])[0];
${line('const BP_FK = ')}\n${line('const bpFilt = ')}\n${line('const bpFiltStr = ')}\n${line('const bpLaFacet = ')}
${line('const bpStSet = ')}\n${fn('function bpStTo(')}\n${line('const bpStKey = ')}\n${line('const bpStKept = ')}\n${line('const bpStKeep = ')}\n${fn('function bpStatus(')}\n${fn('function bpStatusRows(')}
return { bpFilt, bpFiltStr, bpStSet, bpStTo, bpStKept, bpStKeep, bpStatus, bpStatusRows };`)(localStorage) as {
  bpFilt: (s: string) => F; bpFiltStr: (f: Partial<F>) => string; bpStSet: (f: F, st: string) => string[]; bpStTo: (f: F, S: string[]) => [F, string];
  bpStKept: (pid: string, tab: string) => string[]; bpStKeep: (pid: string, tab: string, S: string[]) => void;
  bpStatus: (lst: Lst, f: F, st: string) => string; bpStatusRows: (vs: { value: string; label: string; count: number }[], S: string[]) => string;
};
// The picks as the sheet's checkboxes show them: the ticked values, '' standing for All.
const ticked = (rows: string) => [...rows.matchAll(/data-bp-stv="([^"]*)"( checked)?/g)].filter((m) => m[2]).map((m) => m[1]);
const label = (h: string) => /aria-label="(Status: [^"]*)"/.exec(h)?.[1];
const lst: Lst = { status_counts: [{ value: 'open', label: 'Open', count: 161 }, { value: 'verified', label: 'Verified', count: 72 }, { value: 'passing', label: 'Passing', count: 39 }] };
const vs = lst.status_counts!;
// The route after the sheet's Apply: the picks as the screen writes them (bpStTo), from the current filter.
const apply = (f: F, picks: string[]) => lib.bpStTo(f, picks);
const handler = (() => { const i = js.indexOf("$('#bpStatus', $('#dB'))"); expect(i).toBeGreaterThan(-1); return js.slice(i, js.indexOf('        };\n', i) + 12); })();

describe('console: the Blueprint Status select', () => {
  it('is one button in the search row, after Show: All when nothing is picked, and the sheet lists every status with its count', () => {
    const h = lib.bpStatus(lst, lib.bpFilt(''), '');
    expect(h).toContain('id="bpStatus"');
    expect(label(h)).toBe('Status: All');
    expect(h).toContain('>Status: All</button>');
    expect(lib.bpStatus({}, lib.bpFilt(''), '')).toBe('');
    // The screen puts it after the Show segment, before Gaps and Filters, and no chip row is drawn any more.
    expect(js).toContain("`\n      + bpStatus(lst, f, stx)\n      + `<button");
    expect(js).not.toContain('${bpStRow(');
    expect(js).not.toContain('data-bp-stc');
    // The sheet: All first, then one checkbox per status with its count, and nothing ticked means All.
    const rows = lib.bpStatusRows(vs, []);
    expect(ticked(rows)).toEqual(['']);
    expect(rows).toMatch(/data-bp-stv="open"><span>Open<\/span> <span class="bp-stn">161<\/span>/);
    expect(rows).toMatch(/data-bp-stv="passing"><span>Passing<\/span> <span class="bp-stn">39<\/span>/);
    // The counts are the hub's status_counts, which ignore the selection, from the section read too.
    expect(js).toContain('status_counts: r.browse?.status_counts || [] };');
  });

  it('names one picked status, and "n picked" for several, with those ticked in the sheet', () => {
    const one = lib.bpFilt('sel=all&f=area:AAA');
    const [nf1, st1] = apply(one, ['verified']);
    expect(label(lib.bpStatus(lst, nf1, st1))).toBe('Status: Verified');
    expect(ticked(lib.bpStatusRows(vs, lib.bpStSet(nf1, st1)))).toEqual(['verified']);
    const [nf2, st2] = apply(one, ['open', 'passing']);
    expect(label(lib.bpStatus(lst, nf2, st2))).toBe('Status: 2 picked');
    expect(ticked(lib.bpStatusRows(vs, lib.bpStSet(nf2, st2))).sort()).toEqual(['open', 'passing']);
  });

  it('one status goes into the route as the status and clears the selection; several go into f as status:<s>', () => {
    const start = { ...lib.bpFilt('sel=all&f=area:AAA'), at: 'c2' };
    const [nf, st] = apply(start, ['verified']);
    expect(st).toBe('verified');
    expect(nf.f).toEqual(['area:AAA']);
    expect(nf.at).toBe('');
    expect(nf.sel).toBe('');
    const [m, sm] = apply(nf, ['open', 'passing']);
    expect(sm).toBe('');
    expect(m.f).toEqual(['area:AAA', 'status:open', 'status:passing']);
    // A saved view and a link keep several statuses: the link carries them in f and reads them back.
    expect(lib.bpFiltStr(m)).toBe('f=area:AAA,status:open,status:passing');
    expect(lib.bpFilt(lib.bpFiltStr(m)).f).toEqual(m.f);
    expect(lib.bpStSet(lib.bpFilt(lib.bpFiltStr(m)), '')).toEqual(['open', 'passing']);
    expect(js).toContain('state: { q: f.q, kind: f.kind, sel: f.sel, status: stx, f: f.f,');
  });

  it('All clears every status and keeps the other filters', () => {
    const f = lib.bpFilt('sel=all&f=area:AAA,status:open,status:passing');
    const [nf, st] = apply(f, []);
    expect([nf.f, st, nf.sel]).toEqual([['area:AAA'], '', 'all']);
    expect(label(lib.bpStatus(lst, nf, st))).toBe('Status: All');
  });

  it('the sheet ticks several, All excludes the others, and Apply writes the picks and keeps them for the section', () => {
    // The wiring: a status unticks All, All unticks the rest, nothing ticked means All; Apply keeps the picks and navigates.
    expect(handler).toContain("sh.querySelectorAll('input[data-bp-stv]:checked')");
    expect(handler).toContain('bpStKeep(pid, tab, S);');
    expect(handler).toContain("nav(goF(...bpStTo(f, S)), '#bpStatus')");
    expect(handler).toContain("if (!boxes.some((b) => b.checked)) all.checked = true;");
    expect(handler).toContain("if (e.target === all) { if (all.checked) boxes.forEach((b) => { if (b !== all) b.checked = false; }); }");
    expect(handler).toContain('else if (e.target.checked) all.checked = false;');
    expect(js).toContain("const stS = bpStSet(f, stx);");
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
    // What comes back is written into the address in place, so a redraw or a reload keeps it.
    expect(js).toContain("if (kept) { const was = DR.arg; queueMicrotask(() => { if (DR.type === 'blueprint' && DR.arg === was) { DR.arg = goF(f, stx); setRoute(DR.type, DR.arg, false); } }); }");
  });

  it('the sheet rows and the Status button are square, like the other filter controls', () => {
    expect(css).toMatch(/\.bp-stc\{[^}]*border-radius:3px/);
    expect(css).toContain('.bp-stsel{');
    expect(fn('function bpStatus(')).not.toMatch(/pill|r-full/);
  });
});
