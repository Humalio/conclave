/** Team settings → Modules (modules design, M6): static, reads public/app.js. The behaviour is in module-team.test.ts. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

describe('team settings: Modules', () => {
  it('shows every module as follow-the-hub or off for the team, and a hub-off module as off', () => {
    const i = js.indexOf('const teamModulesHtml'), h = js.slice(i, js.indexOf('VIEWS.tsettings = async', i));
    expect(h).toContain("tsCard('<h3>Modules</h3>'");
    expect(h).toContain("{ cls: 'ts-mods', label: 'Modules' }");
    expect(h).toContain("['inherit', 'Follow the hub'], ['off', 'Off for this team']");
    expect(h).toContain('m.hub_on ?');
    expect(h).toContain("pill('Off on the hub', 'muted')");
    expect(h).toContain('its members lose its tools and instructions');
  });
  it('loads the list with the settings, draws it after How it works, and saves a change at once', () => {
    const v = js.slice(js.indexOf('VIEWS.tsettings = async'), js.indexOf('/* Project settings → Tags'));
    expect(v).toContain("api(tp + '/modules')");
    expect(v).toContain('<h4 class="overline">How it works</h4>${teamWorkflow(t, mg)}</section>${teamModulesHtml(tmods)}');
    expect(v).toContain("'PUT', { mode: b.dataset.tmode }");
    // A change redraws only the Modules section: no page reload that would drop an unsaved edit elsewhere.
    const h = v.slice(v.indexOf("const bindTmods"), v.indexOf('bindTmods();\n'));
    expect(h).toContain("box.innerHTML = teamModulesInner(r.modules)");
    expect(h).not.toContain("openD(");
  });
});
