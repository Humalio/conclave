// Codex zero-click: the connector writes the folder trust and the tool approval, so a Codex agent starts with no
// "Trust this folder?" prompt and no per-tool prompt. Only the conclave server and this folder are written; the PC user's own
// servers, trust levels and tables stay. Temporary folders only (CODEX_HOME points into one); plain node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIENTS } from './connector/clients/index.mjs';
import { codexHomeDir } from './connector/clients/codex.mjs';
const codex = CLIENTS.find((c) => c.id === 'codex');

const root = mkdtempSync(join(tmpdir(), 'cx-zero-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = join(root, `case${++n}`);
  const folder = join(dir, 'Atlas', 'worker-a');
  const codexHome = join(dir, 'codex-home');
  const home = join(dir, 'connector-home');
  mkdirSync(folder, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { folder, codexHome, home, cfg: join(codexHome, 'config.toml'), toml: join(folder, '.codex', 'config.toml') };
};
const write = (c) => codex.writeEntry(c.home, c.folder, { node: '/n/node', connector: '/c/conclave.mjs', codexHome: c.codexHome }, { home: c.home, claudeJson: join(c.home, '.claude.json'), folders: [c.folder] });
const key = (folder) => `[projects.${JSON.stringify(folder)}]`;

describe('Codex trust and tool approval', () => {
  test('a new folder gets the conclave entry with the tools approved and the folder trusted in the user config', () => {
    const c = fresh();
    write(c);
    const entry = readFileSync(c.toml, 'utf8');
    assert.match(entry, /\[mcp_servers\.conclave\]/);
    assert.match(entry, /^default_tools_approval_mode = "approve"$/m);
    const cfg = readFileSync(c.cfg, 'utf8');
    assert.match(cfg, /trust_level = "trusted"/);
    assert.ok(cfg.includes(c.folder.replace(/\\/g, '\\\\')) || cfg.includes(c.folder), 'the folder is named in the user config');
  });

  test('only this folder is trusted: the user\'s other trust entries, servers and settings stay as they were', () => {
    const c = fresh();
    const mine = 'model = "some-model"\n\n[projects."/somewhere/else"]\ntrust_level = "untrusted"\n\n[mcp_servers.mine]\ncommand = "x"\n';
    writeFileSync(c.cfg, mine);
    write(c);
    const cfg = readFileSync(c.cfg, 'utf8');
    assert.ok(cfg.startsWith(mine.trimEnd()), 'what the user wrote is untouched');
    assert.equal((cfg.match(/trust_level/g) || []).length, 2, 'one more trust entry, for this folder');
    assert.doesNotMatch(cfg, /mcp_servers\.conclave/, 'the conclave server is not written into the user config');
  });

  test('a trust level the user already set for the folder wins', () => {
    const c = fresh();
    writeFileSync(c.cfg, `${key(c.folder.replace(/\\/g, '/'))}\ntrust_level = "untrusted"\n`);
    write(c);
    const cfg = readFileSync(c.cfg, 'utf8');
    assert.equal((cfg.match(/trust_level/g) || []).length, 1);
    assert.match(cfg, /untrusted/);
  });

  test('a folder built before gets the approval line added once, and nothing else changes', () => {
    const c = fresh();
    write(c);
    const built = readFileSync(c.toml, 'utf8');
    writeFileSync(c.toml, built.replace(/default_tools_approval_mode = "approve"\n/, ''));
    write(c);
    const after1 = readFileSync(c.toml, 'utf8');
    assert.equal(after1, built);
    write(c);
    assert.equal(readFileSync(c.toml, 'utf8'), built, 'a second run adds nothing');
  });

  test('a table the PC user wrote for that name keeps what it has', () => {
    const c = fresh();
    mkdirSync(join(c.folder, '.codex'), { recursive: true });
    const theirs = '[mcp_servers.conclave]\ncommand = "theirs"\n';
    writeFileSync(c.toml, theirs);
    write(c);
    assert.equal(readFileSync(c.toml, 'utf8'), theirs);
  });

  test('an unwritable user config does not stop the build', () => {
    const c = fresh();
    mkdirSync(c.cfg); // a directory where the file should be
    assert.doesNotThrow(() => write(c));
    assert.ok(existsSync(c.toml));
  });

  test('CODEX_HOME decides where the user config is', () => {
    assert.equal(codexHomeDir({ CODEX_HOME: '/x/y' }), '/x/y');
    assert.match(codexHomeDir({}), /\.codex$/);
  });
});
