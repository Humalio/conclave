/**
 * The Hermes Agent client adapter (Nous Research, v0.23; design-hermes H1). Hermes runs one background gateway per HERMES_HOME that
 * owns ONE shared MCP child, so a global entry cannot tell two agents apart. Each Hermes agent folder therefore gets its own
 * HERMES_HOME under `<connector home>/hermes/<folder hash>/`: its config.yaml holds the `conclave` entry pinned by `cwd:` and the
 * folder argument, the model section and the one provider entry it names copied from the user's own config (secret lines dropped), a link
 * to the user's `auth.json`, and a FILTERED COPY of the user's `.env` (the model's variables only, never a chat or gateway one; a link
 * cannot filter). The connector reads the user's `.env` for that and copies model credentials into the agent home (mode 600); it never
 * logs one, never copies `auth.json`, and never starts a gateway. The role file is `.hermes.md` in the folder.
 *
 * This file only has data and pure helpers at load time: clients/index.mjs, entries.mjs and claude.mjs import each other.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, linkSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { entries, record } from '../manifest.mjs';
import { confDir, pathKey } from '../paths.mjs';
import { shellQuote } from '../request.mjs';
import { SERVER_NAME, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC, MODEL_NAME } from './shared.mjs';
export { MODEL_NAME };

export const ROLE_FILE = '.hermes.md';
export const ROLE_MARKER = '<!-- conclave:role-file v1. Written by the Conclave connector on this PC; local only, never committed. -->';
/** What git must never see from a Hermes folder. */
export const HERMES_EXCLUDE = [ROLE_FILE, '.claude/', '.mcp.json']; // the last two are the files registration writes in every folder
/** The credential file an agent home links to (never copies). The user's `.env` is not linked: see modelEnv. */
export const LINKED = ['auth.json'];
/** What `removeAgentHome` takes out before it deletes the folder: the links and the filtered `.env`. */
const AGENT_FILES = ['.env', ...LINKED];
/** The top-level config.yaml sections the guard hash covers (safety-relevant, never a secret). */
export const SAFETY_KEYS = ['approvals', 'command_allowlist', 'hooks', 'plugins', 'skills', 'terminal'];
const SECRET_KEY = /(key|token|secret|password|credential)/i;
/** A key whose value only NAMES an environment variable (`api_key_env: LITELLM_KEY`) is not a secret and is kept. */
const ENV_NAME_KEY = /(^|_)env$/i;
const isSecretKey = (k) => SECRET_KEY.test(k) && !ENV_NAME_KEY.test(k);
/**
 * The variables of the user's `.env` that are chat or gateway bindings (ntfy, Telegram, Discord, ...). An agent home never gets one:
 * a wake that saw them started a second gateway on the owner's own chat topic.
 */
export const CHAT_ENV = /^(NTFY|TELEGRAM|DISCORD|SLACK|MATRIX|SIGNAL|WHATSAPP|MATTERMOST|TWILIO|SMTP|IMAP|EMAIL|GATEWAY|HERMES_GATEWAY|WEBHOOK|HOMEASSISTANT|BLUEBUBBLES|DINGTALK|FEISHU|WECOM|SMS)/i;
/** The model credentials and endpoints by their names (the provider's own, e.g. OPENROUTER_API_KEY, LITELLM_BASE_URL). */
const MODEL_ENV = /(_API_KEY|_API_BASE|_BASE_URL|_API_URL|_ENDPOINT|_API_VERSION)$/i;
/** The model providers whose variables an agent home may carry, besides the one the model section names. An ALLOW-LIST: a variable of any other name never reaches the agent home. */
export const MODEL_PROVIDERS = ['OPENROUTER', 'OPENAI', 'ANTHROPIC', 'GOOGLE', 'GEMINI', 'XAI', 'DEEPSEEK', 'MISTRAL', 'GROQ', 'TOGETHER', 'FIREWORKS', 'NOUS', 'LITELLM', 'AZURE_OPENAI', 'AZURE', 'OLLAMA', 'COHERE', 'PERPLEXITY', 'ZAI', 'MOONSHOT', 'KIMI', 'MINIMAX', 'CEREBRAS', 'NVIDIA', 'HF', 'HUGGINGFACE', 'AI_GATEWAY', 'COPILOT', 'DASHSCOPE', 'ALIBABA'];
/** The agent home's gateway is switched off in its config, so it cannot start one even if a variable were to leak in. */
export const GATEWAY_OFF = ['gateway:', '  enabled: false', '  platforms: {}'].join('\n');
const providerPrefix = (name) => String(name ?? '').replace(/^custom:/, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const q = (s) => JSON.stringify(String(s).replace(/\\/g, '/')); // a YAML double-quoted string; forward slashes work everywhere

// ───────────── where things are ─────────────

/** The agent home of a folder: one per folder, keyed by a hash of its path. */
export const agentHome = (folder, env = process.env) => join(confDir(env), 'hermes', sha(pathKey(folder)).slice(0, 16));
/** The user's own Hermes home (the one `hermes model` set up). */
export const userHome = (env = process.env) => (env.HERMES_HOME ? resolve(env.HERMES_HOME) : join(homedir(), '.hermes'));
export const configPath = (folder, env) => join(agentHome(folder, env), 'config.yaml');
/** A folder is a Hermes folder when its agent home exists. */
export const isHermesFolder = (folder, env) => existsSync(configPath(folder, env));

// ───────────── a small YAML subset: top-level sections of a block-style file ─────────────

/** Why this text cannot be edited safely, or null: tabs, anchors/aliases, or a top-level line that is not `key:`. */
export function yamlProblem(text) {
  for (const l of String(text).split(/\r?\n/)) {
    if (!l.trim() || /^\s*#/.test(l) || l === '---') continue;
    if (/^\t| \t/.test(l.match(/^\s*/)[0])) return 'tabs';
    if (/(^|[\s:\[,-])[&*][A-Za-z0-9_-]+(?=[\s,\]]|$)/.test(l.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""'))) return 'anchors';
    if (/^\S/.test(l) && !/^[A-Za-z_][\w.-]*:(\s|$)/.test(l)) return 'unparsed';
    if (/^mcp_servers:\s*(?!\{\s*\}\s*(#.*)?$)[^#\s]/.test(l)) return 'flow map'; // children cannot be added under an inline map
  }
  return null;
}

/** [{key, lines}] in file order; `key` is null for the lines before the first section. */
export function sections(text) {
  const out = [{ key: null, lines: [] }];
  for (const l of String(text).replace(/\r\n/g, '\n').split('\n')) {
    const m = /^([A-Za-z_][\w.-]*):(\s|$)/.exec(l);
    if (m) out.push({ key: m[1], lines: [l] }); else out[out.length - 1].lines.push(l);
  }
  if (out[out.length - 1].lines.at(-1) === '') out[out.length - 1].lines.pop();
  return out;
}
const join_ = (secs) => secs.flatMap((s) => s.lines).join('\n').replace(/\n*$/, '\n');
const bodyOf = (secs, key) => secs.find((s) => s.key === key)?.lines.join('\n') ?? null;

/** The model section of the user's config, with every line that names a key, token, secret or password dropped. */
export function modelSection(userConfigText) {
  if (yamlProblem(userConfigText)) return null;
  const s = sections(userConfigText).find((x) => x.key === 'model');
  if (!s) return null;
  const lines = s.lines.filter((l, i) => i === 0 || !isSecretKey(/^\s*(?:-\s*)?([^:#]+):/.exec(l)?.[1] ?? ''));
  return lines.join('\n');
}

/** The file in the agent home that remembers the model chosen for the agent (a repair copies the user's model section again, then re-applies it). */
const MODEL_FILE = 'conclave-model';
export function chosenModel(dir) { try { const m = readFileSync(join(dir, MODEL_FILE), 'utf8').trim(); return MODEL_NAME.test(m) ? m : null; } catch { return null; } }
/**
 * `modelText` (a model section) with its `default:` set to `name`, every other line (provider, base_url, api_mode) as it was: the chosen model is
 * served by the endpoint the user's own Hermes config already names. With no model section, or no name, it is returned as it is.
 */
export function withModelName(modelText, name) {
  if (!modelText || !name || !MODEL_NAME.test(name)) return modelText;
  const lines = String(modelText).split('\n'), at = lines.findIndex((l, i) => i > 0 && /^\s+(default|model):/.test(l));
  if (at >= 0) { const ind = /^(\s+)/.exec(lines[at])[1]; lines[at] = `${ind}${/^\s+(default|model)/.exec(lines[at])[1]}: ${name}`; } else lines.splice(1, 0, `  default: ${name}`);
  return lines.join('\n');
}

/** The provider the model section names (`provider: litellm`), or null. */
export const modelProvider = (modelText) => { const m = /^\s+provider:\s*["']?([^\s"'#]+)/m.exec(String(modelText ?? '')); return m ? m[1] : null; };

/**
 * The `providers:` section reduced to the ONE entry the model uses (`providers:\n  litellm:\n    ...`), with every line that holds a
 * key, token, secret or password dropped (a key that only names an environment variable stays). Null when the model names no
 * provider, the user's config has no `providers` map, or it has no entry of that name (a built-in provider needs none).
 */
export function providerSection(userConfigText, name) {
  if (!name || yamlProblem(userConfigText)) return null;
  const s = sections(userConfigText).find((x) => x.key === 'providers');
  if (!s) return null;
  const want = String(name).replace(/^custom:/, '');
  const out = []; let on = false;
  for (const l of s.lines.slice(1)) {
    const child = /^  ([^\s:#][^:#]*):(\s|$)/.exec(l);
    if (child) on = child[1].replace(/^["']|["']$/g, '') === want;
    if (on && !isSecretKey(/^\s*(?:-\s*)?([^:#]+):/.exec(l)?.[1] ?? '')) out.push(l);
  }
  return out.length ? ['providers:', ...out].join('\n') : null;
}

/** The names of the environment variables a provider entry points at (`api_key_env: X`, `key_env: X`). */
export const providerEnvNames = (providerText) => [...String(providerText ?? '').matchAll(/^\s+[A-Za-z_]*env:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/gim)].map((m) => m[1]);

/** The user's config version line (`_config_version: 12`): without it Hermes reads the agent home as a config that predates its migrations and warns. */
export function versionSection(userConfigText) {
  if (yamlProblem(userConfigText)) return null;
  const s = sections(userConfigText).find((x) => x.key === '_config_version');
  return s ? s.lines.slice(0, 1).join('\n') : null;
}

/**
 * The agent home's `.env`: an allow-list of the provider's variables, never a chat or gateway binding. A variable is kept when the
 * provider entry names it, or its name is a model credential or endpoint (`*_API_KEY`, `*_BASE_URL`, ...) that starts with the
 * name of the provider the model section names (a known model provider's names when it names none). Anything else (also a variable nobody has heard of) is left out.
 * This is a filtered copy, not a link: a link would hand over the whole file.
 */
export const envAllowed = (name, providerNames = [], provider = null) => {
  if (providerNames.includes(name)) return true;
  const own = providerPrefix(provider);
  // The model names its provider: only that provider's variables (another provider's key stays in the user's file). No provider named: the known ones.
  return MODEL_ENV.test(name) && !CHAT_ENV.test(name) && (own ? [own] : MODEL_PROVIDERS).some((p) => name.toUpperCase().startsWith(p + '_'));
};
export function modelEnv(envText, providerNames = [], provider = null) {
  const keep = [];
  for (const l of String(envText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
    if (!m) continue;
    if (envAllowed(m[1], providerNames, provider)) keep.push(l);
  }
  return keep.length ? keep.join('\n') + '\n' : '';
}

/** The `mcp_servers.conclave` block. */
export function entryBlock({ node, connector, folder }) {
  return [`  ${SERVER_NAME}:`, `    command: ${q(node)}`, `    args: [${[connector, 'mcp', folder].map(q).join(', ')}]`, `    cwd: ${q(folder)}`, `    connect_timeout: ${STARTUP_TIMEOUT_SEC}`, `    timeout: ${TOOL_TIMEOUT_SEC}`].join('\n');
}

/** `text` (an agent home's config.yaml, or '') with the conclave entry set and the model section added when there is none. */
export function withEntry(text, block, model, { refreshModel = false, extra = {} } = {}) {
  const bad = yamlProblem(text);
  if (bad) throw new Error(`the Hermes config.yaml here cannot be edited safely (${bad}); it is left as it is`);
  const secs = sections(text);
  const have = secs.find((s) => s.key === 'model');
  if (model && !have) secs.push({ key: 'model', lines: model.split('\n') });
  else if (model && have && refreshModel) have.lines = model.split('\n');
  // The provider entry the model names, and the config version: added when missing, replaced on a repair.
  for (const [key, body] of Object.entries(extra)) {
    if (!body) continue;
    const cur = secs.find((s) => s.key === key);
    if (!cur) secs.push({ key, lines: body.split('\n') }); else if (refreshModel) cur.lines = body.split('\n');
  }
  let mcp = secs.find((s) => s.key === 'mcp_servers');
  if (!mcp) { mcp = { key: 'mcp_servers', lines: ['mcp_servers:'] }; secs.push(mcp); }
  // Replace the `  conclave:` child (up to the next child or the end), keeping the user's other servers.
  const kept = []; let skip = false;
  for (const l of mcp.lines.slice(1)) {
    if (/^  \S/.test(l)) skip = new RegExp(`^  ${SERVER_NAME}:(\\s|$)`).test(l);
    if (!skip) kept.push(l);
  }
  mcp.lines = [mcp.lines[0].replace(/\s*\{\s*\}\s*$/, ''), ...kept.filter((l, i, a) => l.trim() || i < a.length - 1), ...block.split('\n')];
  return join_(secs);
}

/** `text` with the top-level section `key` set to `body` (added when missing, replaced otherwise). */
export function withSection(text, key, body) {
  const secs = sections(text), cur = secs.find((s) => s.key === key);
  const lines = body.split('\n');
  if (cur) cur.lines = lines; else secs.push({ key, lines });
  return join_(secs);
}

/** `text` without the conclave entry (an emptied mcp_servers goes too). */
export function withoutEntry(text) {
  const secs = sections(text);
  const mcp = secs.find((s) => s.key === 'mcp_servers');
  if (!mcp) return join_(secs);
  const kept = []; let skip = false;
  for (const l of mcp.lines.slice(1)) {
    if (/^  \S/.test(l)) skip = new RegExp(`^  ${SERVER_NAME}:(\\s|$)`).test(l);
    if (!skip) kept.push(l);
  }
  mcp.lines = kept.some((l) => l.trim()) ? [mcp.lines[0], ...kept] : [];
  return join_(secs.filter((s) => s.lines.length));
}

/** The conclave child block of a config text, or null. */
export function entryOf(text) {
  const mcp = bodyOf(sections(text), 'mcp_servers');
  if (!mcp) return null;
  const out = []; let on = false;
  for (const l of mcp.split('\n').slice(1)) {
    if (/^  \S/.test(l)) on = new RegExp(`^  ${SERVER_NAME}:(\\s|$)`).test(l);
    if (on) out.push(l);
  }
  return out.length ? out.join('\n') : null;
}

// ───────────── writing the agent home ─────────────

/** Re-read, compare, then temp file plus rename, keeping the file's mode. The old file is backed up (mode 600, never logged). */
export function writeConfig(path, make) {
  const read = () => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const before = read();
  const next = make(before ?? '');
  if (before === next) return false;
  if (read() !== before) throw new Error('the Hermes config.yaml changed while it was being edited; try again');
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch { /* new file */ }
  if (before !== null) writeFileSync(`${path}.conclave-backup`, before, { mode: 0o600 });
  const tmp = `${path}.${process.pid}.tmp`;
  try { writeFileSync(tmp, next, { mode }); renameSync(tmp, path); }
  catch (e) { try { rmSync(tmp, { force: true }); } catch { /* the first error is the one to report */ } throw e; }
  return true;
}

/** Links one credential file of the user's Hermes home into the agent home: a symbolic link, else a hard link. Returns the kind or null. */
export function linkCredential(src, dest) {
  if (!existsSync(src)) return null;
  try { lstatSync(dest); return 'present'; } catch { /* absent */ }
  try { symlinkSync(src, dest); return 'symlink'; } catch { /* Windows without the right: a hard link needs no right */ }
  try { linkSync(src, dest); return 'hardlink'; } catch { return null; }
}

/** What is wrong with a linked credential file: null, `missing`, or `drift` (the link no longer leads to the user's file). */
export function linkProblem(src, dest) {
  if (!existsSync(src)) return null; // nothing to link: `hermes model` was not run yet (reported apart)
  let st;
  try { st = lstatSync(dest); } catch { return 'missing'; }
  if (st.isSymbolicLink()) { try { return resolve(join(dest, '..'), readlinkSync(dest)) === resolve(src) ? null : 'drift'; } catch { return 'drift'; } }
  try { const a = statSync(src), b = statSync(dest); return a.ino === b.ino && a.dev === b.dev ? null : 'drift'; } catch { return 'drift'; }
}

/** The role file's whole text: the marker, what the file is, then the hub's text unchanged. */
export function roleText(instructions) {
  const body = String(instructions ?? '').replace(/\r\n/g, '\n').trim();
  return [ROLE_MARKER, '# Your role in Conclave', '',
    'The Conclave connector wrote this file from the hub\'s text. It belongs to this PC and git ignores it here. Do not edit it: `conclave check` reports a change, and `conclave repair` puts the hub\'s text back.', '',
    ...(body ? [body, ''] : [])].join('\n');
}

const firstLine = (t) => t.replace(/^﻿/, '').split(/\r?\n/, 1)[0];
/** `absent`, `ours` (the marker) or `unmarked`. */
export function roleState(folder) {
  const p = join(folder, ROLE_FILE);
  let st; try { st = lstatSync(p); } catch { return 'absent'; }
  if (!st.isFile()) return 'unmarked';
  return firstLine(readFileSync(p, 'utf8')) === ROLE_MARKER ? 'ours' : 'unmarked';
}
const recordedRole = (home, folder) => entries(home).find((e) => e.kind === 'hermes_role' && String(e.target).toLowerCase() === join(folder, ROLE_FILE).toLowerCase()) ?? null;

export function roleProblem(home, folder) {
  const st = roleState(folder);
  if (st === 'absent') return 'role_file_missing';
  if (st !== 'ours') return 'role_file_unmarked';
  const want = recordedRole(home, folder)?.installed?.sha256;
  if (!want) return 'role_file_edited';
  return sha(readFileSync(join(folder, ROLE_FILE), 'utf8')) === want ? null : 'role_file_edited';
}

function writeRole(home, folder, instructions, cx) {
  const st = roleState(folder);
  if (st === 'unmarked') throw new Error(`${ROLE_FILE} here was not written by Conclave; it is left as it is`);
  const text = roleText(instructions), p = join(folder, ROLE_FILE);
  writeFileSync(p, text);
  excludeInRepo(folder, HERMES_EXCLUDE);
  record(home, { kind: 'hermes_role', target: p, folder, pointer: null, before: null, installed: { sha256: sha(text), text } }, { ...cx, home });
  return p;
}

function excludeInRepo(folder, lines) {
  const gitDir = join(folder, '.git');
  let st; try { st = lstatSync(gitDir); } catch { return false; }
  if (!st.isDirectory()) return false;
  const ex = join(gitDir, 'info', 'exclude');
  mkdirSync(join(gitDir, 'info'), { recursive: true });
  const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
  const have = new Set(cur.split(/\r?\n/)), add = lines.filter((l) => !have.has(l));
  if (add.length) writeFileSync(ex, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + add.join('\n') + '\n');
  return true;
}

/** The provider entry the model uses and the config version, from the user's config. */
function modelExtras(userText, model) {
  return { providers: providerSection(userText, modelProvider(model)), _config_version: versionSection(userText), gateway: GATEWAY_OFF };
}

/** Prepare a fresh home that carries the existing model setup and only the job’s MCP tools. */
export function prepareHermesFileJob(dir, command, args, folder, { env = process.env, modelName } = {}) {
  const user = userHome(env);
  let userText = '';
  try { userText = readFileSync(join(user, 'config.yaml'), 'utf8'); } catch { /* The client reports missing auth or model. */ }
  const section = modelSection(userText);
  if (modelName !== undefined && (!section || !MODEL_NAME.test(modelName))) return false;
  const model = withModelName(section, modelName), extra = modelExtras(userText, model);
  mkdirSync(dir, { mode: 0o700 });
  const block = [`  conclave_outputs:`, `    command: ${q(command)}`, `    args: ${JSON.stringify(args)}`,
    `    cwd: ${q(folder)}`, '    trust: trusted', '    resources: false', '    prompts: false'].join('\n');
  const config = withEntry('', block, model, { extra });
  writeConfig(join(dir, 'config.yaml'), () => config);
  writeModelEnv(user, dir, extra.providers, modelProvider(model));
  for (const file of LINKED) linkCredential(join(user, file), join(dir, file));
  return true;
}

/** Owner-only access: mode 600, and on Windows an ACL without inheritance that grants the current user alone. Failing to tighten never stops a run (the file holds only what the user's own file holds). */
function ownerOnly(p) {
  try { chmodSync(p, 0o600); } catch { /* not supported here */ }
  if (process.platform !== 'win32') return;
  const who = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (!who) return;
  try { spawnSync('icacls', [p, '/inheritance:r', '/grant:r', `${who}:(F)`], { windowsHide: true, timeout: 10_000, stdio: 'ignore' }); } catch { /* best effort */ }
}

/** Writes the agent home's filtered `.env` (owner-only). An old link to the user's whole file is removed first (never written through). Returns true when it changed. */
export function writeModelEnv(user, dir, providerText, provider = null) {
  const dest = join(dir, '.env');
  let userEnv = ''; try { userEnv = readFileSync(join(user, '.env'), 'utf8'); } catch { /* none */ }
  const want = modelEnv(userEnv, providerEnvNames(providerText), provider);
  let isLink = false; try { const st = lstatSync(dest); isLink = st.isSymbolicLink() || st.nlink > 1; } catch { /* absent */ }
  let have = null; if (!isLink) { try { have = readFileSync(dest, 'utf8'); } catch { /* absent */ } }
  if (isLink) rmSync(dest, { force: true });
  if (have === want) { ownerOnly(dest); return false; }
  if (!want) { if (have !== null) rmSync(dest, { force: true }); return isLink || have !== null; }
  writeFileSync(dest, want, { mode: 0o600 });
  ownerOnly(dest);
  return true;
}

/** What is wrong with the agent home's `.env`: null, `linked` (a link to the user's whole file) or `chat_bindings` (a variable that is not one of the provider's, so a chat or gateway variable at worst). */
export function envProblem(dir) {
  const p = join(dir, '.env');
  let st; try { st = lstatSync(p); } catch { return null; }
  if (st.isSymbolicLink() || st.nlink > 1) return 'linked';
  let names = [], prov = null;
  try { const secs = sections(readFileSync(join(dir, 'config.yaml'), 'utf8')); names = providerEnvNames(bodyOf(secs, 'providers')); prov = modelProvider(bodyOf(secs, 'model')); } catch { /* no config: only the model names count */ }
  for (const l of readFileSync(p, 'utf8').split(/\r?\n/)) { const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l); if (m && !envAllowed(m[1], names, prov)) return 'chat_bindings'; }
  return null;
}

/**
 * A gateway of an earlier build left `gateway_state.json` in the agent home with the platforms it had then (a chat platform's name).
 * With no live process behind it the file is a stale claim, so it is removed; Hermes writes a true one when it runs. True if removed.
 */
export function clearStaleGatewayState(dir) {
  const p = join(dir, 'gateway_state.json');
  let st; try { st = JSON.parse(readFileSync(p, 'utf8')); } catch { return false; }
  const pid = Number(st?.pid);
  if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); return false; } catch (e) { if (e.code === 'EPERM') return false; } }
  try { rmSync(p, { force: true }); return true; } catch { return false; }
}

/** The start time and command line of a process, or null when it is not running. Windows: PowerShell (CIM); elsewhere: ps. */
function processInfo(pid) {
  try {
    if (process.platform === 'win32') {
      const cmd = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'; if ($p) { [string]([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() + '|' + $p.CommandLine }`;
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 15000, windowsHide: true });
      const m = /^(\d+)\|(.*)$/m.exec(String(r.stdout ?? '').trim());
      return m ? { startMs: Number(m[1]), command: m[2] } : null;
    }
    const r = spawnSync('ps', ['-o', 'lstart=', '-o', 'args=', '-p', String(Number(pid))], { encoding: 'utf8', timeout: 10000 });
    const line = String(r.stdout ?? '').replace(/\n+$/, '');
    if (r.status !== 0 || !line.trim()) return null;
    return { startMs: Date.parse(line.slice(0, 24)), command: line.slice(24).trim() };
  } catch { return null; }
}

/** The HERMES_HOME a process was started with, where the system lets it be read (Linux /proc): '' when it has none, null when unreadable. */
function processHome(pid) {
  try {
    const m = /(?:^|\0)HERMES_HOME=([^\0]*)/.exec(readFileSync(`/proc/${Number(pid)}/environ`, 'utf8'));
    return m ? m[1] : '';
  } catch { return null; }
}

/**
 * Whether a Hermes process belongs to this agent home: true, false (it runs in another home), or null when that cannot be told (no way
 * to read its environment, and its command line does not name the home). The pid comes from a file in the home, which an agent can write.
 */
function ofHome(dir, pid, command, homeOf) {
  const h = homeOf(pid);
  const norm = (x) => { const s = String(x).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
  if (h !== null) return norm(h) === norm(dir);
  return norm(command).includes(norm(dir)) ? true : null;
}

/**
 * Hermes starts a background gateway in an agent home on its first chat and later chats and wakes reuse it. A gateway that started
 * BEFORE the agent home's last config or credential change still holds the old provider list ("Unknown provider"), so a wake never reuses
 * it: the gateway of this home is ended and Hermes starts a fresh one. Only a process that is a Hermes one (its command line says so),
 * not known to run in another home, is touched, and only when it is older than `config.yaml` or `.env`; with `deps.any` (before a wake)
 * also a younger one that is known to be this home's. Anything else (a reused process id) is left. True if one was ended.
 * `deps` (info, kill, homeOf) are for tests.
 */
export function stopStaleGateway(dir, deps = {}) {
  const info = deps.info ?? processInfo, kill = deps.kill ?? ((pid) => process.kill(pid));
  const homeOf = deps.homeOf ?? (deps.info ? () => null : processHome);
  let newest = 0;
  for (const f of ['config.yaml', '.env']) { try { newest = Math.max(newest, statSync(join(dir, f)).mtimeMs); } catch { /* absent */ } }
  if (!newest && !deps.any) return false;
  const pids = new Set();
  for (const f of ['gateway.pid', 'gateway_state.json']) {
    try {
      const t = readFileSync(join(dir, f), 'utf8').trim();
      let pid = Number(t); if (!Number.isInteger(pid)) pid = Number(JSON.parse(t)?.pid);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    } catch { /* no such file, or not a pid */ }
  }
  let ended = false;
  for (const pid of pids) {
    const p = info(pid);
    if (!p || !/hermes/i.test(p.command ?? '')) continue;
    const own = ofHome(dir, pid, p.command, homeOf);
    if (own === false) continue;
    if (!(p.startMs < newest - 1000) && !(deps.any && own === true)) continue;
    try { kill(pid); ended = true; } catch { /* already gone */ }
  }
  if (ended) for (const f of ['gateway.pid', 'gateway_state.json']) { try { rmSync(join(dir, f), { force: true }); } catch { /* left */ } }
  return ended;
}

/**
 * A run ends: the gateway Hermes auto-started for it is ended too. A Hermes run leaves that gateway (and the `conclave mcp` relay under it)
 * alive for about 10 minutes of idleness, and the relay's marker made every delivery in that time answer `chat_in_use`, so the next task
 * notice was refused. The gateway of this agent home is the connector's own (a person's chats run in their own home), so it is ended whatever
 * its age; only a process whose command line says Hermes, not known to run in another home, is touched. True if one was ended. `deps`
 * (info, kill, homeOf) are for tests.
 */
export function stopGateway(dir, deps = {}) {
  const info = deps.info ?? processInfo, kill = deps.kill ?? ((pid) => { if (process.platform === 'win32') { try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }); } catch { /* gone */ } } else process.kill(pid); });
  const homeOf = deps.homeOf ?? (deps.info ? () => null : processHome);
  const pids = new Set();
  for (const f of ['gateway.pid', 'gateway_state.json']) {
    try {
      const t = readFileSync(join(dir, f), 'utf8').trim();
      let pid = Number(t); if (!Number.isInteger(pid)) pid = Number(JSON.parse(t)?.pid);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    } catch { /* no such file, or not a pid */ }
  }
  let ended = false;
  for (const pid of pids) {
    const p = info(pid);
    if (!p || !/hermes/i.test(p.command ?? '') || ofHome(dir, pid, p.command, homeOf) === false) continue;
    try { kill(pid); ended = true; } catch { /* already gone */ }
  }
  if (ended) for (const f of ['gateway.pid', 'gateway_state.json']) { try { rmSync(join(dir, f), { force: true }); } catch { /* left */ } }
  return ended;
}

/** Creates or refreshes the folder's agent home: the config entry, the model section (first time only) and the credential links. */
function writeEntry(home, folder, { node, connector, model: chosen = undefined }, cx, env = process.env) {
  const dir = agentHome(folder, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const user = userHome(env);
  let userText = ''; try { userText = readFileSync(join(user, 'config.yaml'), 'utf8'); } catch { /* not set up: check says so */ }
  // A model chosen for the agent is remembered and applied now (also on a home that exists). `undefined` (not asked) keeps what is there; `null` (PC default) lets a remembered choice go.
  const had = chosenModel(dir);
  if (chosen && MODEL_NAME.test(chosen)) writeFileSync(join(dir, MODEL_FILE), chosen + '\n', { mode: 0o600 });
  else if (chosen === undefined) { /* not asked: keep what is there */ } else if (had) rmSync(join(dir, MODEL_FILE), { force: true });
  const want = chosen && MODEL_NAME.test(chosen) ? chosen : null, cleared = chosen === null && !!had;
  const model = withModelName(modelSection(userText), want ?? chosenModel(dir)), extra = modelExtras(userText, model);
  writeConfig(join(dir, 'config.yaml'), (text) => withEntry(text, entryBlock({ node, connector, folder }), model, { extra, refreshModel: !!want || cleared }));
  writeModelEnv(user, dir, extra.providers, modelProvider(model));
  for (const f of LINKED) linkCredential(join(user, f), join(dir, f));
  record(home, { kind: 'hermes_home', target: dir, folder, pointer: null, before: null, installed: { folder } }, { ...cx, home });
}

// ───────────── what the guard hash covers ─────────────

/** The safety-relevant sections of the agent home's config (approvals, the allowlist, other MCP servers, hooks, plugins, skills, terminal), never a secret. */
export function safetyPart(folder, env) {
  let text; try { text = readFileSync(configPath(folder, env), 'utf8'); } catch { return null; }
  const secs = sections(text), out = {};
  for (const k of SAFETY_KEYS) { const b = bodyOf(secs, k); if (b) out[k] = sha(b); }
  const mcp = bodyOf(secs, 'mcp_servers');
  if (mcp) {
    const others = withoutEntry(`mcp_servers:\n${mcp.split('\n').slice(1).join('\n')}`);
    if (others.trim()) out.mcp_servers = sha(others);
  }
  return Object.keys(out).length ? out : {};
}
/** Empty for every folder that is not a Hermes folder, so the guard hash of a Claude or Codex folder does not change. */
export const guardParts = (folder) => (isHermesFolder(folder) ? [safetyPart(folder)] : []);

/** True while the agent home's entry still points at this folder. */
export function entryIntact(folder, env) {
  let text; try { text = readFileSync(configPath(folder, env), 'utf8'); } catch { return false; }
  const b = entryOf(text);
  return !!b && b.includes(`"mcp", ${JSON.stringify(folder.replace(/\\/g, '/'))}]`);
}

// ───────────── what a session keeps ─────────────

/** The config.yaml sections a Hermes session may keep from the day it began: the model and its providers, the MCP servers, and what it may do. */
const SESSION_KEYS = ['model', 'model_aliases', 'providers', 'custom_providers', 'fallback_providers', 'fallback_model', 'auxiliary', 'mcp_servers', ...SAFETY_KEYS];

/**
 * One hash of those sections of the agent home's config. Hermes stores a session with the settings it was created with and keeps using
 * them when it is resumed, so a session begun before the provider was in the config answers "Unknown provider" for ever. The wake
 * resumes a session only while this is what it was when the session ran. Null when the home has no config.
 */
export function sessionStamp(folder, env = process.env) {
  let text; try { text = readFileSync(configPath(folder, env), 'utf8'); } catch { return null; }
  const secs = sections(text);
  return sha(SESSION_KEYS.map((k) => `${k}\n${(bodyOf(secs, k) ?? '').trimEnd()}`).join('\n')).slice(0, 16);
}

// ───────────── `conclave check` ─────────────

const VERSION_RE = /Hermes Agent v(\d+)\.(\d+)\.(\d+)/;
/** The Hermes version string from `hermes --version` output, or null. */
export const versionOf = (out) => { const m = VERSION_RE.exec(String(out ?? '')); return m ? `${m[1]}.${m[2]}.${m[3]}` : null; };

function checkFolder(home, folder, { hermes: probe = {}, env = process.env } = {}) {
  const role = roleProblem(home, folder);
  if (role) return { stop: role };
  const steps = [{ step: 'the Hermes role file (.hermes.md) is the one the connector wrote', ok: true }];
  if (!entryIntact(folder, env)) return { stop: 'hermes_entry_changed' };
  steps.push({ step: 'the agent home\'s conclave entry points at this folder', ok: true });
  const dir = agentHome(folder, env), user = userHome(env);
  if (!existsSync(join(user, 'config.yaml')) && !existsSync(join(user, 'auth.json'))) return { stop: 'hermes_not_set_up' }; // run "hermes model" once
  for (const f of LINKED) { const p = linkProblem(join(user, f), join(dir, f)); if (p) return { stop: `hermes_credentials_${p}` }; }
  const ep = envProblem(dir);
  if (ep) return { stop: `hermes_env_${ep}` };
  steps.push({ step: 'the agent home holds only model credentials (no chat or gateway binding)', ok: true });
  try { if (sha(bodyOf(sections(readFileSync(join(dir, 'config.yaml'), 'utf8')), 'gateway') ?? '') !== sha(GATEWAY_OFF)) steps.push({ step: 'the agent home does not switch the gateway off (run conclave repair)', ok: false }); } catch { /* unreadable: the entry check above says so */ }
  try {
    const userText = readFileSync(join(user, 'config.yaml'), 'utf8'), want = withModelName(modelSection(userText), chosenModel(dir)), cur = readFileSync(join(dir, 'config.yaml'), 'utf8'), have = bodyOf(sections(cur), 'model');
    if (want && have && sha(want) !== sha(have)) steps.push({ step: 'the model section differs from your own Hermes config (run conclave repair to copy it again)', ok: false });
    const prov = providerSection(userText, modelProvider(want));
    if (prov && sha(prov) !== sha(bodyOf(sections(cur), 'providers') ?? '')) steps.push({ step: 'the provider the model names is missing from the agent home (run conclave repair to copy it)', ok: false });
  } catch { /* nothing to compare */ }
  if (probe.version && !versionOf(probe.version)) steps.push({ step: 'the Hermes version could not be read', ok: false });
  return { steps };
}

// ───────────── the adapter ─────────────

export const hermes = {
  id: 'hermes',
  matches: /hermes/i,
  requestName: 'hermes',
  kind: 'hermes',
  provider: 'hermes',
  /** Manifest kinds this client owns in a folder, removed when the agent is switched to another client (uninstall.mjs, folder scope). */
  entryKinds: ['hermes_role', 'hermes_skill', 'hermes_home'],
  /** The agent home's own `skills` folder (under the connector's folder), never the user's `~/.hermes`; none before the home is set up. */
  skills: {
    kind: 'hermes_skill',
    place: (home, folder) => {
      const dir = agentHome(folder, { ...process.env, CONCLAVE_HOME: home });
      return existsSync(join(dir, 'config.yaml')) ? { root: join(dir, 'skills'), base: home } : null;
    },
  },
  label: 'Hermes Agent',
  shortLabel: 'Hermes',
  roleFile: ROLE_FILE,
  program: { name: 'hermes', packageScript: null },
  hasCommitTool: false,
  /** A Hermes session keeps the model it began with in its own state, so a changed model needs a new session (the wake starts one). */
  pinsModel: true,
  sessionStamp,
  newSessionId: () => null, // Hermes names its session; the id comes from the run's result line
  resumesByTitle: true,     // so a session stopped before that line is still resumed
  /** `-c <title> --create-if-missing` resumes the session of that title or begins it, so the wake gives each new session a title of its own; `-r <id>` appends to a known one. */
  wakeArgs: ({ prompt, session, resume, title }) => ['chat', '--oneshot', '--format', 'stream-json', ...(resume && session ? ['-r', session] : title ? ['-c', title, '--create-if-missing'] : []), '-q', prompt],
  /** The run's environment: its own HERMES_HOME. */
  runEnv: (folder, env = process.env) => (isHermesFolder(folder, env) ? { HERMES_HOME: agentHome(folder, env) } : {}),
  preflight(folder) {
    if (roleState(folder) === 'unmarked') throw new Error(`This folder holds a ${ROLE_FILE} that Conclave did not write, and setup never overwrites it. Move it away, then Retry.`);
  },
  writeEntry,
  writeRole: (home, folder, instructions, cx) => writeRole(home, folder, instructions ?? '', cx),
  /** `conclave repair`: the hub's current text into the role file, while it holds exactly what the connector recorded. */
  refreshRole(home, folder, instructions, cx) {
    if (!instructions || roleProblem(home, folder) || recordedRole(home, folder).installed.text === roleText(instructions)) return {};
    writeRole(home, folder, instructions, cx);
    return { action: 'role_file_refreshed' };
  },
  repairRole(home, folder, cx) {
    const problem = roleProblem(home, folder);
    if (!problem) return { action: null };
    if (problem === 'role_file_unmarked') return { asked: problem };
    const rec = recordedRole(home, folder);
    if (typeof rec?.installed?.text !== 'string') return { asked: problem };
    const p = join(folder, ROLE_FILE);
    writeFileSync(p, rec.installed.text);
    excludeInRepo(folder, HERMES_EXCLUDE);
    record(home, { kind: 'hermes_role', target: p, folder, pointer: null, before: null, installed: rec.installed }, { ...cx, home });
    return { action: 'role_file_rewritten' };
  },
  /**
   * `conclave repair` for the agent home: the entry rewritten when Node or the connector moved, a missing credential link made
   * again, the model section copied again. A credential file that is a copy (drift) is never touched: the user is asked.
   */
  repairEntry(home, folder, { node, connector }, cx, env = process.env) {
    const actions = [], asked = [];
    const dir = agentHome(folder, env), user = userHome(env);
    if (!existsSync(join(dir, 'config.yaml'))) { writeEntry(home, folder, { node, connector }, cx, env); return { actions: ['entry_added'], asked }; }
    let userText = ''; try { userText = readFileSync(join(user, 'config.yaml'), 'utf8'); } catch { /* not set up */ }
    const model = withModelName(modelSection(userText), chosenModel(dir)), block = entryBlock({ node, connector, folder }), extra = modelExtras(userText, model);
    const cur = readFileSync(join(dir, 'config.yaml'), 'utf8');
    const haveModel = bodyOf(sections(cur), 'model');
    const wantEntry = entryOf(cur) !== block, wantModel = !!model && !!haveModel && sha(model) !== sha(haveModel);
    const wantExtraKeys = Object.entries(extra).filter(([k, v]) => !!v && sha(v) !== sha(bodyOf(sections(cur), k) ?? '')).map(([k]) => k), wantExtra = wantExtraKeys.length > 0;
    if (wantEntry || wantModel || wantExtra) {
      writeConfig(join(dir, 'config.yaml'), (t) => withEntry(t, block, model, { refreshModel: true, extra }));
      if (wantEntry) actions.push('entry_rewritten');
      if (wantModel) actions.push('model_copied');
      if (wantExtra) actions.push(wantExtraKeys.some((k) => k !== 'gateway') ? 'provider_copied' : 'gateway_disabled');
      record(home, { kind: 'hermes_home', target: dir, folder, pointer: null, before: null, installed: { folder } }, { ...cx, home });
    }
    if (writeModelEnv(user, dir, extra.providers, modelProvider(model))) actions.push('env_filtered');
    if (clearStaleGatewayState(dir)) actions.push('gateway_state_cleared');
    if (stopStaleGateway(dir)) actions.push('gateway_restarted');
    for (const f of LINKED) {
      const p = linkProblem(join(user, f), join(dir, f));
      if (p === 'missing') { if (linkCredential(join(user, f), join(dir, f))) actions.push('credentials_relinked'); } else if (p) asked.push(`hermes_credentials_${p}`);
    }
    return { actions, asked };
  },
  /**
   * Before every Hermes start (wake.mjs): the agent home's `.env` is derived again from the user's own, so a rotated key is never
   * stale and a removed one disappears, and the gateway stays switched off in its config. Never throws.
   */
  beforeRun(folder, env = process.env) {
    try {
      const dir = agentHome(folder, env);
      if (!existsSync(join(dir, 'config.yaml'))) return;
      let userText = ''; try { userText = readFileSync(join(userHome(env), 'config.yaml'), 'utf8'); } catch { /* not set up */ }
      const model = modelSection(userText), extra = modelExtras(userText, model);
      writeModelEnv(userHome(env), dir, extra.providers, modelProvider(model));
      clearStaleGatewayState(dir);
      const cur = readFileSync(join(dir, 'config.yaml'), 'utf8');
      if (sha(bodyOf(sections(cur), 'gateway') ?? '') !== sha(GATEWAY_OFF)) writeConfig(join(dir, 'config.yaml'), (t) => withSection(t, 'gateway', GATEWAY_OFF));
      // A wake never runs inside a gateway it did not start (the connector starts none): a live one of this home is ended, old or not, and
      // so is any gateway older than the files, after they are as they should be.
      stopStaleGateway(dir, { any: true });
    } catch { /* the run goes on with what is there */ }
  },
  /** After every Hermes run (wake.mjs): its one-shot gateway is ended, so no relay of it keeps the agent "in use". Never throws; true if one was ended. */
  afterRun(folder, env = process.env, deps = {}) {
    try { return stopGateway(agentHome(folder, env), deps); } catch { return false; }
  },
  /**
   * The model the hub says this agent uses, applied before a wake (wake.mjs): a name is remembered in the agent home and set as the model
   * section's default; null (PC default) removes the remembered name and puts the user's own model section back. True when something
   * changed. Never throws.
   */
  applyModel(folder, model, env = process.env) {
    try {
      const dir = agentHome(folder, env), cfg = join(dir, 'config.yaml');
      if (!existsSync(cfg)) return false;
      const want = model && MODEL_NAME.test(model) ? model : null, had = chosenModel(dir);
      if (want === had) return false;
      let userText = ''; try { userText = readFileSync(join(userHome(env), 'config.yaml'), 'utf8'); } catch { /* not set up */ }
      const section = withModelName(modelSection(userText), want);
      if (want) writeFileSync(join(dir, MODEL_FILE), want + '\n', { mode: 0o600 }); else rmSync(join(dir, MODEL_FILE), { force: true });
      if (section) writeConfig(cfg, (t) => withSection(t, 'model', section));
      return true;
    } catch { return false; }
  },
  trustProfile: () => {},
  checkFolder,
  /** POSIX: `VAR=value cmd`. Windows: PowerShell, whose `$env:` sets the variable (`VAR=value cmd` does not there). */
  startLine: (dir, msg, { win = false } = {}) => (win
    ? `cd ${shellQuote(dir, true)}; $env:HERMES_HOME=${shellQuote(agentHome(dir), true)}; hermes chat -q "${msg}"`
    : `cd ${shellQuote(dir, false)} && HERMES_HOME=${shellQuote(agentHome(dir), false)} hermes chat -q ${shellQuote(msg, false)}`),
  entryIntact,
  guardParts,
};

/** What a failed Hermes run's result text means: `rate_limited`, `provider` (Hermes cannot resolve the model's provider), `credentials`, `model_unavailable` (the gateway lists the model but its endpoint answers 400: it is not served) or `failed` (design: errors exit 1 with the reason in the text). */
export function failureOf(text) {
  const t = String(text ?? '');
  if (/rate[- ]limit|\b429\b/i.test(t)) return 'rate_limited';
  // Hermes 0.23's own words (auth.py): an unknown provider, one of the wrong kind, or none at all.
  if (/unknown provider|provider '[^'\r\n]{0,80}' is not an api-key provider|not connected to any (ai )?provider|no (inference )?provider (is )?configured/i.test(t)) return 'provider';
  if (/\b401\b|rejected your api key|invalid api key|unauthori[sz]ed|credentials/i.test(t)) return 'credentials';
  if (/(http|status|error code|code)[\s:=]*(400|404)\b|bad request|model[^\r\n]{0,60}(not found|does not exist|not (served|available|supported))/i.test(t)) return 'model_unavailable';
  return 'failed';
}

/** Removes an agent home (the links go first, so the user's own files are never touched). */
export function removeAgentHome(dir) {
  for (const f of AGENT_FILES) { try { rmSync(join(dir, f), { force: true }); } catch { /* in use */ } }
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  return !existsSync(dir);
}
