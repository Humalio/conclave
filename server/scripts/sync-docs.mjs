#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const vault = process.argv[2];
if (!vault) throw new Error('Usage: node server/scripts/sync-docs.mjs <vault-directory>');
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const target = resolve(vault, 'Conclave documentation');
mkdirSync(target, { recursive: true });
cpSync(join(repo, 'docs'), join(target, 'Core'), { recursive: true });

const directory = process.env.CONCLAVE_MODULES_DIR;
if (directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,39}$/.test(entry.name)) continue;
    const docs = join(directory, entry.name, 'docs');
    if (existsSync(docs)) cpSync(docs, join(target, 'Modules', entry.name), { recursive: true });
  }
}
