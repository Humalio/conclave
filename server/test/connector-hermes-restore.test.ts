/**
 * Restore and repair for a Hermes agent (design-hermes H1): the files restore writes, the config scan's view of `.hermes.md`,
 * the refusal to replace a tracked or foreign role file, and `repair` of the agent home. migrate has no Hermes piece.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
// @ts-expect-error plain ESM without types
import * as H from '../../deploy/client/connector/clients/hermes.mjs';
// @ts-expect-error plain ESM without types
import { writeAgentFiles, hermesRoleBlock, scanFolder, startLine } from '../../deploy/client/connector/restore.mjs';
// @ts-expect-error plain ESM without types
import { hasLegacyEntry } from '../../deploy/client/connector/migrate.mjs';
// @ts-expect-error plain ESM without types
import { entries } from '../../deploy/client/connector/manifest.mjs';
// @ts-expect-error plain ESM without types
import { canonicalFolder } from '../../deploy/client/connector/paths.mjs';

let root: string, conf: string, user: string, dir: string, saved: Record<string, string | undefined>;
const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
const files = () => ({ claudeJson: join(root, 'c.json'), node: process.execPath, connector: join(conf, 'conclave.mjs') });
const agent = { label: 'dev', provider: 'hermes', permissions: 'default' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hermes-restore-'));
  conf = join(root, 'conf'); user = join(root, 'uh'); dir = join(root, 'proj', 'dev');
  for (const d of [conf, user, dir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: openrouter\n  default: m1\n  api_key: SECRET\n');
  writeFileSync(join(user, 'auth.json'), '{"t":"SECRET"}');
  dir = canonicalFolder(dir);
  git('init', '-q');
  saved = { CONCLAVE_HOME: process.env.CONCLAVE_HOME, HERMES_HOME: process.env.HERMES_HOME };
  process.env.CONCLAVE_HOME = conf; process.env.HERMES_HOME = user;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(root, { recursive: true, force: true });
});

describe('restore writes a Hermes agent\'s files', () => {
  it('writes the agent home entry and the .hermes.md role file, and records both', () => {
    writeAgentFiles(conf, dir, agent, 'Hub playbook.', files());
    expect(readFileSync(join(dir, '.hermes.md'), 'utf8')).toContain('Hub playbook.');
    expect(H.entryIntact(dir)).toBe(true);
    expect(existsSync(join(dir, '.codex'))).toBe(false);
    const kinds = entries(conf).map((e: { kind: string }) => e.kind).sort();
    expect(kinds).toEqual(['hermes_home', 'hermes_role']);
    expect(readFileSync(H.configPath(dir), 'utf8')).not.toContain('SECRET');
  });
  it('never replaces a tracked .hermes.md or one Conclave did not write', () => {
    writeFileSync(join(dir, '.hermes.md'), 'mine');
    expect(hermesRoleBlock(dir)).toMatch(/did not write/);
    expect(() => writeAgentFiles(conf, dir, agent, 'x', files())).toThrow(/did not write/);
    git('add', '.hermes.md'); git('commit', '-q', '-m', 'x');
    expect(hermesRoleBlock(dir)).toMatch(/tracks a \.hermes\.md/);
    expect(readFileSync(join(dir, '.hermes.md'), 'utf8')).toBe('mine');
  });
  it('shows a Hermes role file to the config scan', () => {
    writeFileSync(join(dir, '.hermes.md'), 'instructions');
    expect(scanFolder(dir)).toEqual([{ kind: 'role_file', path: '.hermes.md', detail: 'untracked role file: loaded as instructions' }]);
  });
  it('opens with its own HERMES_HOME', () => {
    expect(startLine(dir, 'go', { provider: 'hermes', win: false })).toContain(`HERMES_HOME=`);
    expect(startLine(dir, 'go', { provider: 'hermes', win: true })).toContain('$env:HERMES_HOME=');
  });
});

describe('repair of the agent home', () => {
  const want = () => ({ node: process.execPath, connector: join(conf, 'conclave.mjs'), folder: dir });
  const cx = () => ({ claudeJson: join(root, 'c.json'), folders: [dir] });
  beforeEach(() => writeAgentFiles(conf, dir, agent, 'x', files()));

  it('does nothing when all is as it should be', () => {
    expect(H.hermes.repairEntry(conf, dir, want(), cx())).toEqual({ actions: [], asked: [] });
  });
  it('rewrites an entry whose connector moved, keeping the user\'s settings', () => {
    writeFileSync(H.configPath(dir), readFileSync(H.configPath(dir), 'utf8') + 'approvals:\n  mode: manual\n');
    const r = H.hermes.repairEntry(conf, dir, { ...want(), connector: '/moved/conclave.mjs' }, cx());
    expect(r.actions).toEqual(['entry_rewritten']);
    const t = readFileSync(H.configPath(dir), 'utf8');
    expect(t).toContain('/moved/conclave.mjs');
    expect(t).toContain('approvals:\n  mode: manual');
  });
  it('copies the model section again when the user changed theirs', () => {
    writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: other\n  default: m2\n');
    expect(H.hermes.repairEntry(conf, dir, want(), cx()).actions).toEqual(['model_copied']);
    expect(readFileSync(H.configPath(dir), 'utf8')).toContain('provider: other');
  });
  it('makes a missing credential link again, and asks about a copy', () => {
    const link = join(H.agentHome(dir), 'auth.json');
    unlinkSync(link);
    expect(H.hermes.repairEntry(conf, dir, want(), cx()).actions).toEqual(['credentials_relinked']);
    expect(H.linkProblem(join(user, 'auth.json'), link)).toBeNull();
    unlinkSync(link); writeFileSync(link, '{"t":"SECRET"}');
    expect(H.hermes.repairEntry(conf, dir, want(), cx())).toEqual({ actions: [], asked: ['hermes_credentials_drift'] });
  });
  it('rebuilds a deleted agent home', () => {
    rmSync(H.agentHome(dir), { recursive: true });
    expect(H.hermes.repairEntry(conf, dir, want(), cx()).actions).toEqual(['entry_added']);
    expect(H.entryIntact(dir)).toBe(true);
  });
});

describe('the model chosen for a Hermes agent', () => {
  const model = () => /^model:\n((?:[ ].*\n?)*)/m.exec(readFileSync(H.configPath(dir), 'utf8'))?.[1] ?? '';
  const want = () => ({ node: process.execPath, connector: join(conf, 'conclave.mjs'), folder: dir });
  const cx = () => ({ claudeJson: join(root, 'c.json'), folders: [dir] });

  it('sets default: to the chosen model and keeps the provider and endpoint of the PC\'s own config', () => {
    writeFileSync(join(user, 'config.yaml'), 'model:\n  default: vm003/big\n  provider: litellm\n  base_url: https://gw.example/v1\n');
    writeAgentFiles(conf, dir, { ...agent, model: 'vm003/qwen3.8-27b' }, 'x', files());
    expect(model()).toContain('default: vm003/qwen3.8-27b');
    expect(model()).toContain('provider: litellm');
    expect(model()).toContain('base_url: https://gw.example/v1');
    expect(model()).not.toContain('vm003/big');
  });
  it('with no model chosen it copies the PC\'s own model section, as before', () => {
    writeAgentFiles(conf, dir, agent, 'x', files());
    expect(model()).toContain('default: m1');
    expect(existsSync(join(H.agentHome(dir), 'conclave-model'))).toBe(false);
  });
  it('replaces a model on a home that exists, and repair keeps the choice when the user changes theirs', () => {
    writeAgentFiles(conf, dir, agent, 'x', files());
    writeAgentFiles(conf, dir, { ...agent, model: 'cluster/mistral-small3.2:24b' }, 'x', files());
    expect(model()).toContain('default: cluster/mistral-small3.2:24b');
    writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: other\n  default: m2\n');
    expect(H.hermes.repairEntry(conf, dir, want(), cx()).actions).toEqual(['model_copied']);
    expect(model()).toContain('provider: other');
    expect(model()).toContain('default: cluster/mistral-small3.2:24b');
    expect(H.hermes.repairEntry(conf, dir, want(), cx()).actions).toEqual([]);
  });
  it('refuses a model name that is not a plain gateway model name', () => {
    expect(() => writeAgentFiles(conf, dir, { ...agent, model: 'x\nmcp_servers: {}' }, 'x', files())).toThrow(/not one a Hermes endpoint lists/);
    expect(H.MODEL_NAME.test('vm003/qwen3.8-27b')).toBe(true);
    expect(H.MODEL_NAME.test('a b')).toBe(false);
  });
});

describe('migrate', () => {
  it('has no old piece in a Hermes folder', () => {
    writeAgentFiles(conf, dir, agent, 'x', files());
    expect(hasLegacyEntry(dir)).toBe(false);
  });
});
