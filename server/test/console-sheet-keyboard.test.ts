/**
 * A phone sheet with a text field opens at the top of the visual viewport, so the field and its buttons are never under the
 * on-screen keyboard (the New idea sheet, and every other quick sheet that opens with a focused field: they all go through
 * openSheet). Phone width 375 px, visual viewport 400 px high (the keyboard is up).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const cut = (from: string, to: string) => { const i = js.indexOf(from); expect(i, from).toBeGreaterThan(-1); return js.slice(i, js.indexOf(to, i)); };
const src = cut('const SHEET_TEXT =', 'const FOCUSABLE');
const sheetFit = new Function(`${src}\nreturn sheetFit;`)() as (sh: unknown, w: unknown) => (() => void) | null;

const sheet = (withText: boolean) => {
  const classes = new Set<string>(), style: Record<string, string> = {};
  return { classes, style, classList: { add: (c: string) => classes.add(c) }, style_: style, setStyle: undefined,
    querySelector: (q: string) => (withText && q.includes('textarea') ? {} : null) } as any;
};
const phone = (vv: { height: number; offsetTop: number } | null) => {
  const on: Record<string, () => void> = {};
  const win: any = { innerHeight: 800, matchMedia: (q: string) => ({ matches: /max-width: 767\.98px/.test(q) && win.width < 768 }), width: 375,
    visualViewport: vv && Object.assign(vv, { addEventListener: (e: string, f: () => void) => { on[e] = f; }, removeEventListener: (e: string) => { delete on[e]; } }) };
  return { win, on };
};
const withStyle = (sh: any) => { sh.style = { setProperty: (k: string, v: string) => { sh.vars = { ...sh.vars, [k]: v }; } }; return sh; };

describe('a phone sheet with a text field and the keyboard', () => {
  it('at 375 px with a 400 px visual viewport it is anchored to the top and sized to 400 px, and follows the viewport', () => {
    const { win, on } = phone({ height: 400, offsetTop: 0 });
    const sh = withStyle(sheet(true));
    const off = sheetFit(sh, win);
    expect(off).toBeTypeOf('function');
    expect(sh.classes.has('kb')).toBe(true);
    expect(sh.vars).toEqual({ '--vv-top': '0px', '--vv-h': '400px' });
    win.visualViewport.height = 350; win.visualViewport.offsetTop = 40; on.resize!();
    expect(sh.vars).toEqual({ '--vv-top': '40px', '--vv-h': '350px' });
    off!();
    expect(on.resize).toBeUndefined();
    expect(on.scroll).toBeUndefined();
  });
  it('a browser without visualViewport falls back to the window height', () => {
    const { win } = phone(null);
    const sh = withStyle(sheet(true));
    expect(sheetFit(sh, win)).toBeTypeOf('function');
    expect(sh.vars).toEqual({ '--vv-top': '0px', '--vv-h': '800px' });
  });
  it('a menu sheet with no text field, and any sheet on a desktop, stay as they were', () => {
    const { win } = phone({ height: 400, offsetTop: 0 });
    const menu = withStyle(sheet(false));
    expect(sheetFit(menu, win)).toBeNull();
    expect(menu.classes.has('kb')).toBe(false);
    win.width = 1440;
    const form = withStyle(sheet(true));
    expect(sheetFit(form, win)).toBeNull();
    expect(form.classes.has('kb')).toBe(false);
  });
  it('openSheet applies it when the sheet opens and at the first focus, and stops following when it closes; the style puts .kb at the top on a phone only', () => {
    const open = cut('function openSheet(', '\nfunction closeSheet(');
    expect(open).toContain('kbOff = sheetFit(sh)');
    expect(open).toContain("sh.addEventListener('focusin', kb)");
    expect(cut('function closeSheet(', '\n}\n')).toContain('kbOff && kbOff()');
    const kb = css.match(/@media \(max-width:767\.98px\)\{\.sheet\.kb\{([^}]*)\}\}/);
    expect(kb, 'phone rule').not.toBeNull();
    expect(kb![1]).toContain('top:var(--vv-top,0px)');
    expect(kb![1]).toContain('bottom:auto');
    expect(kb![1]).toContain('max-height:var(--vv-h,100dvh)');
  });
  it('allows one submission at a time and permits retry after a failed action', async () => {
    const button: { disabled: boolean; onclick?: () => Promise<void> } = { disabled: false };
    const error = { textContent: '' };
    const sh = { addEventListener: () => {} };
    const get = (selector: string) => selector === '#fbGo' ? button : error;
    const source = `${cut('function fbSheet(', '\n}\n')}\n}\nreturn fbSheet;`;
    const form = new Function('$', '$$', 'run', 'openSheet', 'closeSheet', 'SHEET', 'esc', source)(
      get, () => [], (callback: () => Promise<void>) => callback(), () => sh, () => {}, { sh }, (value: string) => value);
    let resolve!: (value: string) => void;
    let attempts = 0;
    form({ fields: '', label: 'Save', onGo: () => ++attempts === 1 ? new Promise<string>((done) => { resolve = done; }) : Promise.reject(Error('offline')) });
    const first = button.onclick!();
    await button.onclick!();
    expect(attempts).toBe(1);
    expect(button.disabled).toBe(true);
    resolve('Check the input.');
    await first;
    expect(error.textContent).toBe('Check the input.');
    expect(button.disabled).toBe(false);
    await expect(button.onclick!()).rejects.toThrow('offline');
    expect(button.disabled).toBe(false);
    expect(attempts).toBe(2);
  });
  it('the shared form helper uses the keyboard-aware sheet', () => {
    expect(cut('function fbSheet(', '\n}\n')).toContain('openSheet(');
  });
});
