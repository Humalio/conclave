/**
 * Requests (docs/design-guidelines.md, Requests): the line drawn for each request, the inline answer, the filter chips and their
 * counts, and the Ask bar's paused-team note. The pure helpers in public/asks.js run here directly; the view runs with stubs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain } from '../public/md.js';
// @ts-expect-error plain browser module, no types
import { rqLine, rqSeg, rqTag, rqCounts, rqMatch, rqSort, rqFanW, rqCut, rqVia, RQ_FILTERS, createAsksView, createAssistantSender, rqShort, rqCommon, rqWho, rqSentTo,
  rqCtxText, rqCtxOf, rqModeWords, RQ_CLEAR_CONFIRM, rqAsstRow, rqAsstTag, rqWhoMatch, rqCountsAll } from '../public/asks.js';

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
    expect(rqTag(req({ state: 'waiting', reason: 'wake_held' }))).toEqual(['Waiting: waking paused', 'bad']);
  });
  it('says under a sent request where its wake went on the PC, and nothing before the PC answered', async () => {
    expect(rqVia(req({ state: 'sent', via: 'open_session' }))).toBe('Sent to your open session.');
    expect(rqVia(req({ state: 'sent', via: 'next_message' }))).toBe('Shows at your next message in its open chat.');
    expect(rqVia(req({ state: 'sent', via: 'new_session' }))).toBe('The connector started a turn.');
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
  it('shows recovery on the affected request and explains a usage hold without offering another launch', async () => {
    const draw = async (q: ReturnType<typeof req>) => (await createAsksView(stubUi([q])).asks('')).b;
    const retry = await draw(req({ state: 'waiting', reason: 'no_reply', recovery: { action: 'retry' } }));
    expect(retry).toContain('Retry request');
    expect(retry).not.toContain('Wake again');
    const blocked = await draw(req({ state: 'waiting', reason: 'task_blocked', waiting_task_id: 'task_gate' }));
    expect(blocked).toContain('data-ql-open="task|team_a|task_gate">Open task</button>');
    const budget = await draw(req({ state: 'waiting', reason: 'launch_budget', recovery: null }));
    expect(budget).toContain('This team has reached its launch limit.');
    expect(budget).not.toContain('data-ql-retry');
  });
  it('marks the question stop as waiting for you and renders its options and the revision under the line', async () => {
    const q = req({ state: 'needs_you', needs_you: [{ decision_id: 'dec_1', question: 'Plant PC or cloud?', options: [{ key: 'a', label: 'Plant PC' }, { key: 'b', label: 'Cloud' }], recommended: 'b', status: 'open', options_version: 4, allows_text: true }],
      items: [{ type: 'question', id: 'dec_1', title: 'Plant PC or cloud?', status: 'open', created_at: now - 5 * m }] });
    expect(rqLine(q).stops.at(-1)).toMatchObject({ kind: 'question', state: 'needs', sub: 'question for you' });
    expect(rqTag(q)).toEqual(['Your answer', 'warn']);
    expect(rqTag({ ...q, needs_you: [{ ...q.needs_you[0], status: 'relayed' }] })).toEqual(['Your decision', 'warn']);
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<form class="ql-ans" data-ql-dec="dec_1" data-rev="4"');
    expect(v.b).toContain('data-ql-opt="a"><span>Plant PC</span></button>');
    // The recommended option comes first, tagged.
    expect(v.b).toContain('<div class="ql-opts"><button type="button" class="btn sm ql-rec" data-ql-opt="b"><span>Cloud</span><span class="ql-rtag">Recommended</span></button><button type="button" class="btn sm" data-ql-opt="a"><span>Plant PC</span></button>');
    expect(v.b).toContain('class="inp ql-free"');
    expect(v.b).toContain('data-ql-open="dec|dec_1"');
    // The answer is the decision screen's own: POST /decisions/:id/answer with the options' version.
    const src = readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8');
    expect(src).toContain("settle(fm, 'answer', { ...body, ...(rev ? { options_version: Number(rev) } : {}) }, f, team);");
    expect(src).toContain('await post(`/decisions/${encodeURIComponent(id)}/${what}`, body);');
  });

  it('shows the full original brief, question context and option effects in the request view', async () => {
    const q = req({ state: 'needs_you', text: '**Original brief**\n\nLast line of the brief.', needs_you: [{
      decision_id: 'dec_read', question: 'Read the **release gate**?', context: '**Evidence** from the four checks.',
      options: [{ key: 'a', label: '`Block` release', effect: 'Wait for the **follow-up check**.' }], status: 'open',
    }] });
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<p class="ql-text">Original brief Last line of the brief.</p>');
    expect(v.b).toContain('<article class="md prose ql-brief" aria-label="Original request"><p><strong>Original brief</strong>');
    expect(v.b).toContain('Read the <strong>release gate</strong>?');
    expect(v.b).toContain('<strong>Evidence</strong> from the four checks.');
    expect(v.b).toContain('<code>Block</code> release');
    expect(v.b).toContain('Wait for the <strong>follow-up check</strong>.');
    expect(v.b.indexOf('<strong>Evidence</strong>')).toBeLessThan(v.b.indexOf('data-ql-opt="a"'));
  });

  it('sends one confirmation while the hub is busy and restores only controls it locked on failure', async () => {
    const confirm = { disabled: false }, emptyAnswer = { disabled: true };
    const attrs = new Set<string>();
    const form = {
      dataset: { qlDec: 'dec_pending' }, hasAttribute: (name: string) => attrs.has(name),
      setAttribute: (name: string) => attrs.add(name), removeAttribute: (name: string) => attrs.delete(name),
    };
    const pending: Promise<unknown>[] = [], sent: string[] = [];
    let finish!: (error: Error) => void;
    const m = mounted({
      $$: (selector: string, root: unknown) => root === form
        ? selector.includes(':not(:disabled)') ? [confirm, emptyAnswer].filter((control) => !control.disabled) : [confirm, emptyAnswer]
        : [],
      run: (fn: () => Promise<unknown>) => { pending.push(fn().catch((error: unknown) => error)); },
      post: (path: string) => {
        sent.push(path);
        return new Promise<never>((_done, reject) => { finish = reject; });
      },
    });
    try {
      (await m.view.asks('')).after();
      const click = m.target({ '[data-ql-confirm]': { closest: () => form } });
      m.fire('.ql', 'click', click);
      m.fire('.ql', 'click', click);
      expect(sent).toEqual(['/decisions/dec_pending/confirm']);
      expect(confirm.disabled).toBe(true);
      finish(new Error('offline'));
      await Promise.all(pending);
      expect(confirm.disabled).toBe(false);
      expect(emptyAnswer.disabled).toBe(true);
      expect(attrs.size).toBe(0);
    } finally { clearInterval(m.view.state.timer); }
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
    expect(src).toContain("($('[data-ql-opt]', box) || $('.ql-free', box))?.focus()");
    expect(src).toContain(".ql-ov:not([hidden])");
    expect(src).toContain("if (k !== st.key && !busy())");
    expect(src).toContain("$$('button:not(:disabled), input:not(:disabled)', fm)");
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
    expect(mdPlain(text)).toBe("Status, 2 Dec evening: all of today's work is live in release 2, see the notes.");
    expect(rqCut('one two three four', 10)).toBe('one two…');
    const q = req({ state: 'working', items: [{ type: 'reply', id: 'r1', title: '', text, final: true, created_at: now - 5 * m, agent_label: 'Coordinator' }] });
    const v = await createAsksView(stubUi([q])).asks('');
    expect(v.b).toContain('<span class="ql-l1">Status, 2 Dec evening: all of today&#39;s work is live in release 2, see the notes.</span>');
    // The full reply goes through the console's Markdown renderer, as task summaries do.
    expect(v.b).toContain(`<article class="md ql-md">${'<p>' + text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p></article>`);
    expect(v.b).not.toContain('**');
  });
  it('distinguishes messages from queued work and gives each message its own reply action', async () => {
    const request = req({ id: 'req_worker', state: 'working', text: 'Follow-up to req_origin\n\nReplying to:\nCoordinator: Still testing.\n\nPrevious state:\nStatus: Waiting\n\nFollow-up:\nAny progress?',
      items: [{ type: 'task', id: 'task_one', title: 'Run checks', status: 'assigned', phase: 'queued' },
        { type: 'reply', id: 'reply_one', text: 'Checks are queued.', agent_label: 'Coordinator', final: true, created_at: now }] });
    const v = await createAsksView(stubUi([request])).asks('');
    expect(v.b).not.toContain('Reply received · 1 linked task is queued');
    expect(v.b).toContain('Reply · Coordinator');
    expect(v.b).toContain('data-ql-open="reply|req_worker|reply_one"');
    expect(v.b).toContain('data-ql-reply="reply_one"');
    expect(v.b).toContain('btn pri sm ql-follow-btn');
    expect(v.b).not.toContain('final reply');
    expect(v.b).toContain('class="ql-message ql-message-me"');
    expect(v.b).toContain('data-ql-quote="reply_one"');
    expect(v.b).toContain('<blockquote class="ql-quote">Coordinator: Still testing.</blockquote>');
    expect(v.b).toContain('class="ql-chat-event"');
  });
});

describe('the filters and their counts', () => {
  it('omits the status navigation when every request belongs to one category', async () => {
    const view = await createAsksView(stubUi([req({ state: 'working' })])).asks('');
    expect(view.b).not.toContain('class="ql-chips"');
  });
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
    expect(v.b).toContain('<button type="submit" class="btn pri" id="rqGo" title="Send it to Docs, through its coordinator doc" disabled>');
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
    expect(js).toContain("if (type === 'asks' || type === 'treqs') { if (!DR.type) homeOpen(null, false); return reqPopShow(type, arg); }");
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
    expect(src).toContain("const top = (recents.length && !s ? `<div class=\"overline sheet-group\">Recent</div>");
    // One row per team: the team picks its coordinator, "N agents ›" opens its agents in place; only one team is open at a time.
    expect(src).toContain('data-ql-expand=');
    expect(src).toContain('<div class="ql-team-r">${teamBtn(t)}${more}</div>');
    expect(src).toContain('data-ql-pick="${esc(t.id)}|${esc(lead(t))}"');
    expect(src).toContain('${all.length} agents${ic(\'chev\')}</button>');
    expect(src).toContain('<div class="ql-team-ms">${(s ? ms : all).map((a) => agentBtn(t, a)).join(\'\')}</div>');
    expect(src).not.toContain('Coordinator · ${name(a)}');
    // Short names in the rows; the full label in the title and aria label.
    expect(src).toContain('title="${esc(name(a))}" aria-label="${esc(`${name(a)}, ${t.name}`)}"');
    // The Assistant stays first, and says who answers there.
    expect(src).toContain('${ic(\'bot\')}<span>Assistant</span><small class="ql-who-r">the Assistant answers, across all teams</small>');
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

describe('who answers a request', () => {
  // Acme has a coordinator, Northwind has none (a request to it goes to its first member), Globex has no agents at all.
  const T = [
    { id: 'team_acme', name: 'Acme', project_name: 'Harbor', status: 'running', lead_id: 'agt_ac', agent_ids: ['agt_ac', 'agt_ad'] },
    { id: 'team_nw', name: 'Northwind', project_name: 'Harbor', status: 'running', lead_id: null, agent_ids: ['agt_nw1', 'agt_nw2'] },
    { id: 'team_gx', name: 'Globex', project_name: 'Harbor', status: 'running', lead_id: null, agent_ids: [] },
  ];
  const labels: Record<string, string> = { agt_ac: 'Acme · Coordinator', agt_ad: 'Acme · Developer', agt_nw1: 'Northwind · Writer', agt_nw2: 'Northwind · Editor' };
  const short = (id: string) => (labels[id] || id).split(' · ').at(-1)!;
  const whoUi = (L: unknown[] = []) => ({ ...stubUi(L), teams: () => T, agentLabel: (id: string) => labels[id] || id });

  it('addresses a task-picker Ask to the selected member and refuses a stale team membership', async () => {
    const view = createAsksView(whoUi());
    await view.treqs('team_acme', 'agt_ad');
    expect(view.state.to).toEqual({ team: 'team_acme', agent: 'agt_ad' });
    await expect(view.treqs('team_nw', 'agt_ad')).rejects.toThrow(/no longer receive/);
  });

  it('says the coordinator answers a team, one agent answers for itself, and where a request goes when there is no coordinator', () => {
    expect(rqWho(T[0], null, short)).toMatchObject({ agent: 'agt_ac', line: 'The coordinator answers', row: 'coordinator answers', noCoord: false });
    expect(rqWho({ ...T[0], lead_id: 'agt_ad' }, null, short).line, 'a coordinator whose name does not say so is named').toBe('The coordinator answers: Developer');
    expect(rqWho(T[0], 'agt_ad', short)).toMatchObject({ agent: 'agt_ad', line: 'Developer answers, not the coordinator' });
    expect(rqWho(T[1], null, short)).toMatchObject({ agent: 'agt_nw1', line: 'This team has no coordinator, so Writer answers instead.', row: 'no coordinator · Writer answers', noCoord: true });
    expect(rqWho(T[1], 'agt_nw2', short).line).toBe('This team has no coordinator, so Editor answers instead.');
    expect(rqWho(T[2], null, short)).toMatchObject({ agent: null, line: 'Nobody can answer: this team has no agents yet.', row: 'no agents' });
    expect(rqWho(null, null).agent).toBeNull();
  });

  it('shows who answers under the To picker, amber with no coordinator, and keeps Ask off when nobody can answer', async () => {
    const acme = await createAsksView(whoUi()).treqs('team_acme');
    expect(acme.b).toContain('<span class="ql-who" id="rqWho" aria-live="polite">The coordinator answers</span>');
    expect(acme.b).toContain('title="Send it to Acme, through its coordinator Acme · Coordinator"');
    expect(acme.b).not.toContain('Assistant, a team or one agent');
    const nw = await createAsksView(whoUi()).treqs('team_nw');
    expect(nw.b).toContain('<span class="ql-who warn" id="rqWho" aria-live="polite">This team has no coordinator, so Writer answers instead.</span>');
    // Ask and the To button say where it goes instead.
    expect(nw.b).toContain('title="Send it to Northwind, which has no coordinator: Northwind · Writer gets it"');
    expect(nw.b).not.toContain('through its coordinator');
    const gx = await createAsksView(whoUi()).treqs('team_gx');
    expect(gx.b).toContain('id="rqWho" aria-live="polite">Nobody can answer: this team has no agents yet.</span>');
    expect(gx.b).toContain('title="Nobody can answer: this team has no agents yet." disabled>');
    const src = createAsksViewSrc();
    expect(src).toContain("b.disabled = sending || !txt.value.trim() || !canSend(st.to);");
    // Each choice draws the foot again: who answers, Ask's title and the paused note follow it.
    expect(src).toContain("foot.innerHTML = footH(st.to, team, !!$('.ql-compose-options', foot)?.open);");
  });

  it('keeps stopped-team requests available without a composer or a reopen action', async () => {
    const request = { id: 'req_ended', team_id: 'team_acme', state: 'waiting', reason: 'team_ended',
      team_ended: true, text: 'Prepare the invoice export.', items: [], needs_you: [] };
    const view = createAsksView({ ...whoUi([request]), teams: () => [{ ...T[0], status: 'stopped' }, T[1]] });
    const result = await view.treqs('team_acme');
    expect(result.b).toContain('Copy request');
    expect(result.b).toContain('You can ask another team.');
    expect(result.b).not.toContain('id="rqAsk"');
    expect(result.b).not.toContain('data-ql-reopen');
  });

  it('gives each team row in Ask whom the same hint, and the Assistant row says the Assistant answers', async () => {
    const p = mounted({ teams: () => T, agentLabel: (id: string) => labels[id] || id, asstOn: () => true }), box = p.list;
    const view = p.view;
    const v = await view.asks('');
    v.after();
    try {
      p.fire('#rqAsk', 'click', p.target({ '#rqTo': p.els['#rqTo'] }));
      expect(box.innerHTML).toContain('<span>Acme</span><small class="ql-who-r">coordinator answers</small>');
      expect(box.innerHTML).toContain('<span>Northwind</span><small class="ql-who-r warn">no coordinator · Writer answers</small>');
      expect(box.innerHTML).toContain('title="Northwind: goes to Northwind · Writer: the team has no coordinator"');
      // A team with no coordinator never marks its first member as Coordinator.
      expect(createAsksViewSrc()).toContain('coord = a === t.lead_id && !/coordinator/i.test(s);');
      expect(createAsksViewSrc()).toContain('<span>Assistant</span><small class="ql-who-r">the Assistant answers, across all teams</small>');
    } finally { clearInterval(view.state.timer); }
  });

  it('names who has a sent request on its card: the coordinator, or the one agent it went to', async () => {
    const sh = (l: string) => rqShort(l, ['Acme']);
    expect(rqSentTo({ agent_id: 'agt_ac', agent_label: 'Acme · Coordinator', team_name: 'Acme' }, 'agt_ac', sh, true)).toBe('To Acme · Coordinator');
    expect(rqSentTo({ agent_id: 'agt_ac', agent_label: 'Acme · Coordinator', team_name: 'Acme' }, 'agt_ac', sh, false)).toBe('To Coordinator');
    expect(rqSentTo({ agent_id: 'agt_ad', agent_label: 'Acme · Developer', team_name: 'Acme' }, 'agt_ac', sh, true)).toBe('To Acme · Developer');
    const L = [req({ id: 'rq_ac', team_id: 'team_acme', team_name: 'Acme', agent_id: 'agt_ac', agent_label: 'Acme · Coordinator' }),
      req({ id: 'rq_nw', team_id: 'team_nw', team_name: 'Northwind', agent_id: 'agt_nw1', agent_label: 'Northwind · Writer' })];
    const all = await createAsksView(whoUi(L)).asks('');
    expect(all.b).toContain('<span class="ql-l1">Asked</span><span class="ql-l2" title="To Acme · Coordinator">To Acme · Coordinator</span>');
    expect(all.b).toContain('<span class="ql-l1">Asked</span><span class="ql-l2" title="To Northwind · Writer">To Northwind · Writer</span>');
    expect(all.b).not.toContain('ql-sent');
    const one = await createAsksView(whoUi(L.slice(0, 1))).treqs('team_acme');
    expect(one.b).toContain('>To Coordinator</span>');
  });

  it('styles the line: muted, amber without a coordinator, under To and Ask on a phone; the card line gives way first', () => {
    expect(css).toContain('.ql-who{flex:1 1 12rem;min-inline-size:0;color:var(--muted);font:var(--t-meta);overflow-wrap:anywhere}');
    expect(css).toContain('.ql-who.warn,.ql-who-r.warn{color:var(--warn-t)}');
    expect(css).toContain('  .ql-comp-ft .ql-who{order:3;flex-basis:100%}');
    expect(css).toContain('.ql-sent{min-inline-size:0;overflow:hidden;text-overflow:ellipsis}');
    expect(css).not.toContain('.ql-hint');
    expect(css).toContain('.ql-pick-item.ql-team-pick>span,.ql-pick-item[data-ql-asst]>span{flex:0 1 auto}');
    expect(css).toContain('.ql-pick-item small.ql-who-r{flex:0 1000 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
  });
});

/* A mounted popup for the tests below: the elements bind() looks up, with their listeners kept so a test can fire them, the
   sheets opened and the posts sent. The hub answers by path (apiFor). */
function mounted(over: Record<string, unknown> = {}) {
  const on: Record<string, ((e: unknown) => void)[]> = {}, posts: [string, unknown][] = [], sheets: Record<string, any>[] = [], list = { innerHTML: '' };
  const mk = (id: string): Record<string, any> => ({ id, style: {}, value: '', innerHTML: '', disabled: false, checked: false, focus: () => {}, setAttribute: () => {},
    isConnected: true, dispatchEvent: (e: Event) => fire(id, e.type, els[id]),
    addEventListener: (t: string, h: (e: unknown) => void) => { (on[id + ':' + t] ||= []).push(h); }, requestSubmit: () => {} });
  const els: Record<string, Record<string, any>> = Object.fromEntries(['.ql', '#rqAsk', '#rqText', '#rqGo', '#rqTo', '#rqFt', '#rqPz', '#rqList', '#rqDis', '#rqAMenu'].map((k) => [k, mk(k)]));
  els['#rqAsk'].querySelector = (q: string) => els[q] || null;
  const ui: Record<string, any> = {
    ...stubUi(), $: (q: string) => els[q] || null, post: async (u: string, b: unknown) => {
      posts.push([u, b]);
      if (u === '/assistant/requests') return { request: { id: 'ra_sent', ...b as object } };
      return u === '/asks' ? { request: { id: 'rq_sent', text: (b as { text: string }).text } } : {};
    },
    openSheet: (o: Record<string, unknown>) => { const sh: Record<string, any> = { ...o, querySelector: (q: string) => (q === '[data-ql-list]' ? list : null), addEventListener: (t: string, h: (e: unknown) => void) => { sh[t] = h; } }; sheets.push(sh); return sh; },
    ...over,
  };
  ui.sendAssistant = createAssistantSender({ post: ui.post, owner: () => 'fixture-operator', receipt: () => null });
  const view = createAsksView(ui);
  const target = (hits: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ closest: (q: string) => hits[q] ?? null, ...extra });
  const fire = (id: string, type: string, t: unknown) => (on[id + ':' + type] || []).forEach((h) => h({ target: t, preventDefault: () => {}, stopPropagation: () => {} }));
  const reopenComposer = () => {
    for (const id of ['.ql', '#rqAsk', '#rqText']) {
      els[id].isConnected = false;
      els[id] = mk(id);
      for (const key of Object.keys(on).filter(k => k.startsWith(id + ':'))) delete on[key];
    }
    els['#rqAsk'].querySelector = (q: string) => els[q] || null;
  };
  return { view, els, posts, sheets, list, target, fire, ui, reopenComposer };
}
/* The hub as the popup reads it: the Requests list and, for the Assistant, its role, conversation and messages. */
const apiFor = ({ L = [] as unknown[], role = { agent_label: 'Acme · Helper', yours: true, granted_by_name: 'the operator' } as unknown, conv = null as unknown, reqs = [] as unknown[], earlier = [] as unknown[] } = {}) => {
  const calls: string[] = [];
  const api = async (u: string) => {
    calls.push(u);
    if (u === '/assistant') return { role };
    if (u === '/assistant/conversation') return { conversation: conv };
    if (u === '/assistant/requests?scope=current') return { requests: reqs };
    if (u === '/assistant/requests?scope=earlier') return { requests: earlier };
    return { requests: L, counts: null };
  };
  return Object.assign(api, { calls });
};
const convOf = (o: Record<string, unknown> = {}) => ({ id: 'cv_1', started_at: now - 30 * m, state: 'done', last_text: 'Which tasks are blocked?', last_at: now - 5 * m, done_at: now - 5 * m, requests: 1, earlier: 2, ...o });
const asstReq = (id: string, text: string, at: number) => ({ id, text, sent_at: at, replies: [], changes: [], cards: [] });

describe('Requests as the one place to ask anyone (ADR-028)', () => {
  const asksSrc = readFileSync(join(process.cwd(), 'public', 'asks.js'), 'utf8').replace(/\r\n/g, '\n');

  it('restores a team draft on reload and retries its original key after a lost response', async () => {
    const sent: { submission_key: string; text: string }[] = [];
    const drafts = new Map<string, string>();
    let operatorId = 'admin-one';
    let pending: Promise<unknown> = Promise.resolve();
    const options = {
      draftOwner: () => operatorId,
      draftStore: {
        get: (key: string) => drafts.get(key) ?? null,
        set: (key: string, value: string | null) => { if (value) drafts.set(key, value); else drafts.delete(key); },
      },
      post: async (_url: string, body: { submission_key: string; text: string }) => {
        sent.push(body);
        if (sent.length === 1) throw new Error('The successful response never arrived');
        return { request: { id: 'rq_first', text: body.text } };
      },
      run: (fn: () => Promise<unknown>) => { pending = fn().catch((error: unknown) => error); },
    };
    const first = mounted(options);
    const reloaded = mounted(options);
    const differentOperator = mounted(options);
    try {
      (await first.view.treqs('team_a')).after();
      first.els['#rqText'].value = 'Check the totals.';
      first.fire('#rqText', 'input', first.els['#rqText']);
      first.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      expect(await pending).toBeInstanceOf(Error);

      operatorId = 'admin-two';
      (await differentOperator.view.treqs('team_a')).after();
      expect(differentOperator.els['#rqText'].value).toBe('');

      operatorId = 'admin-one';
      (await reloaded.view.treqs('team_a')).after();
      expect(reloaded.els['#rqText'].value).toBe('Check the totals.');
      reloaded.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      await pending;
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      expect(drafts.size).toBe(0);
    } finally {
      for (const screen of [first, reloaded, differentOperator]) clearInterval(screen.view.state.timer);
    }
  });

  it('recovers the committed request after an edit and leaves the new words for a deliberate second Ask', async () => {
    const sent: { submission_key: string; text: string; recover_existing: boolean }[] = [];
    const messages: string[] = [];
    let response: Promise<unknown> | undefined;
    const p = mounted({
      post: async (_url: string, body: typeof sent[number]) => {
        sent.push(body);
        if (sent.length === 1) throw new Error('The successful response never arrived');
        return { request: { id: 'rq_saved', text: sent.length === 2 ? sent[0]!.text : body.text } };
      },
      toast: (message: string) => messages.push(message),
      run: (fn: () => Promise<unknown>) => { response = fn().catch((error: unknown) => error); },
    });
    try {
      (await p.view.treqs('team_a')).after();
      const input = p.els['#rqText'];
      const edit = (text: string) => { input.value = text; p.fire('#rqText', 'input', input); };
      const submit = () => p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      const original = 'Check the totals.';
      const edited = '  Check the following week too.\n';
      edit(original); submit();
      expect(await response).toBeInstanceOf(Error);
      edit('');
      edit(edited); submit(); await response;
      expect(sent[1]).toEqual({ ...sent[0], text: edited, recover_existing: true });
      expect(input.value).toBe(edited);
      expect(messages).toContain('Original request found. Your edit is still a draft.');
      submit(); await response;
      expect(sent[2]?.submission_key).not.toBe(sent[0]?.submission_key);
      expect(sent[2]?.text).toBe(edited);
      expect(input.value).toBe('');
    } finally { clearInterval(p.view.state.timer); }
  });

  it.each(['', 'Check the following week too.'])('reconciles delayed Send after reopening the composer while preserving edits (%s)', async (nextDraft) => {
    const response = Promise.withResolvers<unknown>();
    let send: Promise<unknown> | undefined;
    const p = mounted({ post: () => response.promise, run: (fn: () => Promise<unknown>) => { send = fn(); } });
    try {
      (await p.view.treqs('team_a')).after();
      p.els['#rqText'].value = 'Check the totals.';
      p.fire('#rqText', 'input', p.els['#rqText']);
      p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      p.reopenComposer();
      (await p.view.treqs('team_a')).after();
      expect(p.els['#rqText'].value).toBe('Check the totals.');
      if (nextDraft) {
        p.els['#rqText'].value = nextDraft;
        p.fire('#rqText', 'input', p.els['#rqText']);
      }
      response.resolve({ request: { id: 'rq_first', text: 'Check the totals.' } });
      await send;
      expect(p.els['#rqText'].value).toBe(nextDraft);
      expect(p.els['#rqGo'].disabled).toBe(!nextDraft);
    } finally { clearInterval(p.view.state.timer); }
  });

  it('does not reload an old team after Send returns to a different team popup', async () => {
    const response = Promise.withResolvers<unknown>();
    const api = apiFor();
    let send: Promise<unknown> | undefined;
    const p = mounted({ api, post: () => response.promise, run: (fn: () => Promise<unknown>) => { send = fn(); } });
    try {
      (await p.view.treqs('team_a')).after();
      p.els['#rqText'].value = 'Check the totals.';
      p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      p.reopenComposer();
      (await p.view.treqs('team_p')).after();
      api.calls.length = 0;
      response.resolve({ request: { id: 'rq_first', text: 'Check the totals.' } });
      await send;
      expect(api.calls).toEqual([]);
    } finally { clearInterval(p.view.state.timer); }
  });

  it('keeps new words typed while the previous Assistant request is sending', async () => {
    const response = Promise.withResolvers<unknown>();
    let send: Promise<unknown> | undefined;
    const p = mounted({ api: apiFor({ conv: convOf() }), asstOn: () => true, openedFrom: () => 'asst',
      post: () => response.promise, run: (fn: () => Promise<unknown>) => { send = fn(); } });
    try {
      (await p.view.asks('')).after();
      p.els['#rqText'].value = 'Check the totals.';
      p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      p.els['#rqText'].value = 'Check the next week too.';
      p.fire('#rqText', 'input', p.els['#rqText']);
      response.resolve({ request: { id: 'ra_sent', text: 'Check the totals.', allow_changes: false, conversation_id: 'cv_1' } });
      await send;
      expect(p.els['#rqText'].value).toBe('Check the next week too.');
      expect(p.els['#rqGo'].disabled).toBe(false);
    } finally { clearInterval(p.view.state.timer); }
  });

  it('This page puts the page in front of the words, so each message and answer can name its mode', () => {
    const t = rqCtxText('Which tasks are blocked?', { kind: 'team', id: 'team_acme', label: 'Acme' });
    expect(t).toBe('Context: this page, Acme (team team_acme).\n\nWhich tasks are blocked?');
    expect(rqCtxOf(t)).toMatchObject({ mode: 'page', label: 'Acme', kind: 'team', id: 'team_acme', body: 'Which tasks are blocked?' });
    expect(rqCtxText('Hello', null)).toBe('Hello');
    expect(rqCtxOf('Hello')).toMatchObject({ mode: 'global', body: 'Hello' });
    expect(rqModeWords(rqCtxOf(t))).toBe('This page: Acme');
    expect(rqModeWords(rqCtxOf('Hello'))).toBe('Global');
    // The Assistant's messages name the mode under the message and under each answer (app.js asstReqHtml).
    expect(js).toContain('const c = rqCtxOf(q.text), mode = rqModeWords(c);');
    expect(js).toContain('${esc(asstWhen(x.created_at, now))} · ${esc(mode)}</span>${asstMd(x.text)}');
    expect(js).toContain("${q.allow_changes ? 'Changes allowed' : 'Question'} · ${esc(mode)}</span>");
  });

  it('offers the Assistant first in Ask whom only while an agent holds its role, and says so in one line otherwise', async () => {
    const withRole = mounted({ api: apiFor(), asstOn: () => true });
    (await withRole.view.asks('')).after();
    withRole.fire('#rqAsk', 'click', withRole.target({ '#rqTo': withRole.els['#rqTo'] }));
    const html = withRole.sheets[0].html as string;
    expect(html).toContain('<div class="overline sheet-group">Assistant</div><button type="button" class="sheet-item ql-pick-item" data-ql-pick-asst>');
    expect(html.indexOf('data-ql-pick-asst')).toBeLessThan(html.indexOf('data-ql-list'));
    // With no recent picks the teams still get their own heading, so they never read as part of the Assistant.
    expect(withRole.list.innerHTML.startsWith('<div class="overline sheet-group">Teams</div><div class="ql-team')).toBe(true);
    clearInterval(withRole.view.state.timer);
    const ended = mounted({ api: apiFor({ role: null }), asstOn: () => true });
    (await ended.view.asks('')).after();
    ended.fire('#rqAsk', 'click', ended.target({ '#rqTo': ended.els['#rqTo'] }));
    expect(ended.sheets[0].html).toContain('<p class="ql-asst-off"><i data-i="bot"></i><span>No agent holds the Assistant role now, so it is not offered.</span><button type="button" class="btn ghost sm" data-ql-asst-role>Give the role</button></p>');
    expect(ended.sheets[0].html).not.toContain('data-ql-pick-asst');
    expect(ended.list.innerHTML).not.toContain('sheet-group">Teams</div>');
    clearInterval(ended.view.state.timer);
    // Module off: no Assistant at all, and the hub is not asked about it.
    const off = mounted({ api: apiFor(), asstOn: () => false });
    (await off.view.asks('')).after();
    off.fire('#rqAsk', 'click', off.target({ '#rqTo': off.els['#rqTo'] }));
    expect(off.sheets[0].html).not.toContain('Assistant');
    expect((off.ui.api as ReturnType<typeof apiFor>).calls.some((u) => u.startsWith('/assistant'))).toBe(false);
    clearInterval(off.view.state.timer);
  });

  it('starts where the popup opened: the Assistant from its icon, the team from a board, the last choice otherwise', async () => {
    const from = (f: string, role: unknown = undefined, saved: string | null = null) => createAsksView({ ...stubUi(), api: apiFor(role === undefined ? {} : { role }), asstOn: () => true, openedFrom: () => f, store: { get: () => saved, set: () => {} } });
    const toOf = (b: string) => b.slice(b.indexOf('id="rqTo"'), b.indexOf('</button>', b.indexOf('id="rqTo"')));
    expect(toOf((await from('asst').asks('')).b)).toContain('<span>Assistant</span>');
    expect(toOf((await from('asst', null).asks('')).b), 'no role: the Assistant is not offered').toContain('<span>Builders</span>');
    expect(toOf((await from('', undefined, JSON.stringify({ asst: true })).treqs('team_a')).b), "a team's own Requests start at that team").toContain('<span>Builders</span>');
    expect(toOf((await from('', undefined, JSON.stringify({ asst: true })).asks('')).b), 'the last choice').toContain('<span>Assistant</span>');
    expect(toOf((await from('').asks('')).b)).toContain('<span>Builders</span>');
    expect(js).toContain("const askAssistant = () => reqPopShow('asks', '', true, 'asst');");
    expect(js).toContain("const ae = t.closest('[data-go=\"asks\"]'); if (ae) { e.preventDefault(); closeSheet(); askAssistant(); return; }");
  });

  it('has Global and This page as one-click chips; This page names the page and goes with the words; Send carries the conversation', async () => {
    const ctx = { kind: 'team', id: 'team_acme', label: 'Acme' };
    const p = mounted({ api: apiFor({ conv: convOf() }), asstOn: () => true, openedFrom: () => 'asst', pageCtx: () => ctx });
    const v = await p.view.asks('');
    expect(v.b).toContain('<button type="button" class="ql-mode" data-ql-mode="global" aria-pressed="true" title="The whole hub, every project">Global</button>');
    expect(v.b).toContain('data-ql-mode="page" aria-pressed="false" title="Acme goes with the message as context"><span>This page: Acme</span>');
    expect(v.b).toContain('<details class="ql-compose-options"><summary>Options</summary>');
    v.after();
    try {
      p.fire('#rqAsk', 'click', p.target({ '[data-ql-mode]': { dataset: { qlMode: 'page' }, disabled: false } }));
      expect(p.els['#rqFt'].innerHTML).toContain('data-ql-mode="page" aria-pressed="true"');
      expect(p.els['#rqFt'].innerHTML).toContain('<span class="pill info">This page</span>');
      p.els['#rqText'].value = 'Which tasks are blocked?';
      p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(p.posts[0]).toEqual(['/assistant/requests', { text: 'Context: this page, Acme (team team_acme).\n\nWhich tasks are blocked?', allow_changes: false, conversation_id: 'cv_1', submission_key: expect.stringMatching(/^[a-f0-9]{32}$/), recover_existing: true }]);
    } finally { clearInterval(p.view.state.timer); }
    // A screen with no project, team or agent: This page is off and says why.
    const none = await createAsksView({ ...stubUi(), api: apiFor(), asstOn: () => true, openedFrom: () => 'asst', pageCtx: () => null }).asks('');
    expect(none.b).not.toContain('data-ql-mode="page"');
    // Only the administrator who gave the role sends.
    const other = await createAsksView({ ...stubUi(), api: apiFor({ role: { yours: false, granted_by_name: 'Ines' } }), asstOn: () => true, openedFrom: () => 'asst' }).asks('');
    expect(other.b).toContain('<span class="ql-who warn" id="rqWho" aria-live="polite">Only Ines, who gave the role, can message the Assistant.</span>');
    // The page under the popup: a team, a project or an agent on screen.
    expect(js).toContain("if (RQ_TEAM_VIEWS.has(DR.type)) { const t = (S.teams || []).find((x) => x.id === first); return t ? { kind: 'team', id: t.id, label: t.name } : null; }");
  });

  it('opens with Ctrl/Cmd + /, never from inside a text box, and Help lists it', () => {
    const h = js.indexOf("if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === '/') {");
    expect(h).toBeGreaterThan(-1);
    expect(js.slice(h, h + 300)).toContain("if (e.target.matches?.('input,select,textarea') || e.target.isContentEditable) return;");
    expect(js.slice(h, h + 300)).toContain("if (S.me?.role === 'admin') { e.preventDefault(); askAssistant(); }");
    // Before the line that leaves every modified key alone.
    expect(h).toBeLessThan(js.indexOf("if (e.target.matches?.('input,select,textarea') || e.metaKey || e.ctrlKey || e.altKey) return;"));
    expect(js).toContain("['Ctrl / ⌘ + /', 'Ask the Assistant (Requests)']");
  });

  it('Clear is the only item of the Assistant\'s menu, asks with the approved words, and posts only on yes', async () => {
    expect(RQ_CLEAR_CONFIRM).toBe('Clear this conversation? This starts a new conversation. The old one is hidden, not deleted. Requests to teams and agents stay.');
    for (const yes of [false, true]) {
      const p = mounted({ api: apiFor({ conv: convOf() }), asstOn: () => true, openedFrom: () => 'asst', confirm: () => yes });
      const v = await p.view.asks('');
      expect(v.b).toContain('id="rqAMenu" aria-haspopup="menu" aria-label="Assistant menu">Conversation options');
      v.after();
      try {
        p.fire('#rqAsk', 'click', p.target({ '#rqAMenu': p.els['#rqAMenu'] }));
        const menu = p.sheets.at(-1)!;
        expect(menu.html).toBe('<div class="sheet-list" role="menu"><button type="button" class="sheet-item bad" role="menuitem" data-ql-clear><i data-i="rot"></i><span>Clear conversation</span></button></div>');
        p.view.state.A.conv = convOf({ id: 'cv_new' });
        menu.click({ target: p.target({ '[data-ql-clear]': {} }) });
        await new Promise((r) => setTimeout(r, 0));
        expect(p.posts).toEqual(yes ? [['/assistant/conversation/clear', { conversation_id: 'cv_1' }]] : []);
      } finally { clearInterval(p.view.state.timer); }
    }
  });

  it('lists the Assistant conversation as one row with its chips, beside the team requests; Working is never its chip', async () => {
    expect(rqAsstRow(null)).toBeNull();
    expect(rqAsstRow(convOf({ state: null }))).toBeNull();
    const waiting = rqAsstRow(convOf({ state: 'waiting', done_at: null }));
    expect([rqMatch(waiting, 'waiting'), rqMatch(waiting, 'working'), rqMatch(waiting, 'needs')]).toEqual([true, false, false]);
    expect(rqMatch(rqAsstRow(convOf({ state: 'needs_you' })), 'needs')).toBe(true);
    expect(rqMatch(rqAsstRow(convOf({ done_at: now })), 'today', now)).toBe(true);
    expect(rqAsstTag(waiting)).toEqual(['Waiting for a reply', 'idle']);
    expect(rqAsstTag(rqAsstRow(convOf({ state: 'needs_you' })))).toEqual(['Needs you', 'warn']);
    // The chips count it: the hub's counts cover the team requests, the Assistant's row is added.
    expect(rqCountsAll([], { all: 2, needs_you: 0, working: 1, sent: 0, seen: 0, waiting: 1, done_today: 0 }, [waiting])).toMatchObject({ '': 3, waiting: 2, working: 1 });
    const L = [req({ id: 'rq_ac', team_id: 'team_a', team_name: 'Builders', agent_id: 'agt_lead', agent_label: 'Lead' })];
    const v = await createAsksView({ ...stubUi(L), api: apiFor({ L, conv: convOf({ last_text: 'Context: this page, Acme (team team_acme).\n\nWhich tasks are blocked?' }), reqs: [asstReq('ar_1', 'Which tasks are blocked?', now - 6 * m)] }), asstOn: () => true,
      asstReqHtml: (q: { id: string }, c: { mode: string }, ro: boolean) => `<section data-req="${q.id}" data-mode="${c.mode}"${ro ? ' data-ro' : ''}></section>` }).asks('');
    expect(v.b).toContain('<article class="ql-row ql-asst ql-s-done" data-ql="asst">');
    expect(v.b).toContain('<p class="ql-text">Which tasks are blocked?</p>');
    expect(v.b).toContain('<span class="meta ql-sent">Assistant · This page: Acme</span><span class="pill ok">Answered</span>');
    expect(v.b).toContain('<div class="ql-more ql-conv" hidden><section data-req="ar_1" data-mode="global"></section></div>');
    expect(v.b).toContain('data-ql="rq_ac"');
    // Sorted with the rest (done sinks), but first and unfolded while the Assistant is the To choice.
    expect(v.b.indexOf('data-ql="rq_ac"')).toBeLessThan(v.b.indexOf('data-ql="asst"'));
    const chosen = await createAsksView({ ...stubUi(L), api: apiFor({ L, conv: convOf(), reqs: [asstReq('ar_1', 'Hello', now - 6 * m)] }), asstOn: () => true, openedFrom: () => 'asst',
      asstReqHtml: (q: { id: string }) => `<section data-req="${q.id}"></section>` }).asks('');
    const list = chosen.b.slice(chosen.b.indexOf('id="rqList"'));
    expect(list.indexOf('data-ql="asst"')).toBeLessThan(list.indexOf('data-ql="rq_ac"'));
    expect(list).toContain('<div class="ql-more ql-conv"><section data-req="ar_1"></section></div>');
    // A team's own Requests never show the Assistant's row.
    const one = await createAsksView({ ...stubUi(L), api: apiFor({ L, conv: convOf() }), asstOn: () => true }).treqs('team_a');
    expect(one.b).not.toContain('ql-asst');
  });

  it('has a Who filter (everyone, the Assistant, a team, one agent under its team); the Assistant shows its earlier chats read only', async () => {
    const L = [req({ id: 'rq_ac', team_id: 'team_a', team_name: 'Builders', agent_id: 'agt_lead', agent_label: 'Lead' }), req({ id: 'rq_dv', team_id: 'team_a', team_name: 'Builders', agent_id: 'agt_dev', agent_label: 'Dev' })];
    const hub = apiFor({ L, conv: convOf(), reqs: [asstReq('ar_1', 'Hello', now - 6 * m)], earlier: [asstReq('ar_0', 'An older question', now - 3 * 24 * 60 * m)] });
    const html = (q: { id: string }, _c: unknown, ro: boolean) => `<section data-req="${q.id}"${ro ? ' data-ro' : ''}></section>`;
    const view = createAsksView({ ...stubUi(L), api: hub, asstOn: () => true, asstReqHtml: html });
    const v = await view.asks('');
    const who = v.b.slice(v.b.indexOf('<label class="ql-whof">'), v.b.indexOf('</label>', v.b.indexOf('<label class="ql-whof">')));
    expect(who).toContain('<option value="" selected>Everyone</option><option value="asst">Assistant</option>');
    expect(who).toContain('<optgroup label="Teams"><option value="team:team_a">Builders</option><option value="team:team_p">Docs</option></optgroup>');
    expect(who).toContain('<optgroup label="Agents · Builders"><option value="agent:agt_lead">Lead</option><option value="agent:agt_dev">Dev</option></optgroup>');
    expect(hub.calls).not.toContain('/assistant/requests?scope=earlier');
    view.state.who = 'asst';
    const a = await view.asks('');
    expect(hub.calls).toContain('/assistant/requests?scope=earlier');
    const list = a.b.slice(a.b.indexOf('id="rqList"'));
    expect(list).toContain('data-ql="asst"');
    expect(list).not.toContain('data-ql="rq_ac"');
    expect(list).toContain('<section class="ql-earlier" aria-label="Earlier chats"><div class="overline sheet-group">Earlier chats · read only</div><section data-req="ar_0" data-ro></section></section>');
    view.state.who = 'agent:agt_dev';
    const d = await view.asks('');
    expect(d.b.slice(d.b.indexOf('id="rqList"'))).toContain('data-ql="rq_dv"');
    expect(d.b.slice(d.b.indexOf('id="rqList"'))).not.toContain('data-ql="rq_ac"');
    expect(rqWhoMatch(rqAsstRow(convOf()), 'team:team_a')).toBe(false);
    // Read only: an earlier chat shows its words and answers, no Undo or cards.
    expect(js).toContain('...(ro ? [] : q.changes.map((x) => [x.created_at, asstChangeHtml(x, q, now, prompts)])),');
    expect(asksSrc).toContain("root.addEventListener('change', (e) => { if (e.target.id !== 'rqWhoF') return; st.who = e.target.value;");
  });

  it('styles the mode chips, the Who filter and the earlier chats, with Who on its own line on a phone', () => {
    for (const k of ['.ql-modes{', '.ql-mode[aria-pressed="true"]{', '.ql-allow{', '.ql-asst-off{', '.ql-filt{', '.ql-whof{', '.ql-earlier{']) expect(css).toContain(k);
    expect(css).toContain('  .ql-whof{margin-inline-start:0;flex:1 1 100%}');
    // A long name never pushes the Who select past the popup's padding on a phone.
    expect(css).toContain('  .ql-whof{max-inline-size:100%}\n  .ql-whof select{flex:1 1 0;min-inline-size:0;inline-size:100%;max-inline-size:none;text-overflow:ellipsis}');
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
    expect(shut.b).toContain('<details class="ql-list-options"><summary>Request options</summary>');
    expect(shut.b).toContain('<button type="button" class="btn ghost sm" data-ql-dis aria-expanded="false">Dismissed requests (1)</button>');
    expect(shut.b).not.toContain('An old ask');
    expect(urls).toEqual(['/asks?limit=200']);
    view.state.showD = true;
    const open = await view.asks('');
    expect(urls.at(-1)).toBe('/asks?limit=200&dismissed=1');
    expect(open.b).toContain('Close dismissed history');
    expect(open.b).toContain('class="ql-row ql-dis-row" data-ql-d="rq_gone"');
    expect(open.b).toContain('data-ql-restore="rq_gone"');
    expect(open.b).toContain('data-ql-delete="rq_gone"');
    expect(open.b).toContain('Dismissed 5m ago');
    // A dismissed request is not in the main list.
    expect(open.b.slice(0, open.b.indexOf('id="rqDis"'))).not.toContain('An old ask');
  });
  it('asks first when the request is still open, then hides it at once with Undo; Undo reopens one the dismiss closed', () => {
    expect(asksSrc).toContain("'Dismiss this request? It is still open, so dismissing it also closes it.'");
    expect(asksSrc).toContain("if (q && q.state !== 'done' && !(ui.confirm || globalThis.confirm)(");
    expect(asksSrc).toContain("st.L = st.L.filter((x) => x.id !== id); st.dn += 1; st.key = ''; redraw(f, team);");
    expect(asksSrc).toContain("fn: () => restore(null, id, !!r.closed, f, team, r.dismissed_at)");
    expect(asksSrc).toContain("...(dismissedAt ? { dismissed_at: dismissedAt } : {})");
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

describe('the Backlog screen: its title and Chat with coordinator', () => {
  const fnOf = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };

  it('is titled Backlog on every way in: its header, crumb and app bar, and the Project popup row', () => {
    expect(js).toContain(": tab === 'des' ? 'Backlog' : bpSent(bpTabName(tab, kind));");
    expect(js).toContain('here: { label: secLabel },');
    expect(js).toContain('dbar: { title: secLabel,');
    expect(js).toContain("bpLine('Backlog', to('des'), s.open_designs ? plural(s.open_designs, 'open design') : '')");
    expect(js).not.toContain("'Designs'");
    // Its empty state names it the same way.
    expect(js).toContain("${rows || none('check', 'Nothing in the backlog', true)}");
    expect(js).not.toContain('No designs here');
    // A screen reader hears the same name for its status chips.
    expect(js).toContain('<div class="seg bp-seg" role="group" aria-label="Backlog">${chips}</div>');
    expect(js).not.toContain('aria-label="Designs"');
  });

  it('reaches the team the screen is for, or the project\'s only team, and only one running or paused with a coordinator', () => {
    const teams = [
      { id: 'tm_acme', project_id: 'prj_1', status: 'running', lead_id: 'agt_ac' },
      { id: 'tm_north', project_id: 'prj_1', status: 'paused', lead_id: 'agt_nw' },
      { id: 'tm_solo', project_id: 'prj_2', status: 'running', lead_id: 'agt_so' },
      { id: 'tm_draft', project_id: 'prj_3', status: 'draft', lead_id: 'agt_dr' },
      { id: 'tm_nolead', project_id: 'prj_4', status: 'running', lead_id: null },
    ];
    const pick = new Function('S', 'bpPart', `${fnOf('function bpChatTeam(')}; return bpChatTeam;`)({ teams }, (t: string) => !!t && t !== 'project');
    expect(pick('prj_1', 'tm_north')?.id).toBe('tm_north');
    expect(pick('prj_1', 'tm_acme')?.id).toBe('tm_acme');
    // Two teams and no team named: nobody to pick, so no button.
    expect(pick('prj_1', '')).toBeNull();
    expect(pick('prj_1', 'project')).toBeNull();
    expect(pick('prj_2', '')?.id).toBe('tm_solo');
    expect(pick('prj_3', 'tm_draft')).toBeNull();
    expect(pick('prj_4', 'tm_nolead')).toBeNull();
  });

  it('puts the accent button just before ⋯ on a desktop and first in the ⋯ menu on a phone, both opening the team\'s Requests', () => {
    expect(js).toContain("const chatTeam = tab === 'des' ? bpChatTeam(pid, team) : null, chatFn = () => askTeamAbout(chatTeam.id, BL_CHAT_TEXT);");
    expect(js).toContain(`+ (chatTeam ? '<button type="button" class="btn sm pri only-d" id="bpChat" aria-haspopup="dialog">Chat with coordinator</button>' : '') + (tab === '1' ? '' : moreBtn()),`);
    expect(js).toContain("menu: tab === '1' ? [] : [!wide && chatTeam ? { label: 'Chat with coordinator', icon: 'chat', fn: chatFn } : null, wide ? { label: 'Export'");
    expect(js).toContain("const chb = $('#bpChat'); if (chb) chb.onclick = chatFn;");
    expect(js).toContain("const BL_CHAT_TEXT = 'About the backlog: ';");
    expect(js).toContain("const askTeamAbout = (id, text) => reqPopShow('treqs', id, true, 'coord', text);");
    expect(js).toContain('RQ_FOCUS = focus; RQ_FROM = from; RQ_DRAFT = draft;');
    expect(js).toContain("takeDraft: () => { const d = RQ_DRAFT; RQ_DRAFT = ''; return d; },");
  });

  it('opens Requests with To set to the team\'s coordinator and the words begun, and sends them to that coordinator', async () => {
    let from = '', draft = '';
    const p = mounted({ openedFrom: () => { const f = from; from = ''; return f; }, takeDraft: () => { const d = draft; draft = ''; return d; }, takeFocus: () => true });
    try {
      // The last choice in this team was one of its agents: Chat with coordinator still goes to the coordinator.
      await p.view.treqs('team_a');
      p.view.state.to = { team: 'team_a', agent: 'agt_dev' };
      from = 'coord'; draft = 'About the backlog: ';
      const v = await p.view.treqs('team_a');
      expect(p.view.state.to).toEqual({ team: 'team_a', agent: 'agt_lead' });
      expect(v.b).toContain('Builders');
      v.after();
      expect(p.els['#rqText'].value).toBe('About the backlog: ');
      p.els['#rqText'].value += 'the tide chart first, please.';
      p.els['#rqAsk'].onsubmit({ preventDefault: () => {} });
      await new Promise((r) => setTimeout(r, 0));
      expect(p.posts[0]).toEqual(['/asks', { team_id: 'team_a', agent_id: 'agt_lead', text: 'About the backlog: the tide chart first, please.',
        submission_key: expect.stringMatching(/^[0-9a-f]{32}$/), recover_existing: true }]);
      // The words are used once: opening Requests again starts empty.
      p.els['#rqText'].value = '';
      (await p.view.treqs('team_a')).after();
      expect(p.els['#rqText'].value).toBe('');
    } finally { clearInterval(p.view.state.timer); }
  });
});

it('keeps coordinator chat on one recipient and expands unread follow-up replies with their earlier state', async () => {
  const updated = req({ id: 'req_followup', agent_id: 'agt_lead', state: 'working',
    text: 'Follow-up to req_original\n\nPrevious state:\nStatus: Waiting on testing\n\nFollow-up:\nWhat changed?',
    items: [{ type: 'reply', id: 'rep_1', text: 'Testing passed.', created_at: now, updated_at: now }] });
  const urls: string[] = [];
  const ui = { ...stubUi(), coordinatorOnly: true, requestRead: () => null,
    api: async (url: string) => { urls.push(url); return { requests: [updated, req({ id: 'req_other', agent_id: 'agt_dev', text: 'Unrelated' })] }; } };
  const view = await createAsksView(ui).treqs('team_a');
  expect(urls).toEqual(['/asks?limit=200&team=team_a&agent=agt_lead']);
  expect(view.coordinator).toMatchObject({ team: 'Builders', name: 'lead' });
  expect(view.b).toContain('aria-expanded="true" data-ql-toggle="req_followup"');
  expect(view.b).toContain('Previous state');
  expect(view.b).toContain('Testing passed.');
  expect(view.b).toContain('Follow up');
  expect(view.b).not.toMatch(/Unrelated|id="rqTo"|id="rqWhoF"/);
});
