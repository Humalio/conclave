/**
 * The folder's MCP entry for the connector, called by absolute paths (docs/connector.md, review-v2 §1 point 16).
 *
 * The entry names Node and the connector program by absolute path, with the folder as a separate argument (never one
 * shell string), so installing Node never needs an app restart, a path with a space needs no quoting, and `conclave
 * check` can tell when a path has moved. The same module finds git by absolute path: the connector's own portable
 * git (design v4) when it is installed, else the one the user has, never one found by a relative name.
 * Entries are changed one at a time (`.mcp.json` mcpServers.conclave, the folder's `.claude/settings.json`
 * enabledMcpjsonServers), keeping every other entry as it was.
 */
import { join, isAbsolute, delimiter, dirname, sep, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { atomicWrite, pathKey, readJson, WIN } from './paths.mjs';

import { clientFor } from './clients/index.mjs';
import { readPathSetting, setPathSetting } from './settings.mjs';
import { SERVER_NAME, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC } from './clients/shared.mjs';
export { SERVER_NAME, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC };

/** Node by absolute path: the one running this program, unless another absolute path is given. */
export const nodePath = (override) => (override && isAbsolute(override) ? override : process.execPath);

/** The connector's program by absolute path: the connector's own folder, unless told otherwise. */
export const connectorPath = (home, override) => (override && isAbsolute(override) ? override : join(home, 'conclave.mjs'));

/** Git by absolute path: the connector's portable git first, then one on PATH. Returns null when there is none. */
export function gitPath(home, env = process.env, win = WIN) {
  const own = win ? [join(home, 'git', 'cmd', 'git.exe'), join(home, 'git', 'bin', 'git.exe')] : [join(home, 'git', 'bin', 'git')];
  for (const p of own) if (existsSync(p)) return p;
  for (const d of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!d || !isAbsolute(d)) continue; // a relative PATH entry is never trusted
    for (const n of win ? ['git.exe'] : ['git']) { const p = join(d, n); if (existsSync(p)) return p; }
  }
  return null;
}

/** Whether this is a file that can be started: there, not empty and, outside Windows, marked executable (a Node script needs no mark). */
function startable(file, win) {
  try { const s = statSync(file); return s.isFile() && s.size > 0 && (win || /\.[cm]?js$/i.test(file) || (s.mode & 0o111) !== 0); } catch { return false; }
}

/** A build's file name: its version first, then at most a platform or build tag and `.exe`; a download still under way is no build. */
const BUILD = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-(?!(?:tmp|temp|part|partial|download)(?![A-Za-z0-9]))[A-Za-z0-9_]+)*(?:\.exe)?$/i;
const STORE_VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;
const STORE_BUILD = /^[a-f0-9]{8,64}$/i;
const byLatest = (a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2] || b.at - a.at;

/** The newest build that can be started in a folder holding one file per build, named by its version; null when there is none. */
function newestBuild(dir, win) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const builds = [];
  for (const n of names) {
    const m = BUILD.exec(n), file = join(dir, n);
    if (m && startable(file, win)) builds.push({ file, v: [Number(m[1]), Number(m[2]), Number(m[3])], at: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 });
  }
  builds.sort(byLatest);
  return builds[0]?.file ?? null;
}

/** The Microsoft Store desktop package keeps the CLI under <version>/<build id>/claude.exe. */
function newestDesktopBuild(local, inside) {
  if (!isAbsolute(local)) return null;
  let localRoot;
  try { localRoot = realpathSync.native(local); } catch { return null; }
  const dir = join(localRoot, 'Claude-Data', 'anthropicpbc.claude_fnn82j28hfe8t', 'claude-code');
  if (inside(dir)) return null;
  const directories = (parent) => {
    try { return readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory()); }
    catch { return []; }
  };
  const builds = [];
  for (const { name } of directories(dir)) {
    const version = STORE_VERSION.exec(name);
    if (!version) continue;
    for (const build of directories(join(dir, name))) {
      if (!STORE_BUILD.test(build.name)) continue;
      const file = join(dir, name, build.name, 'claude.exe');
      try {
        const real = realpathSync.native(file);
        if (pathKey(real, true) !== pathKey(file, true) || inside(dirname(real))) continue;
        const info = statSync(real);
        if (info.isFile() && info.size > 0) builds.push({ file: real, v: version.slice(1).map(Number), at: info.mtimeMs });
      } catch { /* an update can remove a candidate while it is being scanned */ }
    }
  }
  return builds.sort(byLatest)[0]?.file ?? null;
}

/**
 * The program a woken run starts, by absolute path and never from the agent's folder (a program planted in a clone must not run:
 * on Windows a bare name is looked for in the working folder before PATH). Searches the absolute PATH entries that are not inside
 * `folder`, then the clients' own install folders. A native program is returned as `{file, prefix: []}`; an npm `.cmd` shim
 * is replaced by Node running the package's script beside it (a shim cannot be started without a shell). Last come the builds a
 * client's remote feature installs under the user's home, and on Windows the CLI bundled with the Store edition of
 * Claude Desktop. `override` is the file the PC user named (`conclave settings claude-path`): only that one is used, so a
 * wrong one is "not found" rather than silently another program. Returns null when none.
 */
export function clientProgram(provider, { env = process.env, win = WIN, folder = null, home = homedir(), exists = existsSync, override = null } = {}) {
  const { name, packageScript, builds } = clientFor(provider).program;
  const inside = (d) => { if (!folder) return false; const f = resolve(folder).toLowerCase() + sep, x = resolve(d).toLowerCase() + sep; return x === f || x.startsWith(f); };
  const shim = (d) => { const script = packageScript && join(d, 'node_modules', ...packageScript); return script && exists(script) ? { file: process.execPath, prefix: [script] } : null; };
  if (override) {
    if (!isAbsolute(override) || inside(dirname(override)) || !startable(override, win)) return null;
    if (/\.(cmd|bat)$/i.test(override)) return shim(dirname(override));
    return /\.[cm]?js$/i.test(override) ? { file: process.execPath, prefix: [override] } : { file: override, prefix: [] };
  }
  const dirs = [];
  for (const d of String(env.PATH ?? env.Path ?? '').split(delimiter)) if (d && isAbsolute(d)) dirs.push(d);
  dirs.push(join(home, '.local', 'bin'), join(home, '.claude', 'local'));
  if (win && env.APPDATA) dirs.push(join(env.APPDATA, 'npm'));
  for (const d of dirs) {
    if (inside(d)) continue;
    for (const n of win ? [name + '.exe', name + '.cmd'] : [name]) {
      const p = join(d, n);
      if (!exists(p)) continue;
      if (!n.endsWith('.cmd')) return { file: p, prefix: [] };
      const run = shim(d);
      if (run) return run;
    }
  }
  const dir = builds && join(home, ...builds);
  const remoteBuild = dir && !inside(dir) ? newestBuild(dir, win) : null;
  const build = remoteBuild ?? (win && name === 'claude' ? newestDesktopBuild(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), inside) : null);
  return build ? { file: build, prefix: [] } : null;
}

/**
 * Sets the program a woken run starts for a client (`conclave settings claude-path <file>|none`, and the screen's Coding apps
 * row): `null` removes the setting so the connector looks for it again. A file that is not a program that can be started
 * changes nothing. Returns `{ok, file}` or `{ok: false, reason: 'not_startable'}`.
 */
export function setClientPath(connectorHome, name, file) {
  const provider = Object.entries({ 'claude-path': 'claude' }).find(([n]) => n === name)?.[1];
  if (!provider) throw new Error('unknown setting ' + name);
  const f = file ? resolve(String(file)) : null;
  if (f && !clientProgram(provider, { override: f })) return { ok: false, reason: 'not_startable', file: f };
  setPathSetting(connectorHome, name, f);
  return { ok: true, file: f };
}

/** `clientProgram` for a woken run of this connector: the PC user's own setting for that client (kept in `connectorHome`) comes first. */
export function programFor(connectorHome, provider, folder, o = {}) {
  const setting = clientFor(provider).program.pathSetting;
  return clientProgram(provider, { ...o, folder, override: setting ? readPathSetting(connectorHome, setting) : null });
}

// The Claude Code and Codex specifics live in the client adapters (clients/claude.mjs, clients/codex.mjs); these names stay importable from here.
export { mcpEntry, entryState, writeMcpEntry, approveInSettings, HOOK_EVENTS, CONTEXT_HOOK_EVENTS, HOOK_TIMEOUT_SEC, hookCommand, contextHookCommand, isOurs, isOurContext, writeHookEntries, hasHookEntries, hasContextHookEntries, hasStrayHook, isApproved } from './clients/claude.mjs';
export { codexPermission, codexToml } from './clients/codex.mjs';
