/**
 * The connector's local screen (docs/onboarding.md, "Pairing" and "Starting the team"; docs/connector.md, "The connector's screen"):
 * pairing, then setup, on this PC only. It listens on 127.0.0.1 on a random port and answers nobody else:
 *
 * - The address it opens carries a one-time token; the first visit trades it for a cookie (HttpOnly, SameSite=Strict)
 *   and the token stops working. Every other request needs that cookie.
 * - The Host header must be this address (a DNS-rebinding page has another), and every POST must come with this
 *   address as its Origin (another site's form cannot post here).
 * - It stops on its own after an hour with no visit, and on `close()`.
 *
 * The page, top to bottom: a status line (all good, or what is wrong and the one action that fixes it, with Check now); at most
 * one notice (agents the hub removed or retired: one line whose count opens their list, with Clean up); a "Needs you" card when
 * something waits (Deny and Allow for each folder and key pickup, never "Allow all"; what was just denied stays below it, still
 * allowable); the teams as a grid of cards
 * that open to their agents (quiet teams fold into one card); and one Settings card, a row per setting. Text that came from the
 * hub (team and agent names, roles) is always escaped; one muted line under Teams says where names and notes come from.
 *
 * The pairing code is never shown back, never put in a page, a log or the address. Pages are plain server-rendered
 * HTML with small inline scripts for the Copy buttons and the in-place refresh (`screenClient`); nothing is loaded from elsewhere.
 */
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { readKeyFile } from './keyfile.mjs';
import { pair, PAIR_LINES } from './pairing.mjs';
import { advance, agentRows, retryAgent, pending, cleanUpGone, roleWords, GONE_STATES, AGENT_STATES, SUSPENDED_LINE } from './onboard.mjs';
import { setSwitch, autoUpdateOn, readPathSetting } from './settings.mjs';
import { usageOptIn, setUsageOptIn } from './usage.mjs';
import { hardwareOptIn } from './hardware.mjs';
import { clientProgram, setClientPath } from './entries.mjs';
import { runRemoval } from './uninstall.mjs';
import { notice } from './notices.mjs';
import { installPrivateGit, GIT_OFFER } from './git.mjs';
import { WIN, oneLine } from './paths.mjs';
import { listDestinations, addDestination, removeDestination, destinationChanged, sameDirectory, sourceAccess, repositoryAccess, repositoryProject, selectRepositoryFile, resolveJobDecisionGrant } from './destinations.mjs';
import { restoreView, approveFolder } from './restore.mjs';
import { waiting, deliveryLine } from './deliveries.mjs';
import { listProfiles, addProfile, setHidden, removeProfile, bindAgent, profileOf, listTeams, bindRegisteredTeam } from './profiles.mjs';
import { foldersOfHub } from './registry.mjs';
import { pendingList, approveFolder as allowFolder, approvePickup, denyFolder, denyPickup } from './approvals.mjs';
import { storeName, STORE_LINES } from './keystore.mjs';
import { wakeSettings, setWake, setAllWake, setAgentMessages, dismissWakeNotice, wakeEnabled, wakeKey } from './wake.mjs';
import { allBindings } from './registry.mjs';
import { isHardened } from './isolation.mjs';
import { CONNECTOR_VERSION } from './version.mjs';
import { workerLockPath } from './service.mjs';
import { alive } from './run.mjs';
import { clientFor } from './clients/index.mjs';
import { checksOff, setChecksOff } from './settings.mjs';
import { readReachLog } from './reach.mjs';
import { signInProblems } from './signin.mjs';
import { listWorkFolders, addWorkFolder, removeWorkFolder, commandsOn, setCommands, setCommandsForBindings, teamCommandKey, standingTeamCommands, setStandingTeamCommands, configuredWorkFolderDelegation, setWorkFolderDelegation, workPermissionControl, setLocalWorkControl, WORK_FOLDER_LINES } from './workaccess.mjs';

export const IDLE_MS = 60 * 60_000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Text the hub supplied (a team name, an agent label or role, an origin): always escaped. The span is a plain marker, never styled. */
const hub = (s) => `<span class="hub">${esc(s)}</span>`;
/** "just now", "3 min ago", "2 h ago", "1 d ago". */
export function ago(at, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Number(at)) / 1000));
  if (!Number.isFinite(s) || !at) return '';
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}
/** True if a POST came from this screen: its Origin is one of the screen's own addresses, or it is `null` and the browser
 * says the request is same-origin (`Sec-Fetch-Site`, which a page cannot set). Host and the session cookie are checked apart. */
export const sentFromScreen = (headers, hosts) => {
  const origin = String(headers.origin ?? '');
  if (hosts.map((h) => `http://${h}`).includes(origin)) return true;
  return origin === 'null' && String(headers['sec-fetch-site'] ?? '') === 'same-origin';
};
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

// Type is 11, 12, 13 and 16 px in weights 400, 500 and 600; space is on a 4 px grid; chips have 3 px corners, buttons 8, cards 12,
// switches are round; icons are 16 px with a 1.75 stroke in a 32 px leading column (docs/design-guidelines.md). One column, 880 px at most.
const CSS = `:root{color-scheme:light;--bg:#f4f5f8;--panel:#fff;--text:#1b2233;--muted:#566177;--line:#dce1ea;--accent:#9b3422;--accent-ink:#fff;--accent-soft:#fae4dd;--ok:#176745;--warn:#8b5510;--bad:#aa2837;--ok-bg:#e6f4ec;--warn-bg:#fbf4e7;--bad-bg:#fff0f0}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#101217;--panel:#191d27;--text:#edf0f7;--muted:#a8b2c7;--line:#343b4c;--accent:#ff977e;--accent-ink:#271511;--accent-soft:#3c292b;--ok:#7ddcb3;--warn:#ffd08c;--bad:#ff9da7;--ok-bg:#1b2e27;--warn-bg:#2b241f;--bad-bg:#321f27}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:400 13px/20px system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:880px;margin:0 auto;padding:24px 16px 48px}h1{font:600 16px/24px system-ui,-apple-system,"Segoe UI",sans-serif;margin:0 0 8px}h2{font:600 13px/20px system-ui;margin:24px 0 4px}h3{font:600 13px/20px system-ui;margin:16px 0 4px}
p{margin:8px 0}.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin:12px 0}.muted{color:var(--muted);font-size:12px;line-height:16px}
.card.needs{border-color:var(--warn);background:var(--warn-bg)}.card.needs h2{color:var(--warn);margin-top:0}
label{display:block;margin:8px 0 4px;font-weight:500}label.tick{display:inline-flex;gap:4px;align-items:center;margin:0;font-weight:400}
input[type=text],input[type=url],select{width:100%;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font:inherit}.row input[type=text],.row select{width:auto;flex:1 1 160px;min-width:0}
button,.btn{display:inline-flex;align-items:center;justify-content:center;font:600 13px/20px system-ui;min-height:32px;padding:4px 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel);color:var(--text);cursor:pointer;text-decoration:none;white-space:nowrap}
button.pri,.btn.pri{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}button.quiet{color:var(--muted)}button.bad{color:var(--bad);border-color:var(--bad);background:var(--bad-bg)}
a{color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row.between{justify-content:space-between}.grow{flex:1 1 auto;min-width:0}
.chip{display:inline-block;font-size:11px;line-height:16px;font-weight:500;padding:0 6px;border-radius:3px;border:1px solid currentColor;white-space:nowrap}.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.chip.dim{color:var(--muted)}
.need{border-top:1px solid var(--line);padding:12px 0}.need:first-of-type{border-top:0}.need .path{display:block;margin:4px 0;color:var(--muted);overflow-wrap:anywhere}ul.paths{margin:8px 0 0;padding:0;list-style:none}ul.paths li{margin:8px 0}
.alert{margin:4px 0;padding:4px 8px;border:1px solid var(--warn);border-radius:6px;color:var(--warn);font-size:12px;line-height:16px}
details{margin:0}details>summary{cursor:pointer;list-style:none}details>summary::-webkit-details-marker{display:none}
code,pre{font:12px/16px ui-monospace,Consolas,monospace}code{overflow-wrap:anywhere}pre{white-space:pre-wrap;word-break:break-all;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:8px;margin:4px 0}
.msg{border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:12px 0;background:var(--panel)}.msg.bad{border-color:var(--bad);background:var(--bad-bg)}
.head{display:flex;align-items:center;gap:12px;margin-bottom:16px}.head h1{margin:0}.mark{width:32px;height:32px;display:grid;place-items:center;flex:none;border-radius:8px;background:var(--accent-soft);color:var(--accent);font:700 16px/1 system-ui}
.ico{width:32px;height:32px;display:grid;place-items:center;flex:none;border-radius:8px;background:var(--bg);color:var(--muted)}.ico svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.status{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:0}.status .grow{min-width:200px}.status .ico.ok{background:var(--ok-bg);color:var(--ok)}.status .ico.warn{background:var(--warn-bg);color:var(--warn)}.status .ico.bad{background:var(--bad-bg);color:var(--bad)}
.status b{display:block;font-size:16px;line-height:24px}.status .acts{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.notice{display:flex;gap:8px 12px;align-items:center;flex-wrap:wrap;margin:12px 0;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel)}.notice form{display:flex;gap:8px 12px;align-items:center;flex-wrap:wrap;margin-left:auto}
.notice:has(.gone){align-items:flex-start}.notice .gone{flex:1 1 240px;min-width:0}.notice .gone>summary{min-height:32px;display:flex;align-items:center;flex-wrap:wrap;gap:0 4px}.gone .count{color:var(--accent);font-weight:600}.gone .count::after{content:"›";display:inline-block;margin-left:4px}.gone[open] .count::after{transform:rotate(90deg)}.gone ul{margin:4px 0;padding-left:20px}
.tgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(232px,1fr));gap:12px;margin:8px 0}
.tcard{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 16px;min-width:0}.tcard[open]{grid-column:1/-1}.tcard.look{border-color:var(--warn)}
.tcard>summary{display:grid;gap:4px}.tcard>summary .name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.tcard>summary .roles{color:var(--muted);font-size:12px;line-height:16px}.tcard>summary .chips{display:flex;gap:4px;flex-wrap:wrap}
.tcard .body{margin-top:12px;border-top:1px solid var(--line);padding-top:4px}.tcard.more .tgrid{margin-top:12px}
.arow{border-top:1px solid var(--line);padding:8px 0}.arow:first-child{border-top:0}.arow .line{display:flex;gap:4px 8px;align-items:center;flex-wrap:wrap}.arow .line .grow{min-width:120px}.arow .fix{margin:4px 0 0}
.arow>summary{display:flex;gap:4px 8px;align-items:center;flex-wrap:wrap}.arow .panel{margin:8px 0}
.srow{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;padding:12px 0;border-top:1px solid var(--line)}.srow>.grow{flex:1 1 0;min-width:0}.srow:first-child{border-top:0;padding-top:4px}.srow:last-child{padding-bottom:4px}
.srow .t{font-weight:600}.srow .ctl{display:flex;gap:8px;align-items:center;justify-content:flex-end;flex:0 0 auto}.srow .ctl:empty{display:none}.srow .more{flex:1 1 100%;min-width:0;padding-left:44px}.srow .more>summary{color:var(--accent);font-size:12px;line-height:16px;font-weight:500}.srow .more .panel{margin:8px 0 0}
.srow.danger .t,.srow.danger .ico{color:var(--bad)}.srow.danger .ico{background:var(--bad-bg)}
.switch{position:relative;width:44px;height:24px;min-height:24px;padding:0;border-radius:999px;background:var(--line);border:0;flex:none}.switch::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.switch[aria-checked=true]{background:var(--accent)}.switch[aria-checked=true]::after{left:23px}.switch .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.list{margin:4px 0;padding:0;list-style:none}.list li{display:flex;gap:4px 8px;align-items:center;flex-wrap:wrap;padding:4px 0;border-top:1px solid var(--line)}.list li:first-child{border-top:0}.list li>.grow{flex:1 1 0}.list li>form{flex:none}
@media(max-width:480px){main{padding:16px 16px 40px}.status .acts{width:100%}.notice form{margin-left:0}.tgrid{grid-template-columns:1fr}}`;
const COPY = `document.addEventListener('click',e=>{const b=e.target.closest('[data-copy]');if(!b)return;navigator.clipboard.writeText(document.getElementById(b.dataset.copy).textContent).then(()=>{b.textContent='Copied';setTimeout(()=>b.textContent='Copy',1500)})})`;

/**
 * The page's own script (docs/connector.md, "Refresh" and "Open boxes are remembered"), sent inline as its source text.
 * - Every box (`details[data-box]`) keeps its open state in sessionStorage, keyed by box, so a reload opens the same boxes.
 * - With `every` > 0 it fetches `/?r=1` every `every` seconds with the page's own cookie and changes in place only what
 *   changed: a node is kept when its tag and box key match, so open boxes, scroll and selection stay. It stops once the
 *   fetched page no longer refreshes, and reloads only when the fetch is refused (to show why).
 * - It waits while a field has focus or was changed, while text is selected, and while the pointer is inside an open box.
 * It runs in the browser; the tests run it against a small DOM of their own.
 */
export function screenClient(w, d, every) {
  const KEY = 'conclave-screen-boxes';
  const stored = () => { try { return JSON.parse(w.sessionStorage.getItem(KEY) || '{}') || {}; } catch { return {}; } };
  const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-box') : null);
  const restore = () => { const s = stored(); for (const b of d.querySelectorAll('details[data-box]')) { const k = b.getAttribute('data-box'); if (Object.prototype.hasOwnProperty.call(s, k) && b.open !== !!s[k]) b.open = !!s[k]; } };
  d.addEventListener('toggle', (e) => {
    const k = e.target && e.target.getAttribute ? e.target.getAttribute('data-box') : null;
    if (!k) return;
    const s = stored(); s[k] = !!e.target.open;
    try { w.sessionStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private window: the boxes are simply not remembered */ }
  }, true);
  // A form that turns something off asks first (`data-ask`); one that needs a typed word (`data-type`) asks for it and sends it
  // as `confirm`, which the screen checks again, so nothing is changed by a click alone.
  d.addEventListener('submit', (e) => {
    const f = e.target, ask = f.getAttribute ? f.getAttribute('data-ask') : null, word = f.getAttribute ? f.getAttribute('data-type') : null;
    if (word) {
      const v = w.prompt(`${ask ? ask + '\n\n' : ''}Type ${word} to confirm.`);
      if (v === null) { e.preventDefault(); return; }
      const c = f.querySelector('input[name=confirm]'); if (c) c.value = v;
    } else if (ask && !w.confirm(ask)) e.preventDefault();
  }, true);
  restore();
  if (!(every > 0)) return;
  let over = null;
  d.addEventListener('mouseover', (e) => { over = e.target; });
  d.addEventListener('mouseout', (e) => { if (!e.relatedTarget) over = null; });
  const reading = () => {
    const a = d.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
    for (const i of d.querySelectorAll('input,textarea')) if (i.type !== 'hidden' && i.value !== i.defaultValue) return true;
    for (const s of d.querySelectorAll('select')) { let k = 0; [...s.options].forEach((o, n) => { if (o.defaultSelected) k = n; }); if (s.selectedIndex !== k) return true; }
    const sel = w.getSelection ? w.getSelection() : null;
    if (sel && !sel.isCollapsed && String(sel)) return true;
    return !!(over && over.isConnected && over.closest && over.closest('details[open]'));
  };
  const morph = (a, b) => {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName || keyOf(a) !== keyOf(b)) { a.replaceWith(b); return; }
    if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
    for (const at of [...a.attributes]) if (at.name !== 'open' && !b.hasAttribute(at.name)) a.removeAttribute(at.name);
    for (const at of [...b.attributes]) if (at.name !== 'open' && a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
    const x = [...a.childNodes], y = [...b.childNodes];
    y.forEach((n, i) => { if (i < x.length) morph(x[i], n); else a.appendChild(n); });
    x.slice(y.length).forEach((n) => n.remove());
  };
  const later = () => w.setTimeout(tick, every * 1000);
  async function tick() {
    if (reading()) return later();
    let html;
    try {
      const r = await w.fetch('/?r=1', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) { w.location.replace('/?r=1'); return; }
      html = await r.text();
    } catch { return later(); }
    const next = new w.DOMParser().parseFromString(html, 'text/html');
    const m = d.querySelector('main'), n = next.querySelector('main');
    if (!m || !n || !n.querySelector('.connector-shell')) { w.location.replace('/?r=1'); return; }
    if (reading()) return later();
    morph(m, n);
    restore();
    if (next.querySelector('script[data-refresh]')) later();
  }
  later();
}
function page(title, body, { refresh = 0 } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main><script>${COPY}</script><script data-screen${refresh ? ` data-refresh="${refresh}"` : ''}>(${screenClient})(window,document,${refresh ? Number(refresh) : 0})</script></body></html>`;
}
/** The paired screen, one column: the status line, at most one notice, what needs you, the team cards, and the settings card. */
export function consolePage({ status, notice = '', needs = '', teams, settings, message = '', refresh = 0 }) {
  return page('Conclave connector', `<div class="connector-shell">
    <header class="head"><span class="mark" aria-hidden="true">C</span><h1>Conclave on this PC</h1></header>${message}
    ${status}${notice}${needs}
    <section aria-label="Teams" id="teams"><h2>Teams</h2><p class="muted">Names and notes come from your hub.</p>${teams}</section>
    <section aria-label="Settings" id="settings"><h2>Settings</h2>${settings}</section>
  </div>`, { refresh });
}
let copyId = 0;
const copyBox = (text) => { const id = `c${++copyId}`; return `<pre id="${id}">${esc(text)}</pre><button type="button" data-copy="${id}">Copy</button>`; };
const form = (action, fields, label, cls = '') => `<form method="post" action="${action}" style="display:inline">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}<button class="${cls}">${esc(label)}</button></form>`;
const chip = (text, tone = '') => `<span class="chip ${tone}">${esc(text)}</span>`;

/** The pairing form. The code field always starts empty: a code is never put back into a page. */
function pairForm(msg, { origin = '', check = '', confirm = false } = {}) {
  return `<h1>Pair this PC with your Conclave hub</h1>
<p class="muted">Enter what the console showed when your administrator added this PC. The connector checks the hub's certificate against the hub check before it sends the code.</p>
${msg ? `<div class="msg ${msg.bad ? 'bad' : ''}">${esc(msg.text)}</div>` : ''}
<form method="post" action="/pair" class="card" autocomplete="off">
<label for="o">Hub address</label><input id="o" type="url" name="origin" required placeholder="https://hub.example:8443" value="${esc(origin)}">
<label for="k">Hub check</label><input id="k" type="text" name="check" required placeholder="ab12 cd34 ef56 7890" value="${esc(check)}">
<label for="c">Pairing code</label><input id="c" type="text" name="code" required placeholder="cnc-pair-…" spellcheck="false">
${confirm ? '<label><input type="checkbox" name="confirm" value="1"> My administrator told me this hub\'s certificate or address changed.</label>' : ''}
<p class="row"><button class="pri">Pair</button></p></form>`;
}

const STATE_TONE = (s) => (s === 'connected' ? 'ok' : s === 'failed' || s === 'key_refused' ? 'bad' : s === 'unknown' || s === 'not_checked' ? 'dim' : 'warn');
/** Agents a team card does not count: gone from the hub (they are in the notice line), or not known to it. */
const UNCOUNTED = new Set([...GONE_STATES, 'unknown', 'not_checked']);
/** The ready, waiting and error counts of a team's agents. Ready is connected; error is failed or key refused; the rest wait. Agents the hub removed, retired or does not know are not counted. */
export function teamCounts(rows) {
  const c = { ready: 0, waiting: 0, error: 0 };
  for (const a of rows ?? []) { if (UNCOUNTED.has(a.state)) continue; if (a.state === 'connected') c.ready++; else if (a.state === 'failed' || a.state === 'key_refused') c.error++; else c.waiting++; }
  return c;
}
/** An agent that needs a look: the hub refused its key, or its setup failed. */
const needsLook = (a) => a.state === 'key_refused' || a.state === 'failed';
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A team's roles in words, the coordinator first, then the largest groups: "Coordinator, 4 developers, 2 reviewers, +3". */
export function rolesLine(rows, most = 3) {
  const by = new Map();
  for (const a of rows ?? []) { const r = roleWords(a.role ?? a.team_role) || 'Agent'; by.set(r, (by.get(r) ?? 0) + 1); }
  const lead = (r) => (/^coordinator$/i.test(r) ? 1 : 0);
  const groups = [...by].sort((x, y) => lead(y[0]) - lead(x[0]) || y[1] - x[1] || x[0].localeCompare(y[0]));
  const words = groups.slice(0, most).map(([r, n], i) => { const w = n === 1 ? r : `${n} ${r}${/s$/i.test(r) ? '' : 's'}`; return i === 0 ? w[0].toUpperCase() + w.slice(1) : w.toLowerCase(); });
  const rest = groups.slice(most).reduce((n, [, k]) => n + k, 0);
  return words.join(', ') + (rest ? `, +${rest}` : '');
}

/** One agent row: its name and role in words, its state, and what fixes it; a row ready to open opens to its commands. */
function agentHtml(hubKey, a, note = '') {
  const role = roleWords(a.role ?? a.team_role);
  const head = `<span class="grow"><b>${hub(a.name ?? a.label)}</b>${role ? ` <span class="muted">· ${hub(role)}</span>` : ''}</span>${chip(a.text ?? AGENT_STATES[a.state] ?? a.state, STATE_TONE(a.state))}`;
  let fix = '';
  if (a.state === 'key_refused') fix += '<p class="fix">The hub no longer accepts this agent\'s key. Ask your administrator for a new key; it reaches this PC by itself.</p>';
  if (a.state === 'failed') fix += `<p class="fix">${esc(a.error ?? 'Setup failed.')}</p><p>${form('/retry', { hub: hubKey, label: a.label }, 'Retry', 'pri')}</p>`;
  if (a.state === 'unknown') fix += '<p class="fix muted">The hub does not list this agent for this PC, so it is not started from here. Ask your administrator whether it moved or was removed.</p>';
  if (note) fix += `<p class="fix"><b>Waiting for this agent:</b> ${esc(note)} Open its session to pick it up; the next prompt shows it.</p>`;
  if (a.open && a.state !== 'connected') {
    const more = `<p class="muted">${esc(a.open.desktop.line)}</p>${copyBox(a.open.desktop.folder)} ${form('/open', { hub: hubKey, label: a.label }, 'Open agent', 'pri')}`
      + `<p class="muted">In a terminal:</p>${copyBox(a.open.terminal)}${a.codex ? `<p class="muted">With Codex:</p>${copyBox(a.open.codex)}` : ''}${a.hermes ? `<p class="muted">With Hermes (this sets the agent's own home; plain <code>hermes --in</code> would not):</p>${copyBox(a.open.hermes)}` : ''}`;
    return `<details class="arow" data-box="${esc(`agent:${hubKey}:${a.label}`)}"><summary>${head}${chip('Open')}</summary>${fix}<div class="panel">${more}</div></details>`;
  }
  return `<div class="arow"><div class="line">${head}</div>${fix}</div>`;
}

/** Restore on this PC: what a restore waits for, and how to open each restored agent (inside the team). */
function restoreNotes(home, hubKey, { claudeJson, win }) {
  const v = restoreView(home, hubKey, { claudeJson, win });
  let h = '';
  for (const r of v.active) {
    h += `<div class="msg"><b>Restore in progress</b> <span class="muted">${esc(r.checkout_id)}</span><br>${esc(r.note ?? 'Working.')}</div>`;
    for (const f of r.waiting) h += `<div class="row"><span>The folder <b>${esc(f)}</b> has agent settings of its own. Approve it only if you trust what is in it.</span>${form('/restore-approve', { hub: hubKey, checkout: r.checkout_id, folder: f }, 'Approve folder', 'pri')}</div>`;
  }
  for (const r of v.done) h += `<details data-box="${esc(`restore:${hubKey}:${r.checkout_id}`)}"><summary>Restored: how to open each agent <span class="muted">(${esc(r.checkout_id)})</span></summary><div class="panel">${r.lines.map((l) => copyBox(l)).join('')}</div></details>`;
  return h;
}

/** Shared destinations and hub-scoped source permissions. */
function restoreFoldersBody(home, hubs) {
  const dests = listDestinations(home);
  const access = (read, write, decide, repository, project) => `<label><input type="checkbox" name="source_read"${read ? ' checked' : ''}> Allow job reading</label><label><input type="checkbox" name="source_write"${write ? ' checked' : ''}> Allow approved patches</label><label><input type="checkbox" name="agent_decisions"${decide ? ' checked' : ''}> Let jobs decide within PC permissions</label><label><input type="checkbox" name="repository_sync"${repository ? ' checked' : ''}> Sync Git history and private checkpoints with this hub project</label><input type="text" name="repository_project" aria-label="Project id for repository sync" placeholder="Project id" value="${esc(project ?? '')}">${repository && !project ? '<span class="muted">Name the project and save again: this approval names none, so nothing syncs.</span>' : ''}`;
  let h = '<p class="muted">Job permissions apply to the selected hub. Agent decisions let Codex run commands in the job workspace. Commands can read files available to the PC account. Windows requires the Codex MXC sandbox.</p>';
  for (const d of dests) {
    h += `<div class="row"><b>${esc(d.label)}</b><code>${esc(d.path)}</code>${destinationChanged(d) ? '<span class="muted">The folder was replaced. Approve it again below.</span>' : ''}${form('/destination-remove', { id: d.id }, 'Remove destination')}</div>`;
    if (destinationChanged(d)) continue;
    for (const [key, pairing] of hubs) {
      const grant = sourceAccess(d, key);
      const repo = repositoryAccess(d, key);
      if (repo) {
        h += `<form method="post" action="/repository-selection" class="row"><input type="hidden" name="hub" value="${esc(key)}"><input type="hidden" name="id" value="${esc(d.id)}"><label>Untracked file for the private checkpoint on ${esc(pairing.origin)} <input name="file" placeholder="Relative file path" required></label><button>Include file</button></form>`;
        for (const file of repo.selected ?? []) h += `<div class="row"><code>${esc(file)}</code>${form('/repository-selection', { hub: key, id: d.id, file, remove: '1' }, 'Exclude file')}</div>`;
      }
      h += `<form method="post" action="/destination-add" class="row"><input type="hidden" name="hub" value="${esc(key)}"><input type="hidden" name="destination" value="${esc(d.id)}"><span>${esc(pairing.origin)}</span>${access(Boolean(grant), grant?.write, Boolean(resolveJobDecisionGrant(home, key, d.id)), Boolean(repo), repositoryProject(repo))}<button>Save access</button></form>`;
    }
  }
  const select = hubs.length ? `<label>Hub for job access <select name="hub"><option value="">Choose if granting job access</option>${hubs.map(([key, pairing]) => `<option value="${esc(key)}">${esc(pairing.origin)}</option>`).join('')}</select></label>${access(false, false)}` : '';
  return h + `<form method="post" action="/destination-add" class="row"><input type="text" name="path" required placeholder="Folder path"><input type="text" name="label" placeholder="Name (optional)">${select}<button>Approve this folder</button></form>`;
}

/** The woken Claude agents of this PC, whose runs edit files with Claude Code's own tools (workaccess.mjs). */
const claudeAgents = (home, gone = new Set()) => wakeAgents(home).filter((b) => !gone.has(b.agent_id) && clientFor(b.provider).kind === 'claude');
function commandTeams(agents) {
  const teams = new Map();
  for (const agent of agents) {
    if (!agent.team || !sameDirectory(agent.path, agent.identity)) continue;
    const key = teamCommandKey(agent);
    if (!key) continue;
    if (!teams.has(key)) teams.set(key, { name: agent.team_name || 'Team', members: [] });
    teams.get(key).members.push(agent);
  }
  return [...teams].map(([key, team]) => {
    const roster = team.members.map(b => JSON.stringify([b.agent, b.agent_id, b.path, b.identity])).sort();
    return { ...team, key, revision: createHash('sha256').update(JSON.stringify(roster)).digest('hex') };
  });
}
const COMMANDS_ASK = WIN
  ? 'Let this agent run shell commands in its woken turns? On Windows a command is not confined to the approved folders: it can read and change anything your Windows account can. Turn it on only for an agent you trust with this PC.'
  : 'Let this agent run shell commands in its woken turns? A command is not confined to the approved folders: it can read and change anything your account can. Turn it on only for an agent you trust with this PC.';

/**
 * Work folders: a woken Claude agent edits its own folder with Claude Code's own tools, with no step here. A project folder elsewhere
 * is approved once for that agent; shell commands stay off until the agent is set to Files and commands (a typed word).
 */
function workFoldersBody(home, names = new Map(), gone = new Set()) {
  const agents = claudeAgents(home, gone);
  let h = '<p class="muted">These settings apply when the connector starts a Claude Code turn. On demand sends permission requests to console Questions when remote control is enabled. Choose Connector only to manage access on this PC.</p>';
  if (!agents.length) return h + '<p class="muted">No Claude agent is registered on this PC yet.</p>';
  if (workPermissionControl(home, agents[0]).unreadable) return h + '<p role="alert">Cannot read work-access.json. Restore the connector work permissions file to resume managed turns and change access.</p>';
  for (const team of commandTeams(agents)) {
    const enabled = team.members.filter(b => commandsOn(home, b)).length;
    const fields = { team: team.key, roster: team.revision };
    h += `<div class="row"><b>${hub(team.name)}</b><span>${enabled} of ${team.members.length} local agents can run commands</span>`;
    if (enabled < team.members.length) h += `<form method="post" action="/team-commands" data-ask="${esc(COMMANDS_ASK.replace('this agent', 'these listed agents'))}" data-type="commands"><input type="hidden" name="team" value="${esc(fields.team)}"><input type="hidden" name="roster" value="${esc(fields.roster)}"><input type="hidden" name="on" value="1"><input type="hidden" name="confirm" value=""><button>Enable commands for these agents</button></form>`;
    if (enabled) h += form('/team-commands', { ...fields, on: '0' }, 'Turn commands off for these agents');
    if (standingTeamCommands(home, team.members[0])) {
      h += form('/team-commands', { ...fields, on: '0', standing: '1' }, 'Revoke standing team command access');
    } else {
      h += `<form method="post" action="/team-commands" data-ask="${esc(COMMANDS_ASK.replace('this agent run shell commands in its woken turns', 'current and future agents of this team run shell commands for verified tasks on this PC'))}" data-type="commands"><input type="hidden" name="team" value="${esc(fields.team)}"><input type="hidden" name="roster" value="${esc(fields.roster)}"><input type="hidden" name="on" value="1"><input type="hidden" name="standing" value="1"><input type="hidden" name="confirm" value=""><button>Allow commands for this team on this PC</button></form>`;
    }
    h += `<div class="muted">${team.members.map(b => hub(names.get(b.agent_id) ?? b.agent)).join(', ')}</div></div>`;
  }
  for (const b of agents) {
    const name = names.get(b.agent_id) ?? b.agent, on = commandsOn(home, b), id = { hub_id: b.hub_id, label: b.agent };
    const inherits = !on && commandsOn(home, b, b.team);
    h += `<div class="row between"><b>${hub(name)}</b><span class="muted">${on ? 'Files and commands' : inherits ? 'Commands on verified team tasks' : 'Files only'}</span>${switchForm('/work-commands', id, on || inherits, `Files and commands for ${name}`, { ask: `Turn shell commands off for ${name}? Its woken turns then edit files only.`, askOn: COMMANDS_ASK, type: 'commands' })}</div>`;
    const delegation = configuredWorkFolderDelegation(home, b), root = delegation?.path;
    const control = workPermissionControl(home, b);
    h += `<div class="row between"><b>Remote control</b><span>${control.remote ? 'Console and connector' : 'Connector only'}</span>${switchForm('/work-remote-control', id, control.remote, `Remote control for ${name}`, { askOn: 'Allow the console to change this agent’s access, including unrestricted mode?' })}</div>`;
    h += `<form method="post" action="/work-mode" class="row" data-ask="Apply this mode? Unrestricted skips tool approval prompts and can reach files outside work folders.">
      <input type="hidden" name="hub_id" value="${esc(b.hub_id)}"><input type="hidden" name="label" value="${esc(b.agent)}">
      <select aria-label="Work permissions for ${esc(name)}" name="mode">${[['max_security', 'Max security'], ['on_demand', 'On demand'], ['unrestricted', 'Unrestricted']].map(([value, title]) => `<option value="${value}"${value === control.mode ? ' selected' : ''}>${title}</option>`).join('')}</select><button>Apply</button></form>`;
    h += `<div class="row"><b>Delegated work folder root</b><span>${root ? `<code>${esc(root)}</code>${delegation.live ? '' : ' · Inactive. Choose a valid root or clear this one.'}` : 'None selected'}</span>
      ${root ? form('/work-folder-delegation', id, 'Clear delegated root') : ''}</div>`;
    h += `<form method="post" action="/work-folder-delegation" class="row" data-ask="Allow the hub operator and this agent’s coordinator to approve file edits under this root? Changing the root revokes earlier console grants.">
      <input type="hidden" name="hub_id" value="${esc(b.hub_id)}"><input type="hidden" name="label" value="${esc(b.agent)}">
      <input type="text" name="path" required aria-label="Delegated root for ${esc(name)}" placeholder="Absolute project folder" value="${esc(root || '')}"><button>${root ? 'Change root' : 'Set delegated root'}</button></form>`;
    for (const f of listWorkFolders(home, b)) h += `<div class="row"><code>${esc(f.path)}</code>${f.live ? '' : '<span class="muted">Inactive under the current policy or folder identity.</span>'}${form('/work-folder-remove', { ...id, path: f.path }, 'Remove')}</div>`;
    h += `<form method="post" action="/work-folder-add" class="row"><input type="hidden" name="hub_id" value="${esc(b.hub_id)}"><input type="hidden" name="label" value="${esc(b.agent)}"><input type="text" name="path" required placeholder="Project folder, e.g. ${esc(WIN ? 'C:\\Workspace\\project' : '/home/you/project')}"><button>Approve for ${esc(name)}</button></form>`;
  }
  return h;
}

const PROFILE_LINES = { invalid_name: 'A profile name is letters, digits, spaces, dash or underscore, up to 40 characters.', email_shaped: 'A profile name cannot look like an email address.', key_shaped: 'A profile name cannot look like a key.', exists: 'A profile with that name already exists.', dir_not_absolute: 'Give the full path of the folder.', dir_unusable: 'That folder cannot be used.', dir_is_connector_folder: 'That is the connector own folder.', invalid_kind: 'Pick Claude or Codex.', too_many: 'That is the most profiles this PC keeps.', no_such_profile: 'No such profile.', wrong_kind: 'That profile is for the other program (Claude or Codex).', not_registered: 'That agent folder is not registered.', identity_changed: 'That agent folder changed; repair it first.', config_changed: 'The agent settings of that folder changed since they were recorded; run conclave repair first.', config_changed_team: 'The agent settings of one folder in this team changed since they were recorded, so nothing was bound. Run conclave repair first.', wrong_kind_team: 'No agent of this team runs that program (Claude or Codex).', no_such_team: 'No folder of that team is registered on this PC.' };

/** Account profiles: local names for Claude config folders and Codex homes. The hub sees only a name, and not at all while it is hidden. */
function profilesBody(home, hubs) {
  const ps = listProfiles(home);
  let h = '<p class="muted">Each profile is a separate Claude config folder or Codex home that you log in to yourself. A run the connector starts for an agent bound to a profile uses that profile; every other run, and every chat you open by hand, uses the account the PC is logged in to. Not tested: two different accounts staying separate side by side (only one account was available), and macOS, where Claude Code keeps its login in the keychain, so a profile may not keep a second account apart there. The hub sees only the profile name, never a login, an email or a folder.</p>';
  for (const p of ps) h += `<div class="row"><b>${esc(p.name)}</b><span class="muted">${clientFor(p.kind).shortLabel}</span><code>${esc(p.dir)}</code>${p.hidden ? chip('Profile hidden', 'warn') : ''}${form('/profile-hide', { name: p.name, hidden: p.hidden ? '0' : '1' }, p.hidden ? 'Share name' : 'Hide name')}${form('/profile-remove', { name: p.name }, 'Remove')}</div>`;
  h += `<form method="post" action="/profile-add" class="row"><input type="text" name="name" required placeholder="Name, e.g. work" maxlength="40"><select name="kind"><option value="claude">Claude</option><option value="codex">Codex</option></select><input type="text" name="dir" required placeholder="Folder, e.g. ${esc(WIN ? 'C:\\Users\\you\\.claude-work' : '/home/you/.claude-work')}"><button>Add profile</button></form>`;
  if (ps.length) {
    const all = [];
    for (const [, s] of hubs) for (const b of foldersOfHub(home, s.hub_id, s.ca_sha256)) if (!all.some((x) => x.path === b.path)) all.push(b);
    // Bind team: one row per team of the registered folders; it binds the team's folders that run the profile's program.
    for (const t of listTeams(home, all)) {
      const n = t.folders.length;
      h += `<form method="post" action="/profile-bind-team" class="row"><input type="hidden" name="team" value="${esc(t.id)}"><b>${hub(t.name ?? t.id)}</b><span class="muted">Team, ${n} agent${n === 1 ? '' : 's'}</span><select name="profile"><option value="">Default account</option>${ps.map((p) => `<option value="${esc(p.name)}"${p.name === t.profile ? ' selected' : ''}>${esc(p.name)} (${clientFor(p.kind).shortLabel})</option>`).join('')}</select><button>Bind team</button><span class="muted">Binds the team's agents that run that program and trusts their folders in it. An agent bound on its own keeps its profile.</span></form>`;
    }
    for (const b of all) {
      const cur = b.profile ?? '';
      h += `<form method="post" action="/profile-bind" class="row"><input type="hidden" name="folder" value="${esc(b.path)}"><b>${hub(b.agent)}</b><select name="profile"><option value="">Default account</option>${ps.filter((p) => p.kind === clientFor(b.provider).kind).map((p) => `<option value="${esc(p.name)}"${p.name === cur ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select><button>Bind</button><span class="muted">Binding also trusts this folder in that profile.</span></form>`;
    }
  }
  return h;
}

/** Items the hub delivered to this PC for its agents, by agent id: `{line, count}`, fixed words and counts, never an id or any text of the item. */
function deliveredNotes(home, hubKey) {
  const out = new Map();
  for (const [id, items] of Object.entries(waiting(home, hubKey) ?? {})) { const l = deliveryLine(items, { exactTask: false }); if (l) out.set(id, { line: l.replace(/^Conclave: /, ''), count: items.length }); }
  return out;
}

/** Isolation: what it protects and where the key file's secret lives. */
function isolationBody(home) {
  const st = storeName(home), hard = isHardened(home);
  let h = '';
  if (hard) h += '<p>Agents on this PC get a short-lived token for each turn. Every long-lived key is held by the Conclave key service under its own account, so nothing you run can read one. It does not separate two live agents of your own user, and the service still lets a process of yours use a key for the hub calls the connector makes. An administrator can switch this off with <b>conclave uninstall-service</b>; the keys come back to your own encrypted key file, none is lost.</p>';
  else h += '<p>Agents on this PC get a short-lived token for each turn and never open a long-lived key. The key file is encrypted. This protects against a key leaking into a transcript, a log, a backup or a paste. It does not stop a determined agent running as you: any process of your own user can ask the same key store. An administrator can add the hardened level for that.</p><p class="muted">Hardened isolation is optional and needs an administrator once: <b>conclave install-service</b>. Standard stays the default.</p>';
  if (st && !hard) h += `<p class="muted">${esc(STORE_LINES[st])}</p>`;
  return h;
}

/** The agents of this PC, one row each (a hub and a label). */
function wakeAgents(home) {
  try { const seen = new Map(); for (const b of allBindings(home)) seen.set(wakeKey(b), b); return [...seen.values()].sort((x, y) => x.agent.localeCompare(y.agent)); } catch { return []; /* no registry yet */ }
}
/**
 * A switch: a one-button form that sends the other state. Turning something off asks first (`ask`); `type` asks for a typed word
 * (sent as `confirm`, and checked again by the screen). The state reads as `aria-checked`.
 */
function switchForm(action, fields, on, label, { ask = '', type = '', askOn = '' } = {}) {
  const q = on ? ask : askOn;
  return `<form method="post" action="${action}"${q ? ` data-ask="${esc(q)}"` : ''}${type && !on ? ` data-type="${esc(type)}"` : ''}>${Object.entries({ ...fields, on: on ? '0' : '1' }).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}${type && !on ? '<input type="hidden" name="confirm" value="">' : ''}<button class="switch" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${esc(label)}"><span class="sr">${on ? 'On' : 'Off'}</span></button></form>`;
}

/** The connector's last sign-in check (signin.mjs): what stops wakes on this PC, with the command to copy. It clears by itself. */
const signInBody = (home) => signInProblems(home).map((c) => `<div class="row"><b>${esc(c.command ? c.line.replace(/`[^`]*`/, 'the command below') : c.line)}</b></div>${c.command ? copyBox(c.command) : ''}`).join('');

/** Choose agents: the wake, on by default for every agent on this PC however it was added, one switch per agent, and agent messages. `names` maps an agent id to the hub's label for it. */
function wakeBody(home, names = new Map(), { notice = true, gone = new Set() } = {}) {
  const agents = wakeAgents(home).filter((b) => !gone.has(b.agent_id)), s = wakeSettings(home);
  let h = '';
  if (s.notice && notice) h += `<div class="row between"><span><b>${esc(s.notice.text)}</b></span>${form('/wake-dismiss', {}, 'OK')}</div>`;
  h += '<p class="muted">Waking is on for every agent on this PC, however it was added, until you turn it off here. A woken turn is one fresh session in the agent\'s folder for each task, with nobody here. A Claude agent edits files only in its own folder and the work folders you approve for it under Work folders, with no shell unless you allow it there, plus this connector’s hub tools: anything else needs your approval, which ends the turn, and the console says so. It never holds a long-lived key. The same as <code>conclave wake on|off</code>.</p>';
  if (!agents.length) h += '<p class="muted">No agent folder is registered on this PC yet.</p>';
  h += '<ul class="list">';
  for (const b of agents) {
    const on = wakeEnabled(home, b), name = names.get(b.agent_id) ?? b.agent;
    h += `<li><span class="grow"><b>${hub(name)}</b> <span class="muted">· ${on ? 'wakes for new work' : typeof s.agents[wakeKey(b)] === 'boolean' ? 'turned off by you' : 'all waking paused'}</span></span>${switchForm('/wake-set', { hub_id: b.hub_id, label: b.agent }, on, `Wake ${name}`, { ask: `Stop waking ${name}? Its new work then waits until someone opens its session.` })}</li>`;
  }
  return h + `<li><span class="grow"><b>Agent messages</b> <span class="muted">· wake the agent a message is addressed to (a direct room, an @mention, or the author it answers), at most once in 10 minutes</span></span>${switchForm('/wake-messages', {}, s.agent_messages, 'Wake on agent messages', { ask: 'Stop waking agents when another agent writes to them?' })}</li></ul>`;
}

const connectorRunning = (home) => { try { const w = JSON.parse(readFileSync(workerLockPath(home), 'utf8')); return Number.isSafeInteger(w?.pid) && alive(w.pid); } catch { return false; } };

// 16 px line icons, stroke `currentColor` (docs/design-guidelines.md "Icons").
const ICON_PATHS = {
  ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.5v.5"/>',
  wake: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
  update: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>',
  network: '<circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v5l-6 5M12 12l6 5"/>',
  hardware: '<rect x="7" y="7" width="10" height="10" rx="1"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  usage: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  apps: '<path d="M9 8l-5 4 5 4M15 8l5 4-5 4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  hubs: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7L11.5 7M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/>',
  power: '<path d="M12 3v9M6.3 7a8 8 0 1 0 11.4 0"/>',
};
const icon = (name, tone = '') => `<span class="ico ${tone}" aria-hidden="true"><svg viewBox="0 0 24 24">${ICON_PATHS[name]}</svg></span>`;
const idleWords = (ms) => (ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 60_000)} min`);

/**
 * The status line: "All good on <PC>" with a check, or the one thing that is wrong in one sentence with the one action that fixes
 * it; below, how many agents are connected and the connector's version; and Check now. In order: the connector not running,
 * a hub that suspended this PC or refuses its key, a hub that did not answer, Allow clicks waiting, agents that need a look.
 */
export function statusHtml({ pcName = '', running = true, hubState = [], connected = 0, needs = 0, look = 0, idleMs = IDLE_MS, version = CONNECTOR_VERSION } = {}) {
  let say = '', act = '', tone = 'ok';
  const suspended = hubState.find((h) => h.hub === 'suspended'), refused = hubState.find((h) => h.hub === 'key_refused' || h.hub === 'key_expired');
  const silent = hubState.find((h) => !h.reachable && h.hub !== 'suspended');
  if (!running) { tone = 'bad'; say = 'The connector is not running on this PC, so no agent is woken and your hub does not hear from this PC.'; act = '<span class="muted">Run <code>conclave start</code> in a terminal.</span>'; }
  else if (suspended) { tone = 'bad'; say = SUSPENDED_LINE; }
  else if (refused) { tone = 'bad'; say = refused.hub === 'key_expired' ? `This PC's key for ${hub(refused.origin)} expired.` : `${hub(refused.origin)} no longer accepts this PC's key.`; act = '<a class="btn pri" href="/?pair">Pair again</a>'; }
  else if (silent) { tone = 'warn'; say = silent.error ? `${hub(silent.origin)} could not be checked: ${esc(silent.error)}` : `${hub(silent.origin)} did not answer, so the states below may be old.`; }
  else if (needs) { tone = 'warn'; say = `${needs === 1 ? 'A chat waits' : `${needs} chats wait`} for your Allow.`; act = '<a class="btn pri" href="#needs">Review</a>'; }
  else if (look) { tone = 'warn'; say = `${look === 1 ? 'One agent needs' : `${look} agents need`} a look.`; act = '<a class="btn pri" href="#teams">Show</a>'; }
  const head = say || `All good on ${esc(pcName || 'this PC')}`;
  const sub = `${plural(connected, 'agent')} connected to your ${hubState.length > 1 ? 'hubs' : 'hub'} · connector ${esc(version)} · this page closes after ${idleWords(idleMs)} idle`;
  return `<div class="card status" role="status">${icon(tone === 'ok' ? 'ok' : 'alert', tone)}<div class="grow"><b>${head}</b><span class="muted">${sub}</span></div><div class="acts">${act}<a class="btn${act || tone === 'ok' ? '' : ' pri'}" href="/">Check now</a></div></div>`;
}

/**
 * "Needs you": every folder allow and key pickup that waits, with Deny and Allow on each row; the rows just denied (kept ten minutes)
 * below, still allowable. There is no Allow all: a pickup is never allowed in bulk, and each chat is allowed by its own click.
 */
export function needsHtml(p, origins, now = Date.now()) {
  const multi = new Set(origins.values()).size > 1;
  const hubOf = (id) => (multi && origins.get(id) ? ` <span class="muted">on</span> ${hub(origins.get(id))}` : '');
  const folderRow = (f, denied) => `<div class="need"><div class="row between"><span><b>${hub(f.agent)}</b> ${chip(clientFor(f.program).kind)}<span class="muted"> ${esc(denied ? `denied ${ago(f.denied_at, now)}` : `asked ${ago(f.at, now)}`)}</span>${hubOf(f.hub_id)}</span><span class="row">${denied ? '' : form('/deny-folder', { key: f.key }, 'Deny')}${form('/allow-folder', { key: f.key }, 'Allow', 'pri')}</span></div><code class="path">${esc(f.folder)}</code>${f.changed ? `<div class="alert">Blocked: ${esc(f.changed).replace(/`([^`]*)`/g, '<code>$1</code>')} Allow it again only if you made that change.</div>` : ''}${f.config_changed ? '<div class="alert">The agent settings of this folder changed since it was registered. Allow it only if you made that change.</div>' : ''}</div>`;
  const pickupFolders = (k) => (k.folders?.length ? `<p class="muted">Allowing this also allows the first chat in ${k.folders.length === 1 ? 'this folder' : 'these folders'}, which the connector builds now:</p><ul class="paths">${k.folders.map((f) => `<li>${hub(f.agent)} <code class="path">${esc(f.path)}</code></li>`).join('')}</ul>` : '');
  // A transfer's data export (docs/connector.md "PC actions", pack): who leaves, for which PC, and what goes; never the key pickup's words.
  const packRow = (k, denied) => `<div class="need"><div class="row between"><span>Send <b>${hub(k.card.agent)}</b>'s work from this PC to <b>${hub(k.card.target || 'another PC')}</b>, another person's PC${hubOf(k.hub_key)}. It sends, sealed for that PC only: ${k.card.shared ? 'the branches of the team’s clone it works in that are not on the repo’s remote and that clone’s uncommitted work, other members’ work in that clone included,' : 'its branches that are not on the repo’s remote and its uncommitted work,'} its notes, and ${k.card.memory.length ? `its ${k.card.memory.length === 1 ? 'memory file' : `${k.card.memory.length} memory files`}` : 'no memory files'}. Credential files never leave. The click covers this one transfer. Deny stops the pack: the administrator then moves it without its data, or cancels.<span class="muted"> ${esc(denied ? `denied ${ago(k.denied_at, now)}` : `asked ${ago(k.at, now)}`)}</span></span><span class="row">${denied ? '' : form('/deny-pickup', { key: k.key }, 'Deny')}${form('/allow-pickup', { key: k.key }, 'Allow', 'pri')}</span></div>${k.card.memory.length ? `<ul class="paths">${k.card.memory.map((m) => `<li><code class="path">${esc(m)}</code></li>`).join('')}</ul>` : ''}</div>`;
  const pickupRow = (k, denied) => k.card?.kind === 'pack' ? packRow(k, denied) : `<div class="need"><div class="row between"><span>Pick up keys from the hub${hubOf(k.hub_key)}. In the hub's words: <q>${hub(k.what ?? 'keys')}</q>. The click covers this one handover. The agents it sets up start turns on their own when the hub has work for them; turn that off under Wake.<span class="muted"> ${esc(denied ? `denied ${ago(k.denied_at, now)}` : `asked ${ago(k.at, now)}`)}</span></span><span class="row">${denied ? '' : form('/deny-pickup', { key: k.key }, 'Deny')}${form('/allow-pickup', { key: k.key }, 'Allow', 'pri')}</span></div>${pickupFolders(k)}</div>`;
  let h = '';
  const waitingN = p.folders.length + p.pickups.length;
  if (waitingN) {
    h += `<div class="card needs" id="needs"><h2>Needs you · ${waitingN}</h2>${p.folders.map((f) => folderRow(f, false)).join('')}${p.pickups.map((k) => pickupRow(k, false)).join('')}<p class="muted">Allow only chats you opened yourself. Deny tells the chat it was not allowed.</p></div>`;
  }
  if (p.denied.length) {
    h += `<div class="card"><h2>Denied · ${p.denied.length} <span class="muted">(remembered for 10 minutes; you can still allow)</span></h2>${p.denied.map((d) => (d.kind === 'pickup' ? pickupRow(d, true) : folderRow(d, true))).join('')}</div>`;
  }
  return h;
}

/**
 * What the screen shows, gathered once per page: the teams of every paired hub (an agent goes to its hub team; one the hub does not
 * name goes to the setup's team), the agents the hub removed or retired (never in a team), each hub's state, and the hub's label
 * for each agent id. The setup's own notes (private git, the request, Continue setup, restores) go on the setup's team.
 */
export async function gather(home, hubs, { win, claudeJson, readAgentRows = agentRows } = {}) {
  const teams = new Map(), gone = [], hubState = [], names = new Map();
  for (const [k, s] of hubs) {
    let rows;
    try { rows = await readAgentRows(home, k, { win }); } catch (e) { hubState.push({ hubKey: k, origin: s.origin, reachable: false, hub: null, error: oneLine(e.message) }); continue; }
    hubState.push({ hubKey: k, origin: s.origin, reachable: rows.reachable !== false || rows.hub === 'suspended', hub: rows.hub ?? null });
    const req = rows.request, notes = deliveredNotes(home, k);
    const teamOf = (a) => {
      const id = a.team_id ?? req?.team_id ?? null, key = `${k}:${id ?? ''}`;
      if (!teams.has(key)) teams.set(key, { key, hubKey: k, origin: s.origin, team_id: id, name: a.team_name ?? (id && id === req?.team_id ? req?.team_name : null) ?? req?.team_name ?? 'Your team', agents: [], notes: 0, extra: '' });
      return teams.get(key);
    };
    for (const a of rows.agents) {
      if (a.agent_id) names.set(a.agent_id, a.name ?? a.label);
      if (GONE_STATES.has(a.state)) { gone.push({ hubKey: k, a }); continue; }
      const t = teamOf(a), n = a.agent_id ? notes.get(a.agent_id) : null;
      t.agents.push({ a, note: n?.line ?? '' });
      if (n) t.notes += n.count;
    }
    let extra = '';
    if (rows.git.state === 'offer') extra += `<div class="msg">${esc(GIT_OFFER)} ${form('/git', { hub: k }, 'Install private git', 'pri')}</div>`;
    else if (rows.git.state === 'missing') extra += `<div class="msg">${esc(rows.git.line)}</div>`;
    if (rows.git.codex) extra += `<div class="msg">${esc(rows.git.codex)}</div>`;
    if (rows.hub === 'suspended') extra += `<p class="bad">${esc(SUSPENDED_LINE)}</p>`;
    if (!req && !rows.agents.length) extra += '<p>Paired. Ask your coding agent to set up the team with the prompt from the console; it files the request with <code>conclave setup request</code>.</p>';
    else if (req?.state === 'submitted') extra += '<p>Waiting for your administrator to approve the team request. You can close this window; Continue setup picks up from here.</p>';
    else if (req?.state === 'needs_changes') extra += '<p>Your administrator asked for changes. Ask your coding agent to amend the request.</p>';
    extra += restoreNotes(home, k, { claudeJson, win });
    if (pending(home, s.hub_id)) extra += `<p class="row">${form('/continue', { hub: k }, 'Continue setup', 'pri')}</p>`;
    if (extra) teamOf({ team_id: req?.team_id ?? null, team_name: req?.team_name ?? null }).extra += extra;
  }
  return { teams: [...teams.values()], gone, hubState, names };
}

/** Whether a team needs nothing: every counted agent on, nothing waiting, nothing to look at, no setup note. */
const quiet = (t) => { const rows = t.agents.map((x) => x.a), c = teamCounts(rows); return c.ready > 0 && c.waiting === 0 && c.error === 0 && !t.notes && !t.extra && !rows.some((a) => UNCOUNTED.has(a.state)); };

/** One team card: the name, its roles in words, "N of M on" and what needs you; opened, its agents (those that need a look first) and the setup's notes. */
function teamCard(t, multi) {
  const rows = t.agents.map((x) => x.a), c = teamCounts(rows), total = c.ready + c.waiting + c.error;
  const look = rows.filter(needsLook).length, unknown = rows.filter((a) => a.state === 'unknown').length;
  const chips = [];
  if (total) chips.push(chip(`${c.ready} of ${total} on`, c.ready === total ? 'ok' : 'dim'));
  if (look) chips.push(chip(`${look} need${look === 1 ? 's' : ''} a look`, 'bad'));
  if (t.notes) chips.push(chip(`${t.notes} waiting for you`, 'warn'));
  if (unknown) chips.push(chip(`${unknown} not known to the hub`, 'dim'));
  const order = [...t.agents].sort((x, y) => needsLook(y.a) - needsLook(x.a) || String(x.a.name ?? x.a.label).localeCompare(String(y.a.name ?? y.a.label), undefined, { numeric: true }));
  const body = (multi ? `<p class="muted">On ${hub(t.origin)}</p>` : '') + t.extra + order.map((x) => agentHtml(t.hubKey, x.a, x.note)).join('') + (rows.length || t.extra ? '' : '<p class="muted">No agent yet.</p>');
  return `<details class="tcard${look ? ' look' : ''}" data-box="${esc(`team:${t.key}`)}"><summary><span class="name">${hub(t.name)}</span>${rows.length ? `<span class="roles">${hub(rolesLine(rows))}</span>` : ''}${chips.length ? `<span class="chips">${chips.join('')}</span>` : ''}</summary><div class="body">${body}</div></details>`;
}

/**
 * The team grid: teams that need something first, then quiet ones until three cards show; the other quiet teams fold into one
 * "+ N more teams, all on" card, so 50 agents still fit on the first screen.
 */
export function teamsHtml(teams, { multi = false, show = 3 } = {}) {
  if (!teams.length) return '<p class="muted">No team on this PC yet.</p>';
  const byName = (x, y) => String(x.name).localeCompare(String(y.name), undefined, { numeric: true });
  const loud = teams.filter((t) => !quiet(t)).sort(byName), calm = teams.filter(quiet).sort(byName);
  let shown = calm.slice(0, Math.max(0, show - loud.length)), folded = calm.slice(shown.length);
  if (folded.length === 1) { shown = calm; folded = []; }
  let h = loud.concat(shown).map((t) => teamCard(t, multi)).join('');
  if (folded.length) {
    const n = folded.reduce((s, t) => s + t.agents.length, 0);
    h += `<details class="tcard more" data-box="teams:more"><summary><span class="name">+ ${folded.length} more teams, all on</span><span class="roles">${plural(n, 'agent')}</span></summary><div class="tgrid">${folded.map((t) => teamCard(t, multi)).join('')}</div></details>`;
  }
  return `<div class="tgrid">${h}</div>`;
}

/**
 * The one notice line: agents the hub removed or retired that still have something here, else the wake notice. The gone agents are
 * one line, "9 retired agents still have folders here.", whose count opens the list of them, with Also delete folders and Clean up.
 */
export function noticeHtml(gone, wake) {
  if (gone.length) {
    const n = gone.length, retired = gone.every((g) => g.a.state === 'retired'), folders = gone.filter((g) => g.a.folder).length;
    const who = retired ? `${n} retired ${n === 1 ? 'agent' : 'agents'}` : `${n} ${n === 1 ? 'agent' : 'agents'} removed from the hub`;
    const what = folders ? (folders === 1 ? 'a folder' : 'folders') : (n === 1 ? 'a setup record' : 'setup records');
    const ask = `Clean up ${n === 1 ? 'this agent' : `these ${n} agents`}? The connector removes ${n === 1 ? 'its' : 'their'} folder registration and setup record from this PC. Folders stay on disk unless you ticked "Also delete folders".`;
    const list = gone.map((g) => `<li>${hub(g.a.name ?? g.a.label)} <span class="muted">· ${g.a.state === 'retired' ? 'retired on the hub' : 'removed from its team'}${g.a.team_name ? ` · ${hub(g.a.team_name)}` : ''}</span>${g.a.folder ? `<br><code>${esc(g.a.folder)}</code>` : ''}</li>`).join('');
    return `<div class="notice" id="notice"><details class="gone" data-box="gone"><summary><span class="count">${who}</span> still ${n === 1 ? 'has' : 'have'} ${what} here.</summary><ul>${list}</ul><p class="muted">These agents are not counted and never open from here. Also delete folders deletes only folders the connector made itself.</p></details><form method="post" action="/clean-up" data-ask="${esc(ask)}"><label class="tick"><input type="checkbox" name="delete" value="1"> Also delete folders</label><button>Clean up</button></form></div>`;
  }
  if (wake?.notice) return `<div class="notice" id="notice"><span>${esc(wake.notice.text)}</span>${form('/wake-dismiss', {}, 'OK')}</div>`;
  return '';
}

/** Machine checks: what a check does, and the last checks a hub asked for. */
function checksBody(home) {
  const log = readReachLog(home).slice(0, 10);
  const when = (t) => new Date(t).toLocaleString();
  const rows = log.length ? `<ul>${log.map((l) => `<li>${esc(when(l.at))}: ${esc(l.machines)} machine${l.machines === 1 ? '' : 's'}, ${esc(l.answered)} answered</li>`).join('')}</ul>` : '<p class="muted">No check yet.</p>';
  return `<p class="muted">One ping and a brief connection to ports 22, 3389 and 445, only to local addresses and your SSH aliases (read from your SSH config, never by running ssh). The same as <code>conclave checks on|off</code>.</p>${rows}`;
}

/** Coding apps: the Claude, Codex and Hermes programs a woken run would start; the Claude one can be named by hand (`conclave settings claude-path`). */
function appsFound(home) {
  const set = readPathSetting(home, 'claude-path');
  return ['claude', 'codex', 'hermes'].map((p) => {
    let prog = null;
    try { prog = clientProgram(p, p === 'claude' && set ? { override: set } : {}); } catch { prog = null; }
    return { p, label: clientFor(p).shortLabel, file: prog ? (prog.prefix?.[0] ?? prog.file) : null, set: p === 'claude' ? set : null };
  });
}

/** The Settings card: one row per setting, each an icon, a title, one muted line and a switch, button or link. */
function workFoldersLine(home, gone) {
  const counts = new Map();
  for (const binding of claudeAgents(home, gone)) {
    const control = workPermissionControl(home, binding);
    if (control.unreadable) return 'Cannot read work-access.json';
    counts.set(control.mode, (counts.get(control.mode) ?? 0) + 1);
  }
  return [['max_security', 'Max security'], ['on_demand', 'On demand'], ['unrestricted', 'Unrestricted']]
    .filter(([mode]) => counts.has(mode)).map(([mode, label]) => `${label}: ${counts.get(mode)}`).join(' · ');
}

export function settingsHtml(home, { hubState = [], names = new Map(), gone = new Set(), firstHubKey = null, hubs = [], wakeNoticeShown = false } = {}) {
  const row = (ic, title, line, ctl = '', more = '', cls = '') => `<div class="srow${cls ? ' ' + cls : ''}">${icon(ic)}<div class="grow"><div class="t">${title}</div><div class="muted">${line}</div></div><div class="ctl">${ctl}</div>${more}</div>`;
  const more = (key, label, body) => `<details class="more" data-box="${esc(`set:${key}`)}"><summary>${label}</summary><div class="panel">${body}</div></details>`;
  const set = (name, on, label, ask) => switchForm('/setting', { name }, on, label, { ask });
  const agents = wakeAgents(home).filter((b) => !gone.has(b.agent_id)), w = wakeSettings(home), wakeOn = agents.filter((b) => wakeEnabled(home, b)).length;
  const hard = isHardened(home), ps = listProfiles(home), dests = listDestinations(home), apps = appsFound(home);
  const found = apps.filter((a) => a.file), missing = apps.filter((a) => !a.file);
  const appsBody = `<ul class="list">${apps.map((a) => `<li><b>${esc(a.label)}</b>${a.file ? `<code>${esc(a.file)}</code>` : '<span class="muted">not found</span>'}${a.set ? '<span class="muted">(named by you)</span>' : ''}</li>`).join('')}</ul>`
    + `<form method="post" action="/claude-path" class="row"><input type="text" name="file" required placeholder="The Claude program, e.g. ${esc(WIN ? 'C:\\Users\\you\\.local\\bin\\claude.exe' : '/home/you/.local/bin/claude')}"><button>Use this Claude</button></form>`
    + (apps[0].set ? `<p>${form('/claude-path', { file: '' }, 'Let the connector find Claude')}</p>` : '')
    + '<p class="muted">The same as <code>conclave settings claude-path</code>. A file that cannot be started changes nothing.</p>';
  return `<div class="card settings">${[
    row('wake', 'Wake agents for new work', agents.length ? `${wakeOn} of ${plural(agents.length, 'agent')} on · agent messages ${w.agent_messages ? 'on' : 'off'}` : 'No agents registered here',
      !agents.length ? '' : switchForm('/setting', { name: 'wake' }, wakeOn > 0, 'Wake agents for new work', { ask: 'Stop waking every agent on this PC? Their new work then waits until someone opens their sessions.', type: 'all', askOn: 'Waking lets the hub start turns on this PC with nobody here, also for agents you turned off one by one.' }),
      more('Wake', 'Choose agents', wakeBody(home, names, { notice: !wakeNoticeShown, gone }))) + signInBody(home),
    row('update', 'Update by itself', `Signed releases only · connector ${esc(CONNECTOR_VERSION)}`, set('auto-update', autoUpdateOn(home), 'Update by itself', 'Stop updating the connector by itself? New signed releases then wait until you update by hand.')),
    row('network', 'Check machines on this network', 'A hub may ask whether machines here answer; it gets only yes or no for each.', set('checks', !checksOff(home), 'Check machines on this network', 'Stop checking machines from this PC? A hub then can no longer ask whether machines on this network answer.'), more('checks', 'Last checks', checksBody(home))),
    row('hardware', 'Share this PC\'s hardware', 'CPU, memory and GPU use once a minute, numbers only, for a hub that runs work on this PC.', set('hardware', hardwareOptIn(home), 'Share this PC\'s hardware', 'Stop sharing this PC\'s hardware use? A hub then cannot see how busy it is.')),
    row('usage', 'Report token usage', 'Totals per agent, never the text.', set('usage', usageOptIn(home), 'Report token usage', 'Stop reporting token usage? The hub then cannot show what this PC\'s agents used.')),
    ...(claudeAgents(home, gone).length ? [row('folder', 'Work folders', workFoldersLine(home, gone), '', more('Work folders', 'Choose folders', workFoldersBody(home, names, gone)))] : []),
    row('folder', 'Approved folders', dests.length ? `${plural(dests.length, 'folder')} approved for jobs, recruits or restores` : 'Choose where this PC can put work.', '', more('Approved folders', dests.length ? 'Show folders · Add folder' : 'Add folder', restoreFoldersBody(home, hubs))),
    row('profile', 'Account profiles', ps.length ? `${plural(ps.length, 'profile')}: ${ps.map((p) => esc(p.name)).join(', ')}` : 'Separate Claude or Codex logins for some agents.', '', more('Account profiles', ps.length ? 'Show profiles · Add profile' : 'Add profile', profilesBody(home, hubs))),
    row('apps', 'Coding apps', `${found.length ? `Found ${found.map((a) => esc(a.label)).join(', ')}` : 'None found'}${missing.length ? ` · not found: ${missing.map((a) => esc(a.label)).join(', ')}` : ''}`, '', more('apps', 'Change', appsBody)),
    row('lock', 'Keys protected', hard ? 'Hardened: a key service under its own account holds every long-lived key.' : 'Standard: agents get a short-lived token for each turn and never open a long-lived key.', '', more('keys', hard ? 'Details' : 'Details and stronger isolation', isolationBody(home))),
    row('hubs', 'Hubs', hubState.length ? hubState.map((h) => `${hub(h.origin)} ${chip(h.reachable ? 'connected' : 'not reached', h.reachable ? 'ok' : 'warn')}`).join(' ') : 'No hub yet.', '<a class="btn" href="/?pair">Pair another</a>'),
    row('power', 'Disconnect this PC', 'Removes the connector, its keys and what it set up here, as <code>conclave uninstall</code> does. Your repositories, chats and settings stay.',
      `<form method="post" action="/disconnect-pc" data-type="disconnect" data-ask="${esc('Disconnect this PC? The connector removes itself, its keys and what it set up here. Agents on this PC stop working for your hubs until it is paired again.')}"><input type="hidden" name="confirm" value=""><button class="bad">Disconnect</button></form>`, '', 'danger'),
  ].join('')}</div>`;
}

/**
 * One settings switch from the screen, changed by the same function as its command (`conclave settings auto-update`,
 * `conclave hardware`, `conclave usage`, `conclave checks`, `conclave wake`), and read back the same way. Turning waking on for
 * every agent needs the typed word "all". Returns the screen's message.
 */
export function changeSetting(home, name, on, confirm = '') {
  if (name === 'auto-update') { setSwitch(home, 'auto-update', on); return { text: autoUpdateOn(home) ? 'The connector updates itself to new signed releases.' : 'The connector no longer updates itself; new releases wait until you update by hand.' }; }
  if (name === 'hardware') { setSwitch(home, 'hardware', on); return { text: hardwareOptIn(home) ? 'This PC shares its CPU, memory and GPU use, numbers only.' : 'This PC no longer shares its hardware use. What the hub already has is kept under its retention rule.' }; }
  if (name === 'usage') { setUsageOptIn(home, on); return { text: usageOptIn(home) ? 'Token usage is reported: totals per agent, never the text.' : 'Token usage is no longer reported. What the hub already has is kept under its retention rule.' }; }
  if (name === 'checks') { setChecksOff(home, !on); return { text: checksOff(home) ? 'Machine checks are off. A hub can no longer ask this PC to check machines.' : 'Machine checks are on.' }; }
  if (name === 'wake') {
    if (on && confirm.trim().toLowerCase() !== 'all') return { bad: true, text: 'Turning waking on for every agent lets the hub start turns with nobody here, also for agents you turned off one by one. Nothing was changed: type all when the screen asks.' };
    setAllWake(home, on);
    return { text: on ? 'Waking is on for every agent.' : 'All waking is paused. It stays off until you turn it back on.' };
  }
  return { bad: true, text: 'There is no such setting.' };
}

/**
 * Starts the screen. Returns `{url, port, close, closed}`: `url` carries the one-time token (open it once, in the
 * user's browser). `io` = {pair, advance, retry, installGit, reveal, now} for tests.
 */
export function startScreen(home, { port = 0, idleMs = IDLE_MS, claudeJson, win = WIN, io = {} } = {}) {
  const doPair = io.pair ?? pair, doAdvance = io.advance ?? advance, doRetry = io.retry ?? retryAgent, doGit = io.installGit ?? installPrivateGit;
  const reveal = io.reveal ?? ((dir) => { try { spawn(win ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref(); } catch { /* the folder is on the screen to copy */ } });
  let token = randomBytes(24).toString('base64url');
  const session = randomBytes(24).toString('base64url');
  let flash = null, idle, resolveClosed, foregroundPages = 0, closing = false;
  const closed = new Promise((r) => { resolveClosed = r; });
  const server = http.createServer((req, res) => handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }); res.end('Something went wrong on this screen.'); }));
  const touch = () => {
    clearTimeout(idle);
    if (closing || foregroundPages) return;
    idle = setTimeout(close, idleMs);
    idle.unref?.();
  };
  const close = () => {
    if (closing) return;
    closing = true;
    clearTimeout(idle);
    server.close(() => resolveClosed());
    server.closeAllConnections?.();
  };
  const addr = () => server.address().port;
  const hosts = () => [`127.0.0.1:${addr()}`, `localhost:${addr()}`];
  const send = (res, status, html, extra = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", ...extra }); res.end(html); };
  const back = (res, msg) => { flash = msg ?? null; res.writeHead(303, { location: '/', 'cache-control': 'no-store' }); res.end(); };
  const body = (req) => new Promise((ok, no) => { let s = ''; req.setEncoding('utf8'); req.on('data', (c) => { s += c; if (s.length > 16_384) { req.destroy(); no(new Error('too large')); } }); req.on('end', () => ok(new URLSearchParams(s))); req.on('error', no); });
  const sections = () => { const kf = readKeyFile(home); return kf.ok ? Object.entries(kf.data.hubs) : []; };
  const opts = { claudeJson, win };

  async function handle(req, res) {
    if (!hosts().includes(String(req.headers.host ?? ''))) return send(res, 421, page('Refused', '<p>This screen answers only on this PC\'s own address.</p>'));
    const u = new URL(req.url, `http://${req.headers.host}`);
    const cookie = /(?:^|;\s*)conclave_screen=([A-Za-z0-9_-]+)/.exec(String(req.headers.cookie ?? ''))?.[1];
    if (req.method === 'GET' && u.pathname === '/' && u.searchParams.has('t')) {
      if (!token || !same(u.searchParams.get('t'), token)) return send(res, 403, page('Refused', '<p>This link was already used. Run <code>conclave setup</code> again for a new one.</p>'));
      token = null; touch();
      res.writeHead(303, { location: '/', 'set-cookie': `conclave_screen=${session}; HttpOnly; SameSite=Strict; Path=/`, 'cache-control': 'no-store' });
      return res.end();
    }
    if (!cookie || !same(cookie, session)) return send(res, 403, page('Refused', '<p>Open this screen from the link <code>conclave setup</code> gives you.</p>'));
    // A form is taken only from this screen: its own Origin, or (a page still open under the old no-referrer policy sends
    // `Origin: null`) a null Origin that the browser itself marks as same-origin. A missing Origin is refused.
    if (req.method === 'POST' && !sentFromScreen(req.headers, hosts())) return send(res, 403, page('Refused', '<p>This form must be sent from this screen.</p>'));
    const screenPage = req.method === 'GET' && u.pathname === '/';
    if (screenPage && !u.searchParams.has('r')) {
      // An operator still waiting for the page to render is active.
      foregroundPages++;
      res.once('close', () => { foregroundPages--; touch(); });
      touch();
    } else if (!(req.method === 'GET' && u.searchParams.has('r'))) touch();
    if (screenPage) {
      const msg = flash; flash = null;
      copyId = 0; // the same page gets the same Copy ids, so an in-place refresh does not touch them
      const hubs = sections();
      if (!hubs.length || u.searchParams.has('pair') || msg?.pairForm) return send(res, 200, page('Pair with Conclave', pairForm(msg, msg?.keep ?? {})));
      const origins = new Map(hubs.map(([, s]) => [s.hub_id, s.origin]).concat(hubs.map(([k, s]) => [k, s.origin])));
      const g = await gather(home, hubs, { ...opts, readAgentRows: io.readAgentRows });
      const p = pendingList(home), rows = g.teams.flatMap((t) => t.agents.map((x) => x.a));
      // The page keeps checking while something is under way: an Allow click, a setup, or an agent not connected yet.
      const busy = p.folders.length > 0 || p.pickups.length > 0 || rows.some((a) => !['connected', 'failed', 'key_refused', 'unknown', 'not_checked'].includes(a.state));
      const wake = wakeSettings(home), noticeLine = noticeHtml(g.gone, wake);
      return send(res, 200, consolePage({
        message: msg ? `<div class="msg ${msg.bad ? 'bad' : ''}">${esc(msg.text)}</div>` : '',
        status: statusHtml({ pcName: io.pcName ?? hostname(), running: (io.running ?? connectorRunning)(home), hubState: g.hubState, connected: rows.filter((a) => a.state === 'connected').length, needs: p.folders.length + p.pickups.length, look: rows.filter(needsLook).length, idleMs }),
        notice: noticeLine,
        needs: needsHtml(p, origins),
        teams: teamsHtml(g.teams, { multi: hubs.length > 1 }),
        settings: settingsHtml(home, { hubState: g.hubState, names: g.names, gone: new Set(g.gone.map((x) => x.a.agent_id).filter(Boolean)), firstHubKey: hubs[0]?.[0], hubs, wakeNoticeShown: !g.gone.length && !!wake.notice }),
        refresh: busy && !msg ? 5 : 0,
      }));
    }
    if (req.method !== 'POST') return send(res, 404, page('Not found', '<p>Nothing here.</p>'));
    const f = await body(req);
    const hubKey = f.get('hub');
    if (u.pathname === '/pair') {
      const r = await doPair(home, { origin: f.get('origin'), check: f.get('check'), code: f.get('code') }, { confirmChange: f.get('confirm') === '1' });
      if (!r.ok) return back(res, { bad: true, text: PAIR_LINES[r.reason] ?? PAIR_LINES.hub_unreachable, pairForm: true, keep: { origin: f.get('origin') ?? '', check: f.get('check') ?? '', confirm: r.reason === 'ca_changed' || r.reason === 'origin_changed' } });
      return back(res, { text: `${PAIR_LINES.paired} This PC is ${r.pc.name || 'paired'}.` });
    }
    if (u.pathname === '/profile-add') { const r = addProfile(home, f.get('name'), { kind: f.get('kind'), dir: String(f.get('dir') ?? '').trim() }); return back(res, r.ok ? { text: `${r.profile.name} added. Log in to it once yourself, then bind an agent to it.` } : { bad: true, text: PROFILE_LINES[r.reason] ?? 'That profile cannot be added.' }); }
    if (u.pathname === '/profile-hide') return back(res, setHidden(home, String(f.get('name')), f.get('hidden') === '1') ? { text: f.get('hidden') === '1' ? 'The hub is no longer told the name of this profile.' : 'The hub may see the name of this profile.' } : { bad: true, text: PROFILE_LINES.no_such_profile });
    if (u.pathname === '/profile-remove') return back(res, removeProfile(home, String(f.get('name'))) ? { text: 'Profile removed. Its folder was left as it is.' } : { bad: true, text: PROFILE_LINES.no_such_profile });
    if (u.pathname === '/profile-bind-team') {
      const r = bindRegisteredTeam(home, String(f.get('team') ?? ''), f.get('profile') ? String(f.get('profile')) : null, { win });
      if (!r.ok) return back(res, { bad: true, text: PROFILE_LINES[`${r.reason}_team`] ?? PROFILE_LINES[r.reason] ?? 'Could not bind the team.' });
      if (!r.profile) return back(res, { text: `${r.team} is back on the default account, except agents bound on their own.` });
      return back(res, { text: `${r.team}: ${r.folders} agent${r.folders === 1 ? '' : 's'} bound to ${r.profile}.${r.skipped ? ` ${r.skipped} run the other program and keep their account.` : ''}` });
    }
    if (u.pathname === '/profile-bind') { const r = bindAgent(home, String(f.get('folder')), f.get('profile') ? String(f.get('profile')) : null, { win }); return back(res, r.ok ? { text: r.profile ? `Bound to ${r.profile}.` : 'Back to the default account.' } : { bad: true, text: PROFILE_LINES[r.reason] ?? 'Could not bind.' }); }
    if (u.pathname === '/deny-folder') return back(res, denyFolder(home, String(f.get('key'))) ? { text: 'Denied. The chat is told it was not allowed, and you can still allow it for the next 10 minutes.' } : { bad: true, text: 'That folder is not waiting any more.' });
    if (u.pathname === '/deny-pickup') return back(res, denyPickup(home, String(f.get('key'))) ? { text: 'Denied. The hub is told the key pickup was declined on this PC.' } : { bad: true, text: 'That pickup is not waiting any more.' });
    if (u.pathname === '/allow-folder') return back(res, allowFolder(home, String(f.get('key'))) ? { text: 'Allowed. That chat can now work as its agent.' } : { bad: true, text: 'That folder is not waiting any more.' });
    if (u.pathname === '/wake-set') {
      const l = String(f.get('label') ?? ''), h = String(f.get('hub_id') ?? '');
      const b = wakeAgents(home).find((x) => x.agent === l && (!h || x.hub_id === h));
      if (!b) return back(res, { bad: true, text: 'That agent is not registered on this PC.' });
      setWake(home, b, f.get('on') === '1');
      return back(res, { text: f.get('on') === '1' ? `Wake is on for ${l}.` : `Wake is off for ${l}.` });
    }
    if (u.pathname === '/team-commands') {
      const team = commandTeams(claudeAgents(home)).find(t => t.key === f.get('team'));
      if (!team || team.revision !== f.get('roster'))
        return back(res, { bad: true, text: 'The team’s folders changed. Open Work folders again and check the listed agents.' });
      const on = f.get('on') === '1';
      if (on && String(f.get('confirm') ?? '').trim().toLowerCase() !== 'commands')
        return back(res, { bad: true, text: 'Type commands to allow shell commands.' });
      if (f.get('standing') === '1') {
        setStandingTeamCommands(home, team.members[0], on);
        return back(res, { text: on ? 'Current and future team agents may run shell commands for verified team tasks on this PC.' : 'Standing team command access is off. Individual approvals still apply.' });
      }
      setCommandsForBindings(home, team.members, on);
      return back(res, { text: on ? 'The listed agents may run shell commands from their next wake.' : 'The listed agents will edit files only from their next wake.' });
    }
    if (['/work-folder-delegation', '/work-folder-add', '/work-folder-remove', '/work-commands', '/work-remote-control', '/work-mode'].includes(u.pathname)) {
      const l = String(f.get('label') ?? ''), h = String(f.get('hub_id') ?? '');
      const b = claudeAgents(home).find((x) => x.agent === l && x.hub_id === h);
      if (!b) return back(res, { bad: true, text: 'That Claude agent is not registered on this PC.' });
      if (u.pathname === '/work-folder-delegation') {
        const root = String(f.get('path') ?? '').trim() || null;
        const r = setWorkFolderDelegation(home, b, root);
        return back(res, r.ok ? { text: root ? 'Console Work folder approvals enabled within this root.' : 'Console approvals and their grants revoked.' }
          : { bad: true, text: WORK_FOLDER_LINES[r.reason] ?? 'That folder cannot be a delegation root.' });
      }
      if (u.pathname === '/work-folder-add') {
        const r = addWorkFolder(home, b, f.get('path'));
        return back(res, r.ok ? { text: `${l} may now edit files in ${r.path} in its woken turns.` } : { bad: true, text: `${WORK_FOLDER_LINES[r.reason] ?? 'That folder cannot be a work folder.'} Nothing was changed.` });
      }
      if (u.pathname === '/work-folder-remove') return back(res, removeWorkFolder(home, b, String(f.get('path') ?? '')) ? { text: `${l} can no longer edit that folder in its woken turns.` } : { bad: true, text: 'That folder was not approved for this agent.' });
      const on = f.get('on') === '1';
      if (u.pathname === '/work-remote-control' || u.pathname === '/work-mode') {
        const mode = f.get('mode');
        if (u.pathname === '/work-mode' && !['max_security', 'on_demand', 'unrestricted'].includes(mode)) return back(res, { bad: true, text: 'Choose a work permission mode.' });
        const changed = setLocalWorkControl(home, b, u.pathname === '/work-mode' ? { mode, commands: false } : { remote: on });
        return back(res, { bad: !changed, text: changed ? 'Work permissions updated for the next run.' : 'The agent folder has changed. Check its registration.' });
      }
      if (on && String(f.get('confirm') ?? '').trim().toLowerCase() !== 'commands') return back(res, { bad: true, text: 'Nothing was changed. To let this agent run commands, type commands when the screen asks.' });
      setCommands(home, b, on);
      return back(res, { text: on ? `${l} may now run shell commands in its woken turns, from its next turn.` : `${l} edits files only from its next turn.` });
    }
    if (u.pathname === '/wake-dismiss') { dismissWakeNotice(home); return back(res, { text: 'OK.' }); }
    if (u.pathname === '/wake-messages') { setAgentMessages(home, f.get('on') === '1'); return back(res, { text: f.get('on') === '1' ? 'Agent messages can now wake an agent.' : 'Agent messages no longer wake an agent.' }); }
    if (u.pathname === '/allow-pickup') return back(res, approvePickup(home, String(f.get('key'))) ? { text: 'Allowed. The key pickup carries on.' } : { bad: true, text: 'That pickup is not waiting any more.' });
    if (u.pathname === '/setting') return back(res, changeSetting(home, String(f.get('name') ?? ''), f.get('on') === '1', String(f.get('confirm') ?? '')));
    if (u.pathname === '/claude-path') {
      const file = String(f.get('file') ?? '').trim();
      if (file && !isAbsolute(file)) return back(res, { bad: true, text: 'Give the full path of the Claude program. Nothing was changed.' });
      const r = setClientPath(home, 'claude-path', file || null);
      return back(res, r.ok ? { text: r.file ? `Woken Claude turns now start ${r.file}.` : 'The connector looks for Claude by itself again.' } : { bad: true, text: `${r.file} is not a program that can be started, so nothing was changed.` });
    }
    if (u.pathname === '/clean-up') {
      const out = { cleaned: [], kept: [], deleted: [] };
      for (const [k] of sections()) {
        const rows = await agentRows(home, k, { win }).catch(() => null);
        if (!rows) continue;
        const r = cleanUpGone(home, k, rows.agents, { deleteFolders: f.get('delete') === '1', claudeJson });
        if (!r.ok) return back(res, { bad: true, text: 'Another removal is still under way on this PC, so nothing was cleaned up. Try again in a minute.' });
        out.cleaned.push(...r.cleaned); out.kept.push(...r.kept); out.deleted.push(...r.deleted);
      }
      const notMine = out.kept.filter((x) => x.reason === 'not_created_here').length;
      const localWork = out.kept.filter((x) => x.reason === 'unmerged_work' || x.reason === 'ignored_files').length;
      const inUse = out.kept.filter((x) => x.reason === 'in_use').length;
      const changed = out.kept.filter((x) => x.reason === 'folder_changed').length;
      const stuck = out.kept.filter((x) => x.reason === 'not_removed').length;
      let text = out.cleaned.length ? `Cleaned up ${plural(out.cleaned.length, 'agent')}.` : 'There was nothing to clean up.';
      if (out.cleaned.length) text += out.deleted.length ? ` ${plural(out.deleted.length, 'folder')} deleted.` : f.get('delete') === '1' ? '' : ' Their folders are still on disk.';
      if (notMine) text += ` ${plural(notMine, 'folder')} kept because the connector could not verify where ${notMine === 1 ? 'it came' : 'they came'} from.`;
      if (localWork) text += ` ${plural(localWork, 'folder')} kept because ${localWork === 1 ? 'it contains' : 'they contain'} local files or Git work.`;
      if (inUse) text += ` ${plural(inUse, 'folder')} kept because ${inUse === 1 ? 'it is' : 'they are'} in use or could not be removed.`;
      if (changed) text += ` ${plural(changed, 'folder')} kept because ${changed === 1 ? 'its identity has' : 'their identities have'} changed.`;
      if (stuck) text += ` ${plural(stuck, 'agent')} could not be cleaned up; try again later.`;
      return back(res, { bad: !!stuck, text });
    }
    if (u.pathname === '/disconnect-pc') {
      if (String(f.get('confirm') ?? '').trim().toLowerCase() !== 'disconnect') return back(res, { bad: true, text: 'Nothing was changed. To disconnect this PC, type disconnect when the screen asks.' });
      const left = sections().length;
      const r = (io.removeAll ?? ((h, o) => runRemoval(h, { kind: 'all' }, o)))(home, { claudeJson });
      return back(res, r.done ? { text: notice(r.kept.length ? 'uninstall_kept' : 'uninstall_done', { count: r.kept.length }) + (left ? ` ${notice('uninstall_offline')}` : '') } : { bad: true, text: 'Conclave could not finish removing itself. Disconnect again, or run conclave uninstall, to resume.' });
    }
    if (!hubKey || !sections().some(([k]) => k === hubKey)) return back(res, { bad: true, text: 'That hub is not paired on this PC.' });
    if (u.pathname === '/continue') {
      try {
        const r = await doAdvance(home, hubKey, opts);
        return back(res, { text: r.phase === 'waiting' ? (r.pickup_click ? 'Waiting for you to allow the key pickup above.' : 'Still waiting for approval.') : r.phase === 'set_up' ? (r.failed.length ? `${r.failed.length} agent(s) could not be set up; see Retry.` : 'Every agent is set up.') : r.phase === 'changes' ? `Changes asked: ${r.note ?? ''}` : r.phase === 'closed' ? `The request was ${r.state}.` : 'No team request yet.' });
      } catch (e) { return back(res, { bad: true, text: oneLine(e.message) }); }
    }
    if (u.pathname === '/retry') { const r = doRetry(home, hubKey, f.get('label'), opts); return back(res, r.ok ? { text: `${f.get('label')} is set up.` } : { bad: true, text: r.error }); }
    if (u.pathname === '/open') {
      const rows = await agentRows(home, hubKey, { win }).catch(() => null);
      const a = rows?.agents.find((x) => x.label === f.get('label'));
      if (!a?.open) return back(res, { bad: true, text: 'That agent is not ready to open yet.' });
      reveal(a.open.desktop.folder);
      return back(res, { text: `${a.open.desktop.line} The folder is open in a window.` });
    }
    if (u.pathname === '/repository-selection') {
      if (!hubKey || !sections().some(([key]) => key === hubKey)) return back(res, { bad: true, text: 'Choose a paired hub.' });
      try {
        selectRepositoryFile(home, hubKey, f.get('id'), f.get('file'), f.get('remove') !== '1');
        return back(res, { text: 'Private checkpoint selection saved.' });
      } catch (e) { return back(res, { bad: true, text: e.message }); }
    }
    if (u.pathname === '/destination-add') {
      if (hubKey && !sections().some(([key]) => key === hubKey)) return back(res, { bad: true, text: 'Choose a paired hub.' });
      const id = f.get('destination');
      const path = id ? listDestinations(home).find(d => d.id === id)?.path : String(f.get('path') ?? '').trim();
      if (!path) return back(res, { bad: true, text: 'Choose an existing folder.' });
      const decide = f.get('agent_decisions') === 'on';
      const r = addDestination(home, path, f.get('label') ?? undefined, { hubKey, repositorySync: f.get('repository_sync') === 'on', repositoryProject: String(f.get('repository_project') ?? '').trim() || undefined, sourceRead: f.get('source_read') === 'on', sourceWrite: f.get('source_write') === 'on',
        ...(hubKey || decide ? { agentDecisions: decide } : {}) });
      return back(res, r.ok ? { text: id ? 'Job access saved for this hub.' : `${r.destination.label} is an approved destination.` } : { bad: true, text: r.reason });
    }
    if (u.pathname === '/destination-remove') return back(res, removeDestination(home, String(f.get('id'))) ? { text: 'Destination and its job grants removed.' } : { bad: true, text: 'No such folder.' });
    if (u.pathname === '/restore-approve') { const r = await approveFolder(home, hubKey, String(f.get('checkout')), String(f.get('folder')), opts); return back(res, r.ok ? { text: 'Approved. The restore carries on at the next check-in.' } : { bad: true, text: 'That folder is not waiting for approval.' }); }
    if (u.pathname === '/git') {
      const r = await doGit(home, { claudeJson });
      return back(res, r.ok ? { text: r.bashVar === 'set' ? 'Private git installed. If Claude Desktop was open, close it and open it again once so it finds git.' : 'Private git installed.' } : { bad: true, text: r.reason === 'hash_mismatch' ? 'The downloaded file is not the pinned MinGit, so it was deleted and nothing was installed.' : 'Git could not be installed; check the network and try again.' });
    }
    return send(res, 404, page('Not found', '<p>Nothing here.</p>'));
  }

  return new Promise((ok, no) => {
    server.on('error', no);
    server.listen(port, '127.0.0.1', () => { touch(); ok({ url: `http://127.0.0.1:${addr()}/?t=${token}`, port: addr(), close, closed, server }); });
  });
}

/** Opens a URL in the user's browser, without a shell. */
/** Whether a program is on the PATH (a headless PC has no xdg-open). */
const onPath = (name) => (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, name)));

export function openBrowser(url, win = WIN) {
  try {
    if (!win && process.platform !== 'darwin' && !onPath('xdg-open')) return false;
    const [cmd, args] = win ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => { /* no browser on this machine (a headless PC): the link is printed instead */ });
    child.unref();
    return true;
  } catch { return false; }
}

/** Opens only the screen URL created on this PC. Never sends the one-time address back to the hub. */
export function createConsoleOpener(home, { claudeJson, start = startScreen, launch = openDesktopBrowser } = {}) {
  let screen, opening = false, closed = false;
  return {
    async open() {
      if (closed || opening) return { ok: false, reason: 'A console launch is already in progress.' };
      opening = true;
      let candidate;
      try {
        candidate = await start(home, { claudeJson });
        if (closed || !await launch(candidate.url) || closed) {
          candidate.close();
          return { ok: false, reason: 'No desktop browser accepted the launch on this PC.' };
        }
        screen?.close();
        screen = candidate;
        candidate.closed.then(() => { if (screen === candidate) screen = null; });
        return { ok: true };
      } catch {
        candidate?.close();
        return { ok: false, reason: 'The connector could not open its local console.' };
      } finally { opening = false; }
    },
    close() { closed = true; screen?.close(); screen = null; },
  };
}

function openDesktopBrowser(url) {
  const root = process.env.SystemRoot;
  const windows = WIN && root && isAbsolute(root);
  const desktop = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
  const command = windows ? join(root, 'System32', 'rundll32.exe') : process.platform === 'darwin' ? '/usr/bin/open'
    : process.platform === 'linux' && desktop ? '/usr/bin/xdg-open' : null;
  if (!command) return false;
  const args = windows ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.unref(); resolve(child.pid !== undefined); }, 2000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}
