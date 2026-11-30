/**
 * Which connector test files `npm run test:helper` runs (scripts/test-helper.mjs, docs/getting-started.md): every
 * `*.test.mjs` under `deploy/`. A `*.test.mjs` outside `deploy/` and `bridge/` (which has its own `npm test`) is one no
 * run picks up, and fails the run before any test starts. Kept apart from the helper so a test can import it without
 * starting a run.
 */
import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SKIP = new Set(['node_modules', '.git']);

/** Every `*.test.mjs` under `root`, sorted, as paths relative to it with `/`. Skips node_modules and hidden folders. */
export function testFiles(root = repo) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(join(d, e.name)); }
      else if (e.isFile() && e.name.endsWith('.test.mjs')) out.push(relative(root, join(d, e.name)).split(sep).join('/'));
    }
  };
  walk(root);
  return out;
}

/** The files `--all` runs, and the ones no run picks up (anything outside deploy/ and bridge/). */
export function connectorRun(files = testFiles()) {
  return { run: files.filter((f) => f.startsWith('deploy/')), stray: files.filter((f) => !f.startsWith('deploy/') && !f.startsWith('bridge/')) };
}
