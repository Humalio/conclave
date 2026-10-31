/**
 * Vault > Access (public/app.js): one None / Read / Write switch per agent that writes one folder's rule through
 * PUT /keys/:id/path-rule, the agent's name opens its key's Access tab, and the phone layout keeps touch targets.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

describe('the Vault Access switch', () => {
  it('reads each agent\'s real access and writes one folder\'s rule', () => {
    expect(js).toContain("'/access?path='");
    expect(js).toContain("/path-rule'");
    expect(js).toContain("['none', 'None'], ['read', 'Read'], ['write', 'Write']");
    expect(js).toContain('data-vlevel');
  });
  it('shows a switch for one active key or several (Mixed when they differ), disables Write for a reader and opens the Permissions tab of the agent at this folder by the name', () => {
    expect(js).toContain('vaSwitchHtml(a, a');
    expect(js).toContain('A vault reader only reads');
    expect(js).toContain('data-ses-tab="${esc(id)}|permissions|${encodeURIComponent(state.path)}"');
    expect(js).toContain('keys: one switch for all');
    expect(js).toContain("'/agents/' + encodeURIComponent(sw.dataset.vagentAll) + '/path-rule'");
    expect(js).toContain('va-mixed');
  });
  it('explains a refusal or an inherited level under the row', () => {
    expect(js).toContain('class="va-why" role="status"');
    expect(js).toContain('Still ${r.effective_level} from');
  });
  it('keeps the switch full width with touch-sized buttons on a phone', () => {
    const phone = css.slice(css.indexOf('@media (max-width:767px)'));
    expect(phone).toContain('.va-sw{width:100%}');
    expect(phone).toContain('.va-sw button{min-height:var(--h-touch)}');
  });
});
