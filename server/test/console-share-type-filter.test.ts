/**
 * File transfers, Transfers tab: the file-type filter next to the Transfers / Channels switch. The hub sends each
 * transfer's file extensions (exts); the console groups them into kinds (Images, PDF, Text, Code, Data, Archives), offers
 * only the kinds present, each with its count of transfers, and hides the rows of other kinds. All is the default.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileExt } from '../src/admin/sharesApi.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };

type Row = { dataset: { shx: string }; hidden: boolean };
const rows: Row[] = [];
const lib = new Function('$$', `${slice('const SH_TYPES = ', 'VIEWS.shares =')}return { SH_TYPES, shKinds, shTypeH, shTypeApply, set: (v) => { SH_TYPE = v; }, get: () => SH_TYPE };`)(() => rows) as {
  shKinds: (s: { exts?: string[] }) => string[]; shTypeH: (K: string[][]) => string; shTypeApply: () => void; set: (v: string) => void; get: () => string;
};

// Four transfers: screenshots, a report with a chart, notes, and one with no files yet.
const L = [{ exts: ['png'] }, { exts: ['jpg', 'pdf'] }, { exts: ['md', 'txt'] }, { exts: [] }, {}];
const K = L.map(lib.shKinds);

describe('the hub sends each transfer\'s file extensions', () => {
  it('reads an extension from the file name alone, lower case, or none', () => {
    expect(fileExt('shots/Board-Dark.PNG')).toBe('png');
    expect(fileExt('build/site.tar.gz')).toBe('gz');
    expect(fileExt('README')).toBe('');
    expect(fileExt('.env')).toBe('');
    expect(fileExt('notes/v1.2/plan')).toBe('');
    expect(fileExt('odd.name with space')).toBe('');
  });

  it('adds exts to each transfer in the list, from all its versions, without the file names', () => {
    const src = readFileSync(join(process.cwd(), 'src', 'admin', 'sharesApi.ts'), 'utf8');
    expect(src).toContain('exts: [...new Set(M.flat().map((e) => fileExt(e.path)).filter(Boolean))].sort(),');
  });
});

describe('the Transfers tab\'s file-type filter', () => {
  it('sorts each transfer into the kinds of its files', () => {
    expect(K).toEqual([['img'], ['img', 'pdf'], ['text'], [], []]);
    expect(lib.shKinds({ exts: ['ts', 'json', 'zip'] })).toEqual(['code', 'data', 'arc']);
    expect(lib.shKinds({ exts: ['svg', 'webp', 'gif'] })).toEqual(['img']);
  });

  it('offers All, then only the kinds present, each with its count of transfers', () => {
    lib.set('');
    expect(lib.shTypeH(K)).toBe('<select class="sel" id="shType" aria-label="File type"><option value="">All types</option><option value="img">Images 2</option><option value="pdf">PDF 1</option><option value="text">Text 1</option></select>');
    // No file of any known kind: no filter at all.
    expect(lib.shTypeH([[], []])).toBe('');
  });

  it('keeps the choice while it is present, and falls back to All when it is gone', () => {
    lib.set('pdf');
    expect(lib.shTypeH(K)).toContain('<option value="pdf" selected>PDF 1</option>');
    expect(lib.get()).toBe('pdf');
    lib.set('arc');
    expect(lib.shTypeH(K)).not.toContain('selected');
    expect(lib.get()).toBe('');
  });

  it('hides the rows of other kinds, and shows every row on All', () => {
    rows.splice(0, rows.length, ...K.map((k) => ({ dataset: { shx: k.join(' ') }, hidden: false })));
    lib.set('img'); lib.shTypeApply();
    expect(rows.map((r) => r.hidden)).toEqual([false, false, true, true, true]);
    lib.set('text'); lib.shTypeApply();
    expect(rows.map((r) => r.hidden)).toEqual([true, true, false, true, true]);
    lib.set(''); lib.shTypeApply();
    expect(rows.every((r) => !r.hidden)).toBe(true);
    // The first row shown has no divider above it, as an unfiltered list's first row does.
    expect(readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8')).toContain('.lrow[data-shx]:not([hidden]):not(.lrow:not([hidden])~.lrow){border-top:0}');
  });

  it('sits next to the Transfers / Channels switch and marks each row with its kinds', () => {
    const view = slice('VIEWS.shares =', '/* Recipients are agent:');
    expect(view).toContain("await api('/shares?' + new URLSearchParams({ from, to }))");
    expect(view).toContain('b: seg(time + shTypeH(K) + span)');
    expect(view).toContain("attrs: { 'data-share': s.id, 'data-shx': K[i].join(' ') }");
    expect(view).toContain("t.onchange = () => { SH_TYPE = t.value; shTypeApply(); }");
  });

  it('starts on seven days and reuses the Custom date sheet on Transfers', () => {
    const time = slice('const SH_WINDOWS = ', 'VIEWS.shares =');
    const range = new Function(time + 'return shWindow;')();
    expect(range(10 * 864e5)).toEqual({ from: 3 * 864e5, to: 10 * 864e5 });
    expect(slice('VIEWS.shares =', '/* Recipients are agent:')).toContain("logDateSheet('Custom transfer dates'");
  });
});
