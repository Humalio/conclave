import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

describe('Settings has a gear, not the shield', () => {
  it('the sprite has i-gear, drawn on the 24x24 grid like the others', () => {
    expect(html).toMatch(/<symbol id="i-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"\/>/);
  });

  it('the rail, the page title and the phone menu use it, and the request badge stays', () => {
    expect(html).toMatch(/data-go="security"[^>]*><svg class="i"><use href="#i-gear"\/><\/svg><i class="bdg" data-request-badge hidden>/);
    expect(html).toContain('<h2 id="securityTitle"><svg class="i"><use href="#i-gear"/></svg>Settings</h2>');
    expect(html).toMatch(/<button data-go="security"><svg class="i"><use href="#i-gear"\/><\/svg><span class="bnav-label">Settings<\/span><i class="bdg" data-request-badge hidden>/);
  });

  it('the shield stays for permissions', () => {
    expect(html).toContain('<symbol id="i-shield"');
    expect(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')).toContain("['permissions', 'Permissions', 'shield']");
  });
});
