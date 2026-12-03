/**
 * Requests (docs/design-guidelines.md, Requests): the line drawn for each request, the inline answer, the filter chips and their
 * counts, and the Ask bar's paused-team note. The pure helpers in public/asks.js run here directly; the view runs with stubs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain browser module, no types
import { rqLine, rqSeg, rqTag, rqCounts, rqMatch, rqSort, rqFanW, rqPlain, rqCut, rqVia, RQ_FILTERS, createAsksView, rqShort, rqCommon } from '../public/asks.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const now = Date.UTC(2026, 11, 2, 15, 0, 0), m = 60_000;
const task = (id: string, status: string, at: number, phase = 'working') => ({ type: 'task', id, title: 'Task ' + id, status, created_at: at, updated_at: at, assignee: 'agt_' + id, assignee_label: 'Dev ' + id, phase });
const req = (o: Record<string, unknown> = {}) => ({ id: 'rq_1', team_id: 'team_a', team_name: 'Builders', agent_id: 'agt_lead', agent_label: 'Lead', text: 'Can we run the demo on the plant PC?',
  created_at: now - 60 * m, updated_at: now - 10 * m, closed_at: null, state: 'working', reason: null, needs_you: [], items: [], ...o });

describe('the request line', () => {
  it('draws a linear request: the ask, its items in time order, solid up to now, dashed to the outcome', () => {
    const q = req({ items: [{ type: 'report', id: 'sr_1', title: 'Both run', status: 'filed', created_at: now - 20 * m }, { type: 'reply', id: 'rp_1', title: 'On it', status: 'reply', created_at: now - 50 * m }] });
    const l = rqLine(q);
    expect(l.mode).toBe('open');
    expect(l.fork).toBeNull();
    expect(l.stops.map((s: { kind: string }) => s.kind)).toEqual(['ask', 'reply', 'report']);
    expect(l.outcome.state).toBe('ahead');
    expect(rqSeg(l.mode, l.stops[1])).toBe('solid');
    expect(rqSeg(l.mode, l.outcome)).toBe('dashed');
  });
  it('keeps one task on the line and forks two tasks into branches that meet at the outcome', () => {
    expect(rqLine(req({ items: [task('t1', 'doing', now - 30 * m)] })).fork).toBeNull();
    const l = rqLine(req({ items: [{ type: 'reply', id: 'rp', title: 'Split in two', status: 'reply', created_at: now - 55 * m }, task('t1', 'review', now - 50 * m, 'review'), task('t2', 'doing', now - 40 * m)] }));
    expect(l.stops.map((s: { kind: string }) => s.kind)).toEqual(['ask', 'reply']);
    expect(l.fork.branches.map((s: { id: string }) => s.id)).toEqual(['t1', 't2']);
    expect(l.fork.more).toBe(0);
    expect(l.fork.branches[0].sub).toBe('Dev t1 · review');
    expect(l.fork.branches[1].state).toBe('now');
  });
  it('shows three of five branches and "+2 more"', () => {
    const l = rqLine(req({ items: [1, 2, 3, 4, 5].map((i) => task('t' + i, i === 1 ? 'done' : 'open', now - (50 - i) * m)) }));
    expect(l.fork.branches).toHaveLength(3);
    expect(l.fork.more).toBe(2);
    expect(l.fork.branches[0].state).toBe('done');
  });
  it('fans branches out over a width in proportion to their drop, so each leaves the trunk in its own S-curve', async () => {
    expect([2, 3, 4, 5].map(rqFanW)).toEqual([48, 72, 96, 96]);
    const two = await createAsksView(stubUi([req({ id: 'rq_2', state: 'working', items: [task('t1', 'review', now - 40 * m), task('t2', 'doing', now - 30 * m)] })])).asks('');
    expect(two.b).toContain('style="--ql-n:2;--ql-fw:48px"');
    expect(two.b).toContain('width="48" height="56" viewBox="0 0 48 56"');
    expect(two.b).toContain('<path d="M0 8 C24 8 24 48 48 48"/>');
    const five = await createAsksView(stubUi([req({ id: 'rq_5', state: 'working', items: [1, 2, 3, 4, 5].map((i) => task('t' + i, 'doing', now - (50 - i) * m)) })])).asks('');
    // Three branches and "+2 more": four curves over 96 px, the last dropping 120 px.
    expect(five.b).toContain('style="--ql-n:4;--ql-fw:96px"');
    expect(five.b).toContain('<path d="M0 8 C48 8 48 128 96 128"/>');
  });
  it('ends a waiting request in a pause stop on a dotted line, with the reason', () => {
    const l = rqLine(req({ state: 'waiting', reason: 'team_paused' }));
    expect(l.mode).toBe('waiting');
    const wait = l.after.at(-1);
    expect(wait).toMatchObject({ kind: 'wait', state: 'pause', label: 'Waiting: team paused' });
    expect(rqSeg(l.mode, wait)).toBe('dotted');
    expect(rqSeg(l.mode, l.outcome)).toBe('dotted');
    expect(rqLine(req({ state: 'waiting', reason: 'claude_signed_out' })).after.at(-1)).toMatchObject({ state: 'warn', label: 'Waiting: Claude signed out' });
    expect(rqTag(req({ state: 'waiting', reason: 'wake_held' }))).toEqual(['Waiting: wake held', 'bad']);
  });
  it('says under a sent request where its wake went on the PC, and nothing before the PC answered', async () => {
    expect(rqVia(req({ state: 'sent', via: 'open_session' }))).toBe('Sent to your open session.');
    expect(rqVia(req({ state: 'sent', via: 'next_message' }))).toBe('Shows at your next message in its open chat.');
    expect(rqVia(req({ state: 'sent', via: 'new_session' }))).toBe('Started a new session.');
    expect(rqVia(req({ state: 'sent', via: null }))).toBeNull();
    expect(rqVia(req({ state: 'seen', via: 'open_session' })), 'once seen, the row says Seen').toBeNull();
    expect(rqVia(req({ state: 'sent', via: 'something_newer' })), 'a code this console does not know shows nothing').toBeNull();
    const v = await createAsksView(stubUi([req({ id: 'rq_v', state: 'sent', via: 'open_session' })])).asks('');
    expect(v.b).toContain('<p class="ql-via">Sent to your open session.</p>');
    expect(v.b).not.toContain('Delivered');
    const none = await createAsksView(stubUi([req({ id: 'rq_w', state: 'sent', via: null })])).asks('');
    expect(none.b).not.toContain('ql-via');
    expect(css).toContain('.ql-via{margin:0;font:var(--t-meta);color:var(--muted)}');
  });
  it('ends a done request in the green end stop, says Answered and sinks below the open ones', () => {
    const done = req({ id: 'rq_d', state: 'done', closed_at: now - 1 * m, updated_at: now - 1 * m });
    expect(rqLine(done)).toMatchObject({ mode: 'done', outcome: { state: 'end', label: 'Answered' } });
    expect(rqTag(done)).toEqual(['Answered', 'ok']);
    const needs = req({ id: 'rq_n', state: 'needs_you', updated_at: now - 50 * m }), open = req({ id: 'rq_o', updated_at: now - 5 * m }), older = req({ id: 'rq_x', updated_at: now - 30 * m });
    expect(rqSort([done, older, open, needs]).map((q: { id: string }) => q.id)).toEqual(['rq_n', 'rq_o', 'rq_x', 'rq_d']);
    expect(css).toContain('.ql-m-done .ql-stop::after{border-top-width:1px');
    expect(css).toContain('.ql-end .ql-dot{color:var(--ok)}');
  });
  it('runs the line top to bottom on a phone and glows where it waits on the operator', () => {
    const phone = css.slice(css.indexOf('/* Phone: the line runs top to bottom'));
    expect(phone).toContain('.ql-line,.ql-br{flex-direction:column}');
    expect(phone).toContain('.ql-fan{display:none}');
    expect(css).toMatch(/\.ql-needs \.ql-g\{[^}]*box-shadow:[^}]*var\(--warn\)/);
  });
});

describe('the inline answer', () => {
  it('marks the question stop as waiting for you and renders its options and the revision under the line', async () => {
    const q = req({ state: 'needs_you', needs_you: [{ decision_id: 'dec_1', question: 'Plant PC or cloud?', options: [{ key: 'a', label: 'Plant PC' }, { key: 'b', label: 'Cloud' }], recommended: 'b', status: 'open', options_version: 4, allows_text: true }],
      items: [{ type: 'question', id: 'dec_1', title: 'Plant PC or cloud?', status: 'open', created_at: now - 5 * m }] });
    expect(rqLine(q).stops.at(-1)).toMatchObject({ kind: 'question', state: 'needs', sub: 'question for you' });
    expect(rqTag(q)).toEqual(['Your answer', 'warn']);
    expect(rqTag({ ...q, needs_you: [{ ...q.needs_you[0], status: 'relayed' }] })).toEqual(['Your decision', 'warn']);
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<form class="ql-ans" data-ql-dec="dec_1" data-rev="4"');
    expect(v.b).toContain('data-ql-opt="a">Plant PC</button>');
    // The recommended option comes first, tagged.
    expect(v.b).toContain('<div class="ql-opts"><button type="button" class="btn sm ql-rec" data-ql-opt="b">Cloud<span class="ql-rtag">Recommended</span></button><button type="button" class="btn sm" data-ql-opt="a">Plant PC</button>');
    expect(v.b).toContain('class="inp ql-free"');
    expect(v.b).toContain('data-ql-open="dec|dec_1"');
    // The answer is the decision screen's own: POST /decisions/:id/answer with the options' version.
    const src = readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8');
    expect(src).toContain("settle(fm, 'answer', { ...body, ...(rev ? { options_version: Number(rev) } : {}) }, f, team);");
    expect(src).toContain('await post(`/decisions/${encodeURIComponent(id)}/${what}`, body);');
  });

  it('a question the coordinator relayed gets Confirm and Overturn, and no answer form', async () => {
    const q = req({ state: 'needs_you', needs_you: [{ decision_id: 'dec_2', question: 'Ship on Friday?', options: [{ key: 'a', label: 'Yes' }, { key: 'b', label: 'No' }], status: 'relayed', options_version: 2, allows_text: true }],
      items: [{ type: 'question', id: 'dec_2', title: 'Ship on Friday?', status: 'answered', created_at: now - 5 * m }] });
    expect(rqTag(q)).toEqual(['Your decision', 'warn']);
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<form class="ql-ans ql-relay" data-ql-dec="dec_2" data-ql-relay="1"');
    expect(v.b).toContain('data-ql-confirm>');
    expect(v.b).toContain('Confirm</button>');
    expect(v.b).toContain('data-ql-overturn aria-expanded="false">');
    // The options and the words overturn, folded until Overturn… opens them; nothing posts a fresh answer.
    expect(v.b).toContain('<div class="ql-opts ql-ov" hidden>');
    expect(v.b).not.toContain('<form class="ql-ans" data-ql-dec="dec_2"');
    expect(v.b).not.toContain('data-rev=');
    const src = readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8');
    expect(src).toContain("if (fm.dataset.qlRelay) { settle(fm, 'overturn', body, f, team); return; }");
    expect(src).toContain("if (cf) { settle(cf.closest('.ql-ans'), 'confirm', {}, f, team); return; }");
    // With no relayed answer in the data, the note still says it was answered for you.
    expect(v.b).toContain('The coordinator answered this for you.');
  });

  it('shows what the coordinator answered before you confirm it: the option, its words, or both', async () => {
    const n0 = { decision_id: 'dec_2', question: 'Ship on Friday?', options: [{ key: 'a', label: 'Yes' }, { key: 'b', label: 'No' }], status: 'relayed', options_version: 2, allows_text: true };
    const r0 = { option: null, option_label: null, text: null, source: null, by: 'agt_co', by_label: 'Coordinator', at: now - 5 * m };
    const draw = async (r: Record<string, unknown>) => (await createAsksView(stubUi([req({ state: 'needs_you', needs_you: [{ ...n0, relayed: { ...r0, ...r } }] })])).asks('')).b;
    expect(await draw({ option: 'b', option_label: 'No', text: 'Not <this> week', source: 'chat with operator, 2 Dec' }))
      .toContain('<p class="ql-rnote">Coordinator answered: <b>No</b> · <q>Not &lt;this&gt; week</q></p><p class="meta ql-rnote">From chat with operator, 2 Dec. Confirm it as your decision, or overturn it with yours.</p>');
    // The label from the options when the hub sends only the key.
    expect(await draw({ option: 'a' })).toContain('Coordinator answered: <b>Yes</b></p><p class="meta ql-rnote">Confirm it as your decision');
    expect(await draw({ text: 'Wait for the audit' })).toContain('Coordinator answered: <q>Wait for the audit</q></p>');
  });
});

describe('a reply on the line', () => {
  it('labels it as plain text (bold, code and links lose their marks) and shows the full reply as Markdown in the item list', async () => {
    const text = "Status, 2 Dec evening: **all of today's work is live** in `release 2`, see [the notes](https://example.com/notes).";
    expect(rqPlain(text)).toBe("Status, 2 Dec evening: all of today's work is live in release 2, see the notes.");
    expect(rqCut('one two three four', 10)).toBe('one two…');
    const q = req({ state: 'working', items: [{ type: 'reply', id: 'r1', title: '', text, final: true, created_at: now - 5 * m, agent_label: 'Coordinator' }] });
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<span class="ql-l1">Status, 2 Dec evening: all of today&#39;s work is live in release 2, see the notes.</span>');
    // The full reply goes through the console's Markdown renderer, as task summaries do.
    expect(v.b).toContain(`<article class="md ql-md">${'<p>' + text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p></article>`);
    expect(v.b).not.toContain('**');
  });
});

describe('the filters and their counts', () => {
  const L = [req({ id: 'a', state: 'needs_you' }), req({ id: 'b', state: 'working' }), req({ id: 'c', state: 'sent' }), req({ id: 'd', state: 'waiting', reason: 'team_paused' }),
    req({ id: 'e', state: 'done', closed_at: now - 60 * m }), req({ id: 'f', state: 'done', closed_at: now - 30 * 60 * m })];
  it('offers All, Needs you, Working, Waiting and Done today, and counts from the list', () => {
    expect(RQ_FILTERS.map(([, l]: [string, string]) => l)).toEqual(['All', 'Needs you', 'Working', 'Waiting', 'Done today']);
    expect(rqCounts(L, null, now)).toEqual({ '': 6, needs: 1, working: 2, waiting: 1, today: 1 });
    expect(L.filter((q) => rqMatch(q, 'working', now)).map((q) => q.id)).toEqual(['b', 'c']);
    // Done today goes by when the request was answered (the hub's done_at), before when it was closed.
    expect(rqMatch(req({ state: 'done', done_at: now - 60 * m, closed_at: now - 30 * 60 * m }), 'today', now)).toBe(true);
  });
  it('prefers the hub\'s counts, folding sent and seen into Working', () => {
    expect(rqCounts(L, { all: 40, needs_you: 3, working: 5, sent: 2, seen: 1, waiting: 4, done_today: 7 }, now)).toEqual({ '': 40, needs: 3, working: 8, waiting: 4, today: 7 });
  });
  it('draws the chips with their counts and the current one pressed', async () => {
    const v = await createAsksView(stubUi(L)).asks('needs');
    expect(v.b).toContain('<button type="button" class="ql-chip on" aria-pressed="true" data-ql-f="needs"><span class="ql-dot-s warn" aria-hidden="true"></span>Needs you<span class="ql-n has warn">1</span></button>');
    expect(v.b.match(/class="ql-row /g)).toHaveLength(1);
  });
});

describe('the Ask bar', () => {
  it('picks the team\'s coordinator and shows the paused-team note before sending', async () => {
    const notes: unknown[][] = [];
    const ui = stubUi([], (t: { name: string }, what: string, who: string) => { notes.push([t.name, what, who]); return `<div class="vnote pz-note">${t.name} is paused</div>`; });
    const v = await createAsksView(ui).treqs('team_p');
    // The To button names the team alone; its coordinator is in the title.
    expect(v.b).toContain('title="Docs, through its coordinator doc"');
    expect(v.b).toContain('<small class="ql-to-k">To</small><span>Docs</span>');
    expect(v.b).toContain('<div id="rqPz"><div class="vnote pz-note">Docs is paused</div></div>');
    expect(notes).toEqual([['Docs', 'ask', 'Its coordinator']]);
    expect(v.b).toContain('<button type="submit" class="btn pri" id="rqGo" disabled>');
    expect(js).toContain("  ask: (who) => `${who} is not woken for this request, and nobody can work on it, until you resume the team.`,");
  });
  it('is reachable from the Assistant icon and the board, not the team page popup, with Ask as the board\'s primary button', () => {
    // No Work tab (desktop or phone): the Assistant icon opens it, and no tab is lit for it.
    const bar = html.slice(html.indexOf('id="agentsBar"'), html.indexOf('id="securityBar"'));
    expect(bar).not.toContain('data-go="asks"');
    expect(html.match(/data-go="asks" data-asks-entry/g)).toHaveLength(2);
    expect(js).not.toContain("asks: 'asks',");
    expect(js).toContain("asks: navRoot('Requests'),");
    expect(js).toContain("treqs: navUnder(teamUp, 'Requests'),");
    expect(js).toContain('data-ask-team="${esc(id)}">${ic(\'chat\')}Ask</button>');
    expect(js).not.toContain('data-new-task');
    // main (slim team popup) has no Requests row on the team page; the board's Ask is the way in.
    expect(js).not.toContain("row({ lead: ic('chat'), title: 'Requests',");
    expect(readFileSync(join(process.cwd(), 'src', 'app.ts'), 'utf8')).toContain("asset('asks.js', 'text/javascript; charset=utf-8');");
  });
  it('each request is its own card, with the amber border on one that waits for the operator', () => {
    expect(css).toContain('.ql-list{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--s3);padding:0;min-inline-size:0}');
    expect(css).toContain('.ql-row{display:grid;gap:var(--s2);padding:var(--s3) var(--s4);min-inline-size:0;background:var(--panel-2);border:1px solid var(--line-2);border-radius:var(--r-md)}');
    expect(css).toContain('.ql-row.ql-s-needs_you{border-color:var(--warn)}');
    expect(css).not.toContain('.ql-row + .ql-row');
    expect(createAsksViewSrc()).not.toContain('pcard ql-list');
  });
  it('opens Requests as a popup over the page from Ask and the team\'s Requests row, closed by ✕, Esc or the dimmed page', () => {
    expect(js).toContain("const askTeam = (id) => reqPopShow('treqs', id, true);");
    expect(js).toContain("closeSheet(); reqPopShow('treqs', treq.dataset.treqs); return; }");
    expect(js).toContain("if (RQ_POP && e.key === 'Escape')");
    expect(js).toContain("el.onclick = (e) => { if (e.target === el || e.target.closest('[data-reqpop-close]')) reqPopClose(); };");
    expect(js).toContain("refilter: (typ, arg) => reqPopShow(typ, arg), leave: () => reqPopClose(),");
    // The popup is an overlay, not a sheet: the To picker opens over it without closing it.
    expect(js).toContain('let RQ_POP = null, RQ_TICKET = 0;');
    // One way to show Requests: the address, the work bar and the tabs all open the popup; the page is no longer a view.
    expect(js).toContain("if (type === 'asks' || type === 'treqs') { if (!DR.type) homeOpen(null, false); reqPopShow(type, arg); return; }");
    expect(js).toContain('  reqPopClose();\n  const request = ++viewRequest, asked = [type, arg];');
    expect(js).not.toContain('VIEWS.treqs = asks.treqs');
    expect(js).not.toContain('VIEWS.asks = asks.asks');
    // Tab stays inside the popup.
    expect(js).toContain("const f = $$(FOCUSABLE, box).filter((x) => !x.closest('[hidden]'));");
    expect(css).toMatch(/\.reqpop\{position:fixed;inset:0;z-index:80;/);
    expect(css).toMatch(/\.reqpop-box\{[^}]*width:90vw;height:90vh/);
    expect(css).toMatch(/@media \(max-width: 767px\)\{\s*\.reqpop\{padding:0\}\s*\.reqpop-box\{width:100vw;height:100dvh/);
  });
  it('the Ask whom picker is search-first, keeps the last five picks on top, and shows each team as one row that opens its agents', () => {
    const src = createAsksViewSrc();
    // Search box, focused when the picker opens, filters as you type.
    expect(src).toContain('id="qlPickQ"');
    expect(src).toContain("sh?.querySelector('#qlPickQ')?.focus();");
    expect(src).toContain("addEventListener('input', (e) => { expanded = null; draw(e.target.value); });");
    // Recent picks: remembered per browser, capped at five, shown first when the search is empty.
    expect(src).toContain('const RECENT_MAX = 5;');
    expect(src).toContain("store?.set?.('ql-recent'");
    expect(src).toContain('.slice(0, RECENT_MAX)');
    expect(src).toContain("const top = recents.length && !s ? `<div class=\"overline sheet-group\">Recent</div>");
    // One row per team: the team picks its coordinator, "N agents ›" opens its agents in place; only one team is open at a time.
    expect(src).toContain('data-ql-expand=');
    expect(src).toContain('<div class="ql-team-r">${teamBtn(t)}${more}</div>');
    expect(src).toContain('data-ql-pick="${esc(t.id)}|${esc(lead(t))}"');
    expect(src).toContain('${all.length} agents${ic(\'chev\')}</button>');
    expect(src).toContain('<div class="ql-team-ms">${(s ? ms : all).map((a) => agentBtn(t, a)).join(\'\')}</div>');
    expect(src).not.toContain('Coordinator · ${name(a)}');
    // Short names in the rows; the full label in the title and aria label.
    expect(src).toContain('title="${esc(name(a))}" aria-label="${esc(`${name(a)}, ${t.name}`)}"');
    // The Assistant stays first, with "Across all teams" on the right.
    expect(src).toContain('${ic(\'bot\')}<span>Assistant</span><small class="overline">Across all teams</small>');
    expect(src).toContain('let expanded = null;');
    expect(src).toContain("expanded = expanded === ex.dataset.qlExpand ? null : ex.dataset.qlExpand;");
    // Arrow keys move through the rows, Enter in the search box picks the first match.
    expect(src).toContain("if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;");
    expect(src).toContain("const next = e.key === 'ArrowDown' ? (cur + 1) % n : (cur <= 0 ? n - 1 : cur - 1);");
    // Wide dialog, not a 260 px popover: the picker drops the sheet-list wrapper.
    expect(src).toContain('<div class="ql-pick"><input type="search"');
    expect(src).not.toContain('sheet-list ql-pick');
    // Order: the team the popup is about, then teams with open requests, then the rest by name.
    expect(src).toContain("const L = okTeams().sort((a, b) => (b.id === curTeam) - (a.id === curTeam) || (withOpen.has(b.id)) - (withOpen.has(a.id)) || String(a.name).localeCompare(String(b.name)));");
    // Search still matches the full names, role and project, and opens the matching teams.
    expect(src).toContain('i.role, i.project');
    expect(src).toContain('[t.name, t.project_name, name(a),');
    expect(src).toContain("const open = all.length > 1 && (expanded === t.id || !!s);");
    expect(src).toContain("const { $, $$, api, post, toast, run, esc, ic, ago, trunc, mdDoc, row, none, openD, openSheet, closeSheet, teams, agentLabel, agentInfo");
  });
  it('shortens names by what the row already says: the team, the project, a prefix every agent shares; never to nothing', () => {
    expect(rqShort('Harbor Works · Coordinator', ['Harbor Works'])).toBe('Coordinator');
    expect(rqShort('Lantern · Harbor Works · Developer 1', ['Harbor Works', 'Lantern'])).toBe('Developer 1');
    expect(rqShort('lantern · Curator', ['Lantern'])).toBe('Curator');
    expect(rqShort('Harbor Works', ['Harbor Works'])).toBe('Harbor Works');
    expect(rqShort('Ines', ['Harbor Works', null])).toBe('Ines');
    // Only leading parts go: a team name in the middle stays.
    expect(rqShort('Reviewer · Harbor Works', ['Harbor Works'])).toBe('Reviewer · Harbor Works');
    expect(rqCommon(['Lantern · Coordinator', 'Lantern · Developer 1', 'lantern · Curator'])).toBe('Lantern');
    expect(rqCommon(['Lantern · Coordinator', 'Ines'])).toBe(null);
    expect(rqCommon(['Lantern · Coordinator', 'Quarry · Coordinator'])).toBe(null);
    expect(rqCommon(['Lantern · Coordinator'])).toBe(null);
  });
  it('the To button names a team by itself and an agent as team · short name, with the full name in its title', async () => {
    const ui = { ...stubUi(), agentLabel: (id: string) => ({ agt_lead: 'Lantern · Builders · Coordinator', agt_dev: 'Lantern · Builders · Developer 1', agt_doc: 'Lantern · Docs · Curator' } as Record<string, string>)[id] || id, agentInfo: () => ({ project: 'Lantern' }) };
    const v = await createAsksView(ui).asks('');
    const to = v.b.slice(v.b.indexOf('id="rqTo"'), v.b.indexOf('</button>', v.b.indexOf('id="rqTo"')));
    expect(to).toContain('<span>Builders</span>');
    expect(to).toContain('title="Builders, through its coordinator Lantern · Builders · Coordinator"');
    const src = createAsksViewSrc();
    expect(src).toContain("return !to.agent || to.agent === lead(t) ? t.name : `${t.name} · ${shortOf(t, to.agent)}`;");
  });
  it('styles the team rows: the name in body weight, a quiet "N agents ›" that turns when open, agents indented', () => {
    expect(css).toContain('.ql-team-r{display:flex;align-items:center;gap:var(--s2);min-width:0}');
    expect(css).toContain('.ql-team-pick>span{font:var(--t-body)}');
    expect(css).toContain('.ql-team.open .ql-agents svg{transform:rotate(90deg)}');
    expect(css).toContain('.ql-team-ms{display:grid;gap:2px;padding-inline-start:var(--s6)}');
    expect(css).toContain('@media (pointer:coarse){.ql-agents{min-height:var(--h-touch)}}');
    expect(css).not.toContain('.ql-team-h');
  });
});

function createAsksViewSrc() { return readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8'); }

describe('dismiss', () => {
  const asksSrc = readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8').replace(/\r\n/g, '\n');
  it('puts a Dismiss button on each card for the operator, and none for a member', async () => {
    const v = await createAsksView(stubUi([req({ id: 'rq_a' }), req({ id: 'rq_b', state: 'done', closed_at: now })])).asks('');
    expect(v.b).toContain('data-ql-dismiss="rq_a" aria-label="Dismiss this request"');
    expect(v.b).toContain('data-ql-dismiss="rq_b"');
    const member = await createAsksView({ ...stubUi([req({ id: 'rq_a' })]), isAdmin: () => false }).asks('');
    expect(member.b).not.toContain('data-ql-dismiss');
  });
  it('ends the list with a quiet Show dismissed link only when there are dismissed requests, and lists them with Restore', async () => {
    const none = await createAsksView(stubUi([req()])).asks('');
    expect(none.b).not.toContain('data-ql-dis aria-expanded');
    const gone = req({ id: 'rq_gone', state: 'done', text: 'An old ask', dismissed_at: now - 5 * m });
    const urls: string[] = [];
    const ui = { ...stubUi([req()]), api: async (u: string) => { urls.push(u); return u.includes('dismissed=1') ? { requests: [gone], counts: null, dismissed: 1 } : { requests: [req()], counts: null, dismissed: 1 }; } };
    const view = createAsksView(ui);
    const shut = await view.asks('');
    expect(shut.b).toContain('<button type="button" class="btn ghost sm" data-ql-dis aria-expanded="false">Show dismissed (1)</button>');
    expect(shut.b).not.toContain('An old ask');
    expect(urls).toEqual(['/asks?limit=200']);
    view.state.showD = true;
    const open = await view.asks('');
    expect(urls.at(-1)).toBe('/asks?limit=200&dismissed=1');
    expect(open.b).toContain('Hide dismissed');
    expect(open.b).toContain('class="ql-row ql-dis-row" data-ql-d="rq_gone"');
    expect(open.b).toContain('data-ql-restore="rq_gone"');
    expect(open.b).toContain('Dismissed 5m ago');
    // A dismissed request is not in the main list.
    expect(open.b.slice(0, open.b.indexOf('id="rqDis"'))).not.toContain('An old ask');
  });
  it('asks first when the request is still open, then hides it at once with Undo; Undo reopens one the dismiss closed', () => {
    expect(asksSrc).toContain("'Dismiss this request? It is still open, so dismissing it also closes it.'");
    expect(asksSrc).toContain("if (q && q.state !== 'done' && !(ui.confirm || globalThis.confirm)(");
    expect(asksSrc).toContain("st.L = st.L.filter((x) => x.id !== id); st.dn += 1; st.key = ''; redraw(f, team);");
    expect(asksSrc).toContain("toast(r.closed ? 'Request closed and dismissed' : 'Request dismissed', false, { label: 'Undo', fn: () => restore(null, id, !!r.closed, f, team) });");
    expect(asksSrc).toContain("await post(`/asks/${encodeURIComponent(id)}/restore`, reopen ? { reopen: true } : {});");
  });
  it('styles the button, the link and the dismissed cards, with a full touch target on touch screens', () => {
    for (const k of ['.ql-x{', '.ql-dis{', '.ql-dis-list{', '.ql-dis-row{', '.ql-hd-d{']) expect(css).toContain(k);
    expect(css).toContain('@media (pointer:coarse){.ql-x{width:44px;height:44px}');
    // The Undo toast shows over the Requests popup, not under its scrim.
    expect(css).toContain('body:has(.reqpop) .toast{z-index:81}');
    expect(asksSrc).toContain("Date.now() - t < 60000 ? 'Dismissed just now'");
  });
});

function stubUi(L: unknown[] = [], pzNoteH = (_t: unknown, _w: string, _who: string) => '') {
  const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const teams = [{ id: 'team_a', name: 'Builders', status: 'running', lead_id: 'agt_lead', agent_ids: ['agt_lead', 'agt_dev'] }, { id: 'team_p', name: 'Docs', status: 'paused', lead_id: 'agt_doc', agent_ids: ['agt_doc'] }];
  return {
    $: () => null, $$: () => [], api: async () => ({ requests: L, counts: null }), post: async () => ({}), toast: () => {}, run: (f: () => unknown) => f(), esc,
    ic: (n: string) => `<i data-i="${n}"></i>`, ago: () => '5m', trunc: (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s),
    row: ({ title = '', meta = '' }: { title?: string; meta?: string }) => `<div class="lrow">${esc(title)} ${esc(meta)}</div>`, none: (_i: string, l: string) => `<div class="empty">${l}</div>`,
    openD: () => {}, openSheet: () => null, closeSheet: () => {}, pzNoteH, pzToast: (s: string) => s, teams: () => teams, agentLabel: (id: string) => id.replace('agt_', ''),
    isAdmin: () => true, currentView: () => ['asks', ''], store: { get: () => null, set: () => {} }, refilter: () => {}, leave: () => {},
    // A stand-in for the console's Markdown renderer (mdDoc): bold only, enough for this test.
    mdDoc: (t: string) => `<p>${t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`,
  };
}
