// A blocked folder says which setting changed (docs/connector.md, "Folders allowed with a pickup": what changed is named). Each allowance
// keeps the guard's list with its hash; on allowance_changed the connector names what was added, removed or changed, in `conclave check`,
// the chat's line and the connector screen. Names and folder-relative files only, never a value. Temporary homes only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { requestFolder, approveFolder, allowanceChanges, pendingList, approvalsPath } from './connector/approvals.mjs';
import { resolveFolder } from './connector/registry.mjs';
import { registerFolder } from './connector/register.mjs';
import { guardItems, guardChanges, changesLine, safeName } from './connector/guard.mjs';
import { checkRows } from './connector/worker.mjs';
import { startBroker, askBroker } from './connector/broker.mjs';
import { runCheck } from './connector/check.mjs';
import { speakUp } from './connector/mcpserver.mjs';
import { needsHtml } from './connector/screen.mjs';
import { canonicalFolder, pathKey } from './connector/paths.mjs';

process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-'));
const tmp = [process.env.CODEX_HOME];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-alc-')); tmp.push(d); return d; };
const pki = testCa('Allowance CA');
const SECRET = 'sk-NOT-A-REAL-SECRET-0001';

/** A registered, allowed Claude Code folder with one MCP server of its own and a hook. */
function allowed() {
  const home = mk();
  const k = putHub(home, { hubId: 'hub-alc', origin: 'https://127.0.0.1:9', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforALLOWtests00001' });
  putAgentKey(home, k, 'dev-1', 'ah_ses_FAKEsessionKEYforALLOW000001');
  writeFileSync(join(home, 'conclave.mjs'), ''); // the entry names the connector by absolute path, and it must exist
  const f = join(home, 'agent'); mkdirSync(join(f, '.claude'), { recursive: true });
  const c = canonicalFolder(f);
  writeFileSync(join(c, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs-server', env: { TOKEN: SECRET } } } }));
  writeFileSync(join(c, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'lint' }] }] } }));
  registerFolder(home, c, { hubId: 'hub-alc', caSha256: caFingerprint(pki.caPem), agent: 'dev-1', claudeJson: join(home, 'claude.json') });
  const b = resolveFolder(home, c).binding;
  requestFolder(home, c, b); approveFolder(home, pathKey(c));
  return { home, c, b };
}
// The folder's own servers, beside the connector's entry (which registration wrote and the guard leaves out).
const mcp = (c, servers) => { const j = JSON.parse(readFileSync(join(c, '.mcp.json'), 'utf8')); writeFileSync(join(c, '.mcp.json'), JSON.stringify({ mcpServers: { conclave: j.mcpServers.conclave, ...servers } })); };

describe('what an allowance keeps', () => {
  test('the guard list is stored with the hash: names and short hashes, never a value', () => {
    const { home, c } = allowed();
    const row = JSON.parse(readFileSync(approvalsPath(home), 'utf8')).folders[pathKey(c)];
    assert.ok(row.guard_sha256);
    assert.deepEqual(Object.keys(row.guard_items).map((k) => k.split('\u0000')).sort(), [['hook', 'PreToolUse', '.claude/settings.json'], ['server', 'docs', '.mcp.json']]);
    for (const v of Object.values(row.guard_items)) assert.match(v, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(SECRET));
  });
  test('the connector\'s own entries are not in the list', () => {
    const { c } = allowed();
    mcp(c, {});
    assert.deepEqual(Object.keys(guardItems(c)).map((k) => k.split('\u0000')[0]), ['hook']);
  });
});

describe('what changed is named', () => {
  test('an MCP server added, one removed and one changed', () => {
    const { home, c, b } = allowed();
    assert.equal(allowanceChanges(home, c, b), null, 'an allowance that holds names nothing');
    mcp(c, { docs: { command: 'docs-server', env: { TOKEN: SECRET } }, x: { command: 'x-server' } });
    assert.deepEqual(allowanceChanges(home, c, b), [{ kind: 'server', name: 'x', file: '.mcp.json', change: 'added' }]);
    assert.equal(changesLine(allowanceChanges(home, c, b)), 'MCP server `x` was added since you allowed this folder.');
    mcp(c, {});
    assert.deepEqual(allowanceChanges(home, c, b).map((x) => [x.name, x.change]), [['docs', 'removed']]);
    mcp(c, { docs: { command: 'docs-server', env: { TOKEN: 'another' } } });
    assert.equal(changesLine(allowanceChanges(home, c, b)), 'MCP server `docs` was changed since you allowed this folder.');
  });
  test('a hook, a setting, a broad permission, a file and a preview, in plain words', () => {
    const { home, c, b } = allowed();
    writeFileSync(join(c, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'other' }] }] }, statusLine: { command: 's' } }));
    writeFileSync(join(c, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(git status:*)', 'Bash(*)'] } }));
    mkdirSync(join(c, '.claude', 'hooks')); writeFileSync(join(c, '.claude', 'hooks', 'run.sh'), 'echo');
    writeFileSync(join(c, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 3000 }] }));
    const line = changesLine(allowanceChanges(home, c, b));
    assert.equal(line, 'file .claude/hooks/run.sh was added; a hook on `PreToolUse` in .claude/settings.json was changed; the broad permission `Bash(*)` was added; preview `npm` in .claude/launch.json was added; setting `statusLine` in .claude/settings.json was added since you allowed this folder.');
    assert.doesNotMatch(line, /git status/, 'a narrow permission is not a change');
  });
  test('more than five are counted, and a name is shown without backticks or control characters', () => {
    const { home, c, b } = allowed();
    mcp(c, Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g\u0007`h'].map((n) => [n, { command: n }])));
    const line = changesLine(allowanceChanges(home, c, b));
    assert.match(line, /, and 3 more since you allowed this folder\.$/);
    assert.equal(changesLine(guardChanges({}, { 'server\u0000g\u0007`h\u0000.mcp.json': '1' })), 'MCP server `gh` was added since you allowed this folder.');
  });
  test('an allowance made before the list existed keeps the fixed sentence alone', () => {
    const { home, c, b } = allowed();
    const a = JSON.parse(readFileSync(approvalsPath(home), 'utf8')); delete a.folders[pathKey(c)].guard_items;
    writeFileSync(approvalsPath(home), JSON.stringify(a));
    mcp(c, { x: { command: 'x' } });
    assert.deepEqual(allowanceChanges(home, c, b), []);
    assert.equal(changesLine([]), null);
  });
});

describe('no value becomes a name', () => {
  test('a token in preview arguments, in a list of servers or in a non-text approval appears nowhere, not even in the stored list', () => {
    const { home, c, b } = allowed();
    writeFileSync(join(c, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ runtimeExecutable: 'C:/tools/node.exe', runtimeArgs: ['serve.js', '--token', SECRET], env: { KEY: SECRET } }, { runtimeExecutable: `/bin/${SECRET}` }, { runtimeExecutable: 'C:/Program Files/my tool --key=1.exe' }] }));
    writeFileSync(join(c, '.claude', 'settings.json'), JSON.stringify({ enabledMcpjsonServers: ['docs', { token: SECRET }] }));
    writeFileSync(join(c, '.mcp.json'), JSON.stringify({ mcpServers: [{ name: 'x', env: { TOKEN: SECRET } }] }));
    const changes = allowanceChanges(home, c, b), line = changesLine(changes);
    const names = changes.filter((x) => x.change === 'added').map((x) => `${x.kind} ${x.name}`).sort();
    assert.deepEqual(names.filter((n) => !n.startsWith('preview a hidden')), ['enabled an entry that is not a name (2)', 'enabled docs', 'preview a program', 'preview node.exe', 'setting mcpServers'], 'a program whose file name is not plain shows as a program; a list of servers is one setting');
    assert.equal(names.filter((n) => /^preview a hidden name [0-9a-f]{6}$/.test(n)).length, 1, 'a program named like a token is hidden');
    assert.ok(changesLine(changes, { limit: 200 }).length <= 200);
    requestFolder(home, c, b); approveFolder(home, pathKey(c));
    const stored = readFileSync(approvalsPath(home), 'utf8');
    for (const where of [line, stored, JSON.stringify(guardItems(c))]) assert.doesNotMatch(where, new RegExp(SECRET));
  });
  test('a name that looks like a key is hidden, and two of them stay apart', () => {
    const { home, c, b } = allowed();
    mcp(c, { docs: { command: 'docs-server', env: { TOKEN: SECRET } }, 'ghp_abcdefghijklmnopqrstuvwxyz0123456789': { command: 'x' }, 'ghp_zyxwvutsrqponmlkjihgfedcba9876543210': { command: 'y' } });
    const line = changesLine(allowanceChanges(home, c, b));
    assert.doesNotMatch(line, /ghp_/);
    assert.equal(line.match(/MCP server `a hidden name [0-9a-f]{6}` was added/g).length, 2);
    assert.equal(safeName('docs'), 'docs');
  });
  test('ordinary names show as they are: a key prefix inside a word, and long names made of parts or of letters only', () => {
    for (const n of ['.claude/agents/task-planner.md', 'task-runner-server', 'disk-usage-and-cleanup', 'risk-review', 'work_item_helpers', 'task_board',
      '.claude/skills/frontend-design/SKILL.md', '.claude/commands/review-pull-request.md', 'skipDangerousModePermissionPrompt'])
      assert.equal(safeName(n), n, n);
    for (const n of ['sk-abcdefgh', 'x/ghp_abcdefghij', 'AKIAABCDEFGHIJKL', 'eyJhbGciOiJIUzI1', 'a'.repeat(31) + '1', `/bin/${'f'.repeat(30)}12`])
      assert.match(safeName(n), /^a hidden name [0-9a-f]{6}$/, n);
  });
});

describe('where it is said', () => {
  test('conclave check, the chat line and the Needs you row name the added server', async () => {
    const { home, c, b } = allowed();
    mcp(c, { docs: { command: 'docs-server', env: { TOKEN: SECRET } }, x: { command: 'x-server' } });
    const r = await runCheck(home, c, { claudeJson: join(home, 'claude.json') });
    assert.equal(r.reason, 'allowance_changed', r.steps.map((x) => x.step).join(' | '));
    {
      assert.equal(r.blocked, 'blocked: MCP server `x` was added since you allowed this folder.');
      assert.deepEqual(r.changes.map((x) => x.name), ['x']);
    }
    const br = await startBroker({ home, deps: { renewMs: 3_600_000 } });
    let t;
    try { t = await askBroker(home, { op: 'turn', folder: c, pid: process.pid }, { address: br.address }); } finally { await br.close(); }
    assert.deepEqual([t.ok, t.reason, t.blocked], [false, 'allowance_changed', 'Blocked: MCP server `x` was added since you allowed this folder.']);
    // The chat says its one plain sentence; what changed goes with it, apart from the sentence, for the agent that is asked.
    const status = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conclave_status' } };
    const answer = speakUp(status, t.reason, t.blocked), said = JSON.stringify(answer);
    assert.match(answer.result.content[0].text, /click Allow again .* because this folder's settings changed\.$/);
    assert.equal(answer.result.structuredContent.changed, 'Blocked: MCP server `x` was added since you allowed this folder.');
    assert.doesNotMatch(JSON.stringify(speakUp(status, 'needs_click', t.blocked)), /Blocked:/);
    const [row] = pendingList(home).folders;
    assert.equal(row.changed, 'MCP server `x` was added since you allowed this folder.');
    const html = needsHtml(pendingList(home), new Map());
    assert.match(html, /Blocked: MCP server <code>x<\/code> was added since you allowed this folder\./);
    assert.doesNotMatch(html + said + JSON.stringify(r), new RegExp(SECRET));
    assert.equal(b.agent, 'dev-1');
  });
  test('the PC page row names the change in at most 200 characters', async () => {
    const { home, c } = allowed();
    mcp(c, Object.fromEntries(['x', 'a-rather-long-server-name-one', 'a-rather-long-server-name-two', 'a-rather-long-server-name-three'].map((n) => [n, { command: n }]).concat([['docs', { command: 'docs-server', env: { TOKEN: SECRET } }]])));
    const sect = { hub_id: 'hub-alc', ca_sha256: caFingerprint(pki.caPem) };
    const [row] = await checkRows(home, sect, join(home, 'claude.json'));
    assert.equal(row.ok, false);
    assert.ok(row.detail.length <= 200, row.detail);
    assert.match(row.detail, /^blocked: MCP server `a-rather-long-server-name-one` was added; .*, and \d more since you allowed this folder\.$/);
    mcp(c, { docs: { command: 'docs-server', env: { TOKEN: SECRET } }, x: { command: 'x' } });
    const [one] = await checkRows(home, sect, join(home, 'claude.json'));
    assert.equal(one.detail, 'blocked: MCP server `x` was added since you allowed this folder.');
  });
  test('a first chat in a folder never allowed names nothing', () => {
    const home = mk(), f = join(home, 'new'); mkdirSync(f); const c = canonicalFolder(f);
    requestFolder(home, c, { agent: 'dev-1', hub_id: 'hub-alc', identity: null });
    assert.equal(pendingList(home).folders[0].changed, null);
  });
});
