#!/usr/bin/env node
// Copies the hub's documentation, and the docs/ folder of each module in CONCLAVE_MODULES_DIR, into a vault folder
// "Conclave documentation" (Core/ and Modules/<id>/), so agents and people read them in the vault.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moduleRoots } from './module-roots.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * `modulesDir` is the hub's own setting: a native path list (docs/modules.md), one folder or several. A folder that cannot
 * be read is skipped, and an id found in an earlier folder is not copied again (the hub refuses duplicate ids).
 * Returns the module ids whose docs were copied.
 */
export function syncDocs(vault, { modulesDir = process.env.CONCLAVE_MODULES_DIR, core = repo } = {}) {
  const target = resolve(vault, 'Conclave documentation');
  mkdirSync(target, { recursive: true });
  cpSync(join(core, 'docs'), join(target, 'Core'), { recursive: true });
  const copied = [];
  for (const directory of moduleRoots(modulesDir)) {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,39}$/.test(entry.name) || copied.includes(entry.name)) continue;
      const docs = join(directory, entry.name, 'docs');
      if (!existsSync(docs)) continue;
      cpSync(docs, join(target, 'Modules', entry.name), { recursive: true });
      copied.push(entry.name);
    }
  }
  return copied;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const vault = process.argv[2];
  if (!vault) throw new Error('Usage: node server/scripts/sync-docs.mjs <vault-directory>');
  syncDocs(vault);
}
