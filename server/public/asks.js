/* Requests (docs/design-guidelines.md, Requests): what the operator asks a team in plain words, and one line per request showing
   what the team did for it. The hub's routes are /api/asks (GET list with counts, GET one, POST create, POST close and reopen, POST dismiss and restore;
   /api/requests is the access requests in Settings). Answering a linked question is the decision screen's own answer
   (POST /api/decisions/:id/answer). The helpers above createAsksView are pure, so the tests run them without a console. */

/* The filter chips, in order: key, label. Working groups the in-flight states (sent, seen, working). */
export const RQ_FILTERS = [['', 'All'], ['needs', 'Needs you'], ['working', 'Working'], ['waiting', 'Waiting'], ['today', 'Done today']];
/* The colour of each state's dot and badge (the CSS classes .ql-dot-s and .ql-n.has). */
const RQ_TONE = { needs: 'warn', working: 'info', waiting: 'idle', today: 'ok' };
const RQ_WORKING = ['sent', 'seen', 'working'];
const TASK_DONE = ['done', 'approved', 'closed', 'cancelled', 'discarded'];
const Q_OPEN = ['open', 'relayed', 'pending', 'asked', 'more_info', 'needs_info'];
/* Agents' text as plain inline text for a stop's label: bold, code and italics lose their marks, a link keeps its text. Single
   underscores are not italics here, so names such as task_one_two stay as typed. */
export const rqPlain = (s) => String(s ?? '')
  .replace(/`([^`\n]+)`/g, '$1').replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
  .replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
  .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2')
  .replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim();
/* A label cut to n characters on a whole word, with an ellipsis (the line is one line). */
export const rqCut = (s, n) => {
  if (s.length <= n) return s;
  const c = s.slice(0, n), at = c.lastIndexOf(' ');
  return `${(at > n * 0.5 ? c.slice(0, at) : c).replace(/[\s.,;:!?-]+$/, '')}…`;
};

/* Why a request waits, in words; the hub's reason codes, else the code itself. */
export const rqReason = (r) => ({ team_paused: 'team paused', claude_signed_out: 'Claude signed out', wake_held: 'wake held', agent_unknown: 'agent not found', wake_failed: 'wake failed' }[r]
  || (r ? String(r).replace(/_/g, ' ') : 'not delivered'));
/* Where a sent request's wake went on the agent's PC (the hub's via): one plain line, or none before the PC answered. "Sent", never
   "Delivered": the console cannot see the chat act on it until the agent reads it. */
export const rqVia = (q) => (q.state !== 'sent' ? null : { open_session: 'Sent to your open session.', next_message: 'Shows at your next message in its open chat.', new_session: 'Started a new session.' }[q.via] || null);
/* The state tag: [label, pill tone]. A request that needs the operator says what kind of answer: a decision when the coordinator relayed a question to them. */
export function rqTag(q) {
  if (q.state === 'needs_you') return [(q.needs_you || []).some((n) => n.status === 'relayed') ? 'Your decision' : 'Your answer', 'warn'];
  if (q.state === 'waiting') return [`Waiting: ${rqReason(q.reason)}`, 'bad'];
  if (q.state === 'done') return ['Answered', 'ok'];
  return [{ working: 'Working', seen: 'Seen', sent: 'Sent' }[q.state] || 'Sent', q.state === 'working' ? 'acc' : 'idle'];
}
const dayStart = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
/* When a request last moved: its newest item, a state change, or closing it. */
export const rqMoved = (q) => Math.max(q.updated_at || 0, q.last_item_at || 0, q.closed_at || 0, q.created_at || 0);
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
    return { kind: 'task', id: it.id, label: it.title || 'Task', sub: [it.assignee_label, done ? (it.status === 'cancelled' || it.status === 'discarded' ? it.status : 'done') : it.phase || it.status].filter(Boolean).join(' · '), state: done ? 'done' : 'now', at };
  }
  if (it.type === 'question' || it.type === 'decision') {
    const open = waits || Q_OPEN.includes(it.status);
    return { kind: 'question', id: it.id, label: it.title || 'Question', sub: open ? 'question for you' : 'answered', state: open ? 'needs' : 'done', at };
  }
  if (it.type === 'report') return { kind: 'report', id: it.id, label: it.title || 'Report', sub: 'report', state: 'done', at };
  return { kind: 'reply', id: it.id, label: it.title || it.text || 'Reply', sub: it.final ? 'final reply' : 'reply', state: 'done', at };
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
  const outcome = { kind: 'end', id: q.id, label: mode === 'done' ? 'Answered' : 'Outcome', sub: '', state: mode === 'done' ? 'end' : 'ahead', at: q.closed_at || 0 };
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
export function createAsksView(ui) {
  const { $, $$, api, post, toast, run, esc, ic, ago, trunc, mdDoc, row, none, openD, openSheet, closeSheet, teams, agentLabel, agentInfo = () => ({}), pzNoteH, pzToast, isAdmin, currentView, store } = ui;
  const POLL_MS = 5000;
  // D: the dismissed requests, read only while Show dismissed is open (showD); dn: how many there are.
  const st = { L: [], counts: null, key: '', open: new Set(), to: null, timer: 0, hub: true, D: [], dn: 0, showD: false };

  /* A stop as HTML: a button (it opens its object) with its glyph, then its label and one muted line. */
  const stopH = (s, q, seg) => {
    const open = s.kind === 'task' ? `task|${q.team_id}|${s.id}` : s.kind === 'question' ? `dec|${s.id}` : s.kind === 'report' ? `tstatus|${q.team_id}` : `row|${q.id}`;
    const words = `${rqPlain(s.label)}${s.sub ? ', ' + s.sub : ''}, ${STATE_WORDS[s.state] || ''}`;
    return `<li class="ql-stop ql-${s.state} ql-k-${s.kind}${seg ? ' ql-out-' + seg : ''}"><button type="button" class="ql-dot" data-ql-open="${esc(open)}" aria-label="${esc(words)}" title="${esc(rqPlain(s.label))}">${rqGlyph(s.state)}</button>`
      + `<span class="ql-lbl"><span class="ql-l1">${esc(rqCut(rqPlain(s.label), 80))}</span>${s.sub ? `<span class="ql-l2">${esc(s.sub)}</span>` : ''}</span></li>`;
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
  const optsH = (n) => [...(n.options || [])].sort((a, b) => (b.key === n.recommended) - (a.key === n.recommended)).map((o) => `<button type="button" class="btn sm${o.key === n.recommended ? ' ql-rec' : ''}" data-ql-opt="${esc(o.key)}">${esc(o.label)}${o.key === n.recommended ? '<span class="ql-rtag">Recommended</span>' : ''}</button>`).join('');
  const freeH = (n, what) => (n.allows_text !== false || !(n.options || []).length ? `<input class="inp ql-free" maxlength="4000" placeholder="${(n.options || []).length ? 'Or answer in your words' : 'Your answer'}" aria-label="${esc('Answer: ' + (n.question || ''))}"><button type="submit" class="btn sm" disabled>${ic('up')}${what}</button>` : '');
  /* What the coordinator answered, so Confirm is never blind: the option's label and/or its words, and where you said it (needs_you relayed). */
  const relayH = (n) => {
    const r = n.relayed || {}, who = r.by_label || 'The coordinator';
    const opt = r.option ? r.option_label || (n.options || []).find((o) => o.key === r.option)?.label || r.option : '';
    if (!opt && !r.text) return `<p class="meta ql-rnote">${esc(who)} answered this for you. Confirm that answer, or overturn it with yours.</p>`;
    return `<p class="ql-rnote">${esc(who)} answered: ${opt ? `<b>${esc(opt)}</b>` : ''}${opt && r.text ? ' · ' : ''}${r.text ? `<q>${esc(r.text)}</q>` : ''}</p>`
      + `<p class="meta ql-rnote">${r.source ? `${esc(`From ${r.source}.`)} ` : ''}Confirm it as your decision, or overturn it with yours.</p>`;
  };
  /* A question the coordinator relayed is already answered on the hub: the operator confirms that answer or overturns it with theirs
     (the decision screen's Confirm and Overturn), never answers it again. */
  const answerH = (q) => (q.needs_you || []).filter((n) => !n.status || Q_OPEN.includes(n.status)).map((n) => (n.status === 'relayed'
    ? `<form class="ql-ans ql-relay" data-ql-dec="${esc(n.decision_id)}" data-ql-relay="1" autocomplete="off">
      <p class="ql-q">${ic('dec')}<span>${esc(n.question || 'Question for you')}</span></p>
      ${relayH(n)}
      <div class="ql-opts"><button type="button" class="btn sm" data-ql-confirm>${ic('check')}Confirm</button><button type="button" class="btn sm" data-ql-overturn aria-expanded="false">${ic('rot')}Overturn…</button></div>
      <div class="ql-opts ql-ov" hidden>${optsH(n)}${freeH(n, 'Overturn')}</div></form>`
    : `<form class="ql-ans" data-ql-dec="${esc(n.decision_id)}"${n.options_version != null ? ` data-rev="${esc(n.options_version)}"` : ''} autocomplete="off">
      <p class="ql-q">${ic('dec')}<span>${esc(n.question || 'Question for you')}</span></p>
      <div class="ql-opts">${optsH(n)}
      ${freeH(n, 'Answer')}</div></form>`)).join('');
  /* Why it waits and its fix: Resume team for a pause (the console's paused-team handler), the agent's page (Wake again) otherwise. */
  const waitH = (q) => {
    if (q.state !== 'waiting') return '';
    const fix = q.reason === 'team_paused' ? (isAdmin() ? `<button type="button" class="btn sm ok" data-pz-resume="${esc(q.team_id)}">${ic('play')}Resume team</button>` : '')
      : q.agent_id ? `<button type="button" class="btn sm" data-ses="${esc(q.agent_id)}">${ic('user')}Open ${esc(q.agent_label || 'agent')}</button>` : '';
    return `<div class="ql-why" data-pz-line="${esc(q.team_id)}">${ic(q.reason === 'team_paused' ? 'pause' : 'warn')}<span>${esc(`Waiting: ${rqReason(q.reason)}.`)} ${esc(q.reason === 'team_paused' ? 'Nobody is woken for this until you resume the team.' : `${q.agent_label || 'The agent'} was not woken; open it to wake it again.`)}</span>${fix}</div>`;
  };
  const viaH = (q) => { const t = rqVia(q); return t ? `<p class="ql-via">${esc(t)}</p>` : ''; };
  const kindWord = { task: 'Task', question: 'Question', decision: 'Question', report: 'Report', reply: 'Reply' };
  const moreH = (q) => `<div class="ql-more"${st.open.has(q.id) ? '' : ' hidden'}>${(q.items || []).length ? (q.items || []).map((it) => {
    const s = rqStop(it, q), open = s.kind === 'task' || s.kind === 'question' || s.kind === 'report';
    // A reply's full text, as Markdown, the way task summaries render (the title above is its plain one-line cut).
    const body = it.type === 'reply' && it.text ? `<article class="md ql-md">${mdDoc(it.text)}</article>` : '';
    return row({ one: !s.sub, title: rqCut(rqPlain(s.label), 80), meta: [kindWord[it.type] || 'Item', s.sub, it.created_at ? ago(it.created_at) + ' ago' : ''].filter(Boolean).join(' · '), chev: open,
      attrs: open ? { 'data-ql-open': s.kind === 'task' ? `task|${q.team_id}|${s.id}` : s.kind === 'question' ? `dec|${s.id}` : `tstatus|${q.team_id}` } : {} }) + body;
  }).join('') : `<p class="meta ql-none">Nothing linked yet.</p>`}
    ${isAdmin() ? `<div class="ql-acts">${q.state === 'done' ? `<button type="button" class="btn sm" data-ql-reopen="${esc(q.id)}">${ic('rot')}Reopen</button>` : `<button type="button" class="btn sm" data-ql-close="${esc(q.id)}">${ic('check')}Close</button>`}</div>` : ''}</div>`;
  // Dismiss (×) takes a request out of the list; it is never deleted (POST /asks/:id/dismiss), and Show dismissed brings it back.
  const xH = (q) => (isAdmin() ? `<button type="button" class="ibtn ql-x" data-ql-dismiss="${esc(q.id)}" aria-label="Dismiss this request" title="Dismiss">${ic('x')}</button>` : '');
  const rowH = (q, showTeam) => {
    const [tag, tone] = rqTag(q), exp = st.open.has(q.id);
    return `<article class="ql-row ql-s-${esc(q.state)}" data-ql="${esc(q.id)}">
      <div class="ql-hd" role="button" tabindex="0" aria-expanded="${exp}" data-ql-toggle="${esc(q.id)}"><p class="ql-text">${esc(q.text)}</p>
        <span class="ql-meta">${showTeam ? `<span class="meta ql-team">${esc(q.team_name || '')}</span>` : ''}<span class="pill ${tone}">${esc(tag)}</span><span class="meta" title="${esc(new Date(rqMoved(q)).toLocaleString())}">${esc(ago(rqMoved(q)))}</span>${xH(q)}</span></div>
      ${lineH(q)}${answerH(q)}${waitH(q)}${viaH(q)}${moreH(q)}</article>`;
  };
  /* A dismissed request: its words, team and when it was dismissed, with Restore. Nothing else, so the section stays quiet. */
  const disAgo = (t) => (t && Date.now() - t < 60000 ? 'Dismissed just now' : `Dismissed ${esc(ago(t))} ago`);
  const disRowH = (q, showTeam) => `<article class="ql-row ql-dis-row" data-ql-d="${esc(q.id)}"><div class="ql-hd ql-hd-d"><p class="ql-text">${esc(q.text)}</p>
      <span class="ql-meta">${showTeam ? `<span class="meta ql-team">${esc(q.team_name || '')}</span>` : ''}<span class="meta">${disAgo(q.dismissed_at || rqMoved(q))}</span>${isAdmin() ? `<button type="button" class="btn sm" data-ql-restore="${esc(q.id)}">${ic('rot')}Restore</button>` : ''}</span></div></article>`;
  /* The quiet link at the end of the list, and the dismissed requests under it while it is open. */
  const disH = (team) => (!st.hub || (!st.dn && !st.showD) ? '' : `<div class="ql-dis"><button type="button" class="btn ghost sm" data-ql-dis aria-expanded="${st.showD}">${st.showD ? 'Hide dismissed' : `Show dismissed (${st.dn})`}</button>${st.showD ? (st.D.length ? `<div class="ql-list ql-dis-list">${rqSort(st.D).map((q) => disRowH(q, !team)).join('')}</div>` : '<p class="meta ql-none">No dismissed requests.</p>') : ''}</div>`);
  /* One segmented bar: each state has a colour dot, and its count is a small badge that takes the state's colour when it has items. */
  const chipsH = (f, c) => `<div class="ql-chips" role="group" aria-label="Show">${RQ_FILTERS.map(([k, l]) => {
    const tone = RQ_TONE[k] || '', n = c[k] ?? 0;
    return `<button type="button" class="ql-chip${k === f ? ' on' : ''}" aria-pressed="${k === f}" data-ql-f="${k}">${tone ? `<span class="ql-dot-s ${tone}" aria-hidden="true"></span>` : ''}${esc(l)}<span class="ql-n${n && tone ? ' has ' + tone : ''}">${n}</span></button>`;
  }).join('')}</div>`;
  const listH = (L, f, team) => {
    const shown = rqSort(L.filter((q) => rqMatch(q, f)));
    if (!st.hub) return none('warn', 'Requests need a newer hub: this hub has no requests yet.');
    if (!shown.length) return none('chat', f ? 'No requests here' : team ? 'No requests to this team yet. Ask it something above.' : 'No requests yet. Ask a team something above.');
    return shown.map((q) => rowH(q, !team)).join('');
  };

  /* The recipient: a team and one of its agents, the coordinator by default (the team page's Ask picks that team). */
  const lead = (t) => t?.lead_id || t?.agent_ids?.[0] || null;
  const okTeams = () => teams().filter((t) => ['running', 'paused'].includes(t.status)).sort((a, b) => (a.status === 'paused') - (b.status === 'paused'));
  function pickTo(team) {
    const L = okTeams(), saved = (() => { try { return JSON.parse(store?.get?.('ql-to') || 'null'); } catch { return null; } })();
    const t = (team && L.find((x) => x.id === team)) || (saved && L.find((x) => x.id === saved.team)) || L[0] || null;
    if (!t) return null;
    const agent = !team && saved?.team === t.id && (t.agent_ids || []).includes(saved.agent) ? saved.agent : lead(t);
    return { team: t.id, agent };
  }
  // Short names (rqShort): what the team and project already say is left out; the full label goes in titles and aria labels.
  const shortOf = (t, a) => rqShort(agentLabel(a) || a, [t?.name, t?.project_name, agentInfo?.(a)?.project, rqCommon(okTeams().flatMap((x) => x.agent_ids || []).map((x) => agentLabel(x) || x))]);
  // The To button: "Brand Desk" for a team (its coordinator), "Brand Desk · Developer 1" for one agent; toFull says who in full.
  const toWords = (to) => { const t = teams().find((x) => x.id === to?.team); if (!t) return 'Choose a team'; return !to.agent || to.agent === lead(t) ? t.name : `${t.name} · ${shortOf(t, to.agent)}`; };
  const toFull = (to) => { const t = teams().find((x) => x.id === to?.team); if (!t) return 'Choose a team'; const a = to.agent || lead(t); return a === lead(t) ? `${t.name}, through its coordinator ${agentLabel(a) || a}` : `${agentLabel(a) || a}, ${t.name}`; };
  const pzH = (to) => { const t = teams().find((x) => x.id === to?.team); return t ? pzNoteH(t, 'ask', to.agent === lead(t) ? 'Its coordinator' : agentLabel(to.agent) || 'The agent') : ''; };
  /* One compose box: the text on top, and along its foot the To picker, a hint and Ask. */
  const askH = (to, team) => `<form class="pcard ql-ask" id="rqAsk" autocomplete="off">
      <div class="ql-comp"><textarea class="inp ql-text-in" id="rqText" rows="1" maxlength="4000" placeholder="Ask in plain words, e.g. “Can we run the demo on the plant PC?”" aria-label="What to ask"></textarea>
      <div class="ql-comp-ft"><button type="button" class="ql-to" id="rqTo" aria-haspopup="dialog" aria-label="${esc('To ' + toFull(to) + '. Change')}" title="${esc(toFull(to))}"${team ? ' data-team-fixed' : ''}>${ic('team')}<small class="ql-to-k">To</small><span>${esc(toWords(to))}</span>${ic('down')}</button>
      <span class="ql-hint">Assistant, a team or one agent</span>
      <button type="submit" class="btn pri" id="rqGo" disabled>${ic('up')}Ask</button></div></div>
      <div id="rqPz">${pzH(to)}</div></form>`;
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
    const teamBtn = (t) => `<button type="button" class="sheet-item ql-pick-item ql-team-pick" data-ql-pick="${esc(t.id)}|${esc(lead(t))}" title="${esc(`${t.name}: goes to its coordinator, ${name(lead(t))}`)}" aria-label="${esc(`${t.name}, through its coordinator ${name(lead(t))}`)}"${cur(t, lead(t))}>${ic('team')}<span>${esc(t.name)}</span>${t.status === 'paused' ? '<small>paused</small>' : ''}</button>`;
    const agentBtn = (t, a) => { const s = short(t, a), coord = a === lead(t) && !/coordinator/i.test(s);
      return `<button type="button" class="sheet-item ql-pick-item ql-pick-ag" data-ql-pick="${esc(t.id)}|${esc(a)}" title="${esc(name(a))}" aria-label="${esc(`${name(a)}, ${t.name}`)}"${cur(t, a)}>${ic('user')}<span>${esc(s)}</span>${coord ? '<small>Coordinator</small>' : ''}</button>`; };
    // A recent pick reads like the To button: "Brand Desk" for a team, "Brand Desk · Developer 1" for one agent.
    const recentBtn = (t, a) => (a === lead(t) ? teamBtn(t) : `<button type="button" class="sheet-item ql-pick-item" data-ql-pick="${esc(t.id)}|${esc(a)}" title="${esc(`${name(a)}, ${t.name}`)}" aria-label="${esc(`${name(a)}, ${t.name}`)}"${cur(t, a)}>${ic('user')}<span>${esc(`${t.name} · ${short(t, a)}`)}</span></button>`);
    let expanded = null;
    const draw = (q) => {
      const s = q.trim().toLowerCase();
      const hit = (t, a) => !s || text(t, a).includes(s);
      const recents = recentPicks().map((r) => ({ r, t: L.find((x) => x.id === r.team) })).filter(({ r, t }) => t && members(t).includes(r.agent) && hit(t, r.agent));
      const teams = L.filter((t) => members(t).some((a) => hit(t, a)));
      const top = recents.length && !s ? `<div class="overline sheet-group">Recent</div>${recents.map(({ r, t }) => recentBtn(t, r.agent)).join('')}<div class="overline sheet-group">Teams</div>` : '';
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
    // Until the Assistant is a real choice here, its entry opens the Assistant chat. It stays above the search, whatever the search finds.
    const asstRow = ui.asstOn?.() ? `<button type="button" class="sheet-item ql-pick-item" data-ql-asst>${ic('bot')}<span>Assistant</span><small class="overline">Across all teams</small></button>` : '';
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
      if (e.target.closest('[data-ql-asst]')) { closeSheet(); ui.leave(); ui.openAssistant?.(); return; }
      const b = e.target.closest('[data-ql-pick]'); if (!b) return;
      const [team, agent] = b.dataset.qlPick.split('|'); rememberPick(team, agent); closeSheet(); onPick({ team, agent });
    });
    return sh;
  }

  async function load(team) {
    try {
      const tq = team ? '&team=' + encodeURIComponent(team) : '';
      const r = await api(`/asks?limit=200${tq}`);
      st.hub = true; st.L = r.requests || []; st.counts = r.counts || null; st.dn = r.dismissed || 0;
      st.D = st.showD ? ((await api(`/asks?limit=200&dismissed=1${tq}`)).requests || []) : [];
    } catch (e) {
      if (e.status === 404) { st.hub = false; st.L = []; st.counts = null; st.D = []; st.dn = 0; } else throw e;
    }
  }
  const parse = (arg, scoped) => { const p = String(arg || '').split('|'); return scoped ? { team: p[0], f: p[1] || '' } : { team: '', f: p[0] || '' }; };

  /* The screen: #asks/<filter> for every team, #treqs/<team>|<filter> for one. focus: the team page's Ask opened it. */
  async function view(arg, scoped = false) {
    const { team, f } = parse(arg, scoped);
    await load(team);
    const t = team ? teams().find((x) => x.id === team) : null;
    if (!st.to || (team && st.to.team !== team)) st.to = pickTo(team);
    const c = rqCounts(st.L, st.counts);
    const typ = scoped ? 'treqs' : 'asks', argOf = (k) => (scoped ? `${team}${k ? '|' + k : ''}` : k);
    return {
      t: `${ic('chat')}Requests <span class="n">${c[''] ?? 0}</span>`,
      here: { label: 'Requests', meta: t ? t.name : '', team: team || undefined },
      dbar: { title: 'Requests' },
      b: `<div class="ql">${isAdmin() ? askH(st.to, team) : ''}${chipsH(f, c)}<div class="ql-list" id="rqList">${listH(st.L, f, team)}</div><div id="rqDis">${disH(team)}</div></div>`,
      after() { bind(typ, arg, f, team, argOf); },
    };
  }
  const redraw = (f, team) => {
    const list = $('#rqList'); if (!list) return;
    list.innerHTML = listH(st.L, f, team);
    const dis = $('#rqDis'); if (dis) dis.innerHTML = disH(team);
    const chips = $('.ql-chips'); if (chips) chips.outerHTML = chipsH(f, rqCounts(st.L, st.counts));
  };
  /* Busy: an answer or a request is being typed, or a sheet is open; the poll then waits for the next round. */
  const busy = () => [...$$('.ql-free, #rqText')].some((x) => x.value.trim() && (document.activeElement === x || x.closest('.ql-ans'))) || !!document.querySelector('.sheet[open], .sheet.on');
  function poll(typ, arg, f, team) {
    clearInterval(st.timer);
    st.key = JSON.stringify(st.L) + JSON.stringify(st.counts) + st.dn + JSON.stringify(st.D);
    st.timer = setInterval(async () => {
      const [ct, ca] = currentView();
      if (ct !== typ || ca !== arg || !$('#rqList')) { clearInterval(st.timer); return; }
      if (document.hidden || busy()) return;
      try { await load(team); } catch { return; }
      const k = JSON.stringify(st.L) + JSON.stringify(st.counts) + st.dn + JSON.stringify(st.D);
      if (k !== st.key) { st.key = k; redraw(f, team); }
    }, POLL_MS);
  }
  function bind(typ, arg, f, team, argOf) {
    const root = $('.ql'); if (!root) return;
    const form = $('#rqAsk'), txt = $('#rqText'), goB = $('#rqGo');
    if (form) {
      const grow = () => { txt.style.height = 'auto'; txt.style.height = Math.min(txt.scrollHeight, 200) + 'px'; goB.disabled = !txt.value.trim() || !st.to; };
      txt.addEventListener('input', grow);
      txt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!goB.disabled) form.requestSubmit(); } });
      $('#rqTo').onclick = (e) => pickerSheet(e.currentTarget, (to) => {
        st.to = to; try { store?.set?.('ql-to', JSON.stringify(to)); } catch { /* per-browser convenience only */ }
        $('#rqTo span').textContent = toWords(to); $('#rqTo').setAttribute('aria-label', 'To ' + toFull(to) + '. Change'); $('#rqTo').title = toFull(to); $('#rqPz').innerHTML = pzH(to); grow(); txt.focus();
      });
      form.onsubmit = (e) => { e.preventDefault(); const text = txt.value.trim(); if (!text || !st.to) return;
        run(async () => {
          goB.disabled = true;
          try { await post('/asks', { team_id: st.to.team, agent_id: st.to.agent, text }); } catch (x) { goB.disabled = false; throw x; }
          txt.value = ''; grow();
          toast(pzToast('Request sent', teams().find((x) => x.id === st.to.team)));
          await load(team); st.key = ''; redraw(f, team);
        }); };
      if (ui.takeFocus?.()) txt.focus();
    }
    root.addEventListener('click', (e) => {
      const ch = e.target.closest('[data-ql-f]');
      if (ch) { ui.refilter(typ, argOf(ch.dataset.qlF)); return; }
      const op = e.target.closest('[data-ql-open]');
      if (op) {
        e.stopPropagation();
        const [k, a, b] = op.dataset.qlOpen.split('|');
        // A stop opens its screen: the popup closes first, so the screen is not drawn under it.
        if (k !== 'row') ui.leave();
        if (k === 'task') openD('task', `${a}|${b}`); else if (k === 'dec') openD('dec', a); else if (k === 'tstatus') openD('tstatus', a); else toggle(a, true);
        return;
      }
      const cf = e.target.closest('[data-ql-confirm]');
      if (cf) { settle(cf.closest('.ql-ans'), 'confirm', {}, f, team); return; }
      const ov = e.target.closest('[data-ql-overturn]');
      if (ov) { const box = $('.ql-ov', ov.closest('.ql-ans')); box.hidden = !box.hidden; ov.setAttribute('aria-expanded', String(!box.hidden)); if (!box.hidden) $('.ql-free', box)?.focus(); return; }
      const opt = e.target.closest('[data-ql-opt]');
      if (opt) { answer(opt.closest('.ql-ans'), { option: opt.dataset.qlOpt }, f, team); return; }
      const cl = e.target.closest('[data-ql-close],[data-ql-reopen]');
      if (cl) {
        const id = cl.dataset.qlClose || cl.dataset.qlReopen, what = cl.dataset.qlClose ? 'close' : 'reopen';
        run(async () => { cl.disabled = true; try { await post(`/asks/${encodeURIComponent(id)}/${what}`, {}); } catch (x) { cl.disabled = false; throw x; } toast(what === 'close' ? 'Request closed' : 'Request reopened'); await load(team); st.key = ''; redraw(f, team); });
        return;
      }
      const dx = e.target.closest('[data-ql-dismiss]');
      if (dx) { dismiss(dx, f, team); return; }
      const rs = e.target.closest('[data-ql-restore]');
      if (rs) { restore(rs, rs.dataset.qlRestore, false, f, team); return; }
      if (e.target.closest('[data-ql-dis]')) { run(async () => { st.showD = !st.showD; await load(team); st.key = ''; redraw(f, team); }); return; }
      const hd = e.target.closest('[data-ql-toggle]');
      if (hd && !e.target.closest('a,button,input,textarea')) toggle(hd.dataset.qlToggle);
    });
    root.addEventListener('keydown', (e) => { const hd = e.target.closest?.('[data-ql-toggle]'); if (hd && e.target === hd && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(hd.dataset.qlToggle); } });
    root.addEventListener('input', (e) => { if (e.target.matches('.ql-free')) e.target.nextElementSibling.disabled = !e.target.value.trim(); });
    root.addEventListener('submit', (e) => { const fm = e.target.closest('.ql-ans'); if (!fm) return; e.preventDefault(); const v = $('.ql-free', fm)?.value.trim(); if (v) answer(fm, { text: v }, f, team); });
    poll(typ, arg, f, team);
  }
  /* Dismiss: out of the list at once, with Undo. A request still open is also closed, so the confirm says so, and Undo reopens it. */
  function dismiss(b, f, team) {
    const id = b.dataset.qlDismiss, q = st.L.find((x) => x.id === id);
    if (q && q.state !== 'done' && !(ui.confirm || globalThis.confirm)('Dismiss this request? It is still open, so dismissing it also closes it.')) return;
    run(async () => {
      b.disabled = true;
      let r;
      try { r = (await post(`/asks/${encodeURIComponent(id)}/dismiss`, {})).request; } catch (x) { b.disabled = false; throw x; }
      st.L = st.L.filter((x) => x.id !== id); st.dn += 1; st.key = ''; redraw(f, team);
      toast(r.closed ? 'Request closed and dismissed' : 'Request dismissed', false, { label: 'Undo', fn: () => restore(null, id, !!r.closed, f, team) });
      await load(team); st.key = ''; redraw(f, team);
    });
  }
  /* Restore (from Show dismissed) brings it back as it is; Undo after a dismiss that closed it also reopens it. */
  function restore(b, id, reopen, f, team) {
    run(async () => {
      if (b) b.disabled = true;
      try { await post(`/asks/${encodeURIComponent(id)}/restore`, reopen ? { reopen: true } : {}); } catch (x) { if (b) b.disabled = false; throw x; }
      toast(reopen ? 'Request back and reopened' : 'Request back in the list');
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
      $$('button,input', fm).forEach((x) => { x.disabled = true; });
      try { await post(`/decisions/${encodeURIComponent(id)}/${what}`, body); }
      catch (x) { $$('button,input', fm).forEach((y) => { y.disabled = false; }); throw x; }
      toast({ answer: 'Answer sent', confirm: 'Answer confirmed', overturn: 'Answer overturned' }[what]);
      await load(team); st.key = ''; redraw(f, team);
    });
  }
  return { view, treqs: (arg) => view(arg, true), asks: (arg) => view(arg, false), state: st };
}
