/* Requests (docs/design-guidelines.md, Requests): what the operator asks the Assistant, a team or one agent in plain words, one
   line per request showing what the team did for it, and the Assistant's conversation as one row (ADR-028). The hub's routes are /api/asks (GET list with counts, GET one, POST create, POST close and reopen, POST dismiss and restore;
   /api/requests is the access requests in Settings). Answering a linked question is the decision screen's own answer
   (POST /api/decisions/:id/answer). The helpers above createAsksView are pure, so the tests run them without a console. */
// Agents' text on a stop's one-line label is plain text through the console's one helper (docs/design-guidelines.md, List row).
import { mdInline, mdPlain } from './md.js';

/* The filter chips, in order: key, label. Working groups the in-flight states (sent, seen, working). */
export const RQ_FILTERS = [['', 'All'], ['needs', 'Needs you'], ['working', 'Working'], ['waiting', 'Waiting'], ['today', 'Done today']];
/* The colour of each state's dot and badge (the CSS classes .ql-dot-s and .ql-n.has). */
const RQ_TONE = { needs: 'warn', working: 'info', waiting: 'idle', today: 'ok' };
const RQ_WORKING = ['sent', 'seen', 'working'];
const TASK_DONE = ['done', 'approved', 'closed', 'cancelled', 'discarded'];
const Q_OPEN = ['open', 'relayed', 'pending', 'asked', 'more_info', 'needs_info'];
/* A label cut to n characters on a whole word, with an ellipsis (the line is one line). */
export const rqCut = (s, n) => {
  if (s.length <= n) return s;
  const c = s.slice(0, n), at = c.lastIndexOf(' ');
  return `${(at > n * 0.5 ? c.slice(0, at) : c).replace(/[\s.,;:!?-]+$/, '')}…`;
};

/* Why a request waits, in words; the hub's reason codes, else the code itself. */
export const rqReason = (r) => ({ team_paused: 'team paused', team_inactive: 'team inactive', team_ended: 'team ended', claude_signed_out: 'Claude signed out', wake_held: 'waking paused', agent_unknown: 'agent missing on the PC', wake_failed: 'wake failed',
  recipient_unavailable: 'recipient unavailable', no_paired_pc: 'no paired PC', pc_offline: 'PC offline', pc_unavailable: 'PC unavailable',
  connector_too_old: 'connector needs an update', request_not_queued: 'wake not queued', request_pc_changed: 'recipient PC changed', no_reply: 'no reply yet', usage_disabled: 'usage reporting off',
  input_budget: 'team input budget', launch_budget: 'team launch budget' }[r]
  || (r ? String(r).replace(/_/g, ' ') : 'not delivered'));
/* Where a sent request's wake went on the agent's PC (the hub's via): one plain line, or none before the PC answered. "Sent", never
   "Delivered": the console cannot see the chat act on it until the agent reads it. */
export const rqVia = (q) => (q.state !== 'sent' ? null : { open_session: 'Sent to your open session.', next_message: 'Shows at your next message in its open chat.', new_session: 'The connector started a turn.' }[q.via] || null);
/* The state tag: [label, pill tone]. A request that needs the operator says what kind of answer: a decision when the coordinator relayed a question to them. */
export function rqTag(q) {
  if (q.state === 'needs_you') return [(q.needs_you || []).some((n) => n.status === 'relayed') ? 'Your decision' : 'Your answer', 'warn'];
  if (q.state === 'waiting') return [`Waiting: ${rqReason(q.reason)}`, 'bad'];
  if (q.state === 'done') return q.done_by === 'closed' ? ['Closed', 'idle'] : ['Answered', 'ok'];
  return [{ working: 'Working', seen: 'Seen', sent: 'Sent' }[q.state] || 'Sent', q.state === 'working' ? 'acc' : 'idle'];
}
const dayStart = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
/* When a request last moved: its newest item, a state change, or closing it. */
export const rqMoved = (q) => Math.max(q.updated_at || 0, q.last_item_at || 0, q.closed_at || 0, q.created_at || 0);
const followParts = (text) => /^Follow-up to req_[a-z0-9]+\n\n(?:Replying to:\n(?<quote>[^\n]+)\n\n)?Previous state:\n(?<previous>[\s\S]*?)\n\nFollow-up:\n(?<message>[\s\S]+)$/i.exec(text || '')?.groups;
const requestWords = (text) => followParts(text)?.message || text;
const latestReply = (q) => (q.items || []).findLast((it) => it.type === 'reply' && it.text);
const activityStamp = (q) => (q.items?.length ? JSON.stringify(q.items.map((it) => [it.id, it.updated_at || it.created_at, it.status, it.phase])) : '');
const followSnapshot = (q) => {
  const plain = (value, limit) => rqCut(mdPlain(value).replace(/\s+/g, ' ').trim(), limit);
  const reply = latestReply(q), work = (q.items || []).filter((it) => it.type === 'task' || it.type === 'question').slice(-4);
  return [
    'Asked: ' + plain(requestWords(q.text), 260),
    'Status: ' + rqTag(q)[0],
    ...(reply ? ['Last reply: ' + plain(reply.text, 680)] : []),
    ...work.map((it) => `${plain(it.title || it.type, 110)} · ${it.phase || it.status}`),
  ].join('\n');
};
const followText = (q, quote = '') => `Follow-up to ${q.id}\n\n${quote ? 'Replying to:\n' + quote + '\n\n' : ''}Previous state:\n${followSnapshot(q)}\n\nFollow-up:\n`;
export const rqDoneToday = (q, now = Date.now()) => q.state === 'done' && (q.done_at || q.closed_at || rqMoved(q)) >= dayStart(now);
export function rqMatch(q, f, now = Date.now()) {
  if (f === 'needs') return q.state === 'needs_you';
  if (f === 'working') return RQ_WORKING.includes(q.state);
  if (f === 'waiting') return q.state === 'waiting';
  if (f === 'today') return rqDoneToday(q, now);
  return true;
}
/* Counts per chip. The hub's counts win where it sends them (they cover more than one page); the list fills in the rest. */
export function rqCounts(L, hub = null, now = Date.now()) {
  const own = Object.fromEntries(RQ_FILTERS.map(([k]) => [k, L.filter((q) => rqMatch(q, k, now)).length]));
  if (!hub) return own;
  const n = (v, d) => (typeof v === 'number' ? v : d);
  return { '': n(hub.all, own['']), needs: n(hub.needs_you, own.needs), working: typeof hub.working === 'number' ? hub.working + n(hub.sent, 0) + n(hub.seen, 0) : own.working,
    waiting: n(hub.waiting, own.waiting), today: n(hub.done_today, own.today) };
}
/* Needs you first, then the open ones most recently moved first; done ones sink below, most recently closed first. */
export function rqSort(L) {
  const rank = (q) => (q.state === 'needs_you' ? 0 : q.state === 'done' ? 2 : 1);
  return [...L].sort((a, b) => rank(a) - rank(b) || rqMoved(b) - rqMoved(a) || String(a.id).localeCompare(String(b.id)));
}

/* One linked item as a stop: what it is, where it opens and whether it has happened (done), is under way (now), waits on the
   operator (needs) or is still ahead. */
export function rqStop(it, q) {
  const waits = (q.needs_you || []).some((n) => n.decision_id === it.id);
  const at = it.created_at || 0;
  if (it.type === 'task') {
    const done = TASK_DONE.includes(it.status);
    if (!done && q.team_ended) return { kind: 'task', id: it.id, label: it.title || 'Task', sub: 'Team ended', state: 'warn', at };
    return { kind: 'task', id: it.id, label: it.title || 'Task', sub: [it.assignee_label, done ? (it.status === 'cancelled' || it.status === 'discarded' ? it.status : 'done') : it.phase || it.status].filter(Boolean).join(' · '), state: done ? 'done' : 'now', at };
  }
  if (it.type === 'question' || it.type === 'decision') {
    const open = waits || Q_OPEN.includes(it.status);
    if (open && q.team_ended) return { kind: 'question', id: it.id, label: it.title || 'Question', sub: 'Team ended', state: 'warn', at };
    return { kind: 'question', id: it.id, label: it.title || 'Question', sub: open ? 'question for you' : 'answered', state: open ? 'needs' : 'done', at };
  }
  if (it.type === 'report') return { kind: 'report', id: it.id, label: it.title || 'Report', sub: 'report', state: 'done', at };
  const author = it.agent_label || (it.agent_id === q.agent_id ? q.agent_label : '');
  return { kind: 'reply', id: it.id, label: it.title || it.text || 'Reply', sub: [it.final && q.state === 'done' ? 'Final reply' : 'Reply', author].filter(Boolean).join(' · '), state: 'done', at };
}
/* The line of a request (docs/design-guidelines.md, Requests): the request's own stop, then its items in time order. Two or more
   tasks fork into branches that meet at the outcome: up to 4 shown, else 3 and "+N more". Items dated after the first task follow
   the fork, before the outcome. A waiting request ends in a pause or warning stop before its outcome. */
export function rqLine(q) {
  const items = [...(q.items || [])].sort((a, b) => (a.created_at || 0) - (b.created_at || 0)).map((it) => rqStop(it, q));
  const tasks = items.filter((s) => s.kind === 'task');
  const mode = q.state === 'done' ? 'done' : q.state === 'waiting' ? 'waiting' : 'open';
  const head = { kind: 'ask', id: q.id, label: 'Asked', sub: q.agent_label || '', state: 'done', at: q.created_at || 0 };
  let before = items, fork = null, after = [];
  if (tasks.length >= 2) {
    const t0 = tasks[0].at;
    before = items.filter((s) => s.kind !== 'task' && s.at < t0);
    after = items.filter((s) => s.kind !== 'task' && s.at >= t0);
    const shown = tasks.length > 4 ? 3 : tasks.length;
    fork = { branches: tasks.slice(0, shown), more: tasks.length - shown };
  }
  const wait = mode === 'waiting' ? { kind: 'wait', id: q.id, label: `Waiting: ${rqReason(q.reason)}`, sub: '', state: q.reason === 'team_paused' ? 'pause' : 'warn', at: 0 } : null;
  const outcome = { kind: 'end', id: q.id, label: mode === 'done' ? rqTag(q)[0] : 'Outcome',
    sub: q.state === 'working' ? (tasks.some((s) => s.state === 'now') ? 'Work still open' : 'Awaiting final response') : '',
    state: mode === 'done' ? 'end' : 'ahead', at: q.closed_at || 0 };
  return { mode, stops: [head, ...before], fork, after: wait ? [...after, wait] : after, outcome };
}
/* How the segment into a stop is drawn: solid up to what has happened or is under way, dashed to what is ahead, dotted while waiting. */
export const rqSeg = (mode, s) => (mode === 'waiting' && (s.kind === 'wait' || s.kind === 'end') ? 'dotted' : s.state === 'ahead' ? 'dashed' : 'solid');

/* The stop glyphs: 16 px SVGs, coloured by the stop's class. */
const GLYPH = {
  done: '<circle cx="8" cy="8" r="5" fill="currentColor"/>',
  now: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="8" cy="8" r="2" fill="currentColor"/>',
  needs: '<circle cx="8" cy="8" r="6" fill="currentColor"/><path d="M8 4.5v4M8 10.6v.9" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round"/>',
  ahead: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.6 2.2"/>',
  end: '<circle cx="8" cy="8" r="6.5" fill="currentColor"/><path d="M5 8.2l2 2 4-4.4" fill="none" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  pause: '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6.3 5.5v5M9.7 5.5v5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  warn: '<path d="M8 2l6.3 11H1.7z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.5v3M8 11.3v.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
};
/* How wide a fork's fan is for n branches: in proportion to how far the last branch drops (40 px per branch), 48 to 96 px. */
export const rqFanW = (n) => Math.min(96, Math.max(48, Math.round(24 + 0.6 * (n - 1) * 40)));
export const rqGlyph = (state) => `<svg class="ql-g" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">${GLYPH[state] || GLYPH.done}</svg>`;
const STATE_WORDS = { done: 'done', now: 'under way', needs: 'waits for you', ahead: 'ahead', end: 'done', pause: 'paused', warn: 'held' };

/* An agent's short name where its team is already said ("Ask whom", the To button): leading " · " parts that repeat the team's
   name, its project or a prefix every agent shares are dropped. Never empty: a label that is all prefix stays whole. */
export function rqShort(label, ctx = []) {
  const parts = String(label ?? '').split(' · '), skip = new Set(ctx.filter(Boolean).map((c) => String(c).trim().toLowerCase()));
  let i = 0;
  while (i < parts.length - 1 && skip.has(parts[i].trim().toLowerCase())) i++;
  return parts.slice(i).join(' · ');
}
/* The first " · " part every label shares (a project prefix on every row), when there are two labels or more and each has one. */
export function rqCommon(labels) {
  const P = labels.map((l) => String(l ?? '').split(' · '));
  if (P.length < 2 || P.some((p) => p.length < 2)) return null;
  const first = P[0][0].trim();
  return P.every((p) => p[0].trim().toLowerCase() === first.toLowerCase()) ? first : null;
}
/* Who answers a request to team t: its coordinator, the one agent picked, or, in a team with no coordinator, the agent it goes
   to instead (its first member, as the hub needs one named). name gives an agent's short name. agent: who gets it (null when
   nobody can); line: the muted words under the To picker; row: the hint on the team's row in "Ask whom"; noCoord: the team has
   no coordinator. */
export function rqWho(t, agent, name = (a) => a) {
  const coord = t?.lead_id || null, first = (t?.agent_ids || [])[0] || null, a = agent || coord || first;
  if (!t) return { agent: null, line: 'Choose who answers', row: '', noCoord: false };
  if (!a) return { agent: null, line: 'Nobody can answer: this team has no agents yet.', row: 'no agents', noCoord: !coord };
  const row = coord ? 'coordinator answers' : `no coordinator · ${name(first)} answers`;
  if (a === coord) { const n = name(a); return { agent: a, line: /coordinator/i.test(n) ? 'The coordinator answers' : `The coordinator answers: ${n}`, row, noCoord: false }; }
  if (!coord) return { agent: a, line: `This team has no coordinator, so ${name(a)} answers instead.`, row, noCoord: true };
  return { agent: a, line: `${name(a)} answers, not the coordinator`, row, noCoord: false };
}
/* Who has a sent request, for its card: "To Acme · Coordinator", or the agent's short name when it went to one agent (the team's
   name only where the list shows several teams). coordId: the team's coordinator, if the console knows the team. */
export function rqSentTo(q, coordId, short, showTeam) {
  const who = q.agent_id && q.agent_id === coordId ? 'Coordinator' : short(q.agent_label || q.agent_id || '');
  return `To ${[showTeam ? q.team_name : '', who].filter(Boolean).join(' · ')}`;
}
/* The Assistant in Requests (ADR-028). Its mode travels in the message itself, so the Assistant reads the page as context and
   every device shows which mode a message used: Global sends the words alone; This page puts one line in front of them. */
const CTX_RE = /^Context: this page, (.+?) \(([a-z_]+) ([^)\s]+)\)\.\n\n/;
export const rqCtxText = (text, ctx) => (ctx ? `Context: this page, ${ctx.label} (${ctx.kind} ${ctx.id}).\n\n${text}` : text);
const newSubmissionKey = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');

/* Both Assistant composers share the same receipt. Only the opaque key survives a reload. */
export function createAssistantSender({ post, owner, receipt }) {
  const pending = new Map();
  return async input => {
    const account = owner();
    if (!account || !input.conversation_id) throw new Error('Refresh the Assistant conversation and try again.');
    const scope = JSON.stringify([account, input.conversation_id]);
    const submission_key = pending.get(scope) || receipt(input.conversation_id) || newSubmissionKey();
    pending.set(scope, submission_key);
    receipt(input.conversation_id, submission_key);
    const { request } = await post('/assistant/requests', { ...input, submission_key, recover_existing: true });
    if (!request?.id || request.conversation_id !== input.conversation_id)
      throw new Error('Try again to check whether the hub received your message.');
    if (pending.get(scope) === submission_key) {
      pending.delete(scope);
      if (account === owner()) receipt(input.conversation_id, null);
    }
    return request;
  };
}
/* A message's mode and its own words: { mode: 'page', label, body } or { mode: 'global', body }. */
export function rqCtxOf(text) {
  const s = String(text ?? ''), m = s.match(CTX_RE);
  return m ? { mode: 'page', label: m[1], kind: m[2], id: m[3], body: s.slice(m[0].length) } : { mode: 'global', label: '', body: s };
}
/* The words for a mode, as the chip and each answer name it. */
export const rqModeWords = (c) => (c.mode === 'page' ? `This page: ${c.label}` : 'Global');
/* The approved confirm for Clear (design note, Clear): the hub starts a new conversation and hides the old one. */
export const RQ_CLEAR_CONFIRM = 'Clear this conversation? This starts a new conversation. The old one is hidden, not deleted. Requests to teams and agents stay.';
/* The open Assistant conversation as one row of the list, beside the requests to teams and agents. Its chips (design note,
   The list): Needs you while a card waits for the operator, Waiting until a reply comes, Done today once answered. Working is
   never used for it. No row before its first message. */
export function rqAsstRow(conv) {
  if (!conv?.state) return null;
  return { id: 'asst', kind: 'asst', state: conv.state === 'needs_you' ? 'needs_you' : conv.state === 'waiting' ? 'waiting' : 'done', text: conv.last_text || '',
    created_at: conv.started_at || 0, updated_at: conv.last_at || 0, last_item_at: conv.last_at || 0, done_at: conv.done_at || null, closed_at: null, items: [], needs_you: [] };
}
/* The Assistant row's tag: the same words as its chip. */
export const rqAsstTag = (q) => (q.state === 'needs_you' ? ['Needs you', 'warn'] : q.state === 'waiting' ? ['Waiting for a reply', 'idle'] : ['Answered', 'ok']);
/* The Who filter: everyone, the Assistant, a team (its requests, whoever in it has them) or one agent. */
export const rqWhoMatch = (q, who) => (!who ? true : who === 'asst' ? q.kind === 'asst'
  : who.startsWith('team:') ? q.kind !== 'asst' && q.team_id === who.slice(5) : who.startsWith('agent:') ? q.kind !== 'asst' && q.agent_id === who.slice(6) : true);
/* Counts per chip with the Assistant's row added; with a Who filter the list counts itself (the hub's counts cover everyone). */
export function rqCountsAll(L, hub, extra = [], who = '', now = Date.now()) {
  const all = [...L, ...extra].filter((q) => rqWhoMatch(q, who));
  if (who) return rqCounts(all, null, now);
  const c = rqCounts(L, hub, now);
  for (const q of extra) for (const [k] of RQ_FILTERS) if (rqMatch(q, k, now)) c[k] = (c[k] || 0) + 1;
  return c;
}
export function createAsksView(ui) {
  const { $, $$, api, post, toast, run, esc, ic, ago, trunc, mdDoc, row, none, openD, openSheet, closeSheet, teams, agentLabel, agentInfo = () => ({}), pzNoteH, pzToast, isAdmin, currentView, store } = ui;
  const POLL_MS = 5000;
  // D: the dismissed requests, read only while Show dismissed is open (showD); dn: how many there are.
  const st = { L: [], counts: null, key: '', open: new Set(), to: null, timer: 0, hub: true, D: [], dn: 0, showD: false };
  const coordOnly = !!ui.coordinatorOnly;
  const drafts = ui.drafts || new Map();
  const draftKey = (to) => to?.asst && st.A.conv?.id ? 'asst:' + JSON.stringify([ui.draftOwner?.() ?? null, st.A.conv.id])
    : to?.team && !to.asst ? JSON.stringify([ui.draftOwner?.() ?? null, to.team, to.agent ?? null]) : null;
  const readDraft = (key) => {
    if (!key) return null;
    if (drafts.has(key)) return drafts.get(key);
    if (key.startsWith('asst:')) return null;
    try { return JSON.parse(ui.draftStore?.get(key) || 'null'); } catch { return null; }
  };
  const saveDraft = (key, draft) => {
    if (!key) return;
    if (draft) drafts.set(key, draft); else drafts.delete(key);
    if (!key.startsWith('asst:')) ui.draftStore?.set(key, draft ? JSON.stringify(draft) : null);
  };
  // The Assistant (ADR-028), in the list of every team only: its role (null: no agent holds it, so it is not offered), the open
  // conversation and its messages, the earlier chats (read only, read while Who is Assistant), the mode and Allow changes.
  // who: the Who filter ('' everyone, 'asst', 'team:<id>', 'agent:<id>').
  Object.assign(st, { A: { on: false, role: null, conv: null, reqs: [], earlier: [], mode: 'global', allow: false }, who: '' });
  const asstAvail = () => !!(st.A.on && st.A.role);

  /* A stop as HTML: a button (it opens its object) with its glyph, then its label and one muted line. */
  const stopH = (s, q, seg) => {
    const open = s.kind === 'task' ? `task|${q.team_id}|${s.id}` : s.kind === 'question' ? `dec|${s.id}` : s.kind === 'report' ? `tstatus|${q.team_id}` : s.kind === 'reply' ? `reply|${q.id}|${s.id}` : `row|${q.id}`;
    const subtitle = s.kind === 'ask' ? requestRecipient(q, !q.requestScoped) : s.sub;
    const words = `${mdPlain(s.label)}${subtitle ? ', ' + subtitle : ''}, ${STATE_WORDS[s.state] || ''}`;
    return `<li class="ql-stop ql-${s.state} ql-k-${s.kind}${seg ? ' ql-out-' + seg : ''}"><button type="button" class="ql-dot" data-ql-open="${esc(open)}" aria-label="${esc(words)}" title="${esc(mdPlain(s.label))}">${rqGlyph(s.state)}</button>`
      + `<span class="ql-lbl"><span class="ql-l1">${esc(rqCut(mdPlain(s.label), 80))}</span>${subtitle ? `<span class="ql-l2" title="${esc(subtitle)}">${esc(subtitle)}</span>` : ''}</span></li>`;
  };
  /* The fork: one branch per task, fanned out from the trunk and back into the outcome (SVG curves); "+N more" unfolds the row. */
  const forkH = (f, q, mode) => {
    // The fan widens with the drop (48 px for two branches, up to 96 px), so each branch leaves the trunk in its own S-curve, not a near-vertical stroke.
    const n = f.branches.length + (f.more ? 1 : 0), H = 40, h = (n - 1) * H + 16, w = rqFanW(n), c = w / 2;
    const fan = (out) => `<svg class="ql-fan ql-fan-${out ? 'in' : 'out'}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${Array.from({ length: n }, (_, i) => {
      const y = 8 + i * H; return `<path d="${out ? `M0 ${y} C${c} ${y} ${c} 8 ${w} 8` : `M0 8 C${c} 8 ${c} ${y} ${w} ${y}`}"${i >= f.branches.length || f.branches[i].state !== 'done' ? (out ? ' class="ql-ahead"' : '') : ''}/>`; }).join('')}</svg>`;
    const br = f.branches.map((s) => `<ol class="ql-br">${stopH(s, q, s.state === 'done' ? 'solid' : mode === 'waiting' ? 'dotted' : 'dashed')}</ol>`).join('')
      + (f.more ? `<ol class="ql-br ql-br-more"><li class="ql-stop ql-ahead ql-out-dashed"><button type="button" class="ql-dot ql-more-b" data-ql-open="row|${esc(q.id)}" aria-label="${esc(`${f.more} more tasks`)}">${rqGlyph('ahead')}</button><span class="ql-lbl"><span class="ql-l1">+${f.more} more</span><span class="ql-l2">tasks</span></span></li></ol>` : '');
    return `<li class="ql-fork" style="--ql-n:${n};--ql-fw:${w}px">${fan(false)}<div class="ql-brs">${br}</div>${fan(true)}</li>`;
  };
  const lineH = (q) => {
    const m = rqLine(q);
    // Each stop draws the segment out of it, styled by what it leads to (rqSeg of the next stop); the fork draws its own curves.
    const seq = [...m.stops, ...(m.fork ? [{ fork: m.fork }] : []), ...m.after, m.outcome];
    const out = (i) => { const nx = seq[i + 1]; return !nx ? '' : nx.fork ? 'solid' : seq[i].fork ? '' : rqSeg(m.mode, nx); };
    return `<ol class="ql-line ql-m-${m.mode}" aria-label="${esc('What happened for this request')}">${seq.map((s, i) => (s.fork ? forkH(s.fork, q, m.mode) : stopH(s, q, out(i)))).join('')}</ol>`;
  };
  /* The inline answer, under the line where the request waits on the operator: the question, its options (the recommended one first), and a text box when free text is allowed. */
  const optsH = (n) => [...(n.options || [])].sort((a, b) => (b.key === n.recommended) - (a.key === n.recommended)).map((o) => {
    const recommended = o.key === n.recommended;
    const button = `<button type="button" class="btn sm${recommended ? ' ql-rec' : ''}" data-ql-opt="${esc(o.key)}"><span>${mdInline(o.label, { links: false })}</span>${recommended ? '<span class="ql-rtag">Recommended</span>' : ''}</button>`;
    return o.effect ? `<div class="ql-opt-detail">${button}<span class="ql-opt-effect">${mdInline(o.effect)}</span></div>` : button;
  }).join('');
  const freeH = (n, what) => (n.allows_text !== false || !(n.options || []).length ? `<input class="inp ql-free" maxlength="4000" placeholder="${(n.options || []).length ? 'Or answer in your words' : 'Your answer'}" aria-label="${esc('Answer: ' + (n.question || ''))}"><button type="submit" class="btn sm" disabled>${ic('up')}${what}</button>` : '');
  /* What the coordinator answered, so Confirm is never blind: the option's label and/or its words, and where you said it (needs_you relayed). */
  const relayH = (n) => {
    const r = n.relayed || {}, who = r.by_label || 'The coordinator';
    const opt = r.option ? r.option_label || (n.options || []).find((o) => o.key === r.option)?.label || r.option : '';
    if (!opt && !r.text) return `<p class="meta ql-rnote">${esc(who)} answered this for you. Confirm that answer, or overturn it with yours.</p>`;
    return `<p class="ql-rnote">${esc(who)} answered: ${opt ? `<b>${esc(opt)}</b>` : ''}${opt && r.text ? ' · ' : ''}${r.text ? `<q>${mdInline(r.text)}</q>` : ''}</p>`
      + `<p class="meta ql-rnote">${r.source ? `${esc(`From ${r.source}.`)} ` : ''}Confirm it as your decision, or overturn it with yours.</p>`;
  };
  const questionH = (n) => `<p class="ql-q">${ic('dec')}<span>${mdInline(n.question || 'Question for you')}</span></p>`
    + (n.context ? `<div class="md prose ql-evidence">${mdDoc(n.context)}</div>` : '');
  /* A question the coordinator relayed is already answered on the hub: the operator confirms that answer or overturns it with theirs
     (the decision screen's Confirm and Overturn), never answers it again. */
  const answerH = (q) => (q.needs_you || []).filter((n) => !n.status || Q_OPEN.includes(n.status)).map((n) => (n.status === 'relayed'
    ? `<form class="ql-ans ql-relay" data-ql-dec="${esc(n.decision_id)}" data-ql-relay="1" autocomplete="off">
      ${questionH(n)}
      ${relayH(n)}
      <div class="ql-opts"><button type="button" class="btn sm" data-ql-confirm>${ic('check')}Confirm</button><button type="button" class="btn sm" data-ql-overturn aria-expanded="false">${ic('rot')}Overturn…</button></div>
      <div class="ql-opts ql-ov" hidden>${optsH(n)}${freeH(n, 'Overturn')}</div></form>`
    : `<form class="ql-ans" data-ql-dec="${esc(n.decision_id)}"${n.options_version != null ? ` data-rev="${esc(n.options_version)}"` : ''} autocomplete="off">
      ${questionH(n)}
      <div class="ql-opts">${optsH(n)}
      ${freeH(n, 'Answer')}</div></form>`)).join('');
  /* Resume a paused team or retry the pending request for the team that owns it. */
  const waitH = (q) => {
    if (q.state !== 'waiting') return '';
    const workReason = { decision_needs_info: 'Waiting for the team to answer your request for more information.',
      decision_corrected: 'The team needs to reconcile the result with your corrected decision.',
      task_cancelled: 'The task was cancelled. A replacement result is still needed.',
      task_blocked: 'A linked task is blocked. Open it for the reason.',
      task_overdue: 'A linked task is overdue. Open it for the latest progress.' }[q.reason];
    if (workReason) {
      const openTask = q.waiting_task_id ? `<button type="button" class="btn sm" data-ql-open="task|${esc(q.team_id)}|${esc(q.waiting_task_id)}">Open task</button>` : '';
      return `<div class="ql-why">${ic('warn')}<span>${esc(workReason)}</span>${openTask}</div>`;
    }
    const help = {
      team_paused: 'Resume the team to send the request.',
      team_inactive: 'The team needs to be running before it can answer.',
      team_ended: 'This team has ended. You can ask another team.',
      recipient_unavailable: q.recovery ? 'Send the same request to the current coordinator.' : 'Restore this agent or give the team an active coordinator.',
      no_paired_pc: 'Pair this agent on a PC, then retry. It can also read the request when its chat is open.',
      pc_offline: 'Start the connector on the assigned PC. Retry when it checks in.',
      pc_unavailable: 'Check the PC status and permissions, then retry.',
      connector_too_old: 'Update the connector on the assigned PC, then retry.',
      request_not_queued: 'Retry to create a wake for this request.',
      request_pc_changed: 'The old PC already received this request. Retry to send it to the currently paired PC.',
      no_reply: 'Retry this request to ask the same agent again.',
      usage_disabled: 'Enable usage reporting on the assigned PC, or update the team budget.',
      input_budget: 'This team has reached its input budget. The wake waits for budget to become available.',
      launch_budget: 'This team has reached its launch limit. The wake waits for budget to become available.',
    }[q.reason] || 'Retry after resolving the cause.';
    const fix = !isAdmin() ? ''
      : q.reason === 'team_paused' ? `<button type="button" class="btn sm ok" data-pz-resume="${esc(q.team_id)}">${ic('play')}Resume team</button>`
        : q.reason === 'team_ended' ? `<button type="button" class="btn sm" data-ql-copy="${esc(q.id)}">${ic('copy')}Copy request</button>`
        : q.recovery ? `<button type="button" class="btn sm" data-ql-retry="${esc(q.id)}">${ic('rot')}${q.recovery.action === 'reassign' ? 'Reassign request' : 'Retry request'}</button>`
          : '';
    return `<div class="ql-why" data-pz-line="${esc(q.team_id)}">${ic(q.reason === 'team_paused' ? 'pause' : 'warn')}<span>${esc(help)}</span>${fix}</div>`;
  };
  const viaH = (q) => { const t = rqVia(q); return t ? `<p class="ql-via">${esc(t)}</p>` : ''; };
  const kindWord = { task: 'Task', question: 'Question', decision: 'Question', report: 'Report', reply: 'Reply' };
  const qlReplyAuthor = (q, it) => it.agent_label || (it.agent_id && agentLabel(it.agent_id)) || q.agent_label || agentLabel(q.agent_id) || 'Agent';
  const chatMessage = (q, it, canReply) => {
    const author = it ? qlReplyAuthor(q, it) : 'Me';
    const at = it?.created_at || q.created_at;
    const text = it ? it.text : requestWords(q.text);
    const quote = !it && followParts(q.text)?.quote;
    const reply = canReply ? `<button type="button" class="btn sm ghost ql-msg-reply" data-ql-follow="${esc(q.id)}" data-ql-quote="${esc(it?.id || '')}" aria-label="${esc(it ? 'Reply to ' + author + (at ? ', ' + ago(at) + ' ago' : '') : 'Reply to my original request')}">Reply</button>` : '';
    return `<li class="ql-message${it ? '' : ' ql-message-me'}"${it ? ` data-ql-reply="${esc(it.id)}" tabindex="-1"` : ''}><div class="ql-bubble"><header class="ql-msg-meta"><strong>${esc(author)}</strong>${at ? `<time class="meta" datetime="${new Date(at).toISOString()}" title="${esc(new Date(at).toLocaleString())}">${esc(ago(at))} ago</time>` : ''}${reply}</header>${quote ? `<blockquote class="ql-quote">${esc(quote)}</blockquote>` : ''}${it ? `<article class="md ql-md">${mdDoc(text)}</article>` : `<article class="md prose ql-brief" aria-label="Original request">${mdDoc(text)}</article>`}</div></li>`;
  };
  const moreH = (q, canReply) => `<div class="ql-more"${st.open.has(q.id) ? '' : ' hidden'}><ol class="ql-chat" aria-label="Conversation">${q.text !== mdPlain(requestWords(q.text)) ? chatMessage(q, null, canReply) : ''}${(q.items || []).map((it) => {
    if (it.type === 'reply' && it.text) return chatMessage(q, it, canReply);
    const s = rqStop(it, q), open = s.kind === 'task' || s.kind === 'question' || s.kind === 'report';
    return `<li class="ql-chat-event">${row({ one: !s.sub, title: rqCut(mdPlain(s.label), 80), meta: [kindWord[it.type] || 'Item', s.sub, it.created_at ? ago(it.created_at) + ' ago' : ''].filter(Boolean).join(' · '), chev: open,
      attrs: open ? { 'data-ql-open': s.kind === 'task' ? `task|${q.team_id}|${s.id}` : s.kind === 'question' ? `dec|${s.id}` : `tstatus|${q.team_id}` } : {} })}</li>`;
  }).join('')}</ol>
    ${isAdmin() ? `<div class="ql-acts">${q.state !== 'done' ? `<button type="button" class="btn sm" data-ql-close="${esc(q.id)}">${ic('check')}Close</button>` : q.team_ended ? `<button type="button" class="btn sm" data-ql-copy="${esc(q.id)}">${ic('copy')}Copy request</button>` : `<button type="button" class="btn sm" data-ql-reopen="${esc(q.id)}">${ic('rot')}Reopen</button>`}</div>` : ''}</div>`;
  // Dismiss (×) moves the request to history.
  const xH = (q) => (isAdmin() ? `<button type="button" class="ibtn ql-x" data-ql-dismiss="${esc(q.id)}" aria-label="Dismiss this request" title="Dismiss">${ic('x')}</button>` : '');
  // Who has it: "To Acme · Coordinator" when the list shows every team, "To Coordinator" in one team's popup; the full label in its title.
  const requestRecipient = (q, showTeam) => {
    const t = teams().find((x) => x.id === q.team_id);
    return rqSentTo(q, t?.lead_id, (l) => rqShort(l, [q.team_name, t?.project_name]), showTeam);
  };
  const rowH = (q, showTeam) => {
    const [tag] = rqTag(q), stamp = activityStamp(q);
    const unread = !!stamp && !!ui.requestRead && ui.requestRead(q.id) !== stamp;
    if (unread) st.open.add(q.id);
    const exp = st.open.has(q.id), previous = followParts(q.text)?.previous, reply = previous && latestReply(q);
    const compare = previous ? `<div class="ql-compare"><section><h4>Previous state</h4><p>${esc(previous)}</p></section><section><h4>Latest update</h4>${reply ? `<div class="md">${mdDoc(reply.text)}</div>` : `<p>${esc(tag)} · No reply yet</p>`}</section></div>` : '';
    const canReply = isAdmin() && !q.team_ended && canSend({ team: q.team_id, agent: q.agent_id });
    const follow = canReply ?
      `<button type="button" class="btn pri sm ql-follow-btn" data-ql-follow="${esc(q.id)}">${ic('chat')}Follow up</button>` : '';
    return `<article class="ql-row ql-request ql-s-${esc(q.state)}" data-ql="${esc(q.id)}">
      <div class="ql-status-line">${lineH({ ...q, requestScoped: coordOnly || !showTeam })}<div class="ql-request-tools"><time class="meta" title="${esc(new Date(rqMoved(q)).toLocaleString())}">${esc(ago(rqMoved(q)))}</time>${xH(q)}</div></div>
      <div class="ql-hd" role="button" tabindex="0" aria-expanded="${exp}" data-ql-toggle="${esc(q.id)}"><p class="ql-text">${esc(mdPlain(requestWords(q.text)))}</p>
        <span class="ql-meta">${unread ? '<span class="pill info ql-unread">Unread</span>' : ''}${ic('down')}</span></div>
      ${answerH(q)}${waitH(q)}${viaH(q)}${compare}${moreH(q, canReply)}${follow ? `<div class="ql-follow-actions">${follow}</div><div class="ql-follow-slot"></div>` : ''}</article>`;
  };
  /* A dismissed request: its words, team and when it was dismissed, with Restore. Nothing else, so the section stays quiet. */
  const disAgo = (t) => (t && Date.now() - t < 60000 ? 'Dismissed just now' : `Dismissed ${esc(ago(t))} ago`);
  const disRowH = (q, showTeam) => `<article class="ql-row ql-dis-row" data-ql-d="${esc(q.id)}"><div class="ql-hd ql-hd-d"><p class="ql-text">${esc(mdPlain(q.text))}</p>
      <span class="ql-meta">${showTeam ? `<span class="meta ql-team">${esc(q.team_name || '')}</span>` : ''}<span class="meta">${disAgo(q.dismissed_at || rqMoved(q))}</span>${isAdmin() ? `<button type="button" class="btn sm" data-ql-restore="${esc(q.id)}">${ic('rot')}Restore</button><button type="button" class="btn ghost sm bad-t" data-ql-delete="${esc(q.id)}">${ic('trash')}Delete…</button>` : ''}</span></div></article>`;
  /* The quiet link at the end of the list, and the dismissed requests under it while it is open. */
  const disH = (team) => !st.showD ? '' : `<section class="ql-dis" aria-labelledby="rqDismissedTitle"><h3 id="rqDismissedTitle" tabindex="-1">Dismissed requests</h3>${st.D.length ? `<div class="ql-list ql-dis-list">${rqSort(st.D).map((q) => disRowH(q, !team)).join('')}</div>` : '<p class="meta ql-none">No dismissed requests.</p>'}</section>`;
  /* One segmented bar: each state has a colour dot, and its count is a small badge that takes the state's colour when it has items. */
  const chipsH = (f, c) => {
    const states = RQ_FILTERS.filter(([key]) => key && c[key] > 0);
    if (states.length < 2 && (!states.length || c[''] === c[states[0][0]])) return '';
    return `<div class="ql-chips" role="group" aria-label="Show">${RQ_FILTERS.filter(([key]) => !key || c[key] > 0).map(([k, l]) => {
    const tone = RQ_TONE[k] || '', n = c[k] ?? 0;
    return `<button type="button" class="ql-chip${k === f ? ' on' : ''}" aria-pressed="${k === f}" data-ql-f="${k}">${tone ? `<span class="ql-dot-s ${tone}" aria-hidden="true"></span>` : ''}${esc(l)}<span class="ql-n${n && tone ? ' has ' + tone : ''}">${n}</span></button>`;
    }).join('')}</div>`;
  };
  /* The Assistant's open conversation as one row: its last message, the mode it used and its chip; unfolded (or while the
     Assistant is the To choice) it shows the conversation inline, each message and answer naming its mode. app.js draws the
     messages (asstReqHtml), so Undo and the cards work as in the Assistant's own panel. */
  const convH = (ro = false, L = st.A.reqs) => [...L].sort((a, b) => (a.sent_at || 0) - (b.sent_at || 0)).map((r) => ui.asstReqHtml?.(r, rqCtxOf(r.text), ro) || '').join('');
  const asstRowH = (q) => {
    const [tag, tone] = rqAsstTag(q), exp = st.open.has('asst') || !!st.to?.asst, c = rqCtxOf(q.text);
    return `<article class="ql-row ql-asst ql-s-${esc(q.state)}" data-ql="asst">
      <div class="ql-hd" role="button" tabindex="0" aria-expanded="${exp}" data-ql-toggle="asst"><p class="ql-text">${esc(mdPlain(c.body))}</p>
        <span class="ql-meta"><span class="meta ql-sent">${esc(`Assistant · ${rqModeWords(c)}`)}</span><span class="pill ${tone}">${esc(tag)}</span><span class="meta" title="${esc(new Date(rqMoved(q)).toLocaleString())}">${esc(ago(rqMoved(q)))}</span></span></div>
      <div class="ql-more ql-conv"${exp ? '' : ' hidden'}>${convH() || '<p class="meta ql-none">No messages in this conversation yet.</p>'}</div></article>`;
  };
  /* Earlier chats (the operator's own, from before the open conversation): read only, under the list while Who is Assistant. */
  const earlierH = () => (st.who !== 'asst' || !st.A.earlier.length ? '' : `<section class="ql-earlier" aria-label="Earlier chats"><div class="overline sheet-group">Earlier chats · read only</div>${convH(true, st.A.earlier)}</section>`);
  const extraRows = (team) => (!team && st.A.on ? [rqAsstRow(st.A.conv)].filter(Boolean) : []);
  const countsNow = (team) => rqCountsAll(st.L, st.counts, extraRows(team), st.who);
  const activeFilter = (f, counts) => f && counts[f] > 0 ? f : '';
  const listH = (L, f, team) => {
    // While the Assistant is the To choice its conversation comes first, unfolded, as the chat it is.
    const filter = activeFilter(f, countsNow(team));
    const shown = rqSort([...L, ...extraRows(team)].filter((q) => rqMatch(q, filter) && rqWhoMatch(q, st.who))).sort((a, b) => (st.to?.asst ? (b.kind === 'asst') - (a.kind === 'asst') : 0));
    if (!st.hub) return none('warn', 'Requests need a newer hub: this hub has no requests yet.');
    if (!shown.length) return none('chat', f || st.who ? 'No requests here' : coordOnly ? 'No messages with this coordinator yet.' : team ? 'No requests to this team yet. Ask it something above.' : 'No requests yet. Ask a team something above.') + earlierH();
    return shown.map((q) => (q.kind === 'asst' ? asstRowH(q) : rowH(q, !team))).join('') + earlierH();
  };
  /* Who: everyone, the Assistant, a team, or one agent (grouped under its team), from the teams and the requests there are. */
  const whoFH = (team) => {
    const T = new Map(), A = new Map();
    for (const t of team ? teams().filter((x) => x.id === team) : okTeams()) T.set(t.id, t.name);
    for (const q of st.L) {
      if (!team) T.set(q.team_id, T.get(q.team_id) || q.team_name || q.team_id);
      if (!A.has(q.team_id)) A.set(q.team_id, new Map());
      A.get(q.team_id).set(q.agent_id, q.agent_label || agentLabel(q.agent_id) || q.agent_id);
    }
    const opt = (v, l) => `<option value="${esc(v)}"${st.who === v ? ' selected' : ''}>${esc(l)}</option>`;
    const teamsO = team ? '' : `<optgroup label="Teams">${[...T].sort((a, b) => String(a[1]).localeCompare(String(b[1]))).map(([id, n]) => opt('team:' + id, n)).join('')}</optgroup>`;
    const agentsO = [...A].map(([tid, m]) => `<optgroup label="${esc(`Agents · ${T.get(tid) || tid}`)}">${[...m].map(([id, l]) => opt('agent:' + id, rqShort(l, [T.get(tid)]))).join('')}</optgroup>`).join('');
    return `<label class="ql-whof"><span class="meta">Who</span><select class="inp" id="rqWhoF">${opt('', 'Everyone')}${!team && st.A.on ? opt('asst', 'Assistant') : ''}${teamsO}${agentsO}</select></label>`;
  };
  const listOptions = (team, open = false) => {
    if (coordOnly || !isAdmin() || !st.L.length && !st.dn && !st.showD && !st.who) return '';
    return `<details class="ql-list-options"${open ? ' open' : ''}><summary>Request options</summary>
      <div>${st.L.length || st.who ? whoFH(team) : ''}
      ${st.dn || st.showD ? `<button type="button" class="btn ghost sm" data-ql-dis aria-expanded="${st.showD}">${st.showD ? 'Close dismissed history' : `Dismissed requests (${st.dn})`}</button>` : ''}</div></details>`;
  };

  /* The recipient: a team and one of its agents, the coordinator by default (the team page's Ask picks that team). */
  const lead = (t) => t?.lead_id || t?.agent_ids?.[0] || null;
  const coordinatorFor = (id) => teams().find((t) => t.id === id)?.lead_id || null;
  const okTeams = () => teams().filter((t) => ['running', 'paused'].includes(t.status)).sort((a, b) => (a.status === 'paused') - (b.status === 'paused'));
  function pickTo(team) {
    const L = okTeams(), saved = (() => { try { return JSON.parse(store?.get?.('ql-to') || 'null'); } catch { return null; } })();
    // The last choice, the Assistant included while it still holds a role; a team's own Requests always start at that team.
    if (!team && saved?.asst && asstAvail()) return { asst: true };
    const t = team ? L.find((x) => x.id === team) : (saved && L.find((x) => x.id === saved.team)) || L[0];
    if (!t) return null;
    const agent = !team && saved?.team === t.id && (t.agent_ids || []).includes(saved.agent) ? saved.agent : lead(t);
    return { team: t.id, agent };
  }
  // Short names (rqShort): what the team and project already say is left out; the full label goes in titles and aria labels.
  const shortOf = (t, a) => rqShort(agentLabel(a) || a, [t?.name, t?.project_name, agentInfo?.(a)?.project, rqCommon(okTeams().flatMap((x) => x.agent_ids || []).map((x) => agentLabel(x) || x))]);
  // The To button: "Brand Desk" for a team (its coordinator), "Brand Desk · Developer 1" for one agent; toFull says who in full.
  const toWords = (to) => { const t = teams().find((x) => x.id === to?.team); if (!t) return 'Choose a team'; return !to.agent || to.agent === lead(t) ? t.name : `${t.name} · ${shortOf(t, to.agent)}`; };
  const toFull = (to) => { const t = teams().find((x) => x.id === to?.team); if (!t) return 'Choose a team'; const a = to.agent || lead(t);
    if (!a) return `${t.name}, which has no agents yet`;
    return a === t.lead_id ? `${t.name}, through its coordinator ${agentLabel(a) || a}` : !t.lead_id ? `${t.name}, which has no coordinator: ${agentLabel(a) || a} gets it` : `${agentLabel(a) || a}, ${t.name}`; };
  const pzH = (to) => { const t = teams().find((x) => x.id === to?.team); return t ? pzNoteH(t, 'ask', to.agent && to.agent === t.lead_id ? 'Its coordinator' : agentLabel(to.agent) || 'The agent') : ''; };
  // Who answers, under the To picker (rqWho): the coordinator, one agent, or where it goes when the team has no coordinator.
  const whoOf = (to) => { const t = teams().find((x) => x.id === to?.team); return rqWho(t, to?.agent, (a) => shortOf(t, a)); };
  const whoH = (to) => { const w = whoOf(to); return `<span class="ql-who${w.noCoord || !w.agent ? ' warn' : ''}" id="rqWho" aria-live="polite">${esc(w.line)}</span>`; };
  // Ask's title says where the request goes; Ask stays off while nobody can take it.
  const goTitle = (to) => { const w = whoOf(to); return !w.agent ? w.line : `Send it to ${toFull(to)}`; };
  /* To the Assistant: the mode chips (Global, This page with the page it gives as context), who answers, Allow changes for
     this one message, the Assistant's menu (Clear conversation only) and Send. Only the administrator who gave the role sends. */
  const pageCtx = () => ui.pageCtx?.() || null;
  const modeNow = () => (st.A.mode === 'page' && pageCtx() ? 'page' : 'global');
  const asstWhy = () => (!st.A.role ? 'No agent holds the Assistant role now.' : st.A.role.yours === false ? `Only ${st.A.role.granted_by_name || 'the administrator who gave the role'}, who gave the role, can message the Assistant.` : '');
  const modesH = () => {
    const ctx = pageCtx(), m = modeNow();
    return `<div class="ql-modes" role="group" aria-label="Mode"><button type="button" class="ql-mode" data-ql-mode="global" aria-pressed="${m === 'global'}" title="The whole hub, every project">Global</button>`
      + `<button type="button" class="ql-mode" data-ql-mode="page" aria-pressed="${m === 'page'}"${ctx ? ` title="${esc(`${ctx.label} goes with the message as context`)}"` : ' disabled title="This screen has no project, team or agent to give as context"'}><span>${esc(ctx ? `This page: ${ctx.label}` : 'This page')}</span></button></div>`;
  };
  const footH = (to, team, optionsOpen = false) => (coordOnly
    ? `<button type="submit" class="btn pri" id="rqGo" disabled>${ic('up')}Send</button>`
    : to?.asst
    ? `<button type="button" class="ql-to" id="rqTo" aria-haspopup="dialog" aria-label="To the Assistant. Change" title="The Assistant">${ic('bot')}<small class="ql-to-k">To</small><span>Assistant</span>${ic('down')}</button>
      <details class="ql-compose-options"${optionsOpen ? ' open' : ''}><summary>Options${modeNow() === 'page' ? ' <span class="pill info">This page</span>' : ''}${st.A.allow ? ' <span class="pill warn">Changes allowed</span>' : ''}</summary>
        <div class="ql-compose-settings">
          ${pageCtx() ? `<div><strong>Context</strong><small>Include this page so the Assistant knows which project, team, or agent you mean.</small>${modesH()}</div>` : ''}
          <div><label class="ql-allow"><input type="checkbox" id="rqAllow"${st.A.allow ? ' checked' : ''}><span>Allow changes</span></label><small>Lets the Assistant make changes on your behalf in this message. Leave off for a question.</small></div>
          <button type="button" class="btn ghost sm ql-amenu" id="rqAMenu" aria-haspopup="menu" aria-label="Assistant menu">Conversation options</button>
        </div></details>
      ${asstWhy() ? `<span class="ql-who warn" id="rqWho" aria-live="polite">${esc(asstWhy())}</span>` : ''}
      <button type="submit" class="btn pri" id="rqGo" title="${esc(asstWhy() || 'Send it to the Assistant')}" disabled>${ic('up')}Send</button>`
    : `<button type="button" class="ql-to" id="rqTo" aria-haspopup="dialog" aria-label="${esc('To ' + toFull(to) + '. Change')}" title="${esc(toFull(to))}"${team ? ' data-team-fixed' : ''}>${ic('team')}<small class="ql-to-k">To</small><span>${esc(toWords(to))}</span>${ic('down')}</button>
      ${whoH(to)}
      <button type="submit" class="btn pri" id="rqGo" title="${esc(goTitle(to))}" disabled>${ic('up')}Ask</button>`);
  const canSend = (to) => (to?.asst ? !asstWhy() : !!to?.agent && okTeams().some((t) => t.id === to.team && (t.agent_ids || []).includes(to.agent) && (!coordOnly || t.lead_id === to.agent)));
  /* One compose box: the text on top, and along its foot the To picker, who answers, and Ask. */
  const askH = (to, team) => `<form class="${coordOnly ? 'ql-ask ql-coord-ask' : 'pcard ql-ask'}" id="rqAsk" autocomplete="off">
      <div class="ql-comp"><textarea class="inp ql-text-in" id="rqText" rows="1" maxlength="4000" placeholder="${coordOnly ? 'Message the coordinator…' : 'Ask in plain words, e.g. “Can we run the demo on the plant PC?”'}" aria-label="${coordOnly ? 'Message to coordinator' : 'What to ask'}"></textarea>
      <div class="ql-comp-ft" id="rqFt">${footH(to, team)}</div></div>
      <div id="rqPz">${to?.asst ? '' : pzH(to)}</div>
      ${coordOnly ? '' : '<div class="ql-why" id="rqSsh" hidden><span>Scoped SSH uses an on-demand task and needs approval on the assigned PC.</span><button type="button" class="btn sm" data-ql-ssh>Open SSH job</button></div>'}</form>`;
  /* The "Ask whom" picker: search first (focused), the last five picks on top, each team one row that opens its agents. */
  const RECENT_MAX = 5;
  const recentPicks = () => { try { return JSON.parse(store?.get?.('ql-recent') || '[]'); } catch { return []; } };
  const rememberPick = (team, agent) => { store?.set?.('ql-recent', JSON.stringify([{ team, agent }, ...recentPicks().filter((r) => !(r.team === team && r.agent === agent))].slice(0, RECENT_MAX))); };
  function pickerSheet(anchor, onPick) {
    // Order: the team the popup is about, then teams with requests still open, then the rest alphabetically.
    const [curTyp, curArg] = currentView?.() || [];
    const curTeam = curTyp === 'treqs' ? String(curArg || '').split('|')[0] : (st.to?.team || '');
    const withOpen = new Set(st.L.filter((q) => q.state !== 'done').map((q) => q.team_id));
    const L = okTeams().sort((a, b) => (b.id === curTeam) - (a.id === curTeam) || (withOpen.has(b.id)) - (withOpen.has(a.id)) || String(a.name).localeCompare(String(b.name)));
    const name = (a) => (agentLabel(a) || a);
    const members = (t) => [lead(t), ...(t.agent_ids || []).filter((a) => a !== lead(t))].filter(Boolean);
    // Short names drop what the row's context already says (rqShort); the full label stays in the title and aria label.
    const common = rqCommon(L.flatMap(members).map(name));
    const short = (t, a) => rqShort(name(a), [t.name, t.project_name, (agentInfo(a) || {}).project, common]);
    // Search still matches the full names: the agent's label, its role and project, and the team's name and project.
    const text = (t, a) => { const i = agentInfo(a) || {}; return [t.name, t.project_name, name(a), a === lead(t) ? 'coordinator' : '', i.role, i.project].filter(Boolean).join(' ').toLowerCase(); };
    const cur = (t, a) => (st.to?.team === t.id && st.to?.agent === a ? ' aria-current="true"' : '');
    // A team row picks the team, which goes to its coordinator; an agent row, indented under its open team, picks that agent.
    // Each team row says who answers (rqWho): "coordinator answers", or, with no coordinator, the agent it goes to instead.
    const teamBtn = (t) => { const w = rqWho(t, null, (a) => short(t, a)).row, to = t.lead_id ? `its coordinator, ${name(lead(t))}` : `${name(lead(t))}: the team has no coordinator`;
      return `<button type="button" class="sheet-item ql-pick-item ql-team-pick" data-ql-pick="${esc(t.id)}|${esc(lead(t))}" title="${esc(`${t.name}: goes to ${to}`)}" aria-label="${esc(`${t.name}, ${w}`)}"${cur(t, lead(t))}>${ic('team')}<span>${esc(t.name)}</span><small class="ql-who-r${t.lead_id ? '' : ' warn'}">${esc(w)}${t.status === 'paused' ? ' · paused' : ''}</small></button>`; };
    const agentBtn = (t, a) => { const s = short(t, a), coord = a === t.lead_id && !/coordinator/i.test(s);
      return `<button type="button" class="sheet-item ql-pick-item ql-pick-ag" data-ql-pick="${esc(t.id)}|${esc(a)}" title="${esc(name(a))}" aria-label="${esc(`${name(a)}, ${t.name}`)}"${cur(t, a)}>${ic('user')}<span>${esc(s)}</span>${coord ? '<small>Coordinator</small>' : ''}</button>`; };
    // A recent pick reads like the To button: "Brand Desk" for a team, "Brand Desk · Developer 1" for one agent.
    const recentBtn = (t, a) => (a === lead(t) ? teamBtn(t) : `<button type="button" class="sheet-item ql-pick-item" data-ql-pick="${esc(t.id)}|${esc(a)}" title="${esc(`${name(a)}, ${t.name}`)}" aria-label="${esc(`${name(a)}, ${t.name}`)}"${cur(t, a)}>${ic('user')}<span>${esc(`${t.name} · ${short(t, a)}`)}</span></button>`);
    let expanded = null;
    const draw = (q) => {
      const s = q.trim().toLowerCase();
      const hit = (t, a) => !s || text(t, a).includes(s);
      const recents = recentPicks().map((r) => ({ r, t: L.find((x) => x.id === r.team) })).filter(({ r, t }) => t && members(t).includes(r.agent) && hit(t, r.agent));
      const teams = L.filter((t) => members(t).some((a) => hit(t, a)));
      // Under the Assistant's heading the teams get theirs too, so they never read as part of the Assistant.
      const teamsHead = teams.length && (recents.length && !s || asstHead) ? '<div class="overline sheet-group">Teams</div>' : '';
      const top = (recents.length && !s ? `<div class="overline sheet-group">Recent</div>${recents.map(({ r, t }) => recentBtn(t, r.agent)).join('')}` : '') + teamsHead;
      const rows = teams.map((t) => {
        // One row per team, with "N agents ›" to open it in place. A search opens the teams it matches, showing the matching agents.
        const all = members(t), ms = all.filter((a) => hit(t, a));
        const open = all.length > 1 && (expanded === t.id || !!s);
        const more = all.length > 1 ? `<button type="button" class="ql-agents" data-ql-expand="${esc(t.id)}" aria-expanded="${open ? 'true' : 'false'}" aria-label="${esc(`${open ? 'Hide' : 'Show'} the ${all.length} agents of ${t.name}`)}">${all.length} agents${ic('chev')}</button>` : '';
        return `<div class="ql-team${open ? ' open' : ''}" role="group" aria-label="${esc(t.name)}"><div class="ql-team-r">${teamBtn(t)}${more}</div>${open ? `<div class="ql-team-ms">${(s ? ms : all).map((a) => agentBtn(t, a)).join('')}</div>` : ''}</div>`;
      }).join('');
      const list = s && !recents.length && !teams.length ? none('search', 'No agent matches') : (top + rows || none('team', 'No running team to ask'));
      const box = sh?.querySelector('[data-ql-list]');
      if (box) box.innerHTML = list;
    };
    // The Assistant comes first, above the search, whatever the search finds; only while an agent holds its role. Without one
    // the picker says so in one line, with the way to give the role.
    const asstHead = !!ui.asstOn?.() && asstAvail();
    const asstRow = !ui.asstOn?.() ? '' : asstAvail()
      ? `<div class="overline sheet-group">Assistant</div><button type="button" class="sheet-item ql-pick-item" data-ql-pick-asst${st.to?.asst ? ' aria-current="true"' : ''}>${ic('bot')}<span>Assistant</span><small class="ql-who-r">the Assistant answers, across all teams</small></button>`
      : `<p class="ql-asst-off">${ic('bot')}<span>No agent holds the Assistant role now, so it is not offered.</span><button type="button" class="btn ghost sm" data-ql-asst-role>Give the role</button></p>`;
    const html = `<div class="ql-pick"><input type="search" class="inp" id="qlPickQ" placeholder="Search an agent or team" aria-label="Search an agent or team" autocomplete="off">${asstRow}<div data-ql-list></div></div>`;
    const sh = openSheet({ title: 'Ask whom', anchor, html });
    draw('');
    sh?.querySelector('#qlPickQ')?.focus();
    sh?.querySelector('#qlPickQ')?.addEventListener('input', (e) => { expanded = null; draw(e.target.value); });
    sh?.addEventListener('keydown', (e) => {
      if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
      const items = [...sh.querySelectorAll('.ql-pick-item, [data-ql-expand]')];
      if (e.key === 'Enter' && e.target.matches?.('#qlPickQ') && items[0]?.matches('[data-ql-pick]')) { e.preventDefault(); items[0].click(); return; }
      if (e.key === 'Enter') return;
      const n = items.length; if (!n) return;
      const cur = items.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? (cur + 1) % n : (cur <= 0 ? n - 1 : cur - 1);
      e.preventDefault(); items[next].focus();
    });
    sh?.addEventListener('click', (e) => {
      const ex = e.target.closest('[data-ql-expand]');
      if (ex) { expanded = expanded === ex.dataset.qlExpand ? null : ex.dataset.qlExpand; draw(sh.querySelector('#qlPickQ')?.value || ''); return; }
      if (e.target.closest('[data-ql-pick-asst]')) { closeSheet(); onPick({ asst: true }); return; }
      if (e.target.closest('[data-ql-asst-role]')) { closeSheet(); ui.leave(); ui.openAssistantRole?.(); return; }
      const b = e.target.closest('[data-ql-pick]'); if (!b) return;
      const [team, agent] = b.dataset.qlPick.split('|'); rememberPick(team, agent); closeSheet(); onPick({ team, agent });
    });
    return sh;
  }

  async function load(team, active = () => true) {
    const coordinator = coordOnly ? coordinatorFor(team) : null;
    if (coordOnly && !coordinator) {
      if (active()) { st.L = []; st.D = []; st.dn = 0; st.counts = null; }
      return;
    }
    try {
      const tq = (team ? '&team=' + encodeURIComponent(team) : '') + (coordinator ? '&agent=' + encodeURIComponent(coordinator) : '');
      const r = await api(`/asks?limit=200${tq}`);
      if (!active()) return;
      const dismissed = st.showD ? ((await api(`/asks?limit=200&dismissed=1${tq}`)).requests || []) : [];
      if (!active()) return;
      const inScope = (q) => !coordinator || (q.team_id === team && q.agent_id === coordinator);
      st.hub = true; st.L = (r.requests || []).filter(inScope); st.counts = r.counts || null; st.dn = r.dismissed || 0;
      st.D = dismissed.filter(inScope);
    } catch (e) {
      if (!active()) return;
      if (e.status === 404) { st.hub = false; st.L = []; st.counts = null; st.D = []; st.dn = 0; } else throw e;
    }
    if (!coordOnly) await loadAsst(active);
  }
  /* The Assistant's role, its open conversation and that conversation's messages; the earlier chats only while Who is
     Assistant. An administrator's only: the console asks only when the Assistant module is on for this one. */
  async function loadAsst(active = () => true) {
    if (!active()) return;
    st.A.on = !!ui.asstOn?.();
    if (!st.A.on) return;
    try {
      const [s, c, cur] = await Promise.all([api('/assistant'), api('/assistant/conversation'), api('/assistant/requests?scope=current')]);
      if (!active()) return;
      const earlier = st.who === 'asst' ? ((await api('/assistant/requests?scope=earlier')).requests || []) : [];
      if (!active()) return;
      st.A.role = s.role || null; st.A.conv = c.conversation || null; st.A.reqs = cur.requests || [];
      st.A.earlier = earlier;
    } catch { if (active()) { st.A.role = null; st.A.conv = null; st.A.reqs = []; st.A.earlier = []; } }
  }
  const parse = (arg, scoped) => { const p = String(arg || '').split('|'); return scoped ? { team: p[0], f: p[1] || '' } : { team: '', f: p[0] || '' }; };

  /* The screen: #asks/<filter> for every team, #treqs/<team>|<filter> for one. focus: the team page's Ask opened it. */
  async function view(arg, scoped = false, agent = '', active = () => true) {
    const { team, f } = parse(arg, scoped);
    const from = ui.openedFrom?.();
    await load(team, active);
    if (!active()) return;
    const t = team ? teams().find((x) => x.id === team) : null;
    // Where the popup opened decides the first choice: the Assistant icon (and the shortcut) the Assistant, a board's Ask its
    // team, anything else the last choice (pickTo).
    if (agent) {
      const selected = { team, agent };
      if (!canSend(selected)) throw new Error('This agent can no longer receive requests for this team.');
      st.to = selected;
    } else if (coordOnly) st.to = t?.lead_id ? { team, agent: t.lead_id } : null;
    else if (from === 'asst' && asstAvail() && !team) st.to = { asst: true };
    // Chat with coordinator: that team's coordinator, even if one of its agents was the last choice.
    else if (from === 'coord' && team) st.to = pickTo(team);
    else if (!st.to || (st.to.asst && (team || !asstAvail())) || (team && st.to.team !== team) || (!st.to.asst && !canSend(st.to))) st.to = pickTo(team);
    const c = countsNow(team);
    const typ = scoped ? 'treqs' : 'asks', argOf = (k) => (scoped ? `${team}${k ? '|' + k : ''}` : k);
    const composer = isAdmin() && (!team || okTeams().some((x) => x.id === team)) && (!coordOnly || st.to);
    return {
      t: `${ic('chat')}Requests <span class="n">${c[''] ?? 0}</span>`,
      here: { label: 'Requests', meta: t ? t.name : '', team: team || undefined },
      dbar: { title: 'Requests' },
      ...(coordOnly ? { coordinator: { team: t?.name || 'Coordinator chat', name: t?.lead_id ? shortOf(t, t.lead_id) : '' } } : {}),
      b: `<div class="ql">${composer ? askH(st.to, team) : ''}<div class="ql-filt">${chipsH(activeFilter(f, c), c)}${listOptions(team)}</div><div class="ql-list" id="rqList">${listH(st.L, f, team)}</div><div id="rqDis">${disH(team)}</div></div>`,
      after() { bind(typ, arg, f, team, argOf); },
    };
  }
  const redraw = (f, team) => {
    const list = $('#rqList'); if (!list) return;
    list.innerHTML = listH(st.L, f, team);
    const dis = $('#rqDis'); if (dis) dis.innerHTML = disH(team);
    const filters = $('.ql-filt'), counts = countsNow(team);
    if (filters) filters.innerHTML = chipsH(activeFilter(f, counts), counts) + listOptions(team, !!$('.ql-list-options', filters)?.open);
    observeUnread(list);
  };
  let unreadObserver;
  function observeUnread(list) {
    unreadObserver?.disconnect();
    if (!ui.requestRead || !list || typeof IntersectionObserver === 'undefined') return;
    unreadObserver = new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || document.hidden || !entry.target.isConnected) continue;
        const q = st.L.find((r) => r.id === entry.target.closest('[data-ql]')?.dataset.ql);
        if (q) ui.requestRead(q.id, activityStamp(q));
        observer.unobserve(entry.target);
      }
    }, { root: list.closest('.reqpop-body') });
    list.querySelectorAll('.ql-unread').forEach((badge) => {
      const card = badge.closest('[data-ql]');
      const update = card.querySelector('.ql-compare section:last-child') || [...card.querySelectorAll('.ql-more .ql-md, .ql-more .lrow')].at(-1);
      unreadObserver.observe(update || badge);
    });
  }
  /* Busy: an answer or a request is being typed, or a sheet is open; the poll then waits for the next round. */
  const busy = () => !!document.activeElement?.closest?.('#rqWhoF, .ql-ans') || [...$$('.ql-free, #rqText')].some((x) => x.value.trim() && (document.activeElement === x || x.closest('.ql-ans'))) || !!document.querySelector('.ql-follow-form, .ql-ans[aria-busy], .ql-ov:not([hidden]), .sheet[open], .sheet.on');
  const keyNow = () => JSON.stringify(st.L) + JSON.stringify(st.counts) + st.dn + JSON.stringify(st.D) + JSON.stringify(st.A.role) + JSON.stringify(st.A.conv) + JSON.stringify(st.A.reqs) + st.A.earlier.length;
  function poll(typ, arg, f, team) {
    clearInterval(st.timer);
    st.key = keyNow();
    st.timer = setInterval(async () => {
      const [ct, ca] = currentView();
      if (ct !== typ || ca !== arg || !$('#rqList')) { clearInterval(st.timer); return; }
      if (document.hidden || busy()) return;
      try { await load(team); } catch { return; }
      const k = keyNow();
      if (k !== st.key && !busy()) { st.key = k; redraw(f, team); }
    }, POLL_MS);
  }
  function bind(typ, arg, f, team, argOf) {
    const root = $('.ql'); if (!root) return;
    observeUnread($('#rqList'));
    const form = $('#rqAsk'), txt = $('#rqText'), go = () => form?.querySelector('#rqGo');
    if (form) {
      let sending = false;
      const grow = () => {
        if (!root.isConnected) return;
        txt.style.height = 'auto';
        txt.style.height = Math.min(txt.scrollHeight, 200) + 'px';
        const b = go();
        if (b) b.disabled = sending || !txt.value.trim() || !canSend(st.to);
        const ssh = form.querySelector('#rqSsh');
        if (ssh) ssh.hidden = !ui.openSshJob || !st.to || !!st.to.asst || !/\b(?:ssh|secure shell)\b/i.test(txt.value);
      };
      const saveText = () => {
        const key = draftKey(st.to), submission_key = readDraft(key)?.submission_key;
        saveDraft(key, txt.value || submission_key ? { text: txt.value, submission_key } : null);
      };
      // The foot is drawn again for each choice (a team, one agent, the Assistant) and each mode; its controls work by delegation.
      const drawFoot = () => { const foot = $('#rqFt'); foot.innerHTML = footH(st.to, team, !!$('.ql-compose-options', foot)?.open); $('#rqPz').innerHTML = st.to?.asst ? '' : pzH(st.to); grow(); };
      const picked = (to) => {
        const oldKey = draftKey(st.to);
        saveText();
        st.to = to; try { store?.set?.('ql-to', JSON.stringify(to)); } catch { /* per-browser convenience only */ }
        // The Assistant's conversation shows in the list of every team: from one team's Requests, picking it goes there.
        if (to.asst && team) { ui.refilter('asks', ''); return; }
        if (oldKey !== draftKey(to)) txt.value = readDraft(draftKey(to))?.text || '';
        drawFoot(); if (to.asst) redraw(f, team); txt.focus();
      };
      txt.addEventListener('input', () => { saveText(); grow(); });
      txt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!go().disabled) form.requestSubmit(); } });
      form.addEventListener('click', (e) => {
        const ssh = e.target.closest('[data-ql-ssh]');
        if (ssh && ui.openSshJob) { saveText(); run(() => ui.openSshJob(ssh, txt.value)); return; }
        const to = e.target.closest('#rqTo');
        if (to) { pickerSheet(to, picked); return; }
        const md = e.target.closest('[data-ql-mode]');
        if (md && !md.disabled) { st.A.mode = md.dataset.qlMode; drawFoot(); txt.focus(); return; }
        const mn = e.target.closest('#rqAMenu');
        if (mn) asstMenu(mn, f, team);
      });
      form.addEventListener('change', (e) => {
        if (e.target.id !== 'rqAllow') return;
        st.A.allow = e.target.checked;
        drawFoot();
        $('#rqAllow')?.focus();
      });
      form.onsubmit = (e) => { e.preventDefault(); const text = st.to?.asst ? txt.value.trim() : txt.value; if (sending || !text.trim() || !canSend(st.to)) return;
        const to = st.to;
        const owner = ui.draftOwner?.();
        const key = draftKey(to);
        sending = true; grow();
        run(async () => {
          try {
            if (to.asst) {
              // This page puts the page's name in front of the words so every device shows the mode.
              const ctx = modeNow() === 'page' ? pageCtx() : null;
              const input = { text: rqCtxText(text, ctx), allow_changes: !!st.A.allow, conversation_id: st.A.conv?.id };
              let request;
              try { request = await ui.sendAssistant(input); }
              catch (x) {
                if (x.status === 409 && root.isConnected && ui.draftOwner?.() === owner) {
                  await loadAsst(() => root.isConnected);
                  if (root.isConnected && ui.draftOwner?.() === owner) {
                    if (st.to?.asst && txt.value) saveDraft(draftKey(st.to), { text: txt.value });
                    st.key = ''; redraw(f, team);
                  }
                }
                throw x;
              }
              if (ui.draftOwner?.() !== owner) return;
              const recovered = request.text !== input.text || request.allow_changes !== input.allow_changes;
              const saved = readDraft(key);
              if (!recovered && saved?.text.trim() === text) saveDraft(key, null);
              if (root.isConnected && key === draftKey(st.to)) {
                if (!recovered) {
                  st.A.allow = false;
                  if (txt.value.trim() === text) txt.value = '';
                }
                drawFoot();
              }
              toast(recovered ? 'Original message found. Your edit is still a draft.' : 'Sent to the Assistant');
            } else {
              const cached = readDraft(key);
              const submission_key = cached?.submission_key || newSubmissionKey();
              saveDraft(key, { text, submission_key });
              const { request } = await post('/asks', { team_id: to.team, agent_id: to.agent, text, submission_key, recover_existing: true });
              if (!request?.id || typeof request.text !== 'string') throw new Error('Try again to check whether the hub received your request.');
              if (ui.draftOwner?.() !== owner) return;
              const pending = readDraft(key);
              if (pending?.submission_key === submission_key) {
                saveDraft(key, pending.text && pending.text !== request.text ? { text: pending.text } : null);
                // The popup may have been closed and opened again while Send was waiting.
                const current = $('#rqText');
                if (key === draftKey(st.to) && current?.value === request.text) {
                  current.value = '';
                  current.dispatchEvent(new Event('input'));
                }
              }
              if (request.text !== text) toast('Original request found. Your edit is still a draft.');
              else toast(pzToast(request.state === 'waiting' ? 'Request saved' : 'Request sent', teams().find((x) => x.id === to.team)));
            }
            if (root.isConnected) await load(team, () => root.isConnected);
            if (root.isConnected) { st.key = ''; redraw(f, team); }
          } finally { sending = false; grow(); }
        }); };
      // Words to begin with (Chat with coordinator), the cursor after them.
      const draft = ui.takeDraft?.();
      txt.value = readDraft(draftKey(st.to))?.text ?? (draft || '');
      grow();
      if (ui.takeFocus?.()) { txt.focus(); if (draft) txt.setSelectionRange?.(txt.value.length, txt.value.length); }
    }
    root.addEventListener('click', (e) => {
      const ch = e.target.closest('[data-ql-f]');
      if (ch) { ui.refilter(typ, argOf(ch.dataset.qlF)); return; }
      const op = e.target.closest('[data-ql-open]');
      if (op) {
        e.stopPropagation();
        const [k, a, b] = op.dataset.qlOpen.split('|');
        // A stop opens its screen: the popup closes first, so the screen is not drawn under it.
        if (k !== 'row' && k !== 'reply') ui.leave();
        if (k === 'task') openD('task', `${a}|${b}`); else if (k === 'dec') openD('dec', a); else if (k === 'tstatus') openD('tstatus', a); else toggle(a, true);
        if (k === 'reply') $(`[data-ql-reply="${CSS.escape(b)}"]`, root)?.focus();
        return;
      }
      const follow = e.target.closest('[data-ql-follow]');
      if (follow) { openFollow(follow, root, f, team); return; }
      const cf = e.target.closest('[data-ql-confirm]');
      if (cf) { settle(cf.closest('.ql-ans'), 'confirm', {}, f, team); return; }
      const ov = e.target.closest('[data-ql-overturn]');
      if (ov) { const box = $('.ql-ov', ov.closest('.ql-ans')); box.hidden = !box.hidden; ov.setAttribute('aria-expanded', String(!box.hidden)); if (!box.hidden) ($('[data-ql-opt]', box) || $('.ql-free', box))?.focus(); return; }
      const opt = e.target.closest('[data-ql-opt]');
      if (opt) { answer(opt.closest('.ql-ans'), { option: opt.dataset.qlOpt }, f, team); return; }
      const cp = e.target.closest('[data-ql-copy]');
      if (cp) {
        const request = st.L.find((q) => q.id === cp.dataset.qlCopy);
        if (request) ui.copy(request.text);
        return;
      }
      const cl = e.target.closest('[data-ql-close],[data-ql-reopen]');
      if (cl) {
        const id = cl.dataset.qlClose || cl.dataset.qlReopen, what = cl.dataset.qlClose ? 'close' : 'reopen';
        const shown = st.L.find((q) => q.id === id);
        const observed = !shown ? {} : what === 'close' ? { reopened_at: shown.reopened_at } : { done_at: shown.done_at ?? undefined };
        run(async () => { cl.disabled = true; try { await post(`/asks/${encodeURIComponent(id)}/${what}`, observed); } catch (x) { cl.disabled = false; throw x; } toast(what === 'close' ? 'Request closed' : 'Request reopened'); await load(team); st.key = ''; redraw(f, team); });
        return;
      }
      const retry = e.target.closest('[data-ql-retry]');
      if (retry) {
        const request = st.L.find((r) => r.id === retry.dataset.qlRetry);
        if (!request?.recovery) return;
        const recipient = request.recovery.recipient_id;
        if (recipient && !(ui.confirm || globalThis.confirm)(`Send this request to ${request.recovery.recipient_label || 'the current coordinator'}?`)) return;
        run(async () => {
          retry.disabled = true;
          try { await post(`/asks/${encodeURIComponent(request.id)}/retry`, { reopened_at: request.reopened_at, ...(recipient ? { agent_id: recipient } : {}) }); }
          catch (x) { retry.disabled = false; throw x; }
          toast(recipient ? 'Request reassigned' : 'Request retried');
          await load(team); st.key = ''; redraw(f, team);
        });
        return;
      }
      const dx = e.target.closest('[data-ql-dismiss]');
      if (dx) { dismiss(dx, f, team); return; }
      const rs = e.target.closest('[data-ql-restore]');
      if (rs) { restore(rs, rs.dataset.qlRestore, false, f, team, st.D.find((q) => q.id === rs.dataset.qlRestore)?.dismissed_at); return; }
      const del = e.target.closest('[data-ql-delete]');
      if (del) {
        const request = st.D.find((q) => q.id === del.dataset.qlDelete);
        if (!request?.dismissed_at || !(ui.confirm || globalThis.confirm)('Permanently delete this request and its replies? Linked work will be kept.')) return;
        run(async () => {
          del.disabled = true;
          try { await api(`/asks/${encodeURIComponent(request.id)}`, 'DELETE', { dismissed_at: request.dismissed_at }); }
          catch (error) { del.disabled = false; throw error; }
          st.open.delete(request.id);
          await load(team);
          st.key = ''; redraw(f, team);
          toast('Request deleted');
        });
        return;
      }
      if (e.target.closest('[data-ql-dis]')) { run(async () => {
        st.showD = !st.showD;
        const options = $('.ql-list-options', root);
        if (options) options.open = false;
        await load(team);
        st.key = ''; redraw(f, team);
        $(st.showD ? '#rqDismissedTitle' : '.ql-list-options summary', root)?.focus();
      }); return; }
      if (e.target.closest('a,button,input,textarea,select,label,summary') || document.getSelection?.()?.type === 'Range') return;
      const hd = e.target.closest('[data-ql-toggle]');
      if (hd) { toggle(hd.dataset.qlToggle); return; }
      const card = e.target.closest('.ql-request');
      if (card && !e.target.closest('.ql-more, .ql-follow-form')) toggle(card.dataset.ql);
    });
    root.addEventListener('keydown', (e) => { const hd = e.target.closest?.('[data-ql-toggle]'); if (hd && e.target === hd && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(hd.dataset.qlToggle); } });
    root.addEventListener('input', (e) => { if (e.target.matches('.ql-free')) e.target.nextElementSibling.disabled = !e.target.value.trim(); });
    // Who: the list shows one person's or team's requests; the Assistant's earlier chats are read the first time it is chosen.
    root.addEventListener('change', (e) => { if (e.target.id !== 'rqWhoF') return; st.who = e.target.value;
      run(async () => { if (st.who === 'asst') await loadAsst(); st.key = ''; redraw(f, team); }); });
    root.addEventListener('submit', (e) => { const fm = e.target.closest('.ql-ans'); if (!fm) return; e.preventDefault(); const v = $('.ql-free', fm)?.value.trim(); if (v) answer(fm, { text: v }, f, team); });
    poll(typ, arg, f, team);
  }

  function openFollow(button, root, f, team) {
    const q = st.L.find((r) => r.id === button.dataset.qlFollow);
    if (!q) return;
    const to = { team: q.team_id, agent: q.agent_id };
    if (!canSend(to)) { toast('This recipient is no longer available.', true); return; }
    const slot = button.closest('[data-ql]').querySelector('.ql-follow-slot');
    const target = button.dataset.qlQuote;
    const item = target ? (q.items || []).find((it) => it.type === 'reply' && it.id === target) : null;
    if (target && !item) return;
    const draftSuffix = target === undefined ? '' : ':' + (target || 'original');
    const owner = ui.draftOwner?.(), key = 'follow:' + draftKey(to) + ':' + q.id + draftSuffix;
    if (slot.firstElementChild && slot.dataset.draftKey === key) { slot.querySelector('textarea').focus(); return; }
    if (slot.querySelector('textarea:disabled')) return;
    slot.dataset.draftKey = key;
    const plain = (value) => mdPlain(value).replace(/\s+/g, ' ').trim();
    const quote = target === undefined ? '' : `${plain(item ? qlReplyAuthor(q, item) : 'Me')}: ${rqCut(plain(item ? item.text : requestWords(q.text)), 520)}`;
    const prefix = followText(q, quote);
    toggle(q.id, true);
    slot.innerHTML = `<form class="ql-follow-form">
      ${quote ? `<div class="ql-follow-context"><h4>Replying to</h4><blockquote class="ql-quote">${esc(quote)}</blockquote></div>` : `<div class="ql-follow-context"><h4>Previous state</h4><p>${esc(followSnapshot(q))}</p></div>`}
      <textarea class="inp" rows="2" maxlength="${4000 - prefix.length}" aria-label="${quote ? 'Reply message' : 'Follow-up message'}" placeholder="${quote ? 'Write a reply…' : 'What changed since the last update?'}"></textarea>
      <div class="ql-acts"><button type="button" class="btn sm" data-ql-follow-close>Close</button><button type="submit" class="btn pri sm">${quote ? 'Send reply' : 'Send follow-up'}</button></div></form>`;
    const form = slot.firstElementChild, txt = form.querySelector('textarea'), send = form.querySelector('[type=submit]');
    txt.value = readDraft(key)?.text || '';
    const editable = () => !!txt.value.trim() && prefix.length + txt.value.trim().length <= 4000;
    send.disabled = !editable();
    txt.oninput = () => {
      saveDraft(key, { text: txt.value, submission_key: readDraft(key)?.submission_key });
      send.disabled = !editable();
    };
    form.querySelector('[data-ql-follow-close]').onclick = () => { slot.replaceChildren(); button.focus(); };
    form.onsubmit = (e) => {
      e.preventDefault();
      const message = txt.value.trim();
      if (send.disabled || !editable() || !canSend(to)) return;
      const text = prefix + message, submission_key = readDraft(key)?.submission_key || newSubmissionKey();
      send.disabled = true; txt.disabled = true;
      saveDraft(key, { text: message, submission_key });
      run(async () => {
        try {
          const { request } = await post('/asks', { team_id: to.team, agent_id: to.agent, text, submission_key, recover_existing: true });
          if (!request?.id || typeof request.text !== 'string') throw new Error('Try again to check whether the hub received your follow-up.');
          if (ui.draftOwner?.() !== owner) return;
          if (request.text === text) {
            saveDraft(key, null);
            slot.replaceChildren();
            st.open.add(request.id);
            toast(quote ? 'Reply sent' : 'Follow-up sent');
          } else {
            saveDraft(key, { text: message });
            toast('Original follow-up found. Your edit is still a draft.');
          }
          if (root.isConnected && request.text === text) {
            await load(team, () => root.isConnected);
            if (root.isConnected) {
              st.key = '';
              redraw(f, team);
              root.querySelector(`.ql-request[data-ql="${CSS.escape(request.id)}"]`)?.scrollIntoView({ block: 'nearest' });
            }
          }
        } finally { txt.disabled = false; send.disabled = !editable(); }
      });
    };
    txt.focus();
  }
  /* The Assistant's menu (ADR-028, Clear): one item, Clear conversation, after the approved confirm. The hub starts a new
     conversation for every device and hides the old one; nothing is deleted, and requests to teams and agents stay. */
  function asstMenu(anchor, f, team) {
    const conversation = st.A.conv?.id, owner = ui.draftOwner?.();
    if (!conversation) return;
    const sh = openSheet({ title: 'Assistant', anchor, html: `<div class="sheet-list" role="menu"><button type="button" class="sheet-item bad" role="menuitem" data-ql-clear>${ic('rot')}<span>Clear conversation</span></button></div>` });
    sh?.addEventListener('click', (e) => {
      if (!e.target.closest('[data-ql-clear]')) return;
      closeSheet();
      if (!(ui.confirm || globalThis.confirm)(RQ_CLEAR_CONFIRM) || ui.draftOwner?.() !== owner) return;
      run(async () => {
        const { already_cleared } = await post('/assistant/conversation/clear', { conversation_id: conversation });
        if (ui.draftOwner?.() !== owner) return;
        toast(already_cleared ? 'This conversation was already cleared' : 'A new conversation started');
        await load(team, () => ui.draftOwner?.() === owner);
        if (ui.draftOwner?.() === owner) { st.key = ''; redraw(f, team); }
      });
    });
    return sh;
  }
  /* Dismiss: out of the list at once, with Undo. A request still open is also closed, so the confirm says so, and Undo reopens it. */
  function dismiss(b, f, team) {
    const id = b.dataset.qlDismiss, q = st.L.find((x) => x.id === id);
    if (q && q.state !== 'done' && !(ui.confirm || globalThis.confirm)('Dismiss this request? It is still open, so dismissing it also closes it.')) return;
    run(async () => {
      b.disabled = true;
      let r;
      try { r = (await post(`/asks/${encodeURIComponent(id)}/dismiss`, q ? { reopened_at: q.reopened_at } : {})).request; } catch (x) { b.disabled = false; throw x; }
      st.L = st.L.filter((x) => x.id !== id); st.dn += 1; st.key = ''; redraw(f, team);
      toast(r.closed ? 'Request closed and dismissed' : 'Request dismissed', false, { label: 'Undo', fn: () => restore(null, id, !!r.closed, f, team, r.dismissed_at) });
      await load(team); st.key = ''; redraw(f, team);
    });
  }
  /* Restore (from Show dismissed) brings it back as it is; Undo after a dismiss that closed it also reopens it. */
  function restore(b, id, reopen, f, team, dismissedAt) {
    run(async () => {
      if (b) b.disabled = true;
      try { await post(`/asks/${encodeURIComponent(id)}/restore`, { ...(reopen ? { reopen: true } : {}), ...(dismissedAt ? { dismissed_at: dismissedAt } : {}) }); } catch (x) { if (b) b.disabled = false; throw x; }
      toast('Request back in the list');
      await load(team); st.key = ''; redraw(f, team);
    });
  }
  function toggle(id, show) {
    const row0 = document.querySelector(`.ql-row[data-ql="${CSS.escape(id)}"]`); if (!row0) return;
    const on = show ?? !st.open.has(id);
    if (on) st.open.add(id); else st.open.delete(id);
    $('.ql-more', row0).hidden = !on; $('.ql-hd', row0).setAttribute('aria-expanded', String(on));
  }
  /* The same answer as the decision screen's, with the options' version so a question whose options changed is refused, not answered blind;
     on a relayed question an option or words overturn the coordinator's answer instead. */
  function answer(fm, body, f, team) {
    if (!fm) return;
    if (fm.dataset.qlRelay) { settle(fm, 'overturn', body, f, team); return; }
    const rev = fm.dataset.rev;
    settle(fm, 'answer', { ...body, ...(rev ? { options_version: Number(rev) } : {}) }, f, team);
  }
  function settle(fm, what, body, f, team) {
    if (!fm) return;
    const id = fm.dataset.qlDec;
    run(async () => {
      if (fm.hasAttribute('aria-busy')) return;
      const controls = $$('button:not(:disabled), input:not(:disabled)', fm);
      fm.setAttribute('aria-busy', 'true');
      controls.forEach((control) => { control.disabled = true; });
      try { await post(`/decisions/${encodeURIComponent(id)}/${what}`, body); }
      catch (error) {
        fm.removeAttribute('aria-busy');
        controls.forEach((control) => { control.disabled = false; });
        if (error.code === 'conflict' || error.code === 'invalid_state') {
          toast('This question changed. Read the updated decision before you answer.', true);
          const draft = $('.ql-free', fm)?.value || '';
          await load(team); st.key = ''; redraw(f, team);
          const fresh = $(`.ql-ans[data-ql-dec="${CSS.escape(id)}"]`);
          const input = fresh && $('.ql-free', fresh);
          if (input && draft) {
            const correction = $('.ql-ov', fresh);
            if (correction) {
              correction.hidden = false;
              $('[data-ql-overturn]', fresh)?.setAttribute('aria-expanded', 'true');
            }
            input.value = draft;
            input.nextElementSibling.disabled = !draft.trim();
          }
          return;
        }
        throw error;
      }
      toast({ answer: 'Answer sent', confirm: 'Answer confirmed', overturn: 'Answer overturned' }[what]);
      await load(team); st.key = ''; redraw(f, team);
    });
  }
  return { view, treqs: (arg, agent, active) => view(arg, true, agent, active), asks: (arg, _agent, active) => view(arg, false, '', active), state: st };
}
