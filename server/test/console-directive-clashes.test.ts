/**
 * Clash hints on a rule's page and See as one agent (docs/directives.md, Operator). The rule's page lists what it
 * overrides and what overrides it, each with Open, and Remove link for an operator's link; a link whose hint is hidden
 * stays listed. Overrides… is offered to admins on a rule narrower than the hub, and says agents still get both.
 * dirAgentPane turns GET /api/agents/:id/directives into rows for the Directives screen's row renderer. Static, like
 * console-directive-detail.test.ts: it reads public/app.js and renders the pieces with their own helpers and stubs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const decl = (head: string) => {
  const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1);
  const rest = js.slice(i + head.length), m = /\n(?=const |function |async function |let |\/\*|\/\/|VIEWS\.)/.exec(rest);
  return js.slice(i, i + head.length + (m ? m.index : rest.length));
};
const helpers = ['const esc = ', 'const ic = ', 'const plural = ', 'const raw = ', 'const txt = ', 'const safeHref = ', 'function row(', 'const overline = ', 'const cap = ', 'const sec = ',
  'const DIR_CATS = ', 'const DIR_CAT_LABEL = ', 'const DIR_READ = ', 'function dirClashSection(', 'async function dirAgentPane('].map(decl).join('\n');
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const make = (stubs: Record<string, unknown>) => new Function(...Object.keys(stubs), `${helpers}\nreturn { dirClashSection, dirAgentPane };`)(...Object.values(stubs));

const DETAIL = {
  overrides: [{ id: 'dir_hub', title: 'Keep replies short', scope_kind: 'hub', scope_label: 'all agents', how: 'link' }],
  overridden_by: [{ id: 'dir_me', title: 'Explain every step', scope_kind: 'agent', scope_label: 'agent scribe', how: 'title' }],
  override_links: [{ overrides_id: 'dir_hub', title: 'Keep replies short', note: 'Steps matter here', shown: true },
    { overrides_id: 'dir_proj', title: 'Cite sources', note: null, shown: false }],
};

describe('clash hints on a rule\'s page', () => {
  const { dirClashSection } = make({ pill: () => '', dirRead: () => '' });
  it('lists what it overrides and what overrides it, each with Open, and Remove link on links for admins only', () => {
    const h = dirClashSection(DETAIL, true) as string;
    expect(h).toContain('Clashes · 3');
    expect(h).toContain('Overrides &quot;Keep replies short&quot;');
    expect(h).toContain('All agents · Overrides link · Steps matter here');
    expect(h).toContain('Overridden here by &quot;Explain every step&quot;');
    expect(h).toContain('Agent scribe · Same title');
    expect(h).toContain('<a class="btn sm tdir-act" href="#directive/dir_me">Open</a>');
    // The winner's row is the accent one; a link whose hint is hidden stays listed, faded, with Remove link.
    expect(h).toContain('dir-clash-row win');
    expect(h).toMatch(/dir-clash-row off[\s\S]*Not shown now: this rule is no longer more specific, or no agent gets both[\s\S]*data-dov-rm="dir_proj"/);
    expect(h.match(/data-dov-rm=/g)).toHaveLength(2);
    expect(dirClashSection(DETAIL, false)).not.toContain('data-dov-rm');
    // No button inside a link: every row is a div.
    expect(h).not.toMatch(/<a class="lrow/);
    expect(dirClashSection({}, true)).toBe('');
  });

  it('the rule page offers Overrides… to admins below the hub level, and removes a link through the overrides route', () => {
    const d = decl('async function dirDetail(arg, agf = null) {');
    expect(d).toContain("const canOv = active && !pending && adm && d.scope_kind !== 'hub'");
    expect(d).toContain("canOv ? { label: 'Overrides…', icon: 'link', fn: () => overrides() } : null");
    expect(d).toContain('+ kept + (active ? dirClashSection(x, adm) : \'\')');
    expect(d).toContain("api(`${dp}/overrides/${encodeURIComponent(b.dataset.dovRm)}`, 'DELETE')");
  });

  it('Overrides… offers only less specific rules, says a link changes nothing for agents, and leads to the exemption sheet', () => {
    const s = decl('async function dirOverridesSheet(d, links, anchor, onDone) {');
    expect(s).toContain('DIR_RANK[o.scope_kind] > DIR_RANK[d.scope_kind] && !have.has(o.id)');
    expect(s).toContain('Agents still get both; the more specific one wins where they disagree. To keep the other off these agents, <button type="button" class="lnk" id="dovEx" disabled>add an exemption</button>.');
    expect(s).toContain("post(`/directives/${encodeURIComponent(d.id)}/overrides`, { overrides_id: o, note: fbVal(s, 'dovN') || null })");
    expect(s).toContain('dirKeepOffSheet(o.directive, o.exemptions || [], ex, onDone)');

  });

  it('styles the winner in accent and a hidden link faded', () => {
    expect(css).toContain('.dir-clash-row.win .lrow-title{color:var(--accent-t)}');
    expect(css).toContain('.dir-clash-row.off{opacity:.6}');
  });
});

describe('see as one agent', () => {
  const VIEW = {
    directives: [
      { id: 'dir_a', title: 'Own rule', version: 1, precedence: 1, scope_kind: 'agent', scope_label: 'agent scribe', read: 'unread', acked_version: null, category: null, overrides: [], overridden_by: [] },
      { id: 'dir_t', title: 'Short replies', version: 3, precedence: 2, scope_kind: 'team', scope_label: 'team Northwind', read: 'outdated', acked_version: 2, category: 'tokens',
        overrides: [{ id: 'dir_h', title: 'Short replies', scope_kind: 'hub', scope_label: 'all agents', how: 'title' }], overridden_by: [] },
      { id: 'dir_h', title: 'Short replies', version: 1, precedence: 3, scope_kind: 'hub', scope_label: 'all agents', read: 'current', acked_version: 1, category: null,
        overrides: [], overridden_by: [{ id: 'dir_t', title: 'Short replies', scope_kind: 'team', scope_label: 'team Northwind', how: 'title' }] },
    ],
    exempted: [{ id: 'dir_x', title: 'Log every call', scope_kind: 'hub', scope_ref: null, category: 'process', scope_label: 'all agents', exemption: { id: 'dex_1', kind: 'team', ref: 'team_e', label: 'team Northwind' } }],
  };
  it('rows come in the agent\'s order with its precedence, read state, scope and clash hints; kept-off rules follow, unnumbered', async () => {
    const calls: string[] = [];
    const { dirAgentPane } = make({ api: async (p: string) => { calls.push(p); return VIEW; }, AG: () => ({ label: 'scribe' }), pill: () => '', dirRead: () => '' });
    const p = await dirAgentPane('ag_1');
    expect(calls).toEqual(['/agents/ag_1/directives']);
    expect(p.head).toBe('scribe');
    expect(p.sub).toBe('The 3 rules scribe follows, numbered in the order it applies them; 2 not read at the current version; 1 rule kept off it.');
    // The rules it follows in its order with its numbers, then the kept-off rule, unnumbered.
    expect(p.rows.map((r: { id: string; precedence: number | null }) => [r.id, r.precedence])).toEqual([['dir_a', 1], ['dir_t', 2], ['dir_h', 3], ['dir_x', null]]);
    expect(p.rows[0]).toMatchObject({ scope_kind: 'agent', own: true, inherited: '', meta: 'Only this agent', read: 'unread', on: true, kept: null });
    expect(p.rows[1]).toMatchObject({ inherited: 'team Northwind', own: false, meta: 'From team Northwind · read v2 of v3', read: 'outdated', category: 'tokens', overrides: [expect.objectContaining({ id: 'dir_h' })] });
    expect(p.rows[2]).toMatchObject({ meta: 'From all agents', read: 'current', overridden_by: [expect.objectContaining({ id: 'dir_t' })] });
    // A kept-off row names the exemption's target and carries it for Apply again (dirSwitch).
    expect(p.rows[3]).toMatchObject({ on: false, scope_kind: 'hub', category: 'process', meta: 'Kept off team Northwind', kept: { id: 'dex_1', label: 'team Northwind', own: false } });
  });
  it('the screen draws one agent\'s view with its own numbers, the read state, and a clash line per hint', () => {
    expect(decl('function dirMainHtml(f, M) {')).toContain("n: M.agent ? d.precedence ?? '' : d.on ? ++n : ''");
    const rr = decl('function dirRuleRow(d, ctx = {}) {');
    expect(rr).toContain("d.read ? `<span class=\"dir-reach\">${d.kept ? 'Kept off' : DIR_READ[d.read][0]}</span>`");
    expect(rr).toContain("...(d.overrides || []).map((o) => ['win', 'Overrides', o,");
    expect(rr).toContain("...(d.overridden_by || []).map((o) => ['', 'Overridden here by', o, ''])");
    expect(decl('function dirShape(d, { inherited = \'\', retired = false } = {}) {')).toContain('overrides: d.overrides || [], overridden_by: d.overridden_by || [] };');
    expect(decl('function dirAgentBox(f) {')).toContain('data-dagent aria-haspopup="dialog">${ic(\'user\')}See as one agent</button>');
    expect(js).toContain('<option value="agent:">See as one agent…</option>');
    expect(js).toContain("const asAgent = (anchor) => dirAgentPick(anchor, (id) => go({ sc: 'agent:' + id, c: '' }));");
    expect(css).toContain('.dir-clash.win{color:var(--accent-t)}');
  });
  it('says so when no rule is in force', async () => {
    const { dirAgentPane } = make({ api: async () => ({ directives: [], exempted: [] }), AG: () => ({ label: 'idle' }), pill: () => '', dirRead: () => '' });
    expect((await dirAgentPane('ag_2')).sub).toBe('No rule is in force for idle.');
  });
});
