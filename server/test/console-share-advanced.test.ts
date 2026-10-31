/**
 * Console wording and doors (public/app.js, index.html): Share on every vault folder, Settings > Agent file transfers,
 * Read and Write as the only right names, and the key page's Access, Tools and Rules under one Advanced tab.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

describe('console doors and names', () => {
  it('shows the optional Share action on each folder, desktop and phone, when registered', () => {
    expect(js).toContain('id="vaShare"');
    expect(js).toContain("{ label: 'Share', icon: 'user', fn: () => vaultShare()?.(vpRel(state.path)");
    expect(js.match(/!state\.file && vaultShare\(\) \?/g)?.length).toBe(2);
    expect(js).toContain("const sh = $('#vaShare')");
  });
  it('calls Settings > Shares "Agent file transfers" and keeps the route', () => {
    expect(html.match(/data-go="shares"[^>]*>(?:<svg[^>]*><use[^>]*\/><\/svg>)?Agent file transfers</g)?.length).toBe(2);
    expect(js).toContain("navRoot('Agent file transfers')");
  });
  it('names the rights Read and Write only', () => {
    expect(js).not.toMatch(/Contribute/);
    expect(js).toContain("'fs.update': 'Write'");
    expect(js).not.toContain('Agents show Edit');
  });
  it('merges the key page raw tabs into Advanced and redirects the old tab names', () => {
    expect(js).toContain("['advanced', 'Advanced', 'sl']");
    expect(js).not.toContain("['reach', 'Tools'");
    expect(js).toContain("const KEY_ADV = { access: 'Folder rules', reach: 'Tools', rules: 'Rules and versions' }");
    expect(js).toContain("const tabN = KEY_ADV[tab] ? 'advanced' : tab;");
    expect(js).toContain('Most changes are easier on Vault → Access or on the agent');
  });
});
