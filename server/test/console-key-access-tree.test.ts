/**
 * A key's Access tab opens folders at any depth and ends with what the key can reach (idea "vault permissions", part 4). The pure parts
 * (accCell, accRows, accSrc, OPS) are loaded from public/app.js in vm; the page wiring is checked on the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const ctx: Record<string, any> = {};
vm.createContext(ctx);
vm.runInContext(`const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
${slice('const OPS = [', 'const SIMA')}
Object.assign(this, { OPS, accCell, accRows, accSrc });`, ctx);

const R = '/vault', A = '/vault/02 Projects', G = '/vault/02 Projects/GESTAMP', SUB = '/vault/02 Projects/GESTAMP/sub';
const res = (p: string) => `path:${p}/**`;

describe('operations', () => {
  it('the matrix shows all 11 file operations', () => {
    expect(ctx.OPS).toHaveLength(11);
    expect(ctx.OPS).toEqual(expect.arrayContaining(['download', 'restore', 'conflicts']));
  });
});

describe('accCell: what a folder shows for an operation', () => {
  it('shows its own rule, a parent allow as inherited, and a parent deny as denied (a deny wins over allows below it)', () => {
    const M = { [res(R)]: { read: 'a', delete: 'd' }, [res(G)]: { read: 'a', update: 'a', create: 'd' }, [res(SUB)]: { update: 'a', create: 'a', delete: 'a' } };
    expect(ctx.accCell(M, SUB, 'update')).toBe('a'); // its own allow
    expect(ctx.accCell(M, SUB, 'read')).toBe('i'); // from a parent
    expect(ctx.accCell(M, SUB, 'create')).toBe('j'); // the parent denies, so its own allow cannot win
    expect(ctx.accCell(M, SUB, 'delete')).toBe('j'); // the root denies
    expect(ctx.accCell(M, G, 'create')).toBe('d');
    expect(ctx.accCell(M, SUB, 'search')).toBe('');
    expect(ctx.accCell(M, R, 'read')).toBe('a');
  });
  it('a missing folder entry is no rule, and a top-level folder inherits from the root', () => {
    expect(ctx.accCell({}, SUB, 'read')).toBe('');
    expect(ctx.accCell({ [res(R)]: { list: 'a' } }, A, 'list')).toBe('i');
  });
});

describe('accRows: the folders on show', () => {
  const kids = new Map<string, { path: string; name: string }[]>([[R, [{ path: A, name: '02 Projects' }]], [A, [{ path: G, name: 'GESTAMP' }, { path: A + '/Echo', name: 'Echo' }]], [G, []]]);
  it('shows the root and its top-level folders, and a folder\'s subfolders once it is open, each with its depth', () => {
    expect(ctx.accRows({}, kids, new Set(), R).map((r: any) => [r.label, r.depth])).toEqual([['/', 0], ['02 Projects', 1]]);
    expect(ctx.accRows({}, kids, new Set([A]), R).map((r: any) => [r.label, r.depth])).toEqual([['/', 0], ['02 Projects', 1], ['GESTAMP', 2], ['Echo', 2]]);
    const deep = ctx.accRows({}, kids, new Set([A, G]), R);
    expect(deep.map((r: any) => r.label ?? 'empty')).toEqual(['/', '02 Projects', 'GESTAMP', 'empty', 'Echo']);
    expect(deep[3]).toMatchObject({ empty: true, depth: 3 });
    expect(deep[2].res).toBe(res(G));
  });
  it('a folder that carries a rule is shown under its parent even before the parent has loaded', () => {
    const M = { [res(R)]: {}, [res(SUB)]: { read: 'a' } };
    const rows = ctx.accRows(M, new Map([[R, [{ path: A, name: '02 Projects' }]]]), new Set([A, G]), R);
    expect(rows.map((r: any) => [r.label, r.depth])).toEqual([['/', 0], ['02 Projects', 1], ['GESTAMP', 2], ['sub', 3]]);
  });
});

describe('accSrc: where the right comes from', () => {
  it('says it in words', () => {
    expect(ctx.accSrc({ kind: 'own_rule' })).toBe('its own rule');
    expect(ctx.accSrc({ kind: 'parent_folder', folder: A })).toBe(`the rule on ${A}`);
    expect(ctx.accSrc({ kind: 'temporary_grant', folder: A, expires_at: Date.UTC(2026, 11, 3, 12) })).toBe(`a temporary grant on ${A}, ends 3 Dec`);
    expect(ctx.accSrc({ kind: 'app_key_cap' })).toBe('the app key allows no more');
    expect(ctx.accSrc({ kind: 'something_new', reason: 'because' })).toBe('because');
    expect(ctx.accSrc(null)).toBe('');
  });
});

describe('the page wiring', () => {
  it('every folder row has an expand arrow, subfolders load from the vault tree, and the summary comes from the effective-access route', () => {
    expect(js).toContain('data-x="${esc(r.path)}"');
    expect(js).toContain("api('/vault/tree?path=' + encodeURIComponent(p))");
    expect(js).toContain('/access`');
    expect(js).toContain("overline('What this key can reach')");
    expect(js).toContain('id="rsW"');
  });
  it('saving writes a rule for every folder that has one, at any depth', () => {
    expect(js).toContain('Object.keys(E.M).forEach((res) =>');
    expect(js).toContain('A deny always wins over every allow below it.');
  });
});
