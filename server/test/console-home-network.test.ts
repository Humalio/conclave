/**
 * The Map's PCs and apps view: the hub in the middle, the paired PCs around it with their apps, and one node for
 * the PCs never paired. The card's code is loaded from public/app.js; /api/topology says who joined and when each PC was last heard from.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const read = (f: string) => readFileSync(join(__dirname, '..', 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = read('app.js'), css = read('style.css');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < a) throw new Error('missing ' + from); return js.slice(a, b); };

type Pc = Record<string, any>;
const H = 3600_000;
const pc = (name: string, o: Pc = {}): Pc => ({ id: 'pc_' + name, name, status: 'active', bridge: { paired: false, online: false }, connector: { status: 'never', online: false }, last_seen_at: null, app_keys: [], ...o });
const app1 = (id: string, name: string, live = 0, status = 'active') => ({ id, app: name, status, sessions: Array.from({ length: live }, () => ({})) });
const online = (name: string, apps: unknown[] = []) => pc(name, { connector: { status: 'online', online: true }, last_seen_at: Date.now(), app_keys: apps });
const away = (name: string, apps: unknown[] = []) => pc(name, { connector: { status: 'offline', online: false }, last_seen_at: Date.now() - 3 * 24 * H, app_keys: apps });

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const page = (pcs: Pc[]) => {
  const box = { innerHTML: '', closest: () => null, expandedApp: null as string | null }, count = { textContent: '' }, sheets: any[] = [];
  const api = new Function('S', '$', 'esc', 'ic', 'plural', 'ago', 'htmlIf', 'none', 'row', 'pill', 'openSheet',
    `${slice('/* ---------- fleet ---------- */', '/* ---------- alerts + chips ---------- */')}\nreturn { renderTopo, unpairedSheet, pcOnline, pcPaired, netState };`)(
    { top: { pcs } }, (s: string) => (s === '#topo' ? box : count), esc, (n: string) => `<i-${n}>`, (n: number, w: string) => `${n} ${n === 1 ? w : w + 's'}`,
    (t: number) => `${Math.round((Date.now() - t) / (24 * H))}d`, (el: { innerHTML: string }, h: string) => { el.innerHTML = h; }, (_: string, l: string) => `none:${l}`,
    (o: { title: string; attrs: Record<string, string>; trail: string }) => `[${o.title}|${o.attrs['data-pc']}|${o.trail}]`, (k: string) => `(${k})`, (o: unknown) => sheets.push(o),
  ) as { renderTopo: () => void; unpairedSheet: (a: unknown) => void; pcOnline: (p: Pc) => boolean; pcPaired: (p: Pc) => boolean; netState: (p: Pc) => string[] };
  return { ...api, box, count, sheets };
};
const names = (h: string) => [...h.matchAll(/<b[^>]*>([^<]*)<\/b>/g)].map((m) => m[1]);

describe('which PCs are paired, and what each node says', () => {
  const p = page([]);
  it('counts a PC as paired once it joined by any way, and never paired otherwise', () => {
    expect(p.pcPaired(pc('new'))).toBe(false);
    expect(p.pcPaired(pc('new', { connector: null }))).toBe(false);
    expect(p.pcPaired(pc('keyed', { app_keys: [app1('k', 'Codex')] }))).toBe(false); // a key nobody used yet
    for (const status of ['suspended', 'disconnected']) expect(p.pcPaired(pc(status, { status: 'suspended', connector: { status, online: false } })), status).toBe(false); // held before it ever joined
    expect(p.pcPaired(away('held', []))).toBe(true);
    expect(p.pcPaired({ ...away('held'), status: 'suspended', connector: { status: 'suspended', online: false } })).toBe(true); // joined, then suspended
    expect(p.pcPaired(pc('bridge', { bridge: { paired: true } }))).toBe(true);
    expect(p.pcPaired(away('conn'))).toBe(true);
    expect(p.pcPaired(pc('used', { last_seen_at: 5 }))).toBe(true);
    expect(p.pcPaired(pc('live', { app_keys: [app1('k', 'Codex', 1)] }))).toBe(true);
  });
  it('says Online, how long it is offline, Disconnected or Suspended, with the line that goes with it', () => {
    expect(p.netState(online('a'))).toEqual(['on', 'Online', 'ok']);
    expect(p.pcOnline(pc('b', { bridge: { paired: true, online: true } }))).toBe(true);
    expect(p.netState(away('c'))).toEqual(['off', 'Offline for 3d', '']);
    expect(p.netState(pc('d', { bridge: { paired: true } }))).toEqual(['off', 'Offline', '']);
    expect(p.netState(pc('e', { connector: { status: 'disconnected', online: false } }))).toEqual(['off', 'Disconnected', 'bad']);
    expect(p.netState({ ...online('f'), status: 'suspended' })).toEqual(['off', 'Suspended', 'bad']);
  });
});

describe('the network', () => {
  const unpaired = Array.from({ length: 14 }, (_, i) => pc(`spare-${String(i + 1).padStart(2, '0')}`));
  const pcs = [away('delta', [app1('k4', 'Codex')]), ...unpaired.slice(0, 7), online('bravo', [app1('k2', 'Codex', 2), app1('k9', 'Old', 0, 'revoked')]), online('alpha', [app1('k1', 'Claude Code', 1)]), ...unpaired.slice(7), away('charlie', [app1('k3', 'Claude Code')])];
  const p = page(pcs); p.renderTopo();
  const h = p.box.innerHTML;
  it('draws the hub, each paired PC once, online ones first, and one node for the 14 never paired', () => {
    expect(p.count.textContent).toBe('18 PCs · 4 apps');
    expect(h.match(/class="net-hub"/g)).toHaveLength(1);
    expect(h.match(/data-pc="/g)).toHaveLength(4);
    expect(names(h)).toEqual(['alpha', 'bravo', 'charlie', 'delta', '14 unpaired PCs']);
    expect(h.match(/data-unpaired/g)).toHaveLength(1);
    expect(h).toContain('spare-01, spare-02, spare-03 and 11 more');
    expect(h.indexOf('data-unpaired')).toBeGreaterThan(h.indexOf('data-pc="pc_delta"'));
  });
  it('opens PCs and quiet app keys, with live apps set up to expand on the Map', () => {
    expect([...h.matchAll(/data-(?:net-app|key)="(k\d)"/g)].map((m) => m[1])).toEqual(['k1', 'k2', 'k3', 'k4']);
    expect(h).toContain('aria-label="Codex: 2 live"');
    expect(h).toContain('aria-label="Claude Code: no live session"');
    expect(js).toContain("if (p) { e.preventDefault(); S.pcFd = p.dataset.pcFocus ? { id: p.dataset.pc, lit: true, scroll: true } : null; openD('pc', p.dataset.pc); return; }");
    expect(js).toContain("const un = t.closest('[data-unpaired]'); if (un) unpairedSheet(un);");
  });
  it('expands five live sessions at their app node and collapses them without leaving the PC graph', () => {
    const app = { ...app1('k1', 'Codex', 5), sessions: Array.from({ length: 5 }, (_, i) => ({ agent_id: `a${i}`, label: `Agent ${i}` })) };
    const p = page([online('alpha', [app])]);
    p.box.expandedApp = 'k1';
    p.renderTopo();
    expect(p.box.innerHTML).toContain('data-net-app="k1" aria-expanded="true" aria-controls="net-agents-k1"');
    expect([...p.box.innerHTML.matchAll(/data-ses="(a\d)"/g)].map((entry) => entry[1])).toEqual(['a0', 'a1', 'a2', 'a3', 'a4']);
    expect(p.box.innerHTML).toContain('data-key="k1">Open app key');
    p.box.expandedApp = null;
    p.renderTopo();
    expect(p.box.innerHTML).not.toContain('data-ses=');
  });
  it('draws one line from the hub to each node, solid, dotted or dashed by its state, ending in the middle of its row', () => {
    const lines = [...h.matchAll(/<path class="(\w+)" vector-effect="non-scaling-stroke" d="M(\d+) 50C50 50 50 ([\d.]+) (\d+) [\d.]+"\/>/g)].map((m) => [m[1], m[2], m[3], m[4]]);
    expect(lines).toEqual([['on', '100', '16.67', '0'], ['on', '100', '50', '0'], ['off', '100', '83.33', '0'], ['off', '0', '25', '100'], ['new', '0', '75', '100']]);
    expect(css).toContain('.net-sp path.on{stroke:var(--ok)}');
    expect(css).toMatch(/\.net-sp path\.off\{[^}]*stroke-dasharray:0 7\}/);
    expect(css).toMatch(/\.net-sp path\.new\{stroke-dasharray:7 6\}/);
  });
  it('lists every never paired PC when its node is chosen, each opening its PC', () => {
    p.unpairedSheet('anchor');
    expect(p.sheets).toHaveLength(1);
    expect(p.sheets[0]).toMatchObject({ title: '14 unpaired PCs', anchor: 'anchor' });
    expect(p.sheets[0].html.match(/\[spare-/g)).toHaveLength(14);
    expect(p.sheets[0].html).toContain('[spare-14|pc_spare-14|]');
  });
  it('reads as a list on a narrow card: no hub or lines, the sides one after the other, apps as chips under their PC', () => {
    const base = css.slice(css.indexOf('#topo{container'), css.indexOf('@container net'));
    expect(base).toContain('.net-hub,.net-sp{display:none}');
    expect(base).toContain('.net-side{display:contents}');
    expect(base).toContain('.net{display:flex;flex-direction:column}');
    expect(css).toContain('@container net (min-width:700px){');
  });
  it('on a phone puts the hub on top and draws each line as the border of its PC node, never as a left edge', () => {
    const phone = css.slice(css.indexOf('@container net (max-width:559.98px){'), css.indexOf('/* pin toggle'));
    expect(phone).toMatch(/\.net-hub\{display:flex;order:-1;/);
    expect(phone).toContain('.net-pc{padding:var(--s1) var(--s3);border:1px solid var(--faint);border-radius:var(--r-md)}');
    expect(phone).toContain('.net-pc.on{border-color:var(--ok)}');
    expect(phone).toContain('.net-pc.off{border-style:dotted}');
    expect(phone).toContain('.net-pc.new{border-style:dashed}');
    expect(phone).not.toMatch(/border-(left|inline-start)/); // design guideline 8, No left accents
    // the three states the borders select are the classes the nodes carry
    for (const line of ['on', 'off', 'new']) expect(h).toContain(`class="net-pc ${line}"`);
  });
  it('on a phone wraps long names and keeps square app chips with a 44 px tap target', () => {
    const phone = css.slice(css.indexOf('@container net (max-width:559.98px){'), css.indexOf('/* pin toggle'));
    expect(phone).toContain('.net-tx>*{white-space:normal;overflow-wrap:anywhere}');
    expect(phone).toContain('.net-app>span:first-of-type{overflow-wrap:anywhere}');
    expect(phone).toMatch(/\.net-app\{position:relative;height:auto;min-height:var\(--h-ctl\);[^}]*border-radius:var\(--r-chip\);[^}]*white-space:normal\}/);
    // 32 px chip, 30 px inside its border, 7 px more above and below; rows 12 px apart so two targets never overlap
    expect(css).toContain('--h-ctl:32px;--h-touch:44px');
    expect(phone).toContain(".net-app::after{content:'';position:absolute;inset:-7px 0}");
    expect(phone).toContain('.net-apps{gap:var(--s3) var(--s2);padding-left:calc(var(--icon) + 2 * var(--s3) + 1px)}');
  });
  it('draws the network in the left column at 1280 and 1440 px, tighter between 700 and 860 px so the apps still fit', () => {
    const from = css.indexOf('@container net (min-width:700px) and (max-width:859.98px){');
    // after the network's own rules, so it overrides them only inside the band
    expect(from).toBeGreaterThan(css.indexOf('@container net (min-width:700px){'));
    const band = css.slice(from, css.indexOf('@container net (min-width:700px) and (max-width:779.98px){'));
    expect(band).toContain('.net{grid-template-columns:minmax(0,1fr) clamp(var(--s8),calc(33cqi - 230px),56px) auto clamp(var(--s8),calc(33cqi - 230px),56px) minmax(0,1fr)}');
    expect(band).toContain('.net-pc{flex-basis:clamp(144px,18cqi,160px);');
    // the stub between a PC and its apps is as long as the space left for it
    for (const r of ['.net-apps{margin-left:var(--s4)}', '.net-apps::before{width:var(--s4)}', '.net-side.l .net-apps{margin:0 var(--s4) 0 0}']) expect(band, r).toContain(r);
    expect(band).toContain('.net-app{padding:var(--s1) var(--s2)}');
  });
  it('puts an app\'s live count under its name in the narrowest drawing, so names keep the chip\'s width', () => {
    const from = css.indexOf('@container net (min-width:700px) and (max-width:779.98px){');
    // after the network's chip rules, whose inline-flex it replaces
    expect(from).toBeGreaterThan(css.indexOf('.net-app{padding:var(--s1) var(--s2)}'));
    const narrow = css.slice(from, css.indexOf('@container net (max-width:559.98px){'));
    expect(narrow).toContain('.net-app{display:grid;grid-template-columns:auto minmax(0,1fr);row-gap:0}');
    expect(narrow).toContain('.net-app>.ok-t{grid-column:2}');
  });
  it('keeps each side inside its column and wraps long names, so one never pushes the PC nodes over the lines', () => {
    const net = css.slice(css.indexOf('@container net (min-width:700px){'), css.indexOf('@container net (min-width:700px) and (max-width:859.98px){'));
    expect(net).toContain('.net-side{display:grid;grid-template-columns:minmax(0,1fr);grid-auto-rows:1fr}');
    expect(net).toContain('.net-tx>*{white-space:normal;overflow-wrap:anywhere}');
    expect(net).toMatch(/\.net-app\{height:auto;min-height:var\(--h-ctl\);[^}]*white-space:normal\}/);
    expect(net).toContain('.net-app>span:first-of-type{overflow-wrap:anywhere}');
  });
  it('gives each app box a 44 px tap area on a touch screen, and leaves the drawing as it is with a mouse', () => {
    const rule = '@media (pointer:coarse){.net-app{min-height:var(--h-touch)}}';
    const from = css.indexOf('@container net (min-width:700px){'), next = css.indexOf('@container net (min-width:700px) and (max-width:859.98px){');
    // inside the drawn network's block, after the 32 px rule it raises
    expect(css.indexOf(rule)).toBeGreaterThan(css.indexOf('.net-app{height:auto;min-height:var(--h-ctl);', from));
    expect(css.indexOf(rule)).toBeLessThan(next);
    // no narrower width lowers it again, and it is the box itself that grows, so two tap areas never overlap
    expect(css.slice(next, css.indexOf('@container net (max-width:559.98px){'))).not.toMatch(/\.net-app[^{]*\{[^}]*height:/);
    expect(css).toContain('--h-ctl:32px;--h-touch:44px');
  });
  it('keeps each size apart: the drawing from 700 px, tighter under 860 px and 780 px, the phone shape under 560 px', () => {
    expect(css.match(/@container net [^{]*\{/g)).toEqual(['@container net (min-width:700px){', '@container net (min-width:700px) and (max-width:859.98px){', '@container net (min-width:700px) and (max-width:779.98px){', '@container net (max-width:559.98px){']);
  });
  it('keeps one or no group when there is little to draw', () => {
    const one = page([pc('solo')]); one.renderTopo();
    expect(names(one.box.innerHTML)).toEqual(['1 unpaired PC']);
    const all = page([online('alpha')]); all.renderTopo();
    expect(all.box.innerHTML).not.toContain('data-unpaired');
    expect(all.box.innerHTML).not.toContain('net-apps');
    const none = page([]); none.renderTopo();
    expect(none.box.innerHTML).toBe('none:No PCs paired yet');
  });
});

describe('/api/topology says who joined and when a PC was last heard from', () => {
  const sys = { kind: 'system' as const, id: null };
  let app: App, base: string, cookie = '', csrf = '';
  const api = async (method: string, path: string, body?: unknown) =>
    (await (await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) })).json()) as any;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahnet-'));
    mkdirSync(join(dir, 'vault'), { recursive: true });
    app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), maintenanceSeconds: undefined }));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    ({ cookie, csrf } = await adminLogin(base));
  });
  afterAll(async () => { await app.close(); });

  it('gives each PC its connector presence and last contact, empty for one never paired', async () => {
    const joined = (await api('POST', '/pcs', { name: 'gw-joined' })).pc.id as string;
    await api('POST', '/pcs', { name: 'gw-spare' });
    const key = app.keys.createAppKey({ machineId: joined, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
    const before = Date.now();
    const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ version: '9.1.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [] }) });
    expect(r.status).toBe(200);
    const pcs = (await api('GET', '/topology')).pcs as Pc[];
    const at = (n: string) => pcs.find((x) => x.name === n)!;
    expect(at('gw-joined').connector).toEqual({ status: 'online', online: true });
    expect(at('gw-joined').last_seen_at).toBeGreaterThanOrEqual(before);
    expect(at('gw-spare')).toMatchObject({ connector: { status: 'never', online: false }, last_seen_at: null });
    // suspended before it ever joined: the hub says suspended, not never, and Home still folds it with the unpaired ones
    await api('POST', `/pcs/${at('gw-spare').id}/suspend`);
    await api('POST', `/pcs/${joined}/suspend`);
    const held = (await api('GET', '/topology')).pcs as Pc[];
    expect(held.find((x) => x.name === 'gw-spare')).toMatchObject({ status: 'suspended', connector: { status: 'suspended' }, last_seen_at: null });
    const home = page(held);
    expect(held.filter(home.pcPaired).map((x) => x.name)).toEqual(['gw-joined']);
    home.renderTopo();
    expect(names(home.box.innerHTML)).toEqual(['gw-joined', '1 unpaired PC']);
    home.unpairedSheet('anchor');
    expect(home.sheets[0].html).toContain('|(Suspended)]');
  });
});
