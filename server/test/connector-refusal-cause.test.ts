/**
 * Why a woken run's refused step was refused although its work folder is verified (report fb_scad2lnubfjzm, wake.mjs refusalCause):
 * the connector reports shell_off, protected_path or other, and nothing for a step outside the run's folders.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { refusalCause } from '../../deploy/client/connector/wake.mjs';

const folder = join(tmpdir(), 'conclave-work', 'app');
const scope = (o: { commands?: boolean } = {}) => ({ team: 'team_x', identity: 'id', dirs: [folder], commands: o.commands ?? false });

describe('refusalCause', () => {
  it('names shell commands that are off, and nothing when they are on', () => {
    expect(refusalCause({ tool: 'Bash' }, undefined, scope())).toBe('shell_off');
    expect(refusalCause({ tool: 'Bash' }, undefined, scope({ commands: true }))).toBeNull();
  });

  it('names the always-protected paths inside a verified folder', () => {
    for (const p of [join(folder, '.claude', 'settings.json'), join(folder, 'sub', '.claude', 'hooks', 'x.mjs'), join(folder, '.mcp.json'), join(folder, '.codex', 'config.toml')]) {
      expect(refusalCause({ tool: 'Edit', path: p }, p, scope())).toBe('protected_path');
    }
  });

  it('says other for another refused edit inside the folder, and nothing outside it or without a verified scope', () => {
    const inside = join(folder, 'src', 'main.ts'), outside = join(tmpdir(), 'elsewhere', 'notes.md');
    expect(refusalCause({ tool: 'Write', path: inside }, inside, scope())).toBe('other');
    expect(refusalCause({ tool: 'Write', path: join(folder, '.claudette.md') }, join(folder, '.claudette.md'), scope())).toBe('other');
    expect(refusalCause({ tool: 'Write', path: outside }, outside, scope())).toBeNull();
    expect(refusalCause({ tool: 'Write', path: inside }, undefined, scope())).toBeNull();
    expect(refusalCause({ tool: 'Write', path: inside }, inside, undefined)).toBeNull();
    expect(refusalCause(undefined, inside, scope())).toBeNull();
  });
});
