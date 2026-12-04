/**
 * Operator console, the shared sheet (docs/design-guidelines.md, Overflow sheet): what openSheet() and the .sheet styles
 * promise every dialog. Content never widens a sheet, the centred dialog is not placed with a translate and is about 70%
 * of the window, only a menu stays a 260 px popover under its button, and a confirm dialog stays compact.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); expect(i, name).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
/** Every declaration block whose selector list names exactly `sel` (at any media level). */
const rules = (sel: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.split(',').map((x) => x.trim()).includes(sel)).map((m) => m[2]!);

/* A small stand-in for the DOM: enough for openSheet to build, place and focus a sheet. */
class El {
  className = ''; attrs: Record<string, string> = {}; style: Record<string, string> = {}; innerHTML = ''; tabIndex = 0;
  constructor(public w = 0, public h = 0, public rect = { top: 0, bottom: 0, right: 0, left: 0 }) {}
  get classList() { const el = this; return { remove: (c: string) => { el.className = el.className.split(' ').filter((x) => x !== c).join(' '); }, contains: (c: string) => el.className.split(' ').includes(c) }; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; }
  getClientRects() { return this.w ? [this.rect] : []; }
  getBoundingClientRect() { return this.rect; }
  get offsetWidth() { return this.className.includes('form') ? 360 : 260; }
  get offsetHeight() { return this.h; }
  get scrollHeight() { return this.h; }
  addEventListener() {}
  focus() {}
  matches() { return false; }
}
function open(opts: { html: string; cls?: string; anchor?: El; desktop?: boolean; tall?: boolean; title?: string }) {
  const body: El[] = [];
  const doc = { createElement: () => new El(0, opts.tall ? 2000 : 200), body: { append: (...e: El[]) => body.push(...e) }, activeElement: null };
  const src = `let SHEET = null; const FOCUSABLE = 'button';\nfunction closeSheet() {}\n${fn('openSheet')}\nreturn openSheet;`;
  const openSheet = new Function('document', 'matchMedia', 'innerHeight', 'innerWidth', 'esc', 'ic', '$$', 'sheetFit', src)(
    doc, () => ({ matches: opts.desktop !== false }), 900, 1440, (s: string) => s, () => '', () => [], () => null);
  const sh = openSheet({ title: opts.title ?? 'T', html: opts.html, cls: opts.cls ?? '', anchor: opts.anchor }) as El;
  return { sh, scrim: body[0]! };
}
const anchor = () => new El(32, 32, { top: 100, bottom: 132, right: 1200, left: 1168 });

describe('console: the shared sheet', () => {
  it('lets nothing inside widen it: text wraps anywhere, meta lines wrap, media fit, code and tables scroll on their own', () => {
    expect(rules('.sheet')[0]).toContain('overflow-wrap:anywhere');
    expect(rules('.sheet')[0]).toContain('overflow:auto');
    expect(rules('.sheet .meta').join(';')).toContain('white-space:normal');
    expect(css).toMatch(/\.sheet :is\([^)]*img[^)]*\)\{max-width:100%\}/);
    expect(css).toMatch(/\.sheet :is\(pre,table\)\{display:block;max-width:100%;overflow-x:auto\}/);
  });

  it('centres the desktop dialog by margin, not with a translate that leaves text on half pixels', () => {
    const all = [...rules('.sheet'), ...rules('.sheet.pop')].join(';');
    expect(all).not.toMatch(/transform|translate/);
    expect(rules('.sheet').some((r) => r.includes('inset:0;margin:auto;height:fit-content'))).toBe(true);
    expect(rules('.sheet.pop').join(';')).toContain('margin:0');
  });

  it('keeps only a menu as the 260 px popover under its button; a form, a filter or a list opened from a button is the centred dialog', () => {
    expect(css).not.toMatch(/\.sheet\.pop\.form\{width/);
    const menu = open({ html: '<div class="sheet-list"><button class="sheet-item">Edit</button></div>', anchor: anchor() });
    expect(menu.sh.className).toBe('sheet pop');
    expect(menu.sh.style.left).toBe(`${1200 - 260}px`);
    expect(menu.sh.style.top).toBe('140px');
    expect(menu.scrim.className).toBe('scrim pop');
    for (const html of ['<div class="sheet-form mu-item"><b>Paper</b></div>', '<div class="tm-pop-b"><div class="lrow">Past meeting</div></div>']) {
      const d = open({ html, anchor: anchor() });
      expect(d.sh.className.split(' ')).not.toContain('pop');
      expect(d.scrim.className).toBe('scrim');
      expect(d.sh.style.left).toBeUndefined();
    }
    // The team page's Project, Teams and Meetings popups (teamPop, .tm-pop) are lists of actions too, but open as the dialog.
    const team = open({ html: '<div class="sheet-list"><button class="sheet-item">Coordinator reports</button></div>', cls: 'tm-pop', anchor: anchor() });
    expect(team.sh.className).toBe('sheet tm-pop');
    expect(team.scrim.className).toBe('scrim');
    // fbSheet already passes form: it is not added twice.
    expect(open({ html: '<div class="sheet-form">x</div>', cls: 'form wide', anchor: anchor() }).sh.className).toBe('sheet form wide');
  });

  it('is about 70% of the window (560-1100 px) on desktop; a confirm dialog, whose title asks a question, stays 440 px', () => {
    expect(css).toContain('.sheet{inset:0;margin:auto;height:fit-content;width:min(max(560px,70vw),1100px,calc(100vw - 2 * var(--gutter)));');
    expect(css).toContain('.sheet.compact{width:min(440px,calc(100vw - 2 * var(--gutter)))}');
    expect(css).not.toMatch(/\.sheet\.(form|wide)[^{]*\{width:min\((560|640)px/);
    expect(open({ html: '<div class="sheet-form">x</div>', title: 'Remove pc-07?' }).sh.className).toBe('sheet form compact');
    expect(open({ html: '<div class="sheet-form">x</div>', title: 'Edit project' }).sh.className).toBe('sheet form');
    expect(open({ html: '<div class="sheet-form">x</div>', cls: 'compact', title: 'Delete 2 parts?' }).sh.className).toBe('sheet compact form');
    expect(js).toContain("openSheet({ title: inf.dataset.infoTitle || 'Details', cls: 'compact',");
    expect(js).toContain("openSheet({ title: `Disconnect this hub from ${p.name}`, cls: 'compact',");
    const paper = open({ html: '<div class="sheet-form mu-item"><b>Paper</b><div class="md prose"><p>Body</p></div></div>', anchor: anchor() });
    expect(paper.sh.className).toBe('sheet form wide');
    expect(paper.scrim.className).toBe('scrim');
    expect(paper.sh.style.left).toBeUndefined();
    expect(open({ html: '<div class="md prose">x</div>', cls: 'wide' }).sh.className).toBe('sheet wide');
  });

  it('opens whole: a menu too tall for the room beside its button, or one on a phone, is the centred dialog or bottom sheet', () => {
    const tall = open({ html: '<div class="sheet-list">long menu</div>', anchor: anchor(), tall: true });
    expect(tall.sh.className).toBe('sheet');
    expect(tall.scrim.className).toBe('scrim');
    expect(tall.sh.style.left).toBeUndefined();
    const phone = open({ html: '<div class="sheet-form">x</div>', anchor: anchor(), desktop: false });
    expect(phone.sh.className).toBe('sheet form');
    expect(phone.sh.attrs['aria-modal']).toBe('true');
  });
});
