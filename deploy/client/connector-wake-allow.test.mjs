/**
 * A woken Claude Code run uses the hub tools with no prompt and no wider permissions. `claude -p` cannot ask, so a tool no
 * rule allows is refused: the folder's settings approve the connector's server (enabledMcpjsonServers) but allow none of its
 * tools, which is why every mcp__conclave__ call of a wake was refused. The wake now gives the run one allowance on its
 * command line, `--allowedTools mcp__conclave` (this server only), and writes nothing into the folder.
 *
 * The program here stands in for `claude -p`: it applies the same rule (a tool is allowed only by an --allowedTools entry
 * that names it or its whole server) and reports the denials the way the real one does. The real program is not in the test
 * run; the manual check against it is in docs/connector.md, "The wake".
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { clientFor } from './connector/clients/index.mjs';
import { approveInSettings, rulePath } from './connector/clients/claude.mjs';
const claude = clientFor(null);

const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-allow-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const FAKE = join(mk(), 'fake-claude.mjs');
writeFileSync(FAKE, `
const argv = process.argv.slice(2);
const at = argv.indexOf('--allowedTools');
const allowed = at >= 0 ? argv.slice(at + 1).filter((a) => !a.startsWith('--')) : [];
const permits = (tool) => allowed.some((r) => r === tool || (!r.includes('__', 5) && r.startsWith('mcp__') && tool.startsWith(r + '__')));
const wants = ['mcp__conclave__task_list', 'mcp__conclave__message_send', 'Bash', 'mcp__other__anything'];
const denials = wants.filter((t) => !permits(t)).map((t) => ({ tool_name: t }));
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, prompt: argv[argv.indexOf('-p') + 1], permission_denials: denials }) + '\\n');
`);

const run = (args) => JSON.parse(spawnSync(process.execPath, [FAKE, ...args], { encoding: 'utf8' }).stdout);

describe('a woken run may use the hub tools, and nothing else', () => {
  test('the command line allows this connector\'s server and keeps the prompt where -p reads it', () => {
    const a = claude.wakeArgs({ prompt: 'You have work. Check your tasks.', session: 'sid-1', resume: false });
    assert.deepEqual(a.slice(0, 2), ['-p', 'You have work. Check your tasks.']);
    assert.deepEqual(a.slice(-2), ['--allowedTools', 'mcp__conclave']);
    assert.ok(a.includes('--session-id') && !a.includes('--resume'));
    assert.deepEqual(claude.wakeArgs({ prompt: 'p', session: 's', resume: true }).slice(-2), ['--allowedTools', 'mcp__conclave']);
  });
  test('no wider permission: the shell refused, no file tool, no other server, no skipped checks', () => {
    const args = claude.wakeArgs({ prompt: 'p', session: 's', resume: false }), a = args.join(' ');
    assert.equal((a.match(/--allowedTools/g) ?? []).length, 1);
    assert.deepEqual(args.slice(args.indexOf('--disallowedTools'), args.indexOf('--disallowedTools') + 2), ['--disallowedTools', 'Bash']);
    for (const bad of ['Edit', 'Write', 'mcp__*', '--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions', '--add-dir']) assert.ok(!a.includes(bad), bad);
  });
  test('a Windows folder is written in the POSIX form Claude Code matches', () => {
    assert.equal(rulePath(['C:', 'Work', 'agent', ''].join(String.fromCharCode(92))), '//c/Work/agent');
    assert.equal(rulePath('/home/u/agent'), '//home/u/agent');
  });
  test('native edits: accept edits only inside the given folders, the shell still refused', () => {
    const args = claude.wakeArgs({ prompt: 'p', session: 's', resume: false, dirs: ['/a/agent', '/b/project'] });
    assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), ['--permission-mode', 'acceptEdits']);
    assert.deepEqual(args.slice(args.indexOf('--add-dir') + 1, args.indexOf('--add-dir') + 3), ['/a/agent', '/b/project']);
    const deny = args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--allowedTools'));
    assert.equal(deny[0], 'Bash');
    // The settings a run in either folder obeys (hooks, servers, permissions) are not the run's to edit.
    for (const d of ['//a/agent', '//b/project']) for (const t of ['Edit', 'Write']) for (const p of ['**/.claude/**', '**/.mcp.json', '**/.codex/**']) assert.ok(deny.includes(`${t}(${d}/${p})`), `${t} ${d} ${p}`);
    assert.deepEqual(args.slice(-2), ['--allowedTools', 'mcp__conclave']);
    assert.ok(!args.join(' ').match(/bypassPermissions|dangerously/));
  });
  test('Files and commands: the shell is allowed, the folder settings still refused', () => {
    const args = claude.wakeArgs({ prompt: 'p', session: 's', resume: false, dirs: ['/a/agent'], commands: true });
    const deny = args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--allowedTools'));
    assert.ok(!deny.includes('Bash'));
    assert.ok(deny.includes('Edit(//a/agent/**/.claude/**)'));
    assert.deepEqual(args.slice(-3), ['--allowedTools', 'mcp__conclave', 'Bash']);
  });
  test('the hub tools run without a denial, every other tool is still refused', () => {
    const r = run(claude.wakeArgs({ prompt: 'work', session: 's', resume: false }));
    assert.equal(r.prompt, 'work');
    assert.deepEqual(r.permission_denials.map((d) => d.tool_name), ['Bash', 'mcp__other__anything']);
  });
  test('without the allowance (how it was) the hub tools are refused too', () => {
    const r = run(['-p', 'work', '--output-format', 'stream-json']);
    assert.ok(r.permission_denials.some((d) => d.tool_name === 'mcp__conclave__task_list'));
  });
  test('nothing is written into the folder for it: the settings approve the server and hold no permissions', () => {
    const folder = mk();
    approveInSettings(folder);
    const j = JSON.parse(readFileSync(join(folder, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(j, { enabledMcpjsonServers: ['conclave'] });
    assert.equal(existsSync(join(folder, '.claude', 'settings.local.json')), false);
  });
});
