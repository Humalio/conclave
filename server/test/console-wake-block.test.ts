/* "Logged in" never stands alone while wakes fail (docs/connector.md): an agent whose last woken run ended at once because the Claude
   Code the connector starts on its PC is signed out (often while its Claude Desktop session runs fine) shows Last wake failed, with
   when, where and the sign-in command, on its page, in the member rows, on the task's delivery line and in the assign sheet, with
   Wake again for the operator; after the fix, none of it. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (a: string, b: string) => { const i = js.indexOf(a), j = js.indexOf(b, i); expect(i, a).toBeGreaterThan(-1); expect(j, b).toBeGreaterThan(i); return js.slice(i, j); };

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pill = (l: string, tone: string) => `<span class="pill ${tone}">${esc(l)}</span>`;
const at905 = new Date(); at905.setHours(9, 5, 0, 0);
const block = { problem: 'claude_signed_out', pc: 'pc-1', pc_name: 'pc-desk-07', since: at905.getTime() };
const S = { me: { role: 'admin' } as { role: string } | null, agents: [{ id: 'ag_w', label: 'Atlas coordinator', wake_block: null as typeof block | null }, { id: 'ag_ok', label: 'Developer 2', wake_block: null }] };
const make = () => new Function('esc', 'S', 'AG', 'ic', 'dt', 'pill',
  `const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const refresh = async () => {}, DR = {}, post = async () => ({}), toast = () => {}, openD = () => {};
${between('const wakeBlockOf = ', 'function wakeRow(w) {')}
${between('const DELIV = ', 'async function reassignSheet')}
return { wakeBlockOf, wbText, wbStep, wbPill, wbNote, loginTip, delivLine };`)(
  esc, S, (id: string) => ({ ag_w: 'Atlas coordinator' } as Record<string, string>)[id] ?? '', () => '', (t: number) => String(t), pill) as {
  wakeBlockOf: (id: string) => unknown; wbText: (b: unknown) => string; wbStep: (b: unknown) => string; wbPill: (b: unknown) => string;
  wbNote: (b: unknown, who?: string, act?: string) => string; loginTip: (live: boolean, b: unknown) => string; delivLine: (k: unknown, teamId: string) => string };
const h = make();
const turn = (over: Record<string, unknown> = {}) => ({ phase: 'queued', holder: 'ag_w', holder_label: 'Atlas coordinator', since: Date.now(), seen_at: null, due_at: null, delivered_at: null, delivery_reason: null, wake_block: null, ...over });

describe('an agent whose last wake failed', () => {
  it('says it is the last wake, when and where, that Claude Desktop being signed in does not help, and the sign-in command', () => {
    expect(h.wbText(block)).toBe('The last wake of this agent, at 09:05, failed on pc-desk-07: the Claude Code the connector starts there is signed out, even while Claude Desktop is signed in.');
    expect(h.wbStep(block)).toBe("On pc-desk-07, as the user the connector runs as, run claude auth login. If the connector's log line \"Claude Code is not signed in on this PC\" gives a longer command, run that one: it signs in the copy the connector starts. Then use Wake again.");
    expect(h.wbNote(block)).toContain('<code>claude auth login</code>');
    expect(h.wbNote(block, '', '<i>act</i>')).toContain('<i>act</i></span></p>');
    expect(h.wbPill(block)).toContain('Last wake failed');
    expect(h.wbPill(null)).toBe('');
  });
  it('gives the day too when the failed wake was not today', () => {
    const y = new Date(at905.getTime() - 86_400_000), day = `${y.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][y.getMonth()]}`;
    expect(h.wbText({ ...block, since: y.getTime() })).toContain(`, at ${day} 09:05, failed on pc-desk-07`);
  });
  it('is never shown as only "Logged in"', () => {
    expect(h.loginTip(true, block)).toBe('Logged in · last wake failed: Claude Code signed out on pc-desk-07');
    expect(h.loginTip(true, null)).toBe('Logged in');
    expect(h.loginTip(false, block)).toBe('Not logged in');
    // Every "Logged in" dot of a member row goes through it, and the rows and the agent page carry the pill.
    expect(js).not.toContain("title=\"${s.live ? 'Logged in' : 'Not logged in'}\"");
    expect(js.split('loginTip(s.live, wakeBlockOf(a.id))').length - 1).toBe(2);
    expect(js.split('${wbPill(wakeBlockOf(a.id))}').length - 1).toBe(2);
    const page = between('VIEWS.ses = async', 'const tkRow = ');
    expect(page).toContain('const wb = wakeBlockOf(id);');
    expect(page).toContain('${wbPill(wb)}');
    expect(js).toContain("kv('Wakes', `<span class=\"kv-wake\">${pill('Last wake failed', 'bad')} <span class=\"kv-sub\">${wbAt(wb) ? esc(wbAt(wb)) + ' · ' : ''}Claude Code signed out on ${esc(wbPc(wb))}</span></span>`)");
    expect(js).toContain("+ wbNote(wb, '', S.me?.role === 'admin' ? ` <span class=\"wb-act\">${wakeBtn(id)}</span>` : '')");
    // Wake again is in the agent page's ⋯ while no woken run lives.
    expect(js).toMatch(/\.\.\.\(liveWakeRuns\.length \? liveWakeRuns\.map\(wake =>[^\n]+wakeStopSheet\(id, null, wake\)[^\n]*\n\s+: \[\{ label: 'Wake again'/);
  });
  it('reads from the hub\'s agent list, and nothing shows once the next run worked', () => {
    S.agents[0]!.wake_block = block;
    expect(h.wakeBlockOf('ag_w')).toEqual(block);
    expect(h.wakeBlockOf('ag_ok')).toBeNull();
    S.agents[0]!.wake_block = null;
    expect(h.wakeBlockOf('ag_w')).toBeNull();
  });
});

describe('the task screen', () => {
  it('says the last wake failed in place of "Delivered", with when, the command and Wake again', () => {
    S.me = { role: 'admin' };
    const out = h.delivLine({ id: 'task_1', status: 'assigned', turn: turn({ delivered_at: Date.now(), wake_block: block }) }, 'team_1');
    expect(out).toContain('<span class="bad-t">Last wake 09:05 failed: Claude Code signed out on pc-desk-07</span>');
    expect(out).not.toContain('Delivered');
    expect(out).toContain('The last wake of Atlas coordinator, at 09:05, failed on pc-desk-07');
    expect(out).toContain('run <code>claude auth login</code>');
    expect(out).toContain('<p class="vnote bad wb-note" role="note">');
    expect(out).toContain('data-wakeagain="ag_w|task_1"');
    expect(out).toContain('data-reassign="team_1|task_1"');
  });
  it('after the fix it reads as before: Delivered, and no step', () => {
    const out = h.delivLine({ id: 'task_1', status: 'assigned', turn: turn({ delivered_at: at905.getTime() }) }, 'team_1');
    expect(out).toContain('Delivered 09:05');
    expect(out).not.toContain('failed');
    expect(out).not.toContain('wb-note');
    // Wake again stays on the line for the operator while the holder holds it; not for a member, nor on a done task.
    expect(out).toContain('data-wakeagain="ag_w|task_1"');
    S.me = { role: 'member' };
    expect(h.delivLine({ id: 'task_1', status: 'assigned', turn: turn() }, 'team_1')).not.toContain('data-wakeagain');
    S.me = { role: 'admin' };
    expect(h.delivLine({ id: 'task_1', status: 'done', turn: turn() }, 'team_1')).not.toContain('data-wakeagain');
    // Once the holder read the task its own session may be on it: no Wake again on the line (the agent page's ⋯ keeps it).
    expect(h.delivLine({ id: 'task_1', status: 'in_progress', turn: turn({ seen_at: 1 }) }, 'team_1')).not.toContain('data-wakeagain');
  });
  it('a holder who read the task is not marked', () => {
    expect(h.delivLine({ id: 'task_1', status: 'in_progress', turn: turn({ seen_at: 1, wake_block: block }) }, 'team_1')).not.toContain('failed');
  });
});

describe('the assign step', () => {
  it('marks an agent whose last wake failed and shows the note when it is chosen', () => {
    const sheet = between('async function reassignSheet', "document.addEventListener('click', (e) => { const b = e.target.closest?.('[data-reassign]')");
    expect(sheet).toContain("${wakeBlockOf(m.agent_id) ? ' · last wake failed' : ''}");
    expect(sheet).toContain('<div id="raWb" role="status"></div>');
    expect(sheet).toContain("el.innerHTML = wbNote(wakeBlockOf($('#raTo', ra)?.value));");
    expect(sheet).toContain("ra.addEventListener('change', raWb); raWb();");
  });
});

describe('Wake again', () => {
  it('posts to the hub for the agent, with the task when it comes from a task, and the click finds it', () => {
    expect(js).toContain('await post(`/agents/${encodeURIComponent(agentId)}/wake/again`, taskId ? { task_id: taskId } : teamId ? { team_id: teamId } : {});');
    expect(js).toContain("const wka = t.closest('[data-wakeagain]'); if (wka) { const [ag, tk, tm] = wka.dataset.wakeagain.split('|'); run(() => wakeAgain(ag, tk, tm)); return; }");
  });
});
