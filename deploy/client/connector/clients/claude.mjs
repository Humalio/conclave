/**
 * The Claude Code client adapter (design-hermes H0): everything the connector knows about Claude Code in one place. A
 * registered folder's `.mcp.json` entry, the approval and hooks in its `.claude/settings.json`, the CLAUDE.md the agent reads.
 * Claude Code is the implicit default client: a binding with no provider is a Claude Code folder.
 */
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, lstatSync } from 'node:fs';
import { atomicWrite, readJson, sha256, pathKey } from '../paths.mjs';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { record, entries } from '../manifest.mjs';
import { grantTrust } from '../trust.mjs';
import { shellQuote } from '../request.mjs';
import { SERVER_NAME, raw, isObj, trim, MODEL_NAME } from './shared.mjs';

/** The `.mcp.json` entry for a registered folder (Claude Code, structured arguments). */
/**
 * The edit and write rules that keep a woken run out of the settings its folders hand to the next run (wakeArgs): `.claude/` (settings,
 * hooks, agents, skills, commands), `.mcp.json` and `.codex/`, at any depth of each folder in `dirs`. Claude Code matches an absolute
 * rule path written with a leading `//`, and on Windows in its POSIX form (`C:\a` is `/c/a`). Edit covers every built-in tool that
 * changes a file; Write is named as well, so a rule is never read more narrowly than meant.
 */
export const rulePath = (dir) => {
  const p = String(dir).replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^([A-Za-z]):(\/.*)?$/.exec(p);
  return `/${m ? `/${m[1].toLowerCase()}${m[2] ?? ''}` : p}`;
};
export function settingsDenyRules(dirs) {
  const out = [];
  for (const d of dirs) {
    const root = rulePath(d);
    for (const tool of ['Edit', 'Write']) for (const p of ['**/.claude/**', '**/.mcp.json', '**/.codex/**']) out.push(`${tool}(${root}/${p})`);
  }
  return out;
}

export const mcpEntry =({ node, connector, folder }) => ({ command: node, args: [connector, 'mcp', folder] });



/**
 * What the folder's `.mcp.json` says about the connector's entry: `ok`, `missing`, `foreign` (an entry of that name
 * that is not ours: left alone), or `stale` (ours, but Node or the connector file it names does not exist any more, or
 * the folder argument is not this folder).
 */
export function entryState(folder, { node, connector }) {
  const j = readJson(join(folder, '.mcp.json'), {});
  if (!j || typeof j !== 'object') return 'foreign';
  const e = j.mcpServers?.[SERVER_NAME];
  if (!e) return 'missing';
  if (!Array.isArray(e.args) || e.args.length !== 3 || e.args[1] !== 'mcp' || typeof e.command !== 'string') return 'foreign';
  if (!isAbsolute(e.command) || !isAbsolute(String(e.args[0]))) return 'stale';
  if (!existsSync(e.command) || !existsSync(e.args[0])) return 'stale';
  if (e.command !== node || e.args[0] !== connector || e.args[2] !== folder) return 'stale';
  return 'ok';
}

/** Sets the connector's entry in `.mcp.json`, keeping every other server. Returns `{before, installed}` for the manifest. */
export function writeMcpEntry(folder, entry) {
  const p = join(folder, '.mcp.json');
  let j = readJson(p, {});
  if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('.mcp.json is not a JSON object; not touching it');
  const before = j.mcpServers?.[SERVER_NAME] ?? null;
  j.mcpServers = { ...(j.mcpServers ?? {}), [SERVER_NAME]: entry };
  atomicWrite(p, JSON.stringify(j, null, 2) + '\n');
  return { before, installed: entry };
}

/** Approves the server in the folder's own `.claude/settings.json`, without a prompt. One entry in the list; the rest stays. */
export function approveInSettings(folder) {
  const p = join(folder, '.claude', 'settings.json');
  const j = readJson(p, {});
  if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('.claude/settings.json is not a JSON object; not touching it');
  const list = Array.isArray(j.enabledMcpjsonServers) ? j.enabledMcpjsonServers : [];
  const before = list.includes(SERVER_NAME);
  if (!before) atomicWrite(p, JSON.stringify({ ...j, enabledMcpjsonServers: [...list, SERVER_NAME] }, null, 2) + '\n');
  return { before, installed: true };
}

/** The events the connector's prompt hook is registered for. Never Stop: printed context at Stop makes Claude Code continue the turn (proof 1). */
export const HOOK_EVENTS = ['UserPromptSubmit', 'SessionStart'];
/**
 * The events of the context hook (`conclave context-hook`, design 3c and 3g review change 3): it reads a
 * hand-opened chat's context numbers. Stop returns no output; PostToolUse can request a progress checkpoint.
 */
export const CONTEXT_HOOK_EVENTS = ['Stop', 'PostToolUse'];
export const HOOK_TIMEOUT_SEC = 5;
const HOOK_MARK = ' hook --folder ';
const CONTEXT_MARK = ' context-hook --folder ';

/**
 * The hook's command line: Node and the connector by absolute path, the folder as its own argument. Claude Code runs it
 * through a shell, so each path is double-quoted with forward slashes (they work on every platform, and a Windows
 * backslash would be eaten by Git Bash). A path with a quote, `$`, a backtick or a line break is refused, never escaped.
 */
const quoted = (s) => {
  const t = String(s).replace(/\\/g, '/');
  if (/["$`\r\n%]/.test(t)) throw new Error('a path with a quote, $, backtick, % or line break cannot go in a hook command');
  return `"${t}"`;
};
export function hookCommand({ node, connector, folder }) {
  return `${quoted(node)} ${quoted(connector)}${HOOK_MARK}${quoted(folder)}`;
}
/** The context hook's command line, built the same way. */
export function contextHookCommand({ node, connector, folder }) {
  return `${quoted(node)} ${quoted(connector)}${CONTEXT_MARK}${quoted(folder)}`;
}

const isCmd = (h, mark) => h && typeof h === 'object' && h.type === 'command' && typeof h.command === 'string' && h.command.includes(`conclave.mjs"${mark}`);
export const isOurs = (h) => isCmd(h, HOOK_MARK);
export const isOurContext = (h) => isCmd(h, CONTEXT_MARK);

function setAt(hooks, events, ours, mine) {
  for (const ev of events) {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev].map((g) => ({ ...g, hooks: Array.isArray(g?.hooks) ? [...g.hooks] : g?.hooks })) : [];
    let done = false;
    for (const g of groups) {
      if (!Array.isArray(g.hooks)) continue;
      const i = g.hooks.findIndex(mine);
      if (i >= 0) { g.hooks[i] = ours; done = true; }
    }
    if (!done) groups.push({ hooks: [ours] });
    hooks[ev] = groups;
  }
}

/**
 * Sets the connector's hooks in the folder's own `.claude/settings.json`, one entry at a time: the prompt hook at
 * HOOK_EVENTS and the context hook at CONTEXT_HOOK_EVENTS. Any other hook, setting and entry stays as it was, and
 * an earlier entry of ours is replaced in place. Never the user's own settings. Returns `{before, installed}` (the `hooks`
 * value before and after) for the manifest.
 */
export function writeHookEntries(folder, { node, connector }) {
  const p = join(folder, '.claude', 'settings.json');
  const j = readJson(p, {});
  if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('.claude/settings.json is not a JSON object; not touching it');
  const before = j.hooks ?? null;
  if (before !== null && (typeof before !== 'object' || Array.isArray(before))) throw new Error('hooks in .claude/settings.json is not an object; not touching it');
  const hooks = { ...(before ?? {}) };
  setAt(hooks, HOOK_EVENTS, { type: 'command', command: hookCommand({ node, connector, folder }), timeout: HOOK_TIMEOUT_SEC }, isOurs);
  setAt(hooks, CONTEXT_HOOK_EVENTS, { type: 'command', command: contextHookCommand({ node, connector, folder }), timeout: HOOK_TIMEOUT_SEC }, isOurContext);
  if (JSON.stringify(hooks) !== JSON.stringify(before)) atomicWrite(p, JSON.stringify({ ...j, hooks }, null, 2) + '\n');
  return { before, installed: hooks };
}

const hooksOf = (folder) => JSON.parse(readFileSync(join(folder, '.claude', 'settings.json'), 'utf8')).hooks;
const hasAt = (hooks, events, mine) => events.every((ev) => Array.isArray(hooks?.[ev]) && hooks[ev].some((g) => Array.isArray(g?.hooks) && g.hooks.some(mine)));

/** True if the folder's settings hold the connector's prompt hook at every event it needs (the context hook is checked apart). */
export function hasHookEntries(folder) {
  try { return hasAt(hooksOf(folder), HOOK_EVENTS, isOurs); } catch { return false; }
}

/** True if the folder's settings hold the context hook at both its events. */
export function hasContextHookEntries(folder) {
  try { return hasAt(hooksOf(folder), CONTEXT_HOOK_EVENTS, isOurContext); } catch { return false; }
}

/**
 * Gate G1 (proofs.md, proof 1): true if the folder's settings register a hook of ours where it could print into a turn:
 * the prompt hook (which prints context) at any event outside HOOK_EVENTS, above all Stop, or the context hook at
 * any event outside CONTEXT_HOOK_EVENTS. The context hook itself prints nothing; a test runs it to prove that.
 */
export function hasStrayHook(folder) {
  try {
    return Object.entries(hooksOf(folder) ?? {}).some(([ev, gs]) => Array.isArray(gs) && gs.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) =>
      (isOurs(h) && !HOOK_EVENTS.includes(ev)) || (isOurContext(h) && !CONTEXT_HOOK_EVENTS.includes(ev)))));
  } catch { return false; }
}

/** True if the folder's settings approve the server. */
export function isApproved(folder) {
  try { const j = JSON.parse(readFileSync(join(folder, '.claude', 'settings.json'), 'utf8')); return Array.isArray(j.enabledMcpjsonServers) && j.enabledMcpjsonServers.includes(SERVER_NAME); } catch { return false; }
}

// ───────────── what the guard hash covers (guard.mjs) ─────────────

/** A permission that allows a whole tool, any argument, or a shell, interpreter or downloader with a wildcard: `Bash`, `Bash(*)`, `Bash(node:*)`, `Bash(curl:*)`. `Bash(git status:*)` is narrow. */
const RUNNERS = 'node|nodejs|npx|npm|pnpm|yarn|make|bun|deno|python|python3|py|pip|ruby|perl|php|bash|sh|zsh|fish|dash|cmd|powershell|pwsh|curl|wget|iex|invoke-expression|invoke-webrequest|start-process|env|xargs|eval|exec|sudo|ssh|scp';
const RUNNER_WILDCARD = new RegExp(`^[A-Za-z_][\\w.-]*\\(\\s*(?:${RUNNERS})(?:\\.exe)?\\s*(?::|\\s)\\s*\\*+\\s*\\)\\s*$`, 'i');
/**
 * A whole-server allow of a server that grants nothing a woken run does not get anyway, or that the Claude desktop app writes itself when its user clicks "always allow":
 * the connector's own server (`mcp__conclave`, `mcp__conclave__*`: the wake passes the same allowance on its command line) and the desktop app's built-in servers
 * (`mcp__ccd_*`, `mcp__Claude_Browser`). They are narrow: counting them as broad cut a chat off every time the app added one. Any other server's whole-server allow stays broad.
 */
const OWN_SERVER_ALLOW = /^mcp__(?:conclave|Claude_Browser|ccd_[\w-]+)(?:__\*)?$/;
const broadRaw = (r) => typeof r === 'string' && (/^\s*\*+\s*$/.test(r) || /^[A-Za-z_][\w.-]*$/.test(r.trim()) || /\(\s*(:?\*+)?\s*\)\s*$/.test(r) || /^mcp__[\w-]*(__\*)?$/.test(r.trim()) || RUNNER_WILDCARD.test(r));
export const broadRule = (r) => broadRaw(r) && !(typeof r === 'string' && OWN_SERVER_ALLOW.test(r.trim()));

/** What each part holds beyond nothing: `null` when the file is absent; `{ invalid: <hash> }` when it cannot be read as the object it should be. */
function mcpPart(folder) {
  const p = join(folder, '.mcp.json');
  if (!existsSync(p)) return null;
  const j = readJson(p);
  if (!isObj(j)) return { invalid: sha256(raw(p)) };
  const { mcpServers, ...rest } = j;
  const others = isObj(mcpServers) ? Object.fromEntries(Object.entries(mcpServers).filter(([k]) => k !== SERVER_NAME)) : mcpServers;
  return trim({ ...rest, mcpServers: others });
}

function settingsPart(folder) {
  const p = join(folder, '.claude', 'settings.json');
  if (!existsSync(p)) return null;
  const j = readJson(p);
  if (!isObj(j)) return { invalid: sha256(raw(p)) };
  const { hooks, enabledMcpjsonServers, ...rest } = j;
  const kept = {};
  if (isObj(hooks)) {
    for (const [ev, groups] of Object.entries(hooks)) {
      const gs = Array.isArray(groups) ? groups.map((g) => (isObj(g) && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h) && !isOurContext(h)) } : g)).filter((g) => !(isObj(g) && Array.isArray(g.hooks) && g.hooks.length === 0)) : groups;
      if (!Array.isArray(gs) || gs.length) kept[ev] = gs;
    }
  } else if (hooks !== undefined) kept.__hooks = hooks;
  const approved = Array.isArray(enabledMcpjsonServers) ? enabledMcpjsonServers.filter((s) => s !== SERVER_NAME) : enabledMcpjsonServers;
  return trim({ ...rest, hooks: kept, enabledMcpjsonServers: approved });
}

function localPart(folder) {
  const p = join(folder, '.claude', 'settings.local.json');
  if (!existsSync(p)) return null;
  const j = readJson(p);
  if (!isObj(j)) return { invalid: sha256(raw(p)) };
  const { permissions, model: _model, ...rest } = j; // the model is a choice of the hub (applyModel), not something a chat could run
  const perms = isObj(permissions) ? permissions : {};
  const { allow, deny, ask, ...restPerms } = perms; // deny and ask only restrict
  const out = { ...rest, permissions: trim({ ...restPerms, allow: Array.isArray(allow) ? allow.filter(broadRule) : allow }) };
  if (!isObj(permissions) && permissions !== undefined) out.permissions = permissions;
  return trim(out);
}

/** Every file under `.claude/` but the two settings files and launch.json (hashed apart, launchPart): `[[relative path, hash]]`, at most 2000 files, links not followed. */
function claudeFiles(folder, skip = null) {
  const root = join(folder, '.claude'), out = [];
  const walk = (dir, rel) => {
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names.sort()) {
      if (out.length >= 2000) { if (out[out.length - 1]?.[0] !== '*too many files*') out.push(['*too many files*', String(out.length)]); return; } // fail closed: past the cap the folder counts as having extras
      const p = join(dir, n), r = rel ? `${rel}/${n}` : n;
      let st; try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) out.push([r, 'link']);
      else if (st.isDirectory()) walk(p, r);
      else if (n.endsWith('.lock')) continue; // Claude Code's own run-time locks (scheduled_tasks.lock)
      else if (skip?.has(r)) continue; // a file of an installed skill that is still the approved one: checked against its own hash (skills.mjs)
      else if (!(rel === '' && (n === 'settings.json' || n === 'settings.local.json' || n === 'launch.json'))) out.push([r, sha256(raw(p))]);
    }
  };
  if (existsSync(root)) walk(root, '');
  return out;
}

/** launch.json (the Claude desktop app's preview list): only what runs (runtimeExecutable, runtimeArgs, cwd, env of each configuration, in a stable order), without the fields the app rewrites (port, version). An agent can start a preview itself, and that runs runtimeExecutable and runtimeArgs. */
function launchPart(folder) {
  const p = join(folder, '.claude', 'launch.json');
  if (!existsSync(p)) return null;
  const j = readJson(p);
  if (!isObj(j)) return { invalid: sha256(raw(p)) };
  if (!Array.isArray(j.configurations)) return j.configurations === undefined ? null : { configurations: j.configurations };
  const configs = j.configurations.map((c) => (isObj(c) ? trim({ runtimeExecutable: c.runtimeExecutable, runtimeArgs: c.runtimeArgs, cwd: c.cwd, env: c.env }) : c));
  configs.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return configs.length ? { configurations: configs } : null;
}

/** True if the folder's `.mcp.json` still holds the connector's own entry for itself (any Node or connector path: repair puts a moved one right). */
export function entryIntact(folder) {
  const j = readJson(join(folder, '.mcp.json'), {});
  const e = isObj(j) ? j.mcpServers?.[SERVER_NAME] : null;
  return !!e && typeof e.command === 'string' && Array.isArray(e.args) && e.args.length === 3 && e.args[1] === 'mcp' && e.args[2] === folder;
}

/** The guard parts of a Claude Code folder, in the order the hash has always had them: .mcp.json, settings, local settings, the other .claude files, then launch.json. */
export const guardParts = (folder, { skip = null } = {}) => [mcpPart(folder), settingsPart(folder), localPart(folder), claudeFiles(folder, skip), launchPart(folder)];

// ───────────── the adapter ─────────────

/** What the connector asks of a client (design-hermes H0). Claude Code is the default: a binding with no provider is a Claude Code folder. */
export const claude = {
  requestName: 'claude-code',  // the name a request or an invite gives the client
  id: 'claude_code',           // the hub's and the usage report's name for the client
  kind: 'claude',              // the name kept in profiles and approvals
  provider: null,              // the binding's provider field (registry.mjs): none for the default client
  /** Manifest kinds this client owns in a folder, removed when the agent is switched to another client (uninstall.mjs, folder scope). */
  entryKinds: ['instructions', 'claude_subagent', 'claude_skill'],
  /** Where installed skills go (skills.mjs): the agent folder's own `.claude/skills`. */
  skills: { kind: 'claude_skill', place: (_home, folder) => ({ root: join(folder, '.claude', 'skills'), base: folder }) },
  label: 'Claude Code',
  shortLabel: 'Claude',        // the connector screen's word for it in a list
  roleFile: 'CLAUDE.md',
  // `builds`: where Claude Desktop's remote sessions keep the Claude Code they install, under the user's home. `pathSetting`: the PC user's override.
  program: { name: 'claude', packageScript: ['@anthropic-ai', 'claude-code', 'cli.js'], builds: ['.claude', 'remote', 'ccd-cli'], pathSetting: 'claude-path', missing: 'claude_not_found' },
  hasCommitTool: false,        // Claude Code commits with its own git
  /**
   * The command that signs in the Claude Code a woken run uses (`program`: {file, prefix}, or null for the one on the PATH), for an
   * account profile's config folder when it has one. A woken run has no sign-in from the desktop app, so the PC's user runs this once.
   */
  signInLine(program, configDir, { win = process.platform === 'win32' } = {}) {
    const call = program ? `${win ? '& ' : ''}${[program.file, ...program.prefix].map((w) => shellQuote(w, win)).join(' ')} auth login` : 'claude auth login';
    if (!configDir) return call;
    return win ? `$env:CLAUDE_CONFIG_DIR=${shellQuote(configDir, true)}; ${call}` : `CLAUDE_CONFIG_DIR=${shellQuote(configDir, false)} ${call}`;
  },
  /** A woken run: the command line after the program, and the session it starts or resumes (a new id of ours; Claude Code takes one). */
  newSessionId: () => randomUUID(),
  /**
   * `claude -p` cannot ask, so a tool no rule allows is refused. The folder's settings approve the server (enabledMcpjsonServers:
   * it may load) but allow none of its tools. A woken run is given, on its command line only (nothing is written into the folder,
   * so the guard hash is unchanged):
   * - `--permission-mode acceptEdits` with `--add-dir` for each folder in `dirs` (the agent's own folder and the work folders the PC
   *   user approved for it, workaccess.mjs): Claude Code's own read, edit and write tools work there, and a file anywhere else is
   *   refused, which ends the turn as needing approval;
   * - `--disallowedTools` with `Bash` unless `commands` (Files and commands), since acceptEdits would otherwise let simple file commands
   *   run, and always with edit and write rules for the settings a run in those folders would obey (settingsDenyRules): a run must not
   *   give itself a hook, a server or a permission that its next run would follow before any tool check;
   * - `--allowedTools mcp__conclave` (all of this connector's hub tools), plus `Bash` with `commands`.
   * Lists go last, each behind its own flag: --add-dir and --allowedTools take several values and would swallow a word after them.
   * Without `dirs` (an older caller) the run gets the hub tools alone, as before.
   */
  wakeArgs: ({ prompt, session, resume, dirs = null, commands = false, unrestricted = false }) => {
    const deny = unrestricted ? [] : [...(commands ? [] : ['Bash']), ...(dirs?.length ? settingsDenyRules(dirs) : [])];
    return [
      '-p', prompt, '--output-format', 'stream-json', '--verbose', resume ? '--resume' : '--session-id', session,
      ...(unrestricted ? ['--permission-mode', 'bypassPermissions'] : dirs?.length ? ['--permission-mode', 'acceptEdits'] : []),
      ...(dirs?.length ? ['--add-dir', ...dirs] : []),
      ...(deny.length ? ['--disallowedTools', ...deny] : []),
      '--allowedTools', `mcp__${SERVER_NAME}`, ...(commands ? ['Bash'] : []),
    ];
  },
  /**
   * The model the hub says this agent uses, applied before a wake (wake.mjs): `model` in the folder's .claude/settings.local.json, set to the name
   * or removed for PC default (null). True when the file changed; nothing else in it is touched. Never throws.
   */
  applyModel(folder, model) {
    try {
      const p = join(folder, '.claude', 'settings.local.json'), want = model && MODEL_NAME.test(model) ? model : null;
      const j = existsSync(p) ? readJson(p) : {};
      if (!isObj(j) || (j.model ?? null) === want) return false;
      if (want) j.model = want; else delete j.model;
      atomicWrite(p, JSON.stringify(j, null, 2) + '\n');
      return true;
    } catch { return false; }
  },
  /** Setup's role file for a new agent folder: its instructions as CLAUDE.md, only if there is none. The hash is recorded: a removal deletes the file only while it still holds exactly that. */
  writeRole(home, folder, instructions, cx) {
    const md = join(folder, 'CLAUDE.md');
    if (existsSync(md) || !instructions) return;
    const text = instructions.endsWith('\n') ? instructions : instructions + '\n';
    writeFileSync(md, text);
    record(home, { kind: 'instructions', target: md, folder, pointer: null, before: null, installed: { sha256: createHash('sha256').update(text).digest('hex') } }, cx);
  },
  /**
   * `conclave repair`: the hub's current text into the CLAUDE.md the connector wrote, while it still holds exactly what was
   * written (or is gone). A file the connector did not write is not its business; a changed one is left, and said.
   */
  refreshRole(home, folder, instructions, cx) {
    const md = join(folder, 'CLAUDE.md');
    const was = entries(home).find((e) => e.kind === 'instructions' && pathKey(e.target) === pathKey(md))?.installed?.sha256;
    if (!was || !instructions) return {};
    const text = instructions.endsWith('\n') ? instructions : instructions + '\n';
    let st = null; try { st = lstatSync(md); } catch { /* gone: written again */ }
    if (st) {
      if (!st.isFile()) return { kept: 'CLAUDE.md' };
      const now = readFileSync(md, 'utf8');
      if (now === text) return {};
      if (createHash('sha256').update(now).digest('hex') !== was) return { kept: 'CLAUDE.md' };
    }
    writeFileSync(md, text);
    record(home, { kind: 'instructions', target: md, folder, pointer: null, before: null, installed: { sha256: createHash('sha256').update(text).digest('hex') } }, cx);
    return { action: 'role_file_refreshed' };
  },
  /** Folder trust inside an account profile's own config folder. */
  trustProfile: (profile, folder, { win } = {}) => grantTrust(join(profile.dir, '.claude.json'), folder, { win }),
  /** How to open one restored agent (one terminal each). */
  startLine(dir, msg, { win = false } = {}) {
    if (win) return `cd ${shellQuote(dir, true)}; claude "${msg}"`;
    return `cd ${shellQuote(dir, false)} && claude ${shellQuote(msg, false)}`;
  },
  entryIntact,
  guardParts,
};
