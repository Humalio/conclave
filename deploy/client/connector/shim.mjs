/**
 * Two small things that make a PC work after the one prompt without a step by hand (docs/connector.md, "The conclave command"):
 *
 * - `stableNode`: the Node program the service and the `conclave` command run. A Node that sits in a versioned folder
 *   (`node-v26.13.1-linux-x64/bin/node`, nvm and fnm folders) stops working at the next Node upgrade, so when a stable `node` is
 *   on the PATH (and is new enough) that path is used instead. Windows keeps the path it has (its task definition is hashed).
 * - `installShim`: a `conclave` command on the PATH, so the prompt's `conclave setup ...` works in a new terminal. It is a
 *   two-line script in the user's own bin folder (`~/.local/bin`; `WindowsApps` on Windows), recorded in the manifest as
 *   `path_shim` and removed by uninstall only while it is still the connector's own text.
 */
import { join, delimiter, win32, posix, dirname, resolve } from 'node:path';
import { homedir as osHome } from 'node:os';
import { existsSync, readFileSync, mkdirSync, writeFileSync, chmodSync, accessSync, constants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { record, entries } from './manifest.mjs';
import { MIN_NODE } from './version.mjs';

export const SHIM_MARK = 'Written by the Conclave connector installer';
/** A Node path that holds its version in a folder name. */
export const versioned = (p) => /[\\/]node-v\d+\.\d+\.\d+[^\\/]*[\\/]|[\\/]\.?(nvm|fnm|n|volta|asdf)[\\/]|[\\/]versions[\\/]node[\\/]v\d/i.test(String(p));

const runnable = (p) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };
const nodeMajor = (p) => { const r = spawnSync(p, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 10_000 }); return r.status === 0 ? Number(String(r.stdout).split('.')[0]) : 0; };

/**
 * The Node path for the service and the shim: `node` itself when it is not in a versioned folder, else the first `node` on the PATH
 * (then the usual system places) that is not in a versioned folder and runs Node MIN_NODE or later. Falls back to `node`.
 */
export function stableNode(node = process.execPath, { platform = process.platform, env = process.env, exists = existsSync, major = nodeMajor, usable = runnable } = {}) {
  if (platform === 'win32' || !versioned(node)) return node;
  const dirs = String(env.PATH ?? '').split(':').filter(Boolean);
  for (const d of [...dirs, '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin']) {
    const c = posix.join(d, 'node');
    if (!posix.isAbsolute(c) || versioned(c) || !exists(c) || !usable(c)) continue;
    if (major(c) >= MIN_NODE) return c;
  }
  return node;
}

/** Where the command is put: the user's own bin folder, which a login shell has on its PATH (`~/.local/bin`), or WindowsApps. */
export function shimTarget({ platform = process.platform, userHome = osHome(), env = process.env } = {}) {
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(userHome, 'AppData', 'Local'), 'Microsoft', 'WindowsApps', 'conclave.cmd');
  return posix.join(userHome.replace(/\\/g, '/'), '.local', 'bin', 'conclave');
}

/** The shim's text: the node and the launcher it runs. The node is checked at run time and `node` on the PATH takes over if it moved. */
export function shimText(node, launcher, { platform = process.platform } = {}) {
  if (platform === 'win32') return `@echo off\r\nrem ${SHIM_MARK}.\r\n"${node}" "${launcher}" %*\r\n`;
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh\n# ${SHIM_MARK}. conclave uninstall removes it.\nN=${q(node)}\n[ -x "$N" ] || N=$(command -v node)\nexec "$N" ${q(launcher)} "$@"\n`;
}

/** True if the file at `target` is the connector's own shim. */
export const isOurShim = (target) => { try { return readFileSync(target, 'utf8').includes(SHIM_MARK); } catch { return false; } };

/**
 * Puts the `conclave` command on the PATH. A command of that name the connector did not write is never replaced. Returns
 * `{ok, target, onPath}`, or `{ok: false, reason}`; failing to write it never stops the install.
 */
export function installShim(home, { node = process.execPath, platform = process.platform, userHome = osHome(), env = process.env, cx = { home, claudeJson: join(userHome, '.claude.json'), folders: [], shimTargets: [shimTarget({ platform, userHome, env })] }, stable = stableNode } = {}) {
  const target = shimTarget({ platform, userHome, env });
  const launcher = (platform === 'win32' ? win32 : posix).join(home, 'conclave.mjs');
  try {
    if (existsSync(target) && !isOurShim(target)) return { ok: false, reason: 'foreign', target };
    mkdirSync(dirname(target), { recursive: true });
    const text = shimText(stable(node, { platform, env }), launcher, { platform });
    writeFileSync(target, text);
    if (platform !== 'win32') chmodSync(target, 0o755);
    record(home, { kind: 'path_shim', target, folder: null, pointer: null, before: null, installed: text }, cx);
    const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const onPath = String(env.PATH ?? '').split(delimiter).some((d) => d && norm(d) === norm(dirname(target)));
    return { ok: true, target, onPath };
  } catch (e) { return { ok: false, reason: 'write_failed', target, detail: String(e.message ?? e).slice(0, 120) }; }
}

/**
 * At each start of an installed connector: puts the `conclave` command back when it is gone (a bin folder cleared, a PC restored). Only
 * for an installation (this code runs from `<home>/app`, or the manifest records the command at this place), so a development copy writes
 * nothing. Returns what `installShim` returns, or null when there was nothing to do. `self` is for tests.
 */
export function restoreShim(home, { self = fileURLToPath(import.meta.url), platform = process.platform, userHome = osHome(), env = process.env, ...rest } = {}) {
  const target = shimTarget({ platform, userHome, env });
  if (existsSync(target)) return null;
  const norm = (x) => { const s = resolve(String(x)).replace(/\\/g, '/'); return process.platform === 'win32' ? s.toLowerCase() : s; };
  const installed = norm(self).startsWith(`${norm(join(home, 'app'))}/`) || entries(home).some((e) => e.kind === 'path_shim' && e.target === target);
  return installed ? installShim(home, { platform, userHome, env, ...rest }) : null;
}
