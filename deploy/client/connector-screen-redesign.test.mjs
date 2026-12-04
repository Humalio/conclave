// The connector screen's layout (docs/connector.md, "The connector's screen"): the team cards (roles in words, "N of M on", what
// needs a look, notes waiting), the quiet teams folded so 50 agents fit on the first screen, the agents the hub removed or
// retired in one notice line whose count opens their list, with Clean up, an agent the hub does not know never "Ready to open", and the settings card,
// whose switches change and read back the same settings the commands do. Temporary homes and a stub hub only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { bindFolder, foldersOfHub } from './connector/registry.mjs';
import { canonicalFolder, folderIdentity } from './connector/paths.mjs';
import { record } from './connector/manifest.mjs';
import { agentRows, cleanUpGone, roleWords } from './connector/onboard.mjs';
import { startScreen, teamsHtml, noticeHtml, rolesLine } from './connector/screen.mjs';
import { readSettings, autoUpdateOn, checksOff, readPathSetting } from './connector/settings.mjs';
import { usageOptIn } from './connector/usage.mjs';
import { hardwareOptIn } from './connector/hardware.mjs';

process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-'));
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-red-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const pki = testCa('Redesign hub CA');
const HUB = 'hub-red';

/** A stub hub that answers only the setup check-in, with what `setup` holds. */
async function stubHub(setup) {
  const server = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => {
    req.resume();
    req.on('end', () => {
      const ok = new URL(req.url, 'https://x').pathname === '/connector/v1/setup';
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? setup : { error: 'not_found' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, origin: `https://127.0.0.1:${server.address().port}` };
}
const pairWith = (home, origin) => { const k = putHub(home, { hubId: HUB, origin, caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforREDESIGNtest01' }); putAgentKey(home, k, 'dev-1', 'ah_ses_FAKEsessionKEYforREDESIGN01'); return k; };
const folder = (home, name) => { const f = join(home, 'agents', name); mkdirSync(f, { recursive: true }); return canonicalFolder(f); };
const bind = (home, name, agentId) => { const f = folder(home, name); bindFolder(home, f, { hubId: HUB, caSha256: caFingerprint(pki.caPem), agent: name, agentId }); return f; };

async function open(home, io = {}) {
  const s = await startScreen(home, { win: false, claudeJson: join(home, 'claude.json'), io: { reveal() {}, running: () => true, pcName: 'Studio PC', ...io } });
  const cookie = (await fetch(s.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const base = `http://127.0.0.1:${s.port}`;
  const get = async () => (await fetch(base + '/', { headers: { cookie } })).text();
  const post = (path, body, h = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie, origin: base, 'content-type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(body) });
  return { s, get, post, base, cookie };
}

/** The text a person sees with every box closed: what is outside a `<details>` or in its summary. */
function visible(html) {
  const stack = [];
  let out = '';
  for (const m of html.replace(/<style>[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '').matchAll(/<(\/?)(details|summary)\b[^>]*>|<[^>]+>|([^<]+)/g)) {
    if (m[2] === 'details') { if (m[1]) stack.pop(); else stack.push({ open: /\sopen[\s>]/.test(m[0]), summary: false }); continue; }
    if (m[2] === 'summary') { stack.at(-1).summary = !m[1]; continue; }
    if (m[3] && stack.every((d) => d.open || d.summary)) out += m[3] + ' ';
  }
  return out.replace(/\s+/g, ' ');
}

describe('team cards', () => {
  test('roles read as words: code_reviewer is "Code reviewer"; a team reads "Coordinator, 4 developers, 2 reviewers, +3"', () => {
    assert.equal(roleWords('code_reviewer'), 'Code reviewer');
    assert.equal(roleWords('daily-brief'), 'Daily brief');
    const rows = [{ role: 'coordinator' }, ...Array(4).fill({ role: 'developer' }), ...Array(2).fill({ role: 'reviewer' }), { role: 'tester' }, { role: 'writer' }, { role: 'designer' }];
    assert.equal(rolesLine(rows), 'Coordinator, 4 developers, 2 reviewers, +3');
  });

  // About 10 teams and 50 agents: one key refused in one team, two notes waiting in another, the rest all on.
  const fixture = () => Array.from({ length: 10 }, (_, t) => ({
    key: `h:t${t}`, hubKey: 'h', origin: 'https://hub.example', team_id: `t${t}`, name: `Team ${t + 1}`, notes: t === 1 ? 2 : 0, extra: '',
    agents: Array.from({ length: 5 }, (_, i) => ({
      a: { label: `agent-${t}-${i}`, agent_id: `ag_${t}_${i}`, name: `Agent ${t * 5 + i + 1}`, role: i === 0 ? 'coordinator' : 'code_reviewer', state: t === 0 && i === 2 ? 'key_refused' : 'connected', text: t === 0 && i === 2 ? 'Key refused by the hub' : 'Connected' },
      note: t === 1 && i === 1 ? 'You have 2 new tasks.' : '',
    })),
  }));

  test('with 10 teams and 50 agents the first screen shows the cards and no agent name; quiet teams fold into one card', () => {
    const html = teamsHtml(fixture());
    const seen = visible(html);
    assert.equal((html.match(/class="arow"/g) ?? []).length + (html.match(/<details class="arow"/g) ?? []).length, 50, 'every agent is on the page');
    for (let n = 1; n <= 50; n++) assert.ok(!seen.includes(`Agent ${n} `), `Agent ${n} is not on the first screen`);
    assert.match(seen, /Team 1 Coordinator, 4 code reviewers 4 of 5 on 1 needs a look/);
    assert.match(seen, /Team 2 Coordinator, 4 code reviewers 5 of 5 on 2 waiting for you/);
    assert.match(seen, /\+ 7 more teams, all on 35 agents/);
    assert.equal((seen.match(/Team \d+/g) ?? []).length, 3, 'three cards, then the folded one');
    assert.doesNotMatch(html, /<details[^>]* open>/, 'every card starts collapsed');
  });

  test('a team with a key-refused agent says "1 needs a look", and opening it shows that agent first, with its fix', () => {
    const html = teamsHtml(fixture());
    const card = /<details class="tcard look" data-box="team:h:t0">([\s\S]*?)<\/details><details class="tcard/.exec(html)[1];
    assert.match(card, /<span class="chip bad">1 needs a look<\/span>/);
    const rows = card.split('class="arow"').slice(1);
    assert.match(rows[0], /Agent 3[\s\S]*Key refused by the hub[\s\S]*Ask your administrator for a new key/);
    assert.match(card, /Agent 1<\/span><\/b> <span class="muted">· <span class="hub">Coordinator<\/span>/, 'names and roles in words');
    assert.match(card, /· <span class="hub">Code reviewer<\/span>/);
  });

  test('notes waiting for an agent are a count on the card and the full words in the team', () => {
    const html = teamsHtml(fixture());
    assert.match(html, /<span class="chip warn">2 waiting for you<\/span>/);
    assert.match(html, /Waiting for this agent:<\/b> You have 2 new tasks\./);
  });
});

describe('agents the hub removed or retired', () => {
  test('they are in one collapsed group with Clean up, never Ready to open, never red, not counted; an unknown agent is not Ready to open', async () => {
    const home = mk();
    const hub = await stubHub({ steps: [], agents: [{ agent_id: 'ag_live', label: 'Daily Brief Reviewer', role: 'code_reviewer', team_id: 't1', team_name: 'Daily Brief', state: 'connected' }],
      removed: [{ agent_id: 'ag_old1', label: 'Developer 5', reason: 'retired', team_id: 't1', team_name: 'Daily Brief' }, { agent_id: 'ag_old2', label: 'Developer 6', reason: 'retired', team_id: 't1', team_name: 'Daily Brief' }] });
    try {
      const k = pairWith(home, hub.origin);
      const f5 = bind(home, 'developer_5', 'ag_old1'), f6 = bind(home, 'developer_6', 'ag_old2'), stray = bind(home, 'stray', 'ag_stray');
      const rows = (await agentRows(home, k, { win: false })).agents;
      const by = (id) => rows.find((r) => r.agent_id === id);
      assert.equal(by('ag_old1').state, 'retired'); assert.equal(by('ag_old1').name, 'Developer 5', 'the hub label, not the folder name');
      assert.equal(by('ag_old1').open, null);
      assert.equal(by('ag_stray').state, 'unknown', 'the hub answered and does not know it');
      assert.notEqual(by('ag_stray').state, 'ready_to_open');
      const { s, get, post } = await open(home);
      try {
        const page = await get();
        assert.match(page, /<div class="notice" id="notice"><details class="gone" data-box="gone"><summary><span class="count">2 retired agents<\/span> still have folders here\.<\/summary>/, 'one line, the count opens the list');
        assert.doesNotMatch(page, /Removed from the hub/, 'no second line for the same agents');
        assert.equal(page.match(/retired agents/g).length, 1, 'the agents are named once');
        assert.match(page, /<input type="checkbox" name="delete" value="1"> Also delete folders/, 'not ticked by default');
        assert.match(page, /<form method="post" action="\/clean-up" data-ask="Clean up these 2 agents\?/, 'it asks first');
        const teams = page.slice(page.indexOf('id="teams"'), page.indexOf('id="settings"'));
        assert.doesNotMatch(teams, /Developer 5|Developer 6/, 'not in a team card');
        assert.doesNotMatch(page, /Developer 5[^<]*<\/span><\/b>[\s\S]{0,200}Ready to open/);
        assert.match(teams, /<span class="chip ok">1 of 1 on<\/span>/, 'not counted, and not an error');
        assert.doesNotMatch(teams, /need[s]? a look/);
        assert.match(teams, /<span class="chip dim">Not known to the hub<\/span>/);
        assert.match(teams, /<span class="chip dim">1 not known to the hub<\/span>/);
        assert.match(page, /All good on Studio PC/, 'removed agents are not an error');
        // Clean up, with nothing ticked: the registrations go, the folders stay.
        assert.equal((await post('/clean-up', {})).status, 303);
        assert.deepEqual(foldersOfHub(home, HUB, caFingerprint(pki.caPem)).map((b) => b.agent).sort(), ['stray']);
        assert.ok(existsSync(f5) && existsSync(f6), 'nothing deleted on disk');
        const next = await get();
        assert.match(next, /Cleaned up 2 agents\. Their folders are still on disk\./);
        assert.doesNotMatch(next, /class="gone"|retired agents still have/);
        assert.ok(existsSync(stray), 'an unknown agent is not cleaned up');
      } finally { s.close(); await s.closed; }
    } finally { hub.server.close(); }
  });

  test('ticked, Clean up deletes only a folder the connector made; any other folder is kept and said so', async () => {
    const home = mk();
    const hub = await stubHub({ steps: [], agents: [], removed: [{ agent_id: 'ag_a', label: 'Writer 1', reason: 'removed', team_id: 't', team_name: 'T' }, { agent_id: 'ag_b', label: 'Writer 2', reason: 'retired', team_id: 't', team_name: 'T' }] });
    try {
      const k = pairWith(home, hub.origin);
      const fa = bind(home, 'writer_1', 'ag_a'), fb = bind(home, 'writer_2', 'ag_b');
      const claudeJson = join(home, 'claude.json');
      record(home, { kind: 'agent_folder', target: fa, folder: fa, installed: 'made' }, { home, claudeJson, folders: [fa] });
      const rows = (await agentRows(home, k, { win: false })).agents;
      const r = cleanUpGone(home, k, rows, { deleteFolders: true, claudeJson });
      assert.deepEqual(r.cleaned.sort(), ['Writer 1', 'Writer 2']);
      assert.deepEqual(r.deleted, [fa]);
      assert.deepEqual(r.kept, [{ label: 'Writer 2', reason: 'not_created_here' }]);
      assert.ok(!existsSync(fa));
      assert.ok(existsSync(fb));
      // Not ticked: nothing is deleted, whoever made the folder.
      const home2 = mk(), k2 = pairWith(home2, hub.origin), fc = bind(home2, 'writer_1', 'ag_a');
      const none = [];
      cleanUpGone(home2, k2, (await agentRows(home2, k2, { win: false })).agents, { claudeJson: join(home2, 'claude.json'), rm: (p) => none.push(p) });
      assert.deepEqual(none, []); assert.ok(existsSync(fc));
    } finally { hub.server.close(); }
  });

  test('retired cleanup keeps a replacement directory, a newly bound agent, and local work', () => {
    const home = mk(), k = pairWith(home, 'https://127.0.0.1:1');
    const claudeJson = join(home, 'claude.json');
    const opts = { claudeJson, deleteFolders: true };
    const retired = (folder, label) => ({ folder, label, agent_id: `ag_${label}`, state: 'retired' });
    const made = (label) => {
      const f = bind(home, label, `ag_${label}`);
      record(home, { kind: 'agent_folder', target: f, folder: f, installed: { identity: folderIdentity(f) } }, { home, claudeJson, folders: [f] });
      return f;
    };
    const replacement = made('replacement');
    renameSync(replacement, join(home, 'original'));
    mkdirSync(replacement);
    writeFileSync(join(replacement, 'unrelated.txt'), 'preserve');
    const rebound = made('rebound');
    renameSync(rebound, join(home, 'rebound-original'));
    bind(home, 'rebound', 'ag_rebound');
    const active = bind(home, 'active', 'ag_new');
    const dirty = made('dirty');
    writeFileSync(join(dirty, 'unmerged.txt'), 'preserve');
    const retiredRows = [retired(replacement, 'replacement'), retired(rebound, 'rebound'), retired(active, 'active'), retired(dirty, 'dirty')];
    const r = cleanUpGone(home, k, retiredRows, opts);
    assert.deepEqual(r.kept, [
      { label: 'replacement', reason: 'folder_changed' },
      { label: 'rebound', reason: 'not_created_here' },
      { label: 'active', reason: 'in_use' },
      { label: 'dirty', reason: 'unmerged_work' },
    ]);
    assert.deepEqual(r.deleted, []);
    assert.ok(existsSync(join(replacement, 'unrelated.txt')));
    assert.ok(existsSync(rebound));
    assert.ok(existsSync(join(dirty, 'unmerged.txt')));
    cleanUpGone(home, k, [retired(active, 'active')], { claudeJson });
    assert.equal(foldersOfHub(home, HUB, caFingerprint(pki.caPem)).find((b) => b.path === active)?.agent_id, 'ag_new');
  });

  test('the notice reads "N retired agents still have folders here." on one line, the count opens the list, and it is the only notice', () => {
    const gone = Array.from({ length: 9 }, (_, i) => ({ hubKey: 'h', a: { label: `d${i}`, name: `Developer ${i}`, state: 'retired', folder: `/x/d${i}` } }));
    const html = noticeHtml(gone, { notice: { text: 'Waking is on by default.' } });
    assert.match(html.replace(/<[^>]+>/g, ''), /^9 retired agents still have folders here\./, 'what it reads');
    // One line: the summary is the sentence and its count is the toggle; Also delete folders and Clean up sit on the same line.
    const summary = /<details class="gone" data-box="gone"><summary>(.*?)<\/summary>/.exec(html);
    assert.ok(summary, 'the list opens from the notice line itself');
    assert.equal(summary[1], '<span class="count">9 retired agents</span> still have folders here.');
    assert.match(html, /<\/details><form method="post" action="\/clean-up" data-ask="Clean up these 9 agents\?[^"]*"><label class="tick"><input type="checkbox" name="delete" value="1"> Also delete folders<\/label><button>Clean up<\/button><\/form><\/div>$/, 'Clean up on the line, outside the list');
    assert.equal((html.match(/<li>/g) ?? []).length, 9, 'the list holds every agent, once');
    assert.doesNotMatch(html, /Removed from the hub/);
    assert.match(noticeHtml(gone.slice(0, 1), {}), /<span class="count">1 retired agent<\/span> still has a folder here\./);
    assert.doesNotMatch(html, /Waking is on by default/, 'one notice at most');
    assert.match(noticeHtml([], { notice: { text: 'Waking is on by default.' } }), /Waking is on by default/);
    assert.equal(noticeHtml([], {}), '');
  });
});

describe('settings', () => {
  test('each switch flipped on the page reads back through the functions the commands use, and turning one off asks first', async () => {
    const home = mk();
    pairWith(home, 'https://127.0.0.1:9');
    const { s, get, post } = await open(home);
    try {
      const reads = { 'auto-update': () => autoUpdateOn(home), hardware: () => hardwareOptIn(home), usage: () => usageOptIn(home), checks: () => !checksOff(home) };
      for (const [name, read] of Object.entries(reads)) {
        assert.equal(read(), true, `${name} starts on`);
        const page = await get();
        assert.match(page, new RegExp(`<form method="post" action="/setting" data-ask="[^"]+"><input type="hidden" name="name" value="${name}"><input type="hidden" name="on" value="0"><button class="switch" role="switch" aria-checked="true"`), `${name}: turning off asks first`);
        assert.equal((await post('/setting', { name, on: '0' })).status, 303);
        assert.equal(read(), false, `${name} is off`);
        assert.match(await get(), new RegExp(`name="name" value="${name}"><input type="hidden" name="on" value="1"><button class="switch" role="switch" aria-checked="false"`));
        await post('/setting', { name, on: '1' });
        assert.equal(read(), true, `${name} is on again`);
      }
      assert.equal(readSettings(home).auto_update, true, 'the same file as conclave settings');
      // The Claude program: a file that cannot start changes nothing; one that can is kept; empty lets the connector look again.
      await post('/claude-path', { file: join(home, 'nothing-here.exe') });
      assert.equal(readPathSetting(home, 'claude-path'), null);
      const prog = join(home, 'claude.js'); writeFileSync(prog, '// a program\n');
      await post('/claude-path', { file: prog });
      assert.equal(readPathSetting(home, 'claude-path'), prog);
      assert.match(await get(), /Coding apps[\s\S]*\(named by you\)/);
      await post('/claude-path', { file: '' });
      assert.equal(readPathSetting(home, 'claude-path'), null);
    } finally { s.close(); await s.closed; }
  });

  test('Disconnect this PC needs "disconnect" typed and then runs the removal conclave uninstall runs', async () => {
    const home = mk();
    pairWith(home, 'https://127.0.0.1:9');
    const calls = [];
    const { s, get, post } = await open(home, { removeAll: (h, o) => { calls.push([h, o]); return { done: true, kept: [] }; } });
    try {
      const page = await get();
      assert.match(page, /<div class="srow danger">[\s\S]*Disconnect this PC[\s\S]*data-type="disconnect"/);
      assert.ok(page.lastIndexOf('class="srow') === page.indexOf('class="srow danger"'), 'the last row');
      await post('/disconnect-pc', {});
      await post('/disconnect-pc', { confirm: 'yes' });
      assert.equal(calls.length, 0, 'no typed word: nothing removed');
      await post('/disconnect-pc', { confirm: ' Disconnect ' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], home);
      assert.match(await get(), /Conclave was removed from this PC/);
    } finally { s.close(); await s.closed; }
  });

  test('Wake with no registered agent folder says so, with no switch; with folders it counts them', async () => {
    const home = mk();
    pairWith(home, 'https://127.0.0.1:9');
    const { s, get } = await open(home);
    try {
      const wakeRow = (page) => /<div class="t">Wake agents for new work<\/div><div class="muted">([^<]*)<\/div><\/div><div class="ctl">([\s\S]*?)<\/div><details class="more" data-box="set:Wake">/.exec(page);
      let row = wakeRow(await get());
      assert.ok(row, 'the Wake row');
      assert.equal(row[1], 'No agents registered here');
      assert.equal(row[2], '', 'no switch to turn on or off');
      bind(home, 'developer_1', 'ag_1'); bind(home, 'developer_2', 'ag_2');
      row = wakeRow(await get());
      assert.match(row[1], /^\d of 2 agents on · agent messages on$/);
      assert.match(row[2], /<button class="switch" role="switch"/);
    } finally { s.close(); await s.closed; }
  });

  test('a setting row stays one row at phone width: the text column shrinks, the control keeps its size on the right', async () => {
    const home = mk();
    pairWith(home, 'https://127.0.0.1:9');
    const { s, get } = await open(home);
    try {
      const css = /<style>([\s\S]*?)<\/style>/.exec(await get())[1];
      assert.match(css, /\.srow\{display:flex;[^}]*\}/, 'a flex row');
      assert.match(css, /\.srow>\.grow\{flex:1 1 0;min-width:0\}/, 'the text column can shrink');
      assert.match(css, /\.srow \.ctl\{[^}]*justify-content:flex-end;flex:0 0 auto\}/, 'the control keeps its size, on the right');
      assert.match(css, /\.list li>\.grow\{flex:1 1 0\}\.list li>form\{flex:none\}/, 'so does each agent row under Choose agents');
      const phone = /@media\(max-width:480px\)\{([\s\S]*)\}$/.exec(css)[1];
      assert.doesNotMatch(phone, /\.srow/, 'nothing moves the control under the text on a phone');
    } finally { s.close(); await s.closed; }
  });

  test('the new forms keep the cookie and same-origin rules', async () => {
    const home = mk();
    pairWith(home, 'https://127.0.0.1:9');
    const { s, post, base } = await open(home);
    try {
      for (const path of ['/setting', '/claude-path', '/clean-up', '/disconnect-pc']) {
        assert.equal((await post(path, { name: 'usage', on: '0', confirm: 'disconnect' }, { origin: 'http://evil.example' })).status, 403, `${path}: another origin`);
        assert.equal((await fetch(base + path, { method: 'POST', headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=usage&on=0' })).status, 403, `${path}: no cookie`);
      }
      assert.equal(usageOptIn(home), true, 'nothing changed');
    } finally { s.close(); await s.closed; }
  });
});
