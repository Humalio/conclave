/**
 * The agent picker (docs/modules.md, Console building blocks: agentPicker): a select of agents with each one's app logo, name and model
 * chip, grouped by team. Reads public/app.js and runs the picker's own code with a small stand-in for the page: the model's short name
 * (and no chip when it is not known), the markup and its hidden input, the keyboard in the open list, and the value a form submits.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');
const cut = (from: string, to: string) => { const i = js.indexOf(from); expect(i, from).toBeGreaterThan(-1); const j = js.indexOf(to, i); expect(j, to).toBeGreaterThan(i); return js.slice(i, j); };
const src = cut('const AP_APPS =', '\ndocument.addEventListener(\'click\', (e) => { const b = e.target.closest?.(\'[data-ap-btn]\')');

type Picker = {
  apModel: (m: unknown) => string; agentPicker: (o: object) => string; agentPickerSet: (id: string, o: object) => void;
  apList: (id: string, cur: string) => string; apKey: (key: string, at: number, labels: string[], ta: { buf: string; t: number }, now: number) => { at: number; ta: { buf: string; t: number }; pick?: boolean } | null;
  apChoose: (id: string, value: string) => void; apChoices: (id: string) => { value: string; label: string }[];
};
/** The picker's code with the page it needs: one hidden input and its button, found by id. */
function load() {
  const events: string[] = [];
  const btn = { innerHTML: '', attrs: {} as Record<string, string>, setAttribute(k: string, v: string) { this.attrs[k] = v; } };
  const input = { value: '', parentNode: { querySelector: () => btn }, dispatchEvent: (e: { type: string }) => { events.push(e.type); return true; } };
  const document = { getElementById: (id: string) => (id === 'pick' ? input : null) };
  class Event { constructor(public type: string) {} }
  const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const ic = (n: string) => `<svg class="i"><use href="#i-${n}"/></svg>`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const p = new Function('document', 'Event', 'esc', 'ic', 'cap', `${src}\nreturn { apModel, agentPicker, agentPickerSet, apList, apKey, apChoose, apChoices };`)(document, Event, esc, ic, cap) as Picker;
  return { p, input, btn, events };
}
const AGENTS = [
  { id: 'a1', label: 'Project A · Coordinator', name: 'Coordinator', client: 'claude', model: 'claude-opus-5-5', team_name: 'Project A' },
  { id: 'a2', label: 'Project A · Researcher', name: 'Researcher', client: 'claude', model: 'opus', team_name: 'Project A' },
  { id: 'a3', label: 'Project A · Benchmark engineer', name: 'Benchmark engineer', client: 'codex', model: 'gpt-5', team_name: 'Project A' },
  { id: 'a4', label: 'Lab · Tester', name: 'Tester', client: 'hermes', model: 'qwen3-coder:30b', team_name: 'Lab' },
  { id: 'a5', label: 'Project A · Reviewer', name: 'Reviewer', client: 'claude', model: null, team_name: 'Project A' },
];
const LOCAL = [{ value: 'local', label: 'Discussion only', note: 'Saved here, no agent is woken', icon: 'chat' }];

describe('the agent picker', () => {
  it("names a model by its short name, and knows no name for a model it doesn't know", () => {
    const { p } = load();
    expect(['claude-opus-5-5', 'sonnet[1m]', 'claude-haiku-4-5', 'claude-fable-5-2', 'gpt-5', 'gpt-5.2-codex', 'gpt-5-mini', 'qwen3-coder:30b', 'Qwen/Qwen2.5-72B']
      .map(p.apModel)).toEqual(['Opus', 'Sonnet', 'Haiku', 'Fable', 'GPT-5', 'GPT-5.2', 'GPT-5 mini', 'Qwen 3', 'Qwen 2.5']);
    for (const m of [null, undefined, '', '  ', 'unknown', 'Unknown', 'default', 'pc_default']) expect(p.apModel(m), String(m)).toBe('');
  });

  it('draws the chosen agent with its app logo, name and model chip, and keeps the value in a hidden input', () => {
    const { p } = load();
    const out = p.agentPicker({ id: 'pick', agents: AGENTS, value: 'a1', extra: LOCAL });
    expect(out).toContain('<input type="hidden" id="pick" name="pick" value="a1">');
    expect(out).toContain('aria-haspopup="listbox" aria-expanded="false" aria-label="Send to: Coordinator, Claude Code, Opus"');
    expect(out).toContain('<span class="ap-logo ap-cl" role="img" aria-label="Claude Code" title="Claude Code"><svg class="i"><use href="#i-app-claude"/></svg></span>');
    expect(out).toContain('<span class="ap-name">Coordinator</span><span class="ap-model top">Opus</span><span class="ap-caret" aria-hidden="true">▾</span>');
    // No value, or one that is not a choice: the first choice.
    expect(p.agentPicker({ id: 'pick', agents: AGENTS, extra: LOCAL })).toContain('value="local"');
    expect(p.agentPicker({ id: 'pick', agents: AGENTS, value: 'gone', extra: LOCAL })).toContain('value="local"');
  });

  it('leaves the model chip out for an agent whose model is not known, and never says Unknown', () => {
    const { p } = load();
    const out = p.agentPicker({ id: 'pick', agents: AGENTS, value: 'a5' });
    expect(out).toContain('aria-label="Send to: Reviewer, Claude Code"');
    expect(out).toContain('<span class="ap-name">Reviewer</span><span class="ap-caret"');
    expect(out).not.toContain('ap-model');
    const list = p.apList('pick', 'a5');
    const row = /<div role="option"[^>]*data-ap-i="3"[\s\S]*?<\/div>/.exec(list)![0];
    expect(row).toContain('Reviewer');
    expect(row).not.toContain('ap-model');
    expect(list).not.toMatch(/unknown/i);
  });

  it('lists Discussion only first with its line, then each team under its heading, with a tick on the chosen one', () => {
    const { p } = load();
    p.agentPicker({ id: 'pick', agents: AGENTS, value: 'a1', extra: LOCAL });
    expect(p.apChoices('pick').map((c) => c.label)).toEqual(['Discussion only', 'Coordinator', 'Researcher', 'Benchmark engineer', 'Reviewer', 'Tester']);
    const list = p.apList('pick', 'a1');
    expect(list.indexOf('Discussion only')).toBeLessThan(list.indexOf('<div class="ap-grp" id="pick-g1">Project A</div>'));
    expect(list).toContain('<span class="ap-n">Discussion only<small>Saved here, no agent is woken</small></span>');
    expect(list).toContain('<div role="group" aria-labelledby="pick-g2"><div class="ap-grp" id="pick-g2">Lab</div>');
    expect(list.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(list).toMatch(/id="pick-o1" data-ap-i="1" aria-selected="true">[\s\S]*?<span class="ap-ck" aria-hidden="true">✓<\/span>/);
    expect(list).toContain('<span class="ap-logo ap-cx" role="img" aria-label="Codex" title="Codex">');
    expect(list).toContain('<span class="ap-logo ap-hm" role="img" aria-label="Hermes" title="Hermes">');
    expect(list).toContain('<span class="ap-model">GPT-5</span>');
    expect(list).toContain('<span class="ap-model">Qwen 3</span>');
    // An app the console has no logo for gets the plain one, named by its client.
    p.agentPicker({ id: 'pick', agents: [{ id: 'x', label: 'X', client: 'aider', model: 'gpt-5' }] });
    expect(p.apList('pick', 'x')).toContain('<span class="ap-logo ap-no" role="img" aria-label="Aider" title="Aider"><svg class="i"><use href="#i-bot"/></svg></span>');
  });

  it('moves through the open list with the arrow keys, Home, End and type-ahead, and chooses with Enter or Space', () => {
    const { p } = load();
    const labels = ['Discussion only', 'Coordinator', 'Researcher', 'Benchmark engineer', 'Reviewer', 'Tester'];
    const t0 = { buf: '', t: 0 };
    expect(p.apKey('ArrowDown', 1, labels, t0, 1000)).toEqual({ at: 2, ta: t0 });
    expect(p.apKey('ArrowDown', 5, labels, t0, 1000)!.at).toBe(5);
    expect(p.apKey('ArrowUp', 0, labels, t0, 1000)!.at).toBe(0);
    expect(p.apKey('End', 1, labels, t0, 1000)!.at).toBe(5);
    expect(p.apKey('Home', 4, labels, t0, 1000)!.at).toBe(0);
    expect(p.apKey('Enter', 3, labels, t0, 1000)).toEqual({ at: 3, ta: t0, pick: true });
    expect(p.apKey(' ', 3, labels, t0, 1000)!.pick).toBe(true);
    // Type-ahead: "r" goes to the next name with r, again to the one after; "re" typed fast finds Researcher from Coordinator.
    const r1 = p.apKey('r', 1, labels, t0, 1000)!;
    expect(r1.at).toBe(2);
    expect(p.apKey('r', r1.at, labels, { buf: '', t: 0 }, 5000)!.at).toBe(4);
    const r2 = p.apKey('e', r1.at, labels, r1.ta, 1200)!;
    expect(r2).toEqual({ at: 2, ta: { buf: 're', t: 1200 } });
    expect(p.apKey('v', r2.at, labels, r2.ta, 1300)!.at).toBe(4);
    // Space while typing is part of the name, not a choice.
    expect(p.apKey(' ', 3, labels, { buf: 'benchmark', t: 1000 }, 1100)!.pick).toBeUndefined();
    // Tab and Esc are the sheet's.
    expect(p.apKey('Tab', 1, labels, t0, 1000)).toBeNull();
    expect(p.apKey('Escape', 1, labels, t0, 1000)).toBeNull();
  });

  it('a choice sets the hidden input the form submits, redraws the button, and fires change only when it changed', () => {
    const { p, input, btn, events } = load();
    p.agentPicker({ id: 'pick', agents: AGENTS, value: 'local', extra: LOCAL });
    input.value = 'local';
    p.apChoose('pick', 'a3');
    expect(input.value).toBe('a3');
    expect(events).toEqual(['change']);
    expect(btn.attrs['aria-label']).toBe('Send to: Benchmark engineer, Codex, GPT-5');
    expect(btn.innerHTML).toContain('<span class="ap-name">Benchmark engineer</span><span class="ap-model">GPT-5</span>');
    p.apChoose('pick', 'a3');
    expect(events).toEqual(['change']);
    // New agents (the idea got its project): the picker is drawn again with them and the value given.
    p.agentPickerSet('pick', { agents: AGENTS.slice(0, 1), extra: LOCAL, value: 'a1' });
    expect(input.value).toBe('a1');
    expect(btn.attrs['aria-label']).toBe('Send to: Coordinator, Claude Code, Opus');
    // A value that is no longer a choice falls back to the first.
    p.agentPickerSet('pick', { value: 'a4' });
    expect(input.value).toBe('local');
  });

  it('opens as a listbox in a sheet (a popover on a desktop, a bottom sheet on a phone) and closes back to its button', () => {
    const open = cut('function apOpen(btn) {', '\ndocument.addEventListener(\'click\'');
    expect(open).toContain('role="listbox" tabindex="0" aria-label=');
    expect(open).toContain('class="sheet-list ap-list"'); // openSheet keeps a .sheet-list under its button on a desktop
    expect(open).toContain("anchor: btn, cls: 'ap-sheet', align: 'start', onClose: () => btn.setAttribute('aria-expanded', 'false')");
    expect(open).toContain("lb.setAttribute('aria-activedescendant', opts[at].id)");
    expect(js).toContain("document.addEventListener('keydown', (e) => { const b = e.target.closest?.('[data-ap-btn]'); if (b && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))");
  });

  it('draws the logos as plain marks in the icon set, in each app\'s colour, and the strongest tier with the accent chip', () => {
    for (const app of ['claude', 'codex', 'hermes']) expect(html).toMatch(new RegExp(`<symbol id="i-app-${app}" viewBox="0 0 24 24">`));
    expect(css).toContain('.ap-cl{background:#d97757;color:#fff}');
    expect(css).toContain('.ap-model.top{background:var(--accent-soft);color:var(--accent-t)}');
    expect(css).toContain('@media (pointer:coarse){.ap-btn,.ap-opt{min-height:var(--h-touch)}}');
  });
});
