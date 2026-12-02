/**
 * server/scripts/sync-docs.mjs copies the core docs and each module's docs into the vault. CONCLAVE_MODULES_DIR is a native
 * path list, as the hub reads it (docs/modules.md), so every folder in it counts, not only the first.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { delimiter, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
// @ts-expect-error a plain script with no type declarations
import { syncDocs } from '../scripts/sync-docs.mjs';

const made: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'sync-docs-')); made.push(d); return d; };
function modules(root: string, ...ids: [id: string, docs: string | null][]) {
  mkdirSync(root, { recursive: true });
  for (const [id, text] of ids) {
    mkdirSync(join(root, id, text === null ? '' : 'docs'), { recursive: true });
    if (text !== null) writeFileSync(join(root, id, 'docs', id + '.md'), text);
  }
  return root;
}
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('sync-docs', () => {
  it('copies the core docs and the docs of the modules in one folder', () => {
    const vault = temp(), a = modules(join(temp(), 'a'), ['meetings', '# Meetings'], ['bare', null]);
    expect(syncDocs(vault, { modulesDir: a })).toEqual(['meetings']);
    const docs = join(vault, 'Conclave documentation');
    expect(existsSync(join(docs, 'Core', 'modules.md'))).toBe(true);
    expect(readFileSync(join(docs, 'Modules', 'meetings', 'meetings.md'), 'utf8')).toBe('# Meetings');
    expect(existsSync(join(docs, 'Modules', 'bare'))).toBe(false);
  });

  it('reads every folder of the path list, skips one it cannot read, and keeps the first of two with one id', () => {
    const vault = temp(), root = temp();
    const first = modules(join(root, 'first'), ['users', '# Users'], ['hardware', '# first']);
    const second = modules(join(root, 'second'), ['hardware', '# second'], ['extra', '# Extra']);
    const copied = syncDocs(vault, { modulesDir: [first, join(root, 'missing'), '', second].join(delimiter) });
    expect(copied.sort()).toEqual(['extra', 'hardware', 'users']);
    const docs = join(vault, 'Conclave documentation', 'Modules');
    expect(readFileSync(join(docs, 'hardware', 'hardware.md'), 'utf8')).toBe('# first');
    expect(readFileSync(join(docs, 'extra', 'extra.md'), 'utf8')).toBe('# Extra');
  });

  it('copies only the core docs when no modules folder is set', () => {
    const vault = temp();
    expect(syncDocs(vault, { modulesDir: '' })).toEqual([]);
    expect(existsSync(join(vault, 'Conclave documentation', 'Core', 'README.md'))).toBe(true);
    expect(existsSync(join(vault, 'Conclave documentation', 'Modules'))).toBe(false);
  });
});
