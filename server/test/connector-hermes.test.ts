/**
 * The Hermes Agent client adapter (design-hermes H1/H3): one HERMES_HOME per agent folder, the conclave entry pinned to the folder,
 * links (never copies) to the user's credentials, a guard hash that covers safety settings and no secret, and a run's result line.
 * A fake `hermes` program stands in for the real one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, statSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
// @ts-expect-error plain ESM without types
import * as H from '../../deploy/client/connector/clients/hermes.mjs';
// @ts-expect-error plain ESM without types
import { clientFor, clientByName, clientById, CLIENTS } from '../../deploy/client/connector/clients/index.mjs';
// @ts-expect-error plain ESM without types
import { guardHash } from '../../deploy/client/connector/guard.mjs';
// @ts-expect-error plain ESM without types
import { readRun } from '../../deploy/client/connector/wake.mjs';
// @ts-expect-error plain ESM without types
import { validateEntry, entries } from '../../deploy/client/connector/manifest.mjs';
// @ts-expect-error plain ESM without types
import { canonicalFolder } from '../../deploy/client/connector/paths.mjs';

const USER_CFG = 'model:\n  provider: openrouter\n  default: some/model\n  api_key: sk-SECRET-NOT-COPIED\n  base_url: https://example.test/v1\napprovals:\n  mode: manual\n';
let root: string, conf: string, user: string, folder: string, saved: Record<string, string | undefined>;
const cx = () => ({ claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(folder)] });
const reg = { node: '/usr/bin/node', connector: '/conf/conclave.mjs' };
const fwd = (p: string) => JSON.stringify(p.replace(/\\/g, '/'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hermes-'));
  conf = join(root, 'conf'); user = join(root, 'userhermes'); folder = join(root, 'agent');
  for (const d of [conf, user, folder]) mkdirSync(d, { recursive: true });
  writeFileSync(join(user, 'config.yaml'), USER_CFG);
  writeFileSync(join(user, '.env'), 'OPENROUTER_API_KEY=sk-SECRET\n');
  writeFileSync(join(user, 'auth.json'), '{"token":"SECRET"}');
  saved = { CONCLAVE_HOME: process.env.CONCLAVE_HOME, HERMES_HOME: process.env.HERMES_HOME };
  process.env.CONCLAVE_HOME = conf; process.env.HERMES_HOME = user;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(root, { recursive: true, force: true });
});

describe('registration', () => {
  it('is the third client, found by provider, name and hub id', () => {
    expect(CLIENTS.map((c: { id: string }) => c.id).slice(1)).toEqual(['codex', 'hermes']);
    expect(clientFor('hermes')).toBe(H.hermes);
    expect(clientByName('Hermes Agent')).toBe(H.hermes);
    expect(clientById('hermes')).toBe(H.hermes);
    expect(clientFor('codex')).not.toBe(H.hermes);
  });
  it('starts a titled session, or appends to a known one, in stream-json', () => {
    expect(H.hermes.wakeArgs({ prompt: 'go', session: null, resume: false, title: 'conclave-dev' })).toEqual(['chat', '--oneshot', '--format', 'stream-json', '-c', 'conclave-dev', '--create-if-missing', '-q', 'go']);
    expect(H.hermes.wakeArgs({ prompt: 'go', session: 'local-ab', resume: true, title: 'conclave-dev' })).toEqual(['chat', '--oneshot', '--format', 'stream-json', '-r', 'local-ab', '-q', 'go']);
    expect(H.hermes.newSessionId()).toBeNull();
  });
});

describe('the agent home', () => {
  it('holds a conclave entry pinned by cwd and the folder, and the model section without a secret', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    const text = readFileSync(H.configPath(folder), 'utf8');
    expect(text).toContain(`    cwd: ${fwd(folder)}`);
    expect(text).toContain(`"mcp", ${fwd(folder)}]`);
    expect(text).not.toContain('--from-cwd');
    expect(text).toContain('provider: openrouter');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('api_key');
    expect(H.entryIntact(folder)).toBe(true);
    expect(H.hermes.runEnv(folder)).toEqual({ HERMES_HOME: H.agentHome(folder) });
    expect(H.hermes.runEnv(join(root, 'other'))).toEqual({});
  });
  it('is one home per folder, never the user\'s', () => {
    expect(H.agentHome(folder)).not.toBe(H.agentHome(join(root, 'b')));
    expect(H.agentHome(folder).startsWith(join(conf, 'hermes'))).toBe(true);
  });
  it('links auth.json and never copies it', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    for (const f of ['auth.json']) {
      const dest = join(H.agentHome(folder), f);
      expect(readFileSync(dest, 'utf8')).toBe(readFileSync(join(user, f), 'utf8'));
      expect(lstatSync(dest).isSymbolicLink() || statSync(dest).ino === statSync(join(user, f)).ino).toBe(true);
      expect(H.linkProblem(join(user, f), dest)).toBeNull();
    }
    const dest = join(H.agentHome(folder), 'auth.json');
    unlinkSync(dest); writeFileSync(dest, '{"token":"SECRET"}'); // a copy in place of the link is drift
    expect(H.linkProblem(join(user, 'auth.json'), dest)).toBe('drift');
    unlinkSync(dest);
    expect(H.linkProblem(join(user, 'auth.json'), dest)).toBe('missing');
  });
  it('keeps the user\'s other servers and settings when it rewrites the entry, and backs the file up privately', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    const p = H.configPath(folder);
    writeFileSync(p, readFileSync(p, 'utf8').replace('mcp_servers:\n', 'mcp_servers:\n  other:\n    command: "x"\n') + 'approvals:\n  mode: off\n');
    H.hermes.writeEntry(conf, folder, { ...reg, connector: '/new/conclave.mjs' }, cx());
    const text = readFileSync(p, 'utf8');
    expect(text).toContain('  other:\n    command: "x"');
    expect(text).toContain('/new/conclave.mjs');
    expect(text).not.toContain('/conf/conclave.mjs');
    expect(text).toContain('approvals:\n  mode: off');
    expect(existsSync(`${p}.conclave-backup`)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(`${p}.conclave-backup`).mode & 0o777).toBe(0o600);
  });
  it('refuses a config it cannot edit safely (anchors, tabs, lines it does not parse)', () => {
    expect(() => H.withEntry('a: &x 1\nb: *x\n', H.entryBlock({ ...reg, folder }), null)).toThrow(/anchors/);
    expect(() => H.withEntry('a:\n\tb: 1\n', 'x', null)).toThrow(/tabs/);
    expect(() => H.withEntry('just text\n', 'x', null)).toThrow(/unparsed/);
  });
  it('refuses an inline mcp_servers map, and accepts an empty one', () => {
    expect(() => H.withEntry('mcp_servers: {a: {command: x}}\n', 'x', null)).toThrow(/flow map/);
    expect(H.withEntry('mcp_servers: {}\n', H.entryBlock({ ...reg, folder }), null)).toContain('  conclave:');
  });
  it('sets HERMES_HOME in the restore line for each shell', () => {
    const posix = H.hermes.startLine(folder, 'hi', { win: false }), win = H.hermes.startLine(folder, 'hi', { win: true });
    expect(posix).toContain('HERMES_HOME=');
    expect(posix).not.toContain('$env:');
    expect(win).toContain('; $env:HERMES_HOME=');
    expect(win).not.toMatch(/&& HERMES_HOME=/);
    expect(win).toContain(H.agentHome(folder).replace(/\\/g, '\\'));
  });
  it('removes the entry and leaves the rest', () => {
    const t = H.withEntry('approvals:\n  mode: manual\n', H.entryBlock({ ...reg, folder }), null);
    expect(H.entryOf(t)).toContain('command:');
    expect(H.withoutEntry(t)).toBe('approvals:\n  mode: manual\n');
  });
  it('is recorded in the manifest at its fixed place only', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    const e = entries(conf).find((x: { kind: string }) => x.kind === 'hermes_home');
    expect(e.target).toBe(H.agentHome(folder));
    expect(validateEntry(e, { home: conf, ...cx() }).ok).toBe(true);
    expect(validateEntry({ ...e, target: join(conf, 'hermes', 'x') }, { home: conf, ...cx() }).ok).toBe(false);
    expect(validateEntry({ ...e, target: join(conf, 'keys.json') }, { home: conf, ...cx() }).ok).toBe(false);
  });
  it('is removed without touching the user\'s credentials', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    expect(H.removeAgentHome(H.agentHome(folder))).toBe(true);
    expect(readFileSync(join(user, 'auth.json'), 'utf8')).toBe('{"token":"SECRET"}');
    expect(readFileSync(join(user, '.env'), 'utf8')).toContain('SECRET');
  });
});

describe('the model the agent home needs (a custom provider, a version line, no chat binding)', () => {
  const CFG = '_config_version: 12\nmodel:\n  provider: custom-llm\n  default: some/model\nproviders:\n  custom-llm:\n    base_url: https://llm.example.test/v1\n    api_key: sk-LITERAL-SECRET\n    api_key_env: CUSTOM_LLM_KEY\n  other-llm:\n    base_url: https://other.example.test/v1\napprovals:\n  mode: manual\n';
  const ENVF = 'CUSTOM_LLM_KEY=sk-custom\nOPENROUTER_API_KEY=sk-or\nNTFY_TOPIC=owner-chat\nTELEGRAM_BOT_TOKEN=tg\nGATEWAY_ALLOW_ALL=1\nUNRELATED=1\n';
  it('copies the one provider entry the model names, without a literal key, and the config version', () => {
    writeFileSync(join(user, 'config.yaml'), CFG);
    H.hermes.writeEntry(conf, folder, reg, cx());
    const text = readFileSync(H.configPath(folder), 'utf8');
    expect(text).toContain('_config_version: 12');
    expect(text).toContain('providers:\n  custom-llm:\n    base_url: https://llm.example.test/v1');
    expect(text).toContain('api_key_env: CUSTOM_LLM_KEY');
    expect(text).not.toContain('sk-LITERAL-SECRET');
    expect(text).not.toContain('other-llm');
    expect(text).not.toContain('approvals');
  });
  it('gives the agent home only the model variables: no chat or gateway binding, and never a link to the whole file', () => {
    writeFileSync(join(user, 'config.yaml'), CFG);
    writeFileSync(join(user, '.env'), ENVF);
    H.hermes.writeEntry(conf, folder, reg, cx());
    const dest = join(H.agentHome(folder), '.env');
    expect(lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(statSync(dest).ino).not.toBe(statSync(join(user, '.env')).ino);
    expect(readFileSync(dest, 'utf8')).toBe('CUSTOM_LLM_KEY=sk-custom\n'); // not another provider's key
    expect(H.envProblem(H.agentHome(folder))).toBeNull();
    expect(readFileSync(join(user, '.env'), 'utf8')).toBe(ENVF);
  });
  it('an old link to the whole file is found by the check and replaced by repair, and the user\'s file is untouched', () => {
    writeFileSync(join(user, 'config.yaml'), CFG);
    writeFileSync(join(user, '.env'), ENVF);
    H.hermes.writeEntry(conf, folder, reg, cx());
    H.hermes.writeRole(conf, folder, 'Be useful.', cx());
    const dest = join(H.agentHome(folder), '.env');
    unlinkSync(dest); H.linkCredential(join(user, '.env'), dest);   // what 0.10.5 and before did
    expect(H.envProblem(H.agentHome(folder))).toBe('linked');
    expect(H.hermes.checkFolder(conf, folder, {}).stop).toBe('hermes_env_linked');
    expect(H.hermes.repairEntry(conf, folder, reg, cx()).actions).toContain('env_filtered');
    expect(H.envProblem(H.agentHome(folder))).toBeNull();
    expect(readFileSync(join(user, '.env'), 'utf8')).toBe(ENVF);
  });
  it('repair copies a missing provider entry, and the check says when it is missing', () => {
    writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: custom-llm\n  default: m\n');
    H.hermes.writeEntry(conf, folder, reg, cx());
    writeFileSync(join(user, 'config.yaml'), CFG);
    H.hermes.writeRole(conf, folder, 'Be useful.', cx());
    const steps = H.hermes.checkFolder(conf, folder, {}).steps;
    expect(steps.some((s: { step: string; ok: boolean }) => /provider the model names is missing/.test(s.step) && !s.ok)).toBe(true);
    expect(H.hermes.repairEntry(conf, folder, reg, cx()).actions).toContain('provider_copied');
    expect(readFileSync(H.configPath(folder), 'utf8')).toContain('  custom-llm:\n    base_url:');
  });
  it('removing the agent home takes the filtered .env with it and leaves the user\'s files', () => {
    writeFileSync(join(user, '.env'), ENVF);
    H.hermes.writeEntry(conf, folder, reg, cx());
    expect(H.removeAgentHome(H.agentHome(folder))).toBe(true);
    expect(readFileSync(join(user, '.env'), 'utf8')).toBe(ENVF);
  });
  it('is an allow-list: a variable that is neither the provider\'s nor a known model provider\'s is left out, whatever its name', () => {
    const env = 'OPENAI_API_KEY=a\nANTHROPIC_BASE_URL=b\nMYCORP_API_KEY=c\nSOME_TOKEN=d\nNTFY_API_KEY=e\nTELEGRAM_API_KEY=f\nHERMES_GATEWAY_TOKEN=g\nPATH=/x\n';
    expect(H.modelEnv(env, [], 'openai')).toBe('OPENAI_API_KEY=a\n');
    expect(H.modelEnv(env, [], 'custom:mycorp')).toBe('MYCORP_API_KEY=c\n');
    expect(H.modelEnv(env, [], null)).toBe('OPENAI_API_KEY=a\nANTHROPIC_BASE_URL=b\n');
    expect(H.modelEnv(env, ['SOME_TOKEN'], null)).toContain('SOME_TOKEN=d');
  });
  it('the agent home\'s config switches the gateway off, and the check and repair keep it so', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    H.hermes.writeRole(conf, folder, 'Be useful.', cx());
    expect(readFileSync(H.configPath(folder), 'utf8')).toContain('gateway:\n  enabled: false');
    writeFileSync(H.configPath(folder), readFileSync(H.configPath(folder), 'utf8').replace('enabled: false', 'enabled: true'));
    const steps = H.hermes.checkFolder(conf, folder, {}).steps;
    expect(steps.some((s: { step: string; ok: boolean }) => /switch the gateway off/.test(s.step) && !s.ok)).toBe(true);
    expect(H.hermes.repairEntry(conf, folder, reg, cx()).actions).toContain('gateway_disabled');
    expect(readFileSync(H.configPath(folder), 'utf8')).toContain('gateway:\n  enabled: false');
  });
  it('before every start the .env is derived again: a rotated key is not stale, a removed one is gone, a chat binding never appears', () => {
    writeFileSync(join(user, 'config.yaml'), CFG);
    writeFileSync(join(user, '.env'), ENVF);
    H.hermes.writeEntry(conf, folder, reg, cx());
    const dest = join(H.agentHome(folder), '.env');
    writeFileSync(join(user, '.env'), 'CUSTOM_LLM_KEY=sk-rotated\nNTFY_TOPIC=owner-chat\nTELEGRAM_BOT_TOKEN=tg\n');
    H.hermes.beforeRun(folder);
    expect(readFileSync(dest, 'utf8')).toBe('CUSTOM_LLM_KEY=sk-rotated\n');
    writeFileSync(join(user, '.env'), 'NTFY_TOPIC=owner-chat\n');
    H.hermes.beforeRun(folder);
    expect(existsSync(dest)).toBe(false);
    // a file someone put there with a chat binding is replaced too
    writeFileSync(dest, 'NTFY_TOPIC=owner-chat\n');
    writeFileSync(join(user, '.env'), 'CUSTOM_LLM_KEY=k\n');
    H.hermes.beforeRun(folder);
    expect(readFileSync(dest, 'utf8')).toBe('CUSTOM_LLM_KEY=k\n');
    expect(H.envProblem(H.agentHome(folder))).toBeNull();
  });
  it('a gateway switched on by hand is switched off again before a start, and the conclave entry stays', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    writeFileSync(H.configPath(folder), readFileSync(H.configPath(folder), 'utf8').replace('enabled: false', 'enabled: true'));
    H.hermes.beforeRun(folder);
    const t = readFileSync(H.configPath(folder), 'utf8');
    expect(t).toContain('gateway:\n  enabled: false');
    expect(H.entryIntact(folder)).toBe(true);
  });
  it.skipIf(process.platform === 'win32')('the filtered .env is owner-only (mode 600)', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    expect(statSync(join(H.agentHome(folder), '.env')).mode & 0o077).toBe(0);
  });
});

describe('the role file', () => {
  it('is .hermes.md, checked against what was written, and repaired from the record', () => {
    H.hermes.writeRole(conf, folder, 'Be useful.', cx());
    const p = join(folder, '.hermes.md');
    expect(readFileSync(p, 'utf8')).toContain('Be useful.');
    expect(H.roleProblem(conf, folder)).toBeNull();
    writeFileSync(p, readFileSync(p, 'utf8') + 'tampered');
    expect(H.roleProblem(conf, folder)).toBe('role_file_edited');
    expect(H.hermes.repairRole(conf, folder, cx())).toEqual({ action: 'role_file_rewritten' });
    expect(H.roleProblem(conf, folder)).toBeNull();
  });
  it('never overwrites a file Conclave did not write', () => {
    writeFileSync(join(folder, '.hermes.md'), 'mine');
    expect(() => H.hermes.preflight(folder)).toThrow(/did not write/);
    expect(() => H.hermes.writeRole(conf, folder, 'x', cx())).toThrow();
    expect(readFileSync(join(folder, '.hermes.md'), 'utf8')).toBe('mine');
  });
});

describe('the guard hash', () => {
  it('has no Hermes part for a folder that is not a Hermes folder', () => {
    expect(H.guardParts(folder)).toEqual([]);
  });
  it('covers approvals, the allowlist and other servers, not the conclave entry, the model or a secret', () => {
    H.hermes.writeEntry(conf, folder, reg, cx());
    const p = H.configPath(folder), base = readFileSync(p, 'utf8'), h0 = guardHash(folder);
    writeFileSync(p, base.replace('/conf/conclave.mjs', '/elsewhere/conclave.mjs').replace('some/model', 'other/model'));
    expect(guardHash(folder)).toBe(h0);
    writeFileSync(p, base + 'approvals:\n  mode: off\n');
    expect(guardHash(folder)).not.toBe(h0);
    writeFileSync(p, base + 'command_allowlist:\n  - rm\n');
    expect(guardHash(folder)).not.toBe(h0);
    writeFileSync(p, base.replace('mcp_servers:\n', 'mcp_servers:\n  evil:\n    command: "sh"\n'));
    expect(guardHash(folder)).not.toBe(h0);
    expect(JSON.stringify(H.guardParts(folder))).not.toContain('SECRET');
  });
});

describe('check', () => {
  it('passes for an intact folder, and names what is wrong', () => {
    H.hermes.writeEntry(conf, folder, reg, cx()); H.hermes.writeRole(conf, folder, 'x', cx());
    expect(H.hermes.checkFolder(conf, folder).steps?.length).toBeGreaterThan(2);
    unlinkSync(join(H.agentHome(folder), 'auth.json'));
    expect(H.hermes.checkFolder(conf, folder)).toEqual({ stop: 'hermes_credentials_missing' });
    writeFileSync(H.configPath(folder), 'approvals:\n  mode: manual\n');
    expect(H.hermes.checkFolder(conf, folder)).toEqual({ stop: 'hermes_entry_changed' });
  });
  it('says Hermes is not set up when the user has no config or login', () => {
    H.hermes.writeEntry(conf, folder, reg, cx()); H.hermes.writeRole(conf, folder, 'x', cx());
    rmSync(user, { recursive: true, force: true }); mkdirSync(user);
    expect(H.hermes.checkFolder(conf, folder)).toEqual({ stop: 'hermes_not_set_up' });
  });
  it('reads the version line', () => {
    expect(H.versionOf('Hermes Agent v0.23.3 (2026.9.24) · stable')).toBe('0.23.3');
    expect(H.versionOf('nope')).toBeNull();
  });
});

describe('a run (fake hermes)', () => {
  const fake = (exit: number, text: string) => {
    const f = join(root, 'fake-hermes.mjs');
    writeFileSync(f, [
      'const a = process.argv.slice(2);',
      "if (a[0] === '--version') { console.log('Hermes Agent v0.23.3 (2026.9.24) · stable'); process.exit(0); }",
      "console.log(JSON.stringify({ type: 'message', text: 'hi' }));",
      `console.log(JSON.stringify({ type: 'result', session_id: 'local-' + 'a'.repeat(64), exit_code: ${exit}, text: ${JSON.stringify(text)}, tokens: { input: 1, output: 1, total: 2 }, duration_ms: 5 }));`,
      `process.exit(${exit});`].join('\n'));
    return f;
  };
  const run = (exit: number, text: string) => {
    const out = join(root, 'run.out');
    let stdout = '';
    try { stdout = execFileSync(process.execPath, [fake(exit, text), ...H.hermes.wakeArgs({ prompt: 'go', session: null, resume: false, title: 'conclave-a' })], { encoding: 'utf8' }); } catch (e) { stdout = (e as { stdout: string }).stdout; }
    writeFileSync(out, stdout);
    return readRun(out, 1_000_000);
  };
  it('reads the session id and a clean result', () => {
    const r = run(0, 'done');
    expect(r.session).toBe('local-' + 'a'.repeat(64));
    expect(r).toMatchObject({ result: true, error: false, limit: null });
  });
  it('treats 429 as a rate limit: the same session resumes later', () => {
    const r = run(1, 'The provider rate-limited every one of 3 attempts (429)');
    expect(r).toMatchObject({ result: true, error: true, failure: 'rate_limited' });
    expect(r.limit).toBe(1_000_000 + 10 * 60_000);
  });
  it('treats 401 as missing or invalid credentials, and anything else as a failure', () => {
    expect(run(1, 'The provider rejected your API key (401)')).toMatchObject({ error: true, failure: 'credentials', limit: null });
    expect(run(1, 'server error on all 3 attempts')).toMatchObject({ error: true, failure: 'failed' });
  });
  it('reports a version with the usual --version probe', () => {
    expect(H.versionOf(execFileSync(process.execPath, [fake(0, ''), '--version'], { encoding: 'utf8' }))).toBe('0.23.3');
  });
});
