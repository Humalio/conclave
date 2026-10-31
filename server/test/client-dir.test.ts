/** The hub's client folder (onboarding/http.ts): it prefers the folder that holds the connector release files, so a dist/client with only restore-prompt.md does not hide deploy/client. */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientDirNote, findClientDir, hasReleaseFiles } from '../src/onboarding/http.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'ahcd-'));
const prompt = (d: string) => writeFileSync(join(d, 'restore-prompt.md'), 'x\n');
const complete = (d: string) => { prompt(d); mkdirSync(join(d, 'connector')); writeFileSync(join(d, 'connector', 'release.mjs'), 'x\n'); writeFileSync(join(d, 'connector', 'release-keys.json'), '{}\n'); };

describe('findClientDir', () => {
  it('uses the complete deploy/client when dist/client holds only restore-prompt.md, with no CLIENT_DIR', () => {
    const dist = tmp(), deploy = tmp(); prompt(dist); complete(deploy);
    expect(findClientDir(undefined, [dist, deploy])).toBe(deploy);
  });
  it('takes the first complete candidate', () => {
    const a = tmp(), b = tmp(), c = tmp(); prompt(a); complete(b); complete(c);
    expect(findClientDir(undefined, [a, b, c])).toBe(b);
  });
  it('with none complete, keeps the old order: the first folder with restore-prompt.md', () => {
    const a = tmp(), b = tmp(), none = tmp(); prompt(a); prompt(b);
    expect(findClientDir(undefined, [none, a, b])).toBe(a);
    expect(findClientDir(undefined, [none])).toBeNull();
  });
  it('CLIENT_DIR still wins, even when another candidate is complete', () => {
    const own = tmp(), deploy = tmp(); prompt(own); complete(deploy);
    expect(findClientDir(own, [deploy])).toBe(own);
  });
  it('a CLIENT_DIR without restore-prompt.md is ignored', () => {
    const own = tmp(), deploy = tmp(); complete(deploy);
    expect(findClientDir(own, [deploy])).toBe(deploy);
  });
});

describe('the start log line', () => {
  it('names the folder and whether the release keys were found', () => {
    const ok = tmp(), part = tmp(); complete(ok); prompt(part);
    expect(hasReleaseFiles(ok)).toBe(true); expect(hasReleaseFiles(part)).toBe(false);
    expect(clientDirNote(ok)).toBe(`client folder ${ok}: release keys found`);
    expect(clientDirNote(part)).toContain(`client folder ${part}: release keys NOT found`);
    expect(clientDirNote(null)).toBeNull();
  });
});
