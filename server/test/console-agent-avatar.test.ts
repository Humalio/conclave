/**
 * One avatar for an agent everywhere in the console (agAv in app.js): the logo of the app it runs on, from the set the Send to
 * picker and Take to the Conclave use, when the hub knows it; its initials when not; the status dot kept where the place shows
 * one. People keep their initials.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 3); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i) + 1); };

// Invented agents: one on Claude Code, one on Codex, one with no app recorded (Claude Code, as in the hub).
const agents = [{ id: 'ag_1', label: 'Harbour Lead', client: 'claude' }, { id: 'ag_2', label: 'Quay Builder', client: 'codex' }, { id: 'ag_3', label: 'Tide Scout', client: null }];
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const agAv = new Function('AG', 'agLabel', 'ic', 'esc', `${line('const AP_APPS = ')}${line('const initials = ')}${fn('function agAv(')}\nreturn agAv;`)(
  (id: string) => agents.find((a) => a.id === id), (id: string) => id, (n: string) => `<svg class="i"><use href="#i-${n}"/></svg>`, esc,
) as (agent: unknown, o?: Record<string, unknown>) => string;

describe('the agent avatar', () => {
  it('shows the app logo on its tile for a known app, named for a screen reader with the app in the tooltip', () => {
    expect(agAv('ag_1')).toBe('<span class="av lg ag-logo ap-cl" role="img" aria-label="Harbour Lead, Claude Code" title="Harbour Lead · Claude Code"><svg class="i"><use href="#i-app-claude"/></svg></span>');
    expect(agAv('ag_2')).toContain('class="av lg ag-logo ap-cx"');
    expect(agAv('ag_2')).toContain('#i-app-codex');
    // An agent passed in whole (a session's agent) carries its own app.
    expect(agAv({ id: 'ag_9', label: 'Berth Agent', client: 'hermes' })).toContain('class="av lg ag-logo ap-hm"');
  });

  it('takes Claude Code for a known agent with no app recorded, as the hub does', () => {
    expect(agAv('ag_3')).toContain('class="av lg ag-logo ap-cl"');
    expect(agAv({ id: 'ag_3', label: 'Tide Scout', client: null })).toContain('#i-app-claude');
  });

  it('falls back to the initials when the app is not known', () => {
    expect(agAv({ id: 'ag_8', label: 'Tide Scout' })).toBe('<span class="av lg" role="img" aria-label="Tide Scout" title="Tide Scout">TS</span>');
    expect(agAv({ id: 'ag_x', label: 'Night Watch', client: 'other' })).toBe('<span class="av lg" role="img" aria-label="Night Watch" title="Night Watch">NW</span>');
    expect(agAv('ag_8')).not.toContain('<svg');
  });

  it('keeps the status dot where the place shows one, with its tooltip, and none where it does not', () => {
    expect(agAv('ag_1', { st: 'on', tip: 'Logged in' })).toContain('</svg><i class="st on" title="Logged in"></i></span>');
    expect(agAv({ id: 'ag_8', label: 'Tide Scout' }, { st: '' })).toBe('<span class="av lg" role="img" aria-label="Tide Scout" title="Tide Scout">TS<i class="st"></i></span>');
    expect(agAv('ag_2', { st: 'on warn' })).toContain('<i class="st on warn"></i>');
    expect(agAv('ag_1')).not.toContain('class="st');
  });

  it('draws the small face for stacks, hidden from screen readers where the name is said beside it, and a button face', () => {
    expect(agAv({ id: 'ag_8', label: 'Tide Scout' }, { small: true, hidden: true })).toBe('<span class="av" aria-hidden="true" title="Tide Scout">TS</span>');
    expect(agAv('ag_1', { small: true, tag: 'button', attrs: ' type="button" data-ses="ag_1"' }))
      .toBe('<button class="av ag-logo ap-cl" title="Harbour Lead · Claude Code" type="button" data-ses="ag_1"><svg class="i"><use href="#i-app-claude"/></svg></button>');
  });

  it('takes the initials from a short name and says the full one', () => {
    expect(agAv({ id: 'ag_8', label: 'Scout' }, { full: 'Tide Scout' })).toBe('<span class="av lg" role="img" aria-label="Tide Scout" title="Tide Scout">SC</span>');
  });

  it('escapes the name', () => {
    expect(agAv({ id: 'ag_7', label: '<b>Odd</b> "name"' })).toContain('aria-label="&lt;b&gt;Odd&lt;/b&gt; &quot;name&quot;"');
  });

  it('sizes the logo for the 32 px and the 24 px tile', () => {
    // White on the app's tile, as in the Send to picker (.av alone would draw it in the accent colour).
    expect(css).toContain('.av.ag-logo{color:#fff}');
    expect(css).toContain('.av.ag-logo .i{width:16px;height:16px}');
    expect(css).toContain('.av.ag-logo:not(.lg) .i{width:14px;height:14px}');
  });
});

describe('the places that show an agent use it', () => {
  it('Settings → Agents and Sessions, with the logged-in dot', () => {
    expect(fn('function sesCard(')).toContain("const lead = agAv(a, { st: s.live ? 'on' : '', tip: loginTip(s.live, wakeBlockOf(a.id)) });");
  });
  it("a team's Members card, with the live and stalled dot", () => {
    expect(js).toContain("row({ cls: 'tp-mem', lead: agAv({ ...(s?.agent || {}), id: m.agent_id, label: name || '?' }, { st: [s?.live ? 'on' : '', m.stalled ? 'warn' : ''].filter(Boolean).join(' ') })");
  });
  it('Vault → Who can reach it', () => {
    expect(fn('function vaItem(')).toContain('const lead = agAv(id);');
  });
  it("a PC's Agents card, instead of the robot icon", () => {
    expect(js).toContain('const agRow = (a, i) => row({ lead: agAv({ id: a.agent_id, label: a.label }), title: a.label,');
  });
  it('reads the agents list on the vault and PC screens, so the apps are known when they draw', () => {
    expect(js).toContain("pc: ['keys', 'pcs', 'enrolments', 'agents'], vault: ['agents'],");
  });
  it('leaves no agent drawn as initials or the robot icon; people and chats keep theirs', () => {
    for (const old of ["initials(agLabel(", "initials(a.label", "initials(m.label || m.agent_id", "lead: ic('bot'), title: a.label", "<span class=\"tm-ico\">${ic('bot')}</span>"])
      expect(js, old).not.toContain(old);
    // A person keeps their initials: in Vault → Who can reach it, and a room's members who are not agents.
    expect(js).toContain('${esc(muIni(p))}');
    expect(js).toMatch(/mem\.map\(\(m\) => m\.agent_id \? agAv\(.*: `<span class="av"/);
  });
});
