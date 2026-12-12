import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateBundle } from '../src/repository/bundle.js';

describe('repository custody Git validation', () => {
  it('accepts a complete snapshot, checks ancestry, and refuses extra refs or damaged pack bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'repository-test-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args],
        { cwd: dir, encoding: 'utf8' }
      ).trim();
    const snapshot = () => {
      git('bundle', 'create', 'test.bundle', 'refs/heads/snapshot');
      return readFileSync(join(dir, 'test.bundle')).toString('base64');
    };
    try {
      git('init', '--initial-branch=snapshot');
      writeFileSync(join(dir, 'one'), 'one');
      git('add', 'one');
      git('commit', '-m', 'one');
      const first = git('rev-parse', 'HEAD'),
        input = snapshot();
      expect(await validateBundle(dir, input, first, null)).toEqual(Buffer.from(input, 'base64'));
      git('commit', '--allow-empty', '-m', 'two');
      const second = git('rev-parse', 'HEAD');
      await expect(validateBundle(dir, snapshot(), second, first)).resolves.toBeInstanceOf(Buffer);
      await expect(validateBundle(dir, input, first, second)).rejects.toMatchObject({ status: 409 });
      git('branch', 'other');
      git('bundle', 'create', 'extra.bundle', '--branches');
      await expect(
        validateBundle(dir, readFileSync(join(dir, 'extra.bundle')).toString('base64'), second, null)
      ).rejects.toMatchObject({ status: 400 });
      const damaged = Buffer.from(input, 'base64');
      damaged[damaged.length - 1] ^= 1;
      await expect(validateBundle(dir, damaged.toString('base64'), first, null)).rejects.toMatchObject({ status: 400 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
