/**
 * Windows shows a process by the name of its program file, so the connector's service would read `node.exe` in Task Manager.
 * The service therefore starts a copy of Node named `conclave-connector.exe`, kept in `<connector home>/bin`: a hard link to
 * the stable Node when the volume allows one, else a copy. It is the same program file (same bytes), only named differently.
 *
 * - A copy that already matches the source (size and modified time) is reused.
 * - A copy that is running cannot be replaced: it is renamed aside (`conclave-connector.exe.old-<time>`), which Windows allows,
 *   the new one takes the name, and the old ones are removed when they are no longer in use.
 * - Anything that goes wrong returns the plain Node path: the service then starts as it did before, only under the old name.
 */
import { existsSync, linkSync, copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

export const NAMED_EXE = 'conclave-connector.exe';
export const namedDir = (home) => join(home, 'bin');

const same = (a, b) => { try { const x = statSync(a), y = statSync(b); return x.size === y.size && Math.abs(x.mtimeMs - y.mtimeMs) < 2000; } catch { return false; } };

/** Removes the copies renamed aside earlier; one still in use stays until the next time. */
export function sweepNamed(dir) {
  try { for (const n of readdirSync(dir)) if (n.startsWith(`${NAMED_EXE}.old-`)) { try { rmSync(join(dir, n), { force: true }); } catch { /* in use */ } } } catch { /* no folder */ }
}

/** The path the service should start: the named copy of `node` (made or refreshed here), or `node` itself when it cannot be made. Windows only. */
export function namedNode(home, node, { platform = process.platform, now = Date.now } = {}) {
  if (platform !== 'win32') return node;
  try {
    const dir = namedDir(home), dest = join(dir, NAMED_EXE);
    if (existsSync(dest) && same(node, dest)) { sweepNamed(dir); return dest; }
    mkdirSync(dir, { recursive: true });
    if (existsSync(dest)) {
      try { rmSync(dest, { force: true }); } catch { renameSync(dest, `${dest}.old-${now()}`); } // running: renamed aside, never killed
    }
    try { linkSync(node, dest); } catch { copyFileSync(node, dest); try { const s = statSync(node); utimesSync(dest, s.atime, s.mtime); } catch { /* the size alone then decides next time */ } }
    sweepNamed(dir);
    return dest;
  } catch { return node; }
}
