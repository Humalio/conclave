/**
 * The workspace tab bars (docs/design-guidelines.md, Workspace tab bar): one row at every width. Security's tabs never wrap
 * (they scroll sideways when they do not fit) and the screen's buttons share their line: the view's actions, then one "New"
 * button, an action and not a tab, at the right end, apart from the tabs. New's menu creates a session key, an app key or a permission
 * template. Access and agents is the first tab (docs/design-guidelines.md, Settings workspace); Keys and Agent access are part of it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const pub = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const html = pub('index.html'), css = pub('style.css');
const bar = html.slice(html.indexOf('id="securityBar"'), html.indexOf('id="vaultBar"'));
const appJs = () => pub('app.js');

describe('the Settings entry (the security area)', () => {
  const order = (h: string, re: RegExp) => [...h.matchAll(re)].map((x) => x[1]);
  it('the rail reads Work, Vault, Settings, Auditing and the phone nav the same; the ids stay', () => {
    const rail = html.slice(html.indexOf('<aside class="side"'), html.indexOf('</aside>'));
    expect(order(rail, /data-go="(agents|vault|security|log)"/g)).toEqual(['agents', 'vault', 'security', 'log']);
    expect(rail).toContain('aria-label="Settings"');
    expect(rail).not.toContain('aria-label="Security"');
    const nav = html.slice(html.indexOf('<nav class="bnav"'), html.indexOf('</nav>', html.indexOf('<nav class="bnav"')));
    expect(order(nav, /data-go="([a-z]+)"/g)).toEqual(['agents', 'vault', 'security', 'log']);
    expect(nav).toContain('Settings<');
    expect(html).toContain('id="securityTitle"');
    expect(appJs()).toContain("security: 'Settings'");
  });
});

describe('Security tab bar', () => {
  it('the desktop tabs start with Access and agents, hold no Keys or Agent access; one New menu button sits beside them in the same row', () => {
    const seg = bar.slice(bar.indexOf('<nav class="seg ws-tabs'), bar.indexOf('</nav>'));
    expect(seg).not.toContain('data-go="grant"');
    expect([...seg.matchAll(/data-go="([a-z]+)"/g)].map((x) => x[1])).toEqual(['sessions', 'pcs', 'req', 'shares', 'relays', 'db', 'mods']);
    expect(seg).toContain('<button data-go="sessions"><svg class="i"><use href="#i-key"/></svg>Access and agents</button>');
    expect(seg).not.toContain('data-go="reset"'); // Reset is in the Database page's danger zone, not a tab
    const row = bar.slice(bar.indexOf('<div class="ws-row only-d">'), bar.indexOf('</div>'));
    expect(row).toContain('<nav class="seg ws-tabs');
    expect(row).toContain('<button type="button" class="btn sm ws-grant" data-sec-new aria-haspopup="true"><svg class="i"><use href="#i-plus"/></svg>New<svg class="i"><use href="#i-cdown"/></svg></button>');
    expect(row).not.toContain('data-go="grant"');
  });
  it('the phone tabs start with Access and agents, have no Agent access or Reset tab and no New button', () => {
    const m = bar.slice(bar.indexOf('<nav class="tabs only-m"'));
    expect([...m.slice(0, m.indexOf('</nav>')).matchAll(/data-go="([a-z]+)"/g)].map((x) => x[1])).toEqual(['sessions', 'pcs', 'req', 'shares', 'db', 'mods']);
    expect(m).not.toContain('data-sec-new');
  });
  it('Reset is a danger zone at the end of the Database page, for admins only (operator walk-through finding 3)', () => {
    expect(html).not.toContain('data-go="reset"');
    const js = appJs();
    const dangerFn = js.slice(js.indexOf('const dbDanger = '), js.indexOf('VIEWS.lock = '));
    expect(dangerFn).toContain("S.me?.role !== 'admin' ? ''");
    expect(dangerFn).toContain("kd('Danger zone',");
    expect(dangerFn).toContain('data-go="reset"');
    const reset = js.slice(js.indexOf('VIEWS.reset = async'), js.indexOf('const dbhRun ='));
    expect(reset).toContain('id="rsPw" type="password"');
    const lock = js.slice(js.indexOf('VIEWS.lock = '), js.indexOf('\n};\n', js.indexOf('VIEWS.lock = ')));
    expect(lock).not.toContain('Danger');
    const db = js.slice(js.indexOf('VIEWS.db = async'), js.indexOf('    after() {', js.indexOf('VIEWS.db = async')));
    expect(db).toContain('${dbDanger()}</div></div>');
  });
  it('a workspace tab bar is one row: the tabs never wrap and scroll sideways instead', () => {
    expect(css).toContain('.ws-tabs{flex-wrap:nowrap;overflow-x:auto;max-width:100%;min-width:0;scrollbar-width:none}');
    expect(css).not.toMatch(/\.ws-tabs\{flex-wrap:wrap\}/);
    expect(css).toContain('.ws-tabs button{flex:none}');
    // The strip clips what is outside it, so the focus ring sits inside the button.
    expect(css).toContain('.ws-tabs button:focus-visible{outline-offset:-2px}');
    expect(css).toContain('.ws-row{display:flex;align-items:center;gap:var(--s3);flex:1 1 420px;min-width:0}');
    expect(css).toContain('.ws-grant{flex:none;margin-left:auto}');
    // The Security row fills the page's width, so New sits at its right end, not right after the tabs.
    expect(css).toContain('#securityBar>.ws-row{flex:1 1 100%}');
  });
});

const js = pub('app.js');
const part = (start: string, end: string) => { const i = js.indexOf(start); if (i < 0) throw new Error(`app.js has no ${start}`); return js.slice(i, js.indexOf(end, i) + end.length); };

describe('the Security bar\'s New menu', () => {
  const went: string[] = [];
  let sheet = '';
  const sh = { listeners: [] as ((e: unknown) => void)[], addEventListener(_: string, f: (e: unknown) => void) { this.listeners.push(f); } };
  const ctx = vm.createContext({
    go: (t: string) => went.push(t), esc: (x: string) => x, ic: (n: string) => `<i data-ic="${n}"></i>`, closeSheet: () => {},
    openSheet: (o: { html: string }) => { sheet = o.html; return sh; },
  });
  vm.runInContext(part('const SEC_NEW = ', '}];\n') + part('function openMenu(', '\n}\n') + '\nthis.F = { SEC_NEW, openMenu };', ctx);
  const F = (ctx as unknown as { F: Record<string, any> }).F;

  it('lists Session key, App key (with its one line) and Permission template; each opens its route', () => {
    const items = F.SEC_NEW();
    expect(items.map((m: { label?: string; divider?: boolean }) => m.divider ? '---' : m.label)).toEqual(['Session key', 'App key', 'Permission template']);
    expect(items[1].val).toBe('For a PC set up by hand; use Add PC instead');
    for (const m of items) if (m.fn) m.fn();
    expect(went).toEqual(['new', 'app', 'tplnew']);
  });

  it('draws the items in the console\'s menu, each with its line, and a click runs the item', () => {
    went.length = 0;
    F.openMenu(F.SEC_NEW(), {});
    expect(sheet.match(/class="sheet-item[ "]/g)).toHaveLength(3);
    expect(sheet).toContain('class="sheet-item wrap" data-ovf="1"');
    expect(sheet).not.toContain('sheet-sep');
    expect(sheet).toContain('<span class="sheet-val">for an agent</span>');
    expect(sheet).toContain('<span class="sheet-val">For a PC set up by hand; use Add PC instead</span>');
    const b = { dataset: { ovf: '1' }, classList: { contains: () => false } };
    sh.listeners[0]!({ target: { closest: () => b } });
    expect(went).toEqual(['app']);
  });

  it('is wired: the button (and the phone +) opens the menu, and it is lit while a new key or template is being made', () => {
    expect(js).toContain("const sn = t.closest('[data-sec-new]'); if (sn) { openMenu(SEC_NEW(), sn); return; }");
    expect(js).toContain("if (nk) { openMenu(SEC_NEW(), nk); return; }");
    expect(js).toContain("sessions: 'sessions', ses: 'sessions', key: 'sessions', new: 'sessions', app: 'sessions', tpls: 'sessions', tplnew: 'sessions',");
    expect(js).toContain("$$('#securityBar [data-sec-new]').forEach(button => highlight(button, ['new', 'app', 'tplnew'].includes(t)));");
  });

  it('the Keys view and the Agent access page are gone; their addresses open Access and agents', () => {
    expect(js).not.toContain('  async keys() {');
    expect(js).not.toContain('  async grant() {');
    expect(js).toContain("keys: async () => ['sessions', ''], grant: async () => ['sessions', ''],");
  });
});

describe('the Settings header keeps every button on the tabs\' line', () => {
  /** openD's placing of a view's actions, run on a stand-in bar. */
  const place = (actions: string, grant: boolean) => {
    const calls: string[] = [], rec = (on: string) => ({ insertAdjacentHTML: (at: string, h: string) => calls.push(`${on} ${at} ${h}`) });
    const dA = { innerHTML: actions }, button = grant ? rec('New') : null;
    new Function('host', 'r', '$', part('  if (host && r.a) {', '\n  }\n'))(rec('bar'), { a: actions }, (q: string) => (q === '#dA' ? dA : q === ':scope > .ws-row > .ws-grant' ? button : null));
    return { calls, header: dA.innerHTML };
  };

  it('puts the view\'s actions into the tab row right before New, and elsewhere at the end of the bar', () => {
    expect(place('<button>Add</button>', true)).toEqual({ calls: ['New beforebegin <div class="ws-act"><button>Add</button></div>'], header: '' });
    expect(place('<button>Add</button>', false)).toEqual({ calls: ['bar beforeend <div class="ws-act"><button>Add</button></div>'], header: '' });
    expect(place('', true).calls).toEqual([]);
  });

  it('lays them on one line from 1024 px, all 32 px and 8 px apart', () => {
    expect(css).toContain('@media (min-width:1024px){\n  #securityBar>.ws-row{flex-wrap:nowrap}\n  #securityBar>.ws-row>.ws-act{flex-wrap:nowrap}\n}');
    expect(css).toContain('#securityBar>.ws-row>.ws-act{flex:none;max-width:100%;justify-content:flex-end}');
    expect(css).toContain('#securityBar>.ws-row>.ws-act+.ws-grant{margin-left:calc(var(--s2) - var(--s3))}');
    expect(css).toContain('@media (min-width:768px){\n  #securityBar>.ws-row :is(.btn,.sel){height:var(--h-ctl)}\n}');
    expect(css).toContain('@media (min-width:768px) and (max-width:1439.98px){\n  #securityBar .ws-tabs button>svg{display:none}\n}');
    // Phones keep their own rules: the desktop row is hidden and the view's action bar holds the actions.
    expect(css).toContain('.section-bar .ws-act{display:none}');
  });

  it('from 768 to 1023 px gives the tabs their own line, so the buttons and New wrap together to the right end', () => {
    const mid = /@media \(min-width:768px\) and \(max-width:1023\.98px\)\{\n  #securityBar>[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(mid).toContain('#securityBar>.ws-row:has(>.ws-act){display:grid;grid-template-columns:minmax(0,1fr) auto auto}');
    expect(mid).toContain('#securityBar>.ws-row:has(>.ws-act)>.ws-tabs{grid-column:1/-1;justify-self:start;max-width:100%}');
    expect(mid).toContain('#securityBar>.ws-row:has(>.ws-act)>.ws-act{grid-column:2}');
    const doc = readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8');
    expect(doc).toContain('those buttons and **New** the next, together at its right end');
  });

  it('fades the clipped edge of the tabs and brings the selected one into view', () => {
    const asked: string[] = [];
    const lines = ['const SCROLL_TABS = ', 'const tabsFade = ', 'const tabsReveal = '].map((a) => part(a, '\n')).join('');
    new Function('$$', 'tabsFadeOne', `${lines}\ntabsFade({}); tabsReveal({});`)((q: string) => { asked.push(q); return []; }, () => {});
    expect(asked).toEqual(['.tabs,#securityBar .ws-tabs,.ag-tabs,.lib-kinds', '.tabs,#securityBar .ws-tabs,.ag-tabs,.lib-kinds']);
    expect(js).toContain("if (e.target.matches?.(SCROLL_TABS)) tabsFadeOne(e.target); }, true);");
    expect(css).toContain(':is(#securityBar .ws-tabs,.ag-tabs,.lib-kinds).fade-l{--fl:var(--s6)}');
    expect(css).toContain(':is(#securityBar .ws-tabs,.ag-tabs,.lib-kinds).fade-r{--fr:var(--s6)}');
    expect(css).toMatch(/:is\(#securityBar \.ws-tabs,\.ag-tabs,\.lib-kinds\)\{position:relative;--fl:0px;--fr:0px;-webkit-mask-image:linear-gradient/);
  });

  it('is described in the design guidelines', () => {
    const doc = readFileSync(join(process.cwd(), '..', 'docs', 'design-guidelines.md'), 'utf8');
    expect(doc).toContain('From 1024 px that line never wraps');
  });
});
