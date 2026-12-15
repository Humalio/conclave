/**
 * The run image leaves out pdfjs-dist's optional native canvas package (the hub never uses it). The Dockerfile installs without
 * optional packages and fails the image build if the package is present, so every deploy is the same and needs no hand step.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repo = join(process.cwd(), '..');

describe('the image leaves out the native canvas package', () => {
  const docker = readFileSync(join(repo, 'Dockerfile'), 'utf8');
  it('removes the native canvas package after the prune, and keeps the other optional packages', () => {
    expect(docker).toContain('npm prune --omit=dev && rm -rf node_modules/@napi-rs/canvas*');
    expect(docker).not.toContain('--omit=optional');
  });
  it('fails the image build if @napi-rs/canvas is in the run image', () => {
    expect(docker).toContain('RUN test ! -e node_modules/@napi-rs/canvas');
  });
  it('keeps pdfjs-dist, and its native package stays optional in the lockfile', () => {
    const pkg = JSON.parse(readFileSync(join(repo, 'server', 'package.json'), 'utf8'));
    expect(pkg.dependencies['pdfjs-dist']).toBeTruthy();
    const lock = JSON.parse(readFileSync(join(repo, 'server', 'package-lock.json'), 'utf8'));
    expect(lock.packages['node_modules/@napi-rs/canvas'].optional).toBe(true);
  });
});
