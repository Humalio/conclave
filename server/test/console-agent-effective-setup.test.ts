import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const view = js.slice(js.indexOf('function agentSetupView('), js.indexOf('VIEWS.ses = async'));
const esc = (x: string) => String(x).replaceAll('<', '&lt;');
const stubs = {
  S: { keys: [] }, esc, cap: (x: string) => x, obTr: (x: string) => x === 'worker' ? 'Contributor' : x,
  obClient: (x: string) => x, kv: (k: string, v: string) => k + '/' + v, row: (r: { title: string; meta: string }) => r.title + '/' + r.meta,
  overline: (x: string) => x, dt: String, briefRoleRows: () => '', briefCardBody: (b: { text: string }) => esc(b.text),
  agLay: (c: { html: (attrs: string) => string }[]) => c.map(c => c.html('')).join('\n'),
};
const render = new Function(...Object.keys(stubs), view + '\nreturn agentSetupView;')(...Object.values(stubs));
const d = { agent: { id: 'a', label: 'Seat' }, logins: [], playbooks: [{ role: 'worker', team_id: 't', team_name: 'Current team' }, { role: 'coordinator', team_id: 'former', team_name: 'Former team' }] };
const brief = { version: 'current', text: 'Updated text', delivered_version: 'previous', items: [] };
const card = (_i: string, title: string, body: string) => () => title + '\n' + body;
describe('Effective setup', () => {
  it('distinguishes confirmed content, unavailable past versions and the current hub text', () => {
    const show = (delivered_text: string | null) => render(d, { ...brief, delivered_text }, [], [{ id: 't' }], [], null, [], card);
    expect(show('<old text>')).toContain('&lt;old text>');
    expect(show(null)).toContain('no saved text for this version');
    expect(show(null)).toContain('Updated text');
    expect(show(null)).toContain('Current team/Contributor');
    expect(show(null)).not.toContain('Former team');
  });
  it('shows conflicting vault-root levels separately for each active key', () => {
    const vault = { session_keys: [{ id: 'x', label: 'Reader', status: 'active' }, { id: 'y', label: 'Writer', status: 'active' }, { id: 'old', label: 'Expired', status: 'expired' }],
      keys: [{ key_id: 'x', level: 'read' }, { key_id: 'y', level: 'write' }] };
    const html = render(d, brief, [], [], [], vault, [{ tool: 'Edit', path: 'report.tex' }], card);
    expect(html).toContain('Reader/read');
    expect(html).toContain('Writer/write');
    expect(html).not.toContain('Expired');
    expect(html).toContain('Edit/report.tex');
  });
});
