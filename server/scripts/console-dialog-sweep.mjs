#!/usr/bin/env node
/* Console dialog sweep (docs/design-guidelines.md, Sheets; docs/operations.md, Browser check).
   Opens every sheet the console can open, on a hub with real data, at 1440 px and 375 px, and checks that each one fits:
   scrollWidth <= clientWidth on the sheet and on every form, button row and field inside it, and no child pokes out of the box.
   It only ever OPENS sheets and closes them again (the close button); it never clicks inside a sheet, so a destructive sheet
   (revoke, delete, reset, replace) is opened and cancelled, never confirmed. A button that acts without a sheet is listed.
   TEST HUBS ONLY. Local hub (127.0.0.1) signs in with the admin in .dev/hub.env, as console-load-trace.mjs does:
     HUB_PORT=8131 npm run dev:hub -- --reset     (then, in another shell)   HUB_PORT=8131 npm run dev:seed
     node scripts/console-dialog-sweep.mjs --port 8131
   Another test hub (the real-data hub on .5): --url http://<host>:<port> --test-hub, with the scripted test-admin sign-in in
   CONCLAVE_SWEEP_USER and CONCLAVE_SWEEP_PASSWORD (never printed, never a live hub). Exit code 1 when a sheet does not fit.
     [--widths 1440,375] [--only #vault,#mods] [--json out.json]   (CHROME=path to choose a browser). Nothing is installed: DevTools protocol. */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const flag = (k) => process.argv.includes('--' + k);
const hub = arg('url') || `http://127.0.0.1:${+(arg('port', process.env.HUB_PORT || 8131))}`;
const only = arg('only'); const widths = arg('widths', '1440,375').split(',').map(Number), out = arg('json');
const local = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hub);
if (!local && !flag('test-hub')) { console.error('Refusing to sweep a hub that is not on this PC without --test-hub (test hubs only, never a live hub).'); process.exit(2); }
let user, pass;
if (process.env.CONCLAVE_SWEEP_USER && process.env.CONCLAVE_SWEEP_PASSWORD) ({ CONCLAVE_SWEEP_USER: user, CONCLAVE_SWEEP_PASSWORD: pass } = process.env);
else if (local) {
  const env = Object.fromEntries(readFileSync(resolve(process.cwd(), '..', '.dev', 'hub.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  user = env.ADMIN_USERNAME; pass = env.ADMIN_PASSWORD;
} else { console.error('Set CONCLAVE_SWEEP_USER and CONCLAVE_SWEEP_PASSWORD (the test-admin sign-in).'); process.exit(2); }

const browsers = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
const exe = browsers.find((p) => existsSync(p)); if (!exe) throw new Error('No Chrome or Edge found: set CHROME');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'cnv-sweep-'));
const br = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
let devPort; for (let i = 0; i < 100 && !devPort; i++) { await wait(100); try { devPort = readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { /* starting */ } }
const target = (await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json()).find((t) => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pending = new Map(), dialogs = [];
ws.addEventListener('message', (m) => {
  const x = JSON.parse(m.data);
  if (x.id && pending.has(x.id)) { pending.get(x.id)(x); pending.delete(x.id); }
  // A native confirm/prompt/alert would freeze the page: answer it with Cancel, never OK.
  else if (x.method === 'Page.javascriptDialogOpening') { dialogs.push(x.params.message); cdp('Page.handleJavaScriptDialog', { accept: false }).catch(() => {}); }
});
const cdp = (method, params = {}) => new Promise((r, j) => { const id = ++seq; pending.set(id, (x) => (x.error ? j(new Error(method + ': ' + x.error.message)) : r(x.result))); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'page error'); return r.result.value; };

/* Runs in the page. measure() describes one open sheet; sweepRoute() opens each candidate button of the current screen once. */
const PAGE = `(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const DENY = /sign out|log ?out|logout/i;
  const vis = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const sel = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + [...(e.classList || [])].slice(0, 3).map((c) => '.' + c).join('');
  const measure = (sh) => {
    const bad = [], box = sh.getBoundingClientRect();
    const chk = (e, why) => { if (e.scrollWidth > e.clientWidth) { const er = e.getBoundingClientRect(); bad.push({ el: sel(e), why, scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, widest: [...e.querySelectorAll('*')].filter((c) => c.getClientRects().length && c.getBoundingClientRect().right > er.right + 0.5).slice(0, 3).map((c) => sel(c) + ' +' + Math.round(c.getBoundingClientRect().right - er.right) + 'px') }); } };
    chk(sh, 'sheet');
    sh.querySelectorAll('.sheet-form,.sheet-acts,.ms-acts,form').forEach((e) => chk(e, 'form'));
    for (const e of sh.querySelectorAll('*')) { if (!e.getClientRects().length) continue; const r = e.getBoundingClientRect(); if (r.width && (r.right > box.right + 1 || r.left < box.left - 1) && !e.closest('[hidden],pre,code,.scroll-x')) { bad.push({ el: sel(e), why: 'pokes out', right: Math.round(r.right), sheetRight: Math.round(box.right) }); if (bad.length > 6) break; } }
    return { ok: bad.length === 0, bad, size: Math.round(box.width) + 'x' + Math.round(box.height), vw: innerWidth };
  };
  const closeIt = async () => { for (let i = 0; i < 4 && document.querySelector('.sheet'); i++) { const c = document.querySelector('.sheet [data-sheet-close]'); if (c) c.click(); else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await sleep(120); } };
  const cands = () => [...document.querySelectorAll('#dB button, #dB [role=button], #dB summary, header button, .appbar button, #workspaceView button')]
    .filter((e) => vis(e) && !e.closest('.sheet') && !e.disabled && !DENY.test((e.textContent || '') + (e.getAttribute('aria-label') || '')));
  const label = (e) => ((e.getAttribute('aria-label') || e.textContent || e.title || e.id || e.tagName).replace(/\\s+/g, ' ').trim().slice(0, 50));
  window.__sweep = async (hash, seen) => {
    const res = { hash, sheets: [], acted: [], error: null };
    try {
      const go = async () => { if (location.hash !== hash) location.hash = hash; else dispatchEvent(new HashChangeEvent('hashchange')); await sleep(1400); await closeIt(); };
      await go();
      const n = cands().length;
      const t0 = Date.now();
      for (let i = 0; i < Math.min(n, 40) && Date.now() - t0 < 50000; i++) {
        if (location.hash !== hash) await go();
        const b = cands()[i]; if (!b) break; const lab = label(b), before = location.hash;
        window.__last = lab; (b.click ? b.click() : b.dispatchEvent(new MouseEvent('click', { bubbles: true }))); await sleep(300);
        const sh = document.querySelector('.sheet');
        if (sh) {
          const title = (sh.querySelector('.sheet-hd h2')?.textContent || sh.getAttribute('aria-label') || '').trim(), key = hash.split('/')[0] + '|' + title + '|' + (sh.className.replace(/\\s+/g, ' '));
          if (!seen.includes(key)) { seen.push(key); res.sheets.push({ title, opener: lab, class: sh.className, ...measure(sh) }); }
          await closeIt();
        } else if (location.hash === before) res.acted.push(lab);
      }
    } catch (e) { res.error = String(e.message || e); }
    await closeIt(); return res;
  };
})()`;

const routesJs = `(async () => {
  const j = async (p) => { try { const r = await fetch('/api' + p); return r.ok ? await r.json() : {}; } catch { return {}; } };
  const [teams, projects, sessions, pcs, rooms, fb, shares, tasks] = await Promise.all(['/teams', '/projects', '/sessions?all=1', '/pcs', '/conversations', '/feedback', '/shares', '/tasks/backlog'].map(j));
  const ids = (a, n = 2, k = (x) => x.id) => (a || []).slice(0, n).map(k).filter(Boolean);
  const R = ['#home', '#needs', '#work', '#sessions', '#chats', '#pcs', '#topology', '#usage', '#db', '#vault', '#directives', '#decisions', '#backlog', '#feedback', '#shares', '#mods', '#lock', '#reset', '#ob', '#tasks'];
  for (const t of ids(teams.teams, 3)) R.push('#team/' + t, '#members/' + t, '#tdirs/' + t, '#tchats/' + t, '#tses/' + t, '#tsettings/' + t, '#tstatus/' + t, '#tbuild/' + t, '#rules/' + t, '#tasks/' + t);
  // A Blueprint section hangs under a team page; a project with no running team opens its edit sheet.
  for (const p of ids(projects.projects, 2)) {
    const t = (teams.teams || []).find((x) => x.project_id === p && x.status === 'running')?.id;
    R.push(...(t ? ['1', '2', '3'].map((s) => '#blueprint/' + p + '|' + s + '|' + t) : ['#blueprint/' + p]), '#backlog/' + p, '#decisions/' + p);
  }
  for (const s of ids(sessions.sessions, 3, (x) => x.agent?.id)) R.push('#ses/' + s);
  for (const p of ids(pcs.pcs, 3)) R.push('#pc/' + p);
  for (const r of ids(rooms.conversations, 3)) R.push('#room/' + r);
  for (const f of ids(fb.reports || fb.feedback, 2)) R.push('#fbr/' + f);
  for (const s of ids(shares.shares, 2)) R.push('#share/' + s);
  for (const t of ids(tasks.tasks, 6)) R.push('#task/' + t);
  return { routes: R, counts: { teams: (teams.teams || []).length, projects: (projects.projects || []).length, sessions: (sessions.sessions || []).length, pcs: (pcs.pcs || []).length, chats: (rooms.conversations || []).length, tasks: (tasks.tasks || []).length } };
})()`;

const report = { hub: hub.replace(/\/\/[^/@]*@/, '//'), widths: {}, counts: null };
try {
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: widths[0], height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: hub + '/' }); await wait(2500);
  await js(`(() => { const s = (q, v) => { const e = document.querySelector(q); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
    s('#lu', ${JSON.stringify(user)}); s('#lp', ${JSON.stringify(pass)}); document.querySelector('#lf').requestSubmit(); })()`);
  await wait(3500);
  if (!(await js(`!document.querySelector('#app').hidden`))) throw new Error('Sign-in failed');
  const found = await js(routesJs); report.counts = found.counts;
  for (const w of widths) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: w < 600 ? 812 : 900, deviceScaleFactor: 1, mobile: w < 600 });
    await cdp('Page.reload'); await wait(2500);
    await js(PAGE);
    const seen = [], sheets = [], acted = [], errors = [];
    for (const hash of only ? only.split(',') : found.routes) {
      let r; try { r = await Promise.race([js(`window.__sweep(${JSON.stringify(hash)}, ${JSON.stringify(seen)})`), wait(90000).then(() => { throw new Error('timed out after 90 s'); })]); } catch (e) { r = { sheets: [], acted: [], error: e.message + ' near button "' + await Promise.race([js('window.__last'), wait(4000).then(() => '(page frozen)')]).catch(() => '?') + '"' }; await cdp('Page.reload').catch(() => {}); await wait(2500); await js(PAGE).catch(() => {}); }
      console.error(`  ${w} px ${hash}: ${r.sheets.length} sheets${r.error ? ' (' + r.error + ')' : ''}`);
      for (const s of r.sheets) { seen.push(hash.split('/')[0] + '|' + s.title + '|' + s.class.replace(/\s+/g, ' ')); sheets.push({ route: hash, ...s }); }
      if (r.acted.length) acted.push({ route: hash, buttons: r.acted });
      if (r.error) errors.push({ route: hash, error: r.error });
    }
    report.widths[w] = { reached: sheets.length, failing: sheets.filter((s) => !s.ok), sheets, acted, errors };
  }
} finally { try { ws.close(); } catch { /* closed */ } br.kill(); await wait(500); try { rmSync(dir, { recursive: true, force: true }); } catch { /* the browser may still hold a file */ } }

console.log(`Console dialog sweep · ${report.hub} · data: ${JSON.stringify(report.counts)}`);
let failed = 0;
for (const [w, v] of Object.entries(report.widths)) {
  console.log(`\n${w} px: ${v.reached} sheets reached, ${v.failing.length} do not fit`);
  for (const s of v.failing) { failed++; console.log(`  FAIL ${s.route} “${s.title}” (opened by “${s.opener}”, ${s.size}): ${JSON.stringify(s.bad)}`); }
  if (v.acted.length) console.log(`  buttons that acted without a sheet: ${v.acted.map((a) => `${a.route} [${a.buttons.join(', ')}]`).join('; ')}`);
  if (v.errors.length) console.log(`  routes with errors: ${v.errors.map((e) => `${e.route}: ${e.error}`).join('; ')}`);
}
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
process.exit(failed ? 1 : 0);
