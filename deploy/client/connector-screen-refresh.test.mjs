// The connector screen refreshes in place (docs/connector.md, "Refresh" and "Open boxes are remembered"): open boxes stay open,
// values change where they are, it waits while someone reads or types, and the open boxes survive a reload. The page's own
// script (`screenClient`) runs here against a small DOM of the test's own (no browser in the test run). Temporary homes only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { requestFolder } from './connector/approvals.mjs';
import { bindFolder } from './connector/registry.mjs';
import { setAgentMessages } from './connector/wake.mjs';
import { startScreen, screenClient, consolePage } from './connector/screen.mjs';
import { canonicalFolder, folderIdentity } from './connector/paths.mjs';

process.env.CONCLAVE_KEY_STORE = 'file';
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-ref-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const pki = testCa('Refresh CA');

// ---- a small DOM: enough of it for the page's script ----
const VOID = new Set(['meta', 'input', 'br', 'link', 'img', 'hr']);
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]));
class Node {
  constructor(type, name) { this.nodeType = type; this.nodeName = name; this.parentNode = null; this.childNodes = []; }
  get ownerRoot() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  get isConnected() { return this.ownerRoot.nodeType === 9 && this.ownerRoot.live; }
  remove() { if (this.parentNode) { const c = this.parentNode.childNodes; c.splice(c.indexOf(this), 1); this.parentNode = null; } }
  replaceWith(n) { const p = this.parentNode, c = p.childNodes; n.remove(); c.splice(c.indexOf(this), 1, n); n.parentNode = p; this.parentNode = null; }
  appendChild(n) { n.remove(); this.childNodes.push(n); n.parentNode = this; return n; }
  get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((c) => c.textContent).join(''); }
  *walk() { for (const c of this.childNodes) { if (c.nodeType === 1) { yield c; yield* c.walk(); } } }
  querySelectorAll(sel) { const parts = sel.split(',').map((s) => s.trim()); return [...this.walk()].filter((e) => parts.some((p) => e.matches(p))); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
}
class Text extends Node { constructor(v, name = '#text', type = 3) { super(type, name); this.nodeValue = v; } }
class El extends Node {
  constructor(tag) { super(1, tag.toUpperCase()); this.tagName = this.nodeName; this.attrs = new Map(); }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  hasAttribute(n) { return this.attrs.has(n); }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  removeAttribute(n) { this.attrs.delete(n); }
  matches(p) {
    const m = /^([a-z]+)?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/.exec(p);
    if (!m) throw new Error(`selector ${p}`);
    return (!m[1] || this.tagName === m[1].toUpperCase()) && (!m[2] || (this.getAttribute('class') ?? '').split(/\s+/).includes(m[2])) && (!m[3] || this.hasAttribute(m[3]));
  }
  closest(p) { let n = this; while (n && n.nodeType === 1) { if (n.matches(p)) return n; n = n.parentNode; } return null; }
  get open() { return this.hasAttribute('open'); }
  set open(v) { if (v === this.open) return; if (v) this.setAttribute('open', ''); else this.removeAttribute('open'); this.ownerRoot.fire?.('toggle', { target: this }); }
  get type() { return this.getAttribute('type') ?? 'text'; }
  get defaultValue() { return this.getAttribute('value') ?? ''; }
  get value() { return this._value ?? this.defaultValue; }
  set value(v) { this._value = v; }
  get options() { return this.querySelectorAll('option'); }
  get defaultSelected() { return this.hasAttribute('selected'); }
  get selectedIndex() { if (this._sel !== undefined) return this._sel; const i = this.options.findIndex((o) => o.defaultSelected); return Math.max(0, i); }
  set selectedIndex(i) { this._sel = i; }
}
class Doc extends Node {
  constructor() { super(9, '#document'); this.listeners = {}; this.activeElement = null; this.live = false; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  fire(t, e) { for (const f of this.listeners[t] ?? []) f(e); }
}
function parse(html) {
  const doc = new Doc(); let cur = doc;
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=/>]+(?:="[^"]*"|='[^']*'|=[^\s>]+)?)*)\s*\/?>|[^<]+/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1]) { let n = cur; while (n !== doc && n.tagName !== m[1].toUpperCase()) n = n.parentNode; if (n !== doc) cur = n.parentNode; continue; }
    if (m[2]) {
      const e = new El(m[2]);
      for (const a of m[3].matchAll(/([^\s=/>]+)(?:="([^"]*)"|='([^']*)'|=([^\s>]+))?/g)) e.setAttribute(a[1].toLowerCase(), unesc(a[2] ?? a[3] ?? a[4] ?? ''));
      cur.appendChild(e);
      const tag = m[2].toLowerCase();
      if (tag === 'script' || tag === 'style') { const end = html.indexOf(`</${tag}>`, re.lastIndex); e.appendChild(new Text(html.slice(re.lastIndex, end))); re.lastIndex = end + tag.length + 3; continue; }
      if (!VOID.has(tag)) cur = e;
      continue;
    }
    if (m[0].startsWith('<!')) continue;
    cur.appendChild(new Text(unesc(m[0])));
  }
  return doc;
}

/** A window around a document: timers run only when the test says so; sessionStorage is shared between "reloads". */
function browser(html, { fetch, storage = new Map() } = {}) {
  const d = parse(html); d.live = true;
  const timers = [], calls = { replace: [], fetch: [] };
  let selection = '';
  const w = {
    sessionStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    fetch: async (url, o) => { calls.fetch.push({ url, o }); return fetch(url, o); },
    DOMParser: class { parseFromString(s) { return parse(s); } },
    location: { replace: (u) => calls.replace.push(u) },
    getSelection: () => ({ isCollapsed: !selection, toString: () => selection }),
  };
  screenClient(w, d, Number(d.querySelector("script[data-refresh]")?.getAttribute("data-refresh") ?? 0));
  return {
    d, w, calls, storage, timers,
    select: (s) => { selection = s; },
    async run(n = 1) { let ms = 0; for (let i = 0; i < n && timers.length; i++) { const t = timers.shift(); ms += t.ms; await t.f(); } return ms; },
    box: (k) => d.querySelectorAll('details[data-box]').find((b) => b.getAttribute('data-box') === k),
  };
}

async function screen(home) {
  const s = await startScreen(home, { win: false, io: { reveal() {} } });
  const cookie = (await fetch(s.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const base = `http://127.0.0.1:${s.port}`;
  const send = (url, o = {}) => fetch(base + url, { ...o, headers: { cookie } });
  return { s, send, html: async () => (await send('/')).text() };
}
const busy = (home) => { const c = canonicalFolder((mkdirSync(join(home, 'w'), { recursive: true }), join(home, 'w'))); requestFolder(home, c, { agent: 'dev-1', hub_id: 'hub-ref', identity: folderIdentity(c) }); };
const keys = (home) => { const k = putHub(home, { hubId: 'hub-ref', origin: 'https://127.0.0.1:9', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforREFRESHtest0001' }); putAgentKey(home, k, 'dev-1', 'ah_ses_FAKEsessionKEYforREFRESH0001'); };

describe('the screen refreshes in place', () => {
  test('given Wake is open, when 30 seconds pass, it is still open and its numbers are new', async () => {
    const home = mk(); keys(home); busy(home);
    const { s, send, html } = await screen(home);
    try {
      const b = browser(await html(), { fetch: send });
      const wake = b.box('set:Wake');
      assert.equal(wake.open, false);
      wake.open = true; // the person opens Wake
      const line = () => b.d.querySelectorAll('div.muted').find((x) => / agents? on · agent messages |^No agents registered here$/.test(x.textContent));
      const numbers = line();
      const sum = () => numbers.textContent;
      assert.equal(sum(), 'No agents registered here');
      // Meanwhile on this PC: an agent folder is registered and agent messages are turned off.
      const f = canonicalFolder((mkdirSync(join(home, 'a2'), { recursive: true }), join(home, 'a2')));
      bindFolder(home, f, { hubId: 'hub-ref', caSha256: caFingerprint(pki.caPem), agent: 'dev-2' });
      setAgentMessages(home, false);
      const ms = await b.run(6);
      assert.equal(ms, 30_000);
      assert.equal(b.calls.fetch.length, 6, 'one fetch every 5 seconds');
      assert.ok(b.calls.fetch.every((c) => c.url === '/?r=1' && c.o.credentials === 'same-origin'), 'same address and cookie, no token');
      assert.equal(b.calls.replace.length, 0, 'never reloaded');
      assert.equal(b.box('set:Wake'), wake, 'the same box, not a new one');
      assert.equal(wake.open, true, 'still open');
      assert.match(sum(), /^1 of 1 agent on · agent messages off/, 'its numbers updated');
      assert.equal(line(), numbers, 'in the same line, not a new one');
      assert.match(wake.textContent, /dev-2/, 'its rows updated too');
      assert.equal(b.timers.length, 1, 'it keeps refreshing while something waits');
    } finally { s.close(); await s.closed; }
  });

  test('given an agent goes online, its badge changes where it is and the page around it stays', async () => {
    const team = (state) => `<div class="card"><details class="team" data-box="team:h1" open><summary><b>Team</b><span class="counts row"><span class="chip ${state === 'ready' ? 'ok' : 'warn'}">1 ${state}</span></span></summary><div class="panel"><details class="agentrow" data-box="agent:h1:dev-1"><summary>dev-1 <span class="chip">${state === 'ready' ? 'Connected' : 'Waiting'}</span></summary><div class="panel"><p>Commands</p></div></details></div></details></div>`;
    const page = (state, refresh = 5) => consolePage({ status: '<div class="card status">ok</div>', needs: '', teams: team(state), settings: '<div class="card"></div>', refresh });
    const b = browser(page('waiting'), { fetch: async () => ({ ok: true, text: async () => page('ready', 0) }) });
    const before = { team: b.box('team:h1'), row: b.box('agent:h1:dev-1'), chip: b.d.querySelectorAll('span.chip')[1], main: b.d.querySelector('main'), first: b.d.querySelector('main').childNodes[0] };
    before.row.open = true;
    await b.run();
    assert.equal(b.box('team:h1'), before.team);
    assert.equal(b.box('agent:h1:dev-1'), before.row);
    assert.equal(before.row.open, true, 'the agent row the person opened stays open');
    assert.equal(b.d.querySelectorAll('span.chip')[1], before.chip, 'the badge is the same node');
    assert.equal(before.chip.textContent, 'Connected');
    assert.equal(b.d.querySelectorAll('span.chip')[0].getAttribute('class'), 'chip ok');
    assert.equal(b.d.querySelector('main').childNodes[0], before.first, 'nothing above it was rebuilt, so nothing jumps');
    assert.equal(b.timers.length, 0, 'nothing waits any more: refreshing stops');
  });

  test('it waits while the pointer is inside an open box, while text is selected, and while someone types', async () => {
    const page = (n) => consolePage({ status: `<div class="card status">${n}</div>`, needs: '', teams: '<div class="card"><details class="team" data-box="team:h1" open><summary>T</summary><div class="panel"><p id="in">inside</p></div></details></div>', settings: '<div class="card"><details class="set" data-box="set:Wake"><summary>Wake</summary><div class="panel"><input name="confirm"></div></details></div>', refresh: 5 });
    let n = 0;
    const b = browser(page(0), { fetch: async () => ({ ok: true, text: async () => page(++n) }) });
    const status = () => b.d.querySelector('.status').textContent;
    const inside = b.d.querySelectorAll("p").find((p) => p.getAttribute("id") === "in");
    b.d.fire('mouseover', { target: inside });
    await b.run(2);
    assert.equal(b.calls.fetch.length, 0, 'pointer inside an open box: no refresh');
    b.d.fire('mouseout', { target: inside, relatedTarget: null });
    await b.run();
    assert.equal(status(), '1');
    b.d.fire('mouseover', { target: b.d.querySelector('.status') });
    await b.run();
    assert.equal(status(), '2', 'pointer outside any open box: refreshes');
    b.select('some words');
    await b.run(2);
    assert.equal(status(), '2', 'a text selection holds it');
    b.select('');
    const input = b.d.querySelector('input');
    input.value = 'al';
    await b.run(2);
    assert.equal(status(), '2', 'typed text holds it');
    assert.equal(input.value, 'al');
    input.value = '';
    await b.run();
    assert.equal(status(), '3');
  });

  test('the open boxes come back after a real reload; a box never touched keeps its default', async () => {
    const home = mk(); keys(home);
    const { s, html } = await screen(home);
    try {
      const page = await html();
      const storage = new Map();
      const one = browser(page, { storage });
      assert.equal(one.timers.length, 0, 'nothing waits: no refresh');
      one.box('set:keys').open = true;
      one.box('set:Wake').open = true;
      one.box('set:Wake').open = false;
      assert.equal(one.d.querySelectorAll('details.tcard')[0].open, false, 'a team card starts collapsed');
      one.d.querySelectorAll('details.tcard')[0].open = true;
      const two = browser(await html(), { storage });
      assert.equal(two.box('set:keys').open, true, 'Keys protected details reopened');
      assert.equal(two.box('set:Wake').open, false);
      assert.equal(two.d.querySelectorAll('details.tcard')[0].open, true, 'the team the person opened opens again');
      assert.equal(two.box('set:Account profiles').open, false, 'untouched: its default');
      assert.deepEqual(Object.keys(JSON.parse(storage.get('conclave-screen-boxes'))).sort(), ['set:keys', 'set:Wake', one.d.querySelectorAll('details.tcard')[0].getAttribute('data-box')].sort());
    } finally { s.close(); await s.closed; }
  });

  test('a refused fetch reloads to show why; an unreachable screen is tried again', async () => {
    const page = consolePage({ status: '', needs: '', teams: '', settings: '', refresh: 5 });
    let answer = () => { throw new Error('offline'); };
    const b = browser(page, { fetch: async () => answer() });
    await b.run();
    assert.equal(b.calls.replace.length, 0);
    assert.equal(b.timers.length, 1, 'tried again later');
    answer = () => ({ ok: false, text: async () => 'Refused' });
    await b.run();
    assert.deepEqual(b.calls.replace, ['/?r=1']);
    assert.equal(b.timers.length, 0);
  });
});
