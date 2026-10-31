/**
 * The vault preview shows the whole text file (up to 1 MB). Over 256 KB the console shows the first part with a
 * "Show the whole file" button, and a link to a heading asks for the whole file at once. Static, like console-section-tabs.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

describe('vault preview in full', () => {
  it('never says the file was cut at 24 KB', () => {
    expect(js).not.toContain('Showing the first 24 KB');
  });
  it('asks for the whole file when it was asked for before or the link points at a heading', () => {
    expect(js).toContain("(VAULT_FULL.has(path) || anchor ? '&full=1' : '')");
    expect(js).toContain('api(vaultPreviewUrl(state.path, state.anchor))');
    expect(js).toContain('api(vaultPreviewUrl(path, MU.anchor))');
  });
  it('shows Show the whole file in both views and loads the rest on click', () => {
    expect(js).toContain('Show the whole file</button>');
    expect(js).toContain("vaultMoreBtn('vaWhole')");
    expect(js).toContain("vaultMoreBtn('muMore')");
    expect(js).toContain("VAULT_FULL.add(state.path); openD('vault', state, true);");
    expect(js).toContain('VAULT_FULL.add(f.path); muRoute();');
  });
});
