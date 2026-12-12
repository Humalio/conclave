import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (f: string) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');

describe('Modules screen (console)', () => {
  const html = read('index.html'), js = read('app.js'), css = read('style.css');
  it('has a Modules tab on the desktop Security bar and on the phone bar', () => {
    expect(html).toMatch(/<button data-go="mods">[^<]*<svg[^>]*><use [^>]*\/><\/svg>Modules<\/button>/);
    expect(html).toMatch(/role="tab" data-go="mods">Modules<\/button>/);
  });
  it('registers the screen: view, route, tab bar and Security area', () => {
    expect(js).toMatch(/VIEWS\.mods = async/);
    expect(js).toMatch(/mods: navRoot\('Modules'\)/);
    expect(js).toMatch(/TAB_BAR = \{[^}]*mods: '#securityBar'/);
  });
  it('lists modules with on/off, tool count, "Data kept" and a Settings button only where settings exist', () => {
    expect(js).toContain('Data kept');
    expect(js).toMatch(/Object\.keys\(m\.setting_specs\)\.length/);
    expect(js).toContain('data-mod-open');
    expect(js).toContain('data-mod-flip');
  });
  it('confirms with the password re-check after a preview, and names a refusal instead of confirming', () => {
    expect(js).toMatch(/\/preview\?on=\$\{want\}/);
    expect(js).toMatch(/if \(p\.refusal\)/);
    expect(js).toMatch(/dbhSheet\(\{ title: `\$\{want \? 'Turn on'/);
  });
  it('lets module cards stack on a phone and keeps their actions touch-sized', () => {
    expect(css).toContain('repeat(auto-fit,minmax(min(100%,21rem),1fr))');
    expect(css).toContain('.mod-actions .btn{min-height:var(--h-touch)}');
    expect(css).toMatch(/\.mods \.mod-tools\{[^}]*overflow-x:hidden|\.mods \.mod-tool \.meta\{white-space:normal/);
  });
});

describe('moduleNav: off, then on again', () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const src = js.slice(js.indexOf('function moduleNav(me) {'), js.indexOf('/* A screen of a module that is off'));
  const btn = (go: string, hidden = false) => ({ dataset: { go } as Record<string, string>, hidden });
  const run = (buttons: ReturnType<typeof btn>[], me: unknown) => new Function('$$', 'moduleNavOwners', `${src}; return moduleNav;`)(() => buttons, new Map())(me);
  it('hides the nav of a module that is off and brings it back when it is on, leaving other hidden buttons alone', () => {
    const hw = btn('hardware'), grant = btn('grant', true), home = btn('home');
    const off = { modules: [{ on: false, nav: ['hardware'] }] }, on = { modules: [{ on: true, nav: ['hardware'] }] };
    run([hw, grant, home], off);
    expect([hw.hidden, grant.hidden, home.hidden]).toEqual([true, true, false]);
    run([hw, grant, home], on);
    expect([hw.hidden, grant.hidden, home.hidden]).toEqual([false, true, false]);
    run([hw, grant, home], off);
    expect(hw.hidden).toBe(true);
  });
});

describe('Modules screen: settings panel', () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  it('a Settings sheet lists the yes/no settings as switch rows, previews the change live and saves it with the password and code (module-settings-sheet.test.ts)', () => {
    expect(js).toContain('data-mod-settings');
    expect(js).toMatch(/\/settings\/preview`, 'POST'/);
    expect(js).toMatch(/`\/modules\/\$\{encodeURIComponent\(m\.id\)\}\/settings`, 'PUT'/);
  });
  it('hides a nav entry a setting turned off, and the Meetings line while meeting notes are off', () => {
    expect(js).toMatch(/m\.on \? m\.hidden_nav \|\| \[\] : m\.nav/);
    expect(js).toContain("modFeatureOff('blueprint', 'meetingNotes')");
  });
});

describe('Modules screen: modules from a folder', () => {
  const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const src = js.slice(js.indexOf('VIEWS.mods = async () => {'), js.indexOf('/* ---------- Settings → Database'));
  /** The screen's markup for one answer of GET /api/modules, with the shared helpers reduced to their text. */
  const render = async (answer: unknown) => {
    const helpers: Record<string, unknown> = {
      VIEWS: {}, moduleConsoleProblems: new Map(), moduleSections: new Map(), placed: async () => [], api: async () => answer, ic: () => '', info: () => '', pill: (t: string) => `[${t}]`, overline: (t: string, n: number) => `# ${t} ${n}\n`,
      esc: (v: unknown) => String(v).replace(/</g, '&lt;'), plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
      row: (r: { title: string; meta: string; trail: string; cls: string }) => `${r.cls}: ${r.title} | ${r.meta} | ${r.trail}\n`,
    };
    const views = new Function(...Object.keys(helpers), `${src}; return VIEWS;`)(...Object.values(helpers)) as { mods(): Promise<{ b: string }> };
    return (await views.mods()).b;
  };
  const mod = (over: object) => ({ id: 'example', name: 'Example', summary: 'Organize <project> evidence.', version: '1.0.0', on: true, tool_count: 4, setting_specs: {}, ...over });

  it('shows the escaped manifest summary on an individual card', async () => {
    const b = await render({ modules: [mod({})] });
    expect(b).toContain('<article class="card mod-card" aria-labelledby="modTitle-example">');
    expect(b).toContain('<p class="mod-sum">Organize &lt;project> evidence.</p>');
    expect(b).toContain('<p class="meta mod-meta">4 tools</p>');
    expect(b).not.toMatch(/moduleApi|hash|Not loaded/);
  });
  it('keeps build metadata in Details and shows each refused folder with its reason', async () => {
    const hash = '0123456789abcdef'.repeat(4);
    const b = await render({ modules: [mod({}), mod({ id: 'probe', name: 'Probe', version: '0.1.0', tool_count: 1, folder: { module_api: 1, hash } })],
      refused: [{ name: 'later', reason: 'It is built for module interface 2; this hub takes 1 (moduleApi).' }] });
    expect(b).toContain('<h3 id="modTitle-probe">Probe</h3>');
    expect(b).toContain('<div class="mod-det" id="modDet-probe" hidden></div>');
    expect(b).not.toContain('0123456789ab');
    expect(src).toContain("kv('Hash (SHA-256)', esc(d.folder.hash)");
    expect(b).toContain('# Not loaded 1');
    expect(b).toContain('mod-ref: later | It is built for module interface 2; this hub takes 1 (moduleApi). | [Refused]');
  });
});
