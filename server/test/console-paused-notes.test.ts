/**
 * Writing to a paused team (docs/workflow-reference.md, "Writing to a paused team"): wherever the operator gives a paused team
 * work or writes to it, the console says what happens to the task or message, with Resume team beside it, and the toast and
 * the task say "Waiting: team paused" after sending. The helpers run here on stubs; the surfaces are static checks on the
 * console source, like console-tell.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const doc = readFileSync(join(process.cwd(), '..', 'docs', 'workflow-reference.md'), 'utf8').replace(/\r\n/g, '\n');
/** The source from `start` to the first `end` after it. */
const block = (start: string, end: string) => {
  const i = js.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = js.indexOf(end, i + start.length);
  expect(j, end).toBeGreaterThan(i);
  return js.slice(i, j);
};
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type Team = { id: string; name: string; status: string; agent_ids?: string[]; room_id?: string; paused_reason?: string | null };
/** The helpers from the console source, run on a team list and a role. */
const helpers = (teams: Team[], role = 'admin') => {
  const src = [block('const coHeld = ', '\n'), block('const PZ_SAYS = ', '\n/* The toast'), block('const pzToast = ', '\n'),
    block('const rmTeam = ', '\n'), block('const rmPostH = ', '\n')].join('\n');
  return new Function('S', 'esc', 'ic', `${src}\nreturn { PZ_SAYS, pzTeam, pzOfAgent, pzNoteH, pzToast, rmTeam, rmPostH };`)(
    { teams, me: { role } }, esc, (n: string) => `<i data-ic="${n}"></i>`) as {
    PZ_SAYS: Record<string, (who?: string) => string>;
    pzTeam: (t: Team | null) => Team | null;
    pzOfAgent: (id: string) => Team | null;
    pzNoteH: (t: Team | null, what: string, who?: string) => string;
    pzToast: (msg: string, t: Team | null) => string;
    rmTeam: (roomId: string) => Team | null;
    rmPostH: (t?: Team | null) => string;
  };
};
const paused: Team = { id: 'team_p', name: 'Lab Writers', status: 'paused', agent_ids: ['agent_a'], room_id: 'room_p' };
const running: Team = { id: 'team_r', name: 'Builders', status: 'running', agent_ids: ['agent_b'], room_id: 'room_r' };

describe('the paused note', () => {
  it('says what happens on each surface, and has Resume team for an administrator', () => {
    const h = helpers([paused, running]);
    for (const what of ['task', 'assign', 'room', 'question', 'update', 'tell', 'item']) {
      const n = h.pzNoteH(paused, what, 'Ada');
      expect(n, what).toContain('class="vnote pz-note" role="note" data-pz="team_p"');
      expect(n, what).toContain('<b>');
      expect(n, what).toContain('Lab Writers is paused</b>: ');
      expect(n, what).toContain('until you resume the team.');
      expect(n, what).toContain('data-pz-resume="team_p"');
      expect(n, what).toContain('Resume team</button>');
    }
    expect(h.pzNoteH(paused, 'assign', 'The assignee')).toContain('The assignee is told the task is held, and is not woken to start it');
    expect(h.pzNoteH(paused, 'task')).toContain('its coordinator is not woken for this, and no agent can assign or start this task');
    expect(h.pzNoteH(paused, 'room')).toContain('nobody is woken for this, and no agent can reply');
    expect(h.pzNoteH(paused, 'question', 'Ada')).toContain('Ada is not woken for this, and can’t work on the task');
    expect(h.pzNoteH(paused, 'update')).toContain('its coordinator is not woken for this, and can’t send the report');
    expect(h.pzNoteH(paused, 'tell', 'Ada')).toContain('Ada reads this with its next hub call, but can’t act on team work');
    expect(h.pzNoteH(paused, 'item')).toContain('<b>Waiting: team paused. Lab Writers is paused</b>');
  });
  it('is empty for a running team, and for a paused one the console has since resumed', () => {
    const h = helpers([{ ...paused, status: 'running' }, running]);
    expect(h.pzNoteH(running, 'task')).toBe('');
    expect(h.pzNoteH(null, 'task')).toBe('');
    // A team object read before Resume still says paused; the console's team list decides.
    expect(h.pzNoteH(paused, 'assign', 'Ada')).toBe('');
    expect(h.pzToast('Assigned', paused)).toBe('Assigned');
  });
  it('has no Resume team for a member, nor for a team paused for a move', () => {
    expect(helpers([paused], 'member').pzNoteH(paused, 'room')).not.toContain('data-pz-resume');
    const moving = { ...paused, paused_reason: 'checkout:co_1' };
    const n = helpers([moving]).pzNoteH(moving, 'room');
    expect(n).toContain('Lab Writers is paused for a move</b>');
    expect(n).not.toContain('data-pz-resume');
  });
  it('escapes the team name', () => {
    const odd = { ...paused, name: '<b>x</b>' };
    expect(helpers([odd]).pzNoteH(odd, 'task')).toContain('&lt;b&gt;x&lt;/b&gt; is paused');
  });
});

describe('the toast and the item', () => {
  it('the toast ends with "Waiting: team paused" only while the team is paused', () => {
    const h = helpers([paused, running]);
    expect(h.pzToast('Task created', paused)).toBe('Task created. Waiting: team paused');
    expect(h.pzToast('Task created', running)).toBe('Task created');
    expect(h.pzToast('Message sent', null)).toBe('Message sent');
  });
  it('finds the paused team of an agent and of a room', () => {
    const h = helpers([paused, running]);
    expect(h.pzOfAgent('agent_a')?.id).toBe('team_p');
    expect(h.pzOfAgent('agent_b')).toBeNull();
    expect(h.rmTeam('room_p')?.id).toBe('team_p');
    expect(h.rmTeam('room_x')).toBeNull();
  });
  it('a task row of a paused team says "Waiting: team paused" while it is open or under way', () => {
    const fn = block('function tkText(k, t) {', '\n}\n');
    expect(fn).toContain("if (pzTeam(t) && ['open', 'assigned', 'in_progress'].includes(k.status)) return { text: 'Waiting: team paused', cls: 'warn-t' };");
  });
  it('the task page shows the note while the task is not closed', () => {
    const v = block('VIEWS.task = async', '\nVIEWS.tstatus');
    expect(v).toContain("${['done', 'cancelled', 'discarded'].includes(k.status) ? '' : pzNoteH(t, 'item')}");
  });
});

describe('each surface', () => {
  it('the assign step', () => {
    const s = block('async function reassignSheet', '\n}\n');
    expect(s).toContain("${pzNoteH(t, 'assign', assigning ? 'The assignee' : 'The new assignee')}");
    expect(s).toContain('toast(pzToast(');
  });
  it('the New task form, which redraws the note when the team changes', () => {
    const s = block('function newTaskSheet', '\n}\n');
    expect(s).toContain("<div id=\"ntPz\">${pzNoteH(one || L[0], 'task')}</div>");
    expect(s).toContain("box.innerHTML = pzNoteH(byId(pick.value), 'task')");
    expect(s).toContain("toast(pzToast('Task created', byId(team)))");
    expect(s).toContain("(t.status === 'paused' ? ' (paused)' : '')");
  });
  it('the room composer, which says a post wakes nobody and is waiting after it is sent', () => {
    const h = helpers([paused, running]);
    expect(h.rmPostH(paused)).toContain('data-pz="team_p"');
    expect(h.rmPostH(running)).not.toContain('pz-note');
    expect(h.rmPostH()).not.toContain('pz-note');
    expect(js).toContain("S.me?.role === 'admin' ? rmPostH(rmTeam(id))");
    expect(js).toContain("if (pz) { w.textContent = 'Wakes nobody while the team is paused'; w.dataset.pzLine = pz.id; return; }");
    expect(js).toContain("w.textContent = pz ? 'Sent. Waiting: team paused' : ''; if (pz) w.dataset.pzLine = pz.id;");
  });
  it('the question box on a task', () => {
    const v = block('VIEWS.task = async', '\nVIEWS.tstatus');
    expect(v).toContain('<div id="tkQPz"></div>');
    expect(v).toContain("$('#tkQPz').innerHTML = pzNoteH(t, 'question', nm(b.dataset.tq));");
    expect(v).toContain("toast(pzToast('Question sent', t))");
  });
  it('Ask for an update, on Coordinator reports and in the team page sheet', () => {
    const v = block('VIEWS.tstatus = async', '\n};\n');
    expect(v).toContain("pzNoteH(t, 'update') +\n      `<div class=\"actionbar tsask\">");
    expect(v).toContain("toast(pzToast('Update requested', t))");
    expect(v).toContain("toast(pzToast('Asked again', t))");
    const s = block('function teamAskSheet(', '\n}\n');
    expect(s).toContain("${pzNoteH(t, 'update')}");
    expect(s).toContain("toast(pzToast('Update requested', t))");
  });
  it('an agent’s message box, in the sheet and on the agent page', () => {
    const f = block('const tellFormH = ', '\n};\n');
    expect(f).toContain("${agent?.id ? pzNoteH(pzOfAgent(agent.id), 'tell', name) : ''}");
    const b = block('function bindTell(', '\n}\n');
    expect(b).toContain("toast(pzToast('Directive kept; the agent is told', pzOfAgent(agentId)))");
    expect(b).toContain("toast(pzToast(nk === 'directive' ? 'Directive sent' : 'Message sent', pzOfAgent(agentId)))");
  });
});

describe('Resume team', () => {
  const h = block("document.addEventListener('click', (e) => {\n  const b = e.target.closest?.('[data-pz-resume]')", '\n});\n');
  it('clears the room composer’s paused line too', () => {
    expect(h).toContain("$$('[data-pz-line]').forEach((n) => { if (n.dataset.pzLine === id) { n.textContent = ''; delete n.dataset.pzLine; } });");
  });
  it('resumes through the hub, then drops the notes of that team and refreshes', () => {
    expect(h).toContain('await post(`/teams/${encodeURIComponent(id)}/resume`)');
    expect(h).toContain('b.disabled = false; throw x;'); // a refusal leaves the button usable
    expect(h).toContain("if (t) t.status = 'running';");
    expect(h).toContain("$$('[data-pz]').forEach((n) => { if (n.dataset.pz === id) n.remove(); });");
    expect(h).toContain('toast(`${t?.name || \'The team\'} resumed`); await refresh();');
  });
  it('runs the handler: posts once, marks the team running and removes only its notes', async () => {
    const posts: string[] = [], toasts: string[] = [];
    const teams = [{ ...paused }, { ...running }];
    const notes = [{ dataset: { pz: 'team_p' }, removed: false, remove() { this.removed = true; } },
      { dataset: { pz: 'team_r' }, removed: false, remove() { this.removed = true; } }];
    const lines = [{ dataset: { pzLine: 'team_p' } as Record<string, string>, textContent: 'Wakes nobody while the team is paused' },
      { dataset: { pzLine: 'team_r' } as Record<string, string>, textContent: 'Sent. Waiting: team paused' }];
    let handler: ((e: unknown) => void) | null = null;
    const document = { addEventListener: (_: string, fn: (e: unknown) => void) => { handler = fn; } };
    let done: Promise<void> = Promise.resolve();
    new Function('document', 'run', 'post', 'S', '$$', 'toast', 'refresh', h + '\n});')(document, (fn: () => Promise<void>) => { done = fn(); },
      async (url: string) => { posts.push(url); }, { teams }, (sel: string) => (sel === '[data-pz]' ? notes : lines), (m: string) => toasts.push(m), async () => {});
    const btn = { dataset: { pzResume: 'team_p' }, disabled: false };
    handler!({ target: { closest: () => btn }, preventDefault() {} });
    await done;
    expect(posts).toEqual(['/teams/team_p/resume']);
    expect(teams[0].status).toBe('running');
    expect(notes.map((n) => n.removed)).toEqual([true, false]);
    expect(lines.map((n) => n.textContent)).toEqual(['', 'Sent. Waiting: team paused']);
    expect(lines[0].dataset.pzLine).toBeUndefined();
    expect(toasts).toEqual(['Lab Writers resumed']);
  });
});

describe('Paused, said plainly', () => {
  it('the pinned team chip says Paused in words, not only a dot', () => {
    const b = block('function renderPinBar()', '\n}\n');
    expect(b).toContain("${t.status === 'paused' ? `<i class=\"pinb-st\">${ic('pause')}Paused</i>` : ''}");
    expect(b).not.toContain('<i class="dot warn" aria-hidden="true"></i>');
    expect(block('function pinProjectMenu(', '\n}\n')).toContain("label: t.name + (t.status === 'paused' ? ' (paused)' : '')");
    expect(css).toMatch(/\.pinbar \.pinb-st\{[^}]*background:var\(--warn-soft\)/);
  });
  it('the team header keeps its Paused pill', () => {
    expect(js).toContain("pill(teamStatusText(t), TEAM_TONE[t.status] || 'idle')");
    expect(js).toContain("const TEAM_TONE = { running: 'ok', paused: 'warn'");
  });
  it('the note keeps its warning tone where notes are flattened, and wraps its button on a phone', () => {
    expect(css).toMatch(/\.vnote\.pz-note,#workspaceView \.vnote\.pz-note\.pz-note\{[^}]*background:var\(--warn-soft\)/);
    expect(css).toMatch(/\.pz-note>p\{[^}]*flex:1 1 220px/);
  });
  it('the reference says what a pause does to each', () => {
    expect(doc).toContain('## Writing to a paused team');
    for (const s of ['**A new task**', '**Assigning a task**', '**A room message**', '**A question on a task**', '**Ask for an update**', '**A message or directive to one agent**'])
      expect(doc).toContain(s);
  });
});
