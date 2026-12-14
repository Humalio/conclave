/** Settings detail panels leave out what is empty: no "Tools · 0" or "Agents · 0" heading with a "No …" sentence under it. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const js = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'app.js'), 'utf8');
const from = (a: string, n = 1800) => { const i = js.indexOf(a); expect(i, a).toBeGreaterThan(-1); return js.slice(i, i + n); };

describe('empty sections are hidden', () => {
  it('a module\'s details show Tools, Agents, Screens and Data only when it has some', () => {
    const d = from("box.innerHTML = `\${d.folder ? kv('Version'");
    expect(d).toContain("${d.tools.length ? `${overline('Tools', d.tools.length)}");
    expect(d).toContain("${d.agents.length ? overline('Agents using it, last 7 days', d.agents.length)");
    expect(d).toContain("${d.records ? kv('Data'");
    expect(d).toContain("${d.nav.length || d.screens.length ? kv('Screens'");
    for (const gone of ['No tools of its own', 'No agent has called', 'None of its own']) expect(js, gone).not.toContain(gone);
  });
  it('a PC page has no empty Teams card, and no "· 0" or "No …" line in its Agents and App keys cards', () => {
    expect(js).toContain("const tmCard = !tm.length ? ''");
    expect(js).toContain("const agCard = !agAll.length ? (on ? agEmpty : '') :"); // an active PC with no agents gets the dashed Add the first agent card
    expect(js).toContain("kd(`App keys${apps.length ? ` · ${apps.length}` : ''}`");
    for (const gone of ['No agents on this PC yet', 'No app keys', 'No team has an agent on this PC']) expect(js, gone).not.toContain(gone);
  });
});
