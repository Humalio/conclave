/**
 * Operator console, Transfer members (docs/dashboard-ux.md "Transfer members", docs/checkout.md §2.1): the sheet's rows,
 * the coordinator rule and the line on what stays behind, the PC list, the Team popup entries, the old-agents line, the
 * Remove PC pointer and the Checkout screen's clean-up card and cancel text. The source and the pure helpers are checked
 * here; the screens are looked at on a dev hub at 1440 and 390 px.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const blk = js.slice(js.indexOf('// ==== Transfer members ===='), js.indexOf('/* The team page: a Checkout card while one is open'));
const pure = new Function('plural', `${blk.slice(blk.indexOf('const TF_APPS'), blk.indexOf('function tfFormHtml'))}; return { tfCheck, tfPcs, tfAppOf, tfSameDestination, tfSummary };`);
const { tfCheck, tfPcs, tfAppOf, tfSameDestination, tfSummary } = pure((n: number, w: string) => `${n} ${n === 1 ? w : w + 's'}`) as {
  tfCheck: (o: unknown, ticked: string[], modes?: Record<string, string>, repo?: boolean, app?: string | null) => { ok: boolean; coord: string[] | null; mixed: string | null; src: string | null; whole: boolean; stays: string; repo: string | null; codex: string | null };
  tfPcs: (o: unknown, srcId?: string | null) => [string, string][];
  tfAppOf: (o: unknown, ticked: string[]) => string | null;
  tfSameDestination: (members: unknown[], pc: string | undefined, app: string, profile: string) => unknown[];
  tfSummary: (o: unknown, ticked: string[], k: unknown, pc: unknown, app?: string | null, profile?: string) => (string | { b: string })[];
};
/** The summary as the dialog shows it, with the bold names marked **like this**. */
const said = (parts: (string | { b: string })[]) => parts.map((x) => (typeof x === 'string' ? x : `**${x.b}**`)).join('');
const A = { id: 'a', name: 'pc-a', online: true }, B = { id: 'b', name: 'pc-b', online: false };
const o = { only_coordinator: 'lead', source: A, members: [{ agent_id: 'lead', label: 'Lead', role: 'coordinator', provider: 'claude_code', blocked: null, pc: A }, { agent_id: 'd1', label: 'Dev 1', role: 'worker', provider: 'codex', blocked: null, pc: A },
  { agent_id: 'd2', label: 'Dev 2', role: 'worker', provider: 'claude_code', blocked: 'With Lena until taken back', pc: A }] };

describe('console: Transfer members sheet', () => {
  it('moves some members and keeps the team working; the only coordinator alone is refused until the whole team is ticked', () => {
    expect(tfCheck(o, ['d1'])).toMatchObject({ ok: true, coord: null, whole: false, src: 'a', stays: 'Work not yet merged on pc-a stays there.' });
    expect(tfCheck(o, ['lead', 'd1'])).toMatchObject({ ok: false, coord: ['lead'] });
    expect(tfCheck(o, []).ok).toBe(false);
    expect(tfCheck(o, ['d2']).ok).toBe(false); // a blocked member can't move
    const all = { only_coordinator: 'lead', members: o.members.slice(0, 2) };
    expect(tfCheck(all, ['lead', 'd1'])).toMatchObject({ ok: true, whole: true, stays: 'Work not yet merged on pc-a stays there. The team pauses until they resume.' });
  });
  it('says who brings their data and whose work stays, in the line the confirm stands by', () => {
    expect(tfCheck(o, ['d1'], { d1: 'soul_data' }).stays).toBe('Dev 1’s unmerged branches, work in progress and memory come along; nothing is pushed.');
    const all = { only_coordinator: 'lead', members: o.members.slice(0, 2) };
    expect(tfCheck(all, ['lead', 'd1'], { d1: 'soul_data' }).stays).toBe('Work not yet merged on pc-a stays there. Dev 1’s unmerged branches, work in progress and memory come along; nothing is pushed. The team pauses until they resume.');
    expect(tfCheck(all, ['lead', 'd1'], { lead: 'soul_data', d1: 'soul_data' }).stays).toBe('Lead and Dev 1 bring their unmerged branches, work in progress and memory; nothing is pushed. The team pauses until they resume.');
  });
  it('with Clone repo unticked, a Claude Code member moving Soul and data is held back; a Codex member and Soul only are not', () => {
    const all = { only_coordinator: 'lead', members: o.members.slice(0, 2) };
    expect(tfCheck(all, ['lead', 'd1'], { lead: 'soul_data', d1: 'soul_data' }, false)).toMatchObject({ ok: false,
      repo: 'Lead works in the team’s clone, so Soul and data needs Clone repo ticked. Tick it, or move it Soul only.' });
    expect(tfCheck(all, ['lead', 'd1'], { lead: 'soul_data', d1: 'soul_data' }, true)).toMatchObject({ ok: true, repo: null });
    expect(tfCheck(all, ['lead', 'd1'], { d1: 'soul_data' }, false)).toMatchObject({ ok: true, repo: null }); // Dev 1 is on Codex: its folder is its clone
    // A Claude Code member's Soul and data can't go to Codex (the hub refuses data_to_codex); Soul only, or Claude Code, can.
    expect(tfCheck(all, ['lead', 'd1'], { lead: 'soul_data' }, true, 'codex')).toMatchObject({ ok: false,
      codex: 'Lead works in the team’s clone in Claude Code, so Soul and data can’t move it to Codex. Pick Claude Code, or move it Soul only.' });
    expect(tfCheck(all, ['lead', 'd1'], { d1: 'soul_data' }, true, 'codex')).toMatchObject({ ok: true, codex: null });
    expect(tfCheck(all, ['lead', 'd1'], { lead: 'soul_data' }, true, 'claude_code')).toMatchObject({ ok: true, codex: null });
  });
  it('the Checkout screen shows each Soul and data member\'s pack, what stayed behind, and Go on as Soul only while it is not sent', () => {
    const line = new Function('plural', `${js.slice(js.indexOf('const CO_PACK_ERR'), js.indexOf('function coPackCard'))}; return coPackLine;`)((n: number, w: string, ws = w + 's') => `${n} ${n === 1 ? w : ws}`) as (p: unknown, pc: string) => string[];
    expect(line({ state: 'staged', size: 34 * 1048576, branches: 2, wip: true, memory_names: ['MEMORY.md', 'one.md'] }, 'pc-a')).toEqual(['Data sent (34 MB) · 2 unmerged branches · uncommitted work · memory: MEMORY.md, one.md', 'ok', 'Data sent']);
    expect(line({ state: 'failed', error: 'denied' }, 'pc-a')[0]).toBe('Not sent: pc-a’s user denied it');
    expect(line({ state: 'packing' }, 'pc-a')[0]).toBe('Packing on pc-a; it may wait for pc-a’s user to allow it');
    expect(js).toContain('Go on as Soul only</button>');
    expect(js).toContain('/members/${encodeURIComponent(a)}/soul-only');
    expect(js).toContain('(credential files and role-file edits never leave)');
  });
  it('two coordinators both ticked while others stay are refused; one of them alone moves', () => {
    const two = { only_coordinator: null, members: [...o.members.slice(0, 2).map((m) => ({ ...m, role: 'coordinator' })), { ...o.members[2], blocked: null }] };
    expect(tfCheck(two, ['lead', 'd1'])).toMatchObject({ ok: false, coord: ['lead', 'd1'] });
    expect(tfCheck(two, ['lead']).ok).toBe(true);
  });
  it('on a team spread over two PCs the only coordinator moves with everyone on its PC, and the team pauses', () => {
    const spread = { ...o, members: [o.members[0], { ...o.members[1], pc: B }, { ...o.members[2], blocked: null }] };
    expect(tfCheck(spread, ['lead'])).toMatchObject({ ok: false, coord: ['lead'] }); // Tomas (d2) is still on pc-a
    expect(tfCheck(spread, ['lead', 'd2'])).toMatchObject({ ok: true, coord: null, whole: false, stays: 'Work not yet merged on pc-a stays there. The team pauses until they resume.' });
    const moved = { ...o, members: [o.members[0], { ...o.members[1], pc: B }, { ...o.members[2], blocked: null, pc: B }] };
    expect(tfCheck(moved, ['lead'])).toMatchObject({ ok: true, coord: null, src: 'a' });
  });
  it('takes the PC the ticked members run on: it says where work stays, and members of two PCs are refused naming who runs where', () => {
    const split = { ...o, members: [o.members[0], { ...o.members[1], pc: B }, o.members[2]] };
    expect(tfCheck(split, ['d1'])).toMatchObject({ ok: true, src: 'b', stays: 'Work not yet merged on pc-b stays there.' });
    expect(tfCheck(split, ['lead', 'd1'])).toMatchObject({ ok: false, mixed: 'Transfer the members of one PC at a time: Lead on pc-a; Dev 1 on pc-b.' });
  });
  it('a member whose PC is unknown is never taken to run on the team\'s PC: alone it moves with no source, with others it is refused', () => {
    const lost = { ...o, members: [o.members[0], { ...o.members[1], pc: null }, o.members[2]] };
    expect(tfCheck(lost, ['d1'])).toMatchObject({ ok: true, src: null, stays: 'Work not yet merged stays on the PC it runs on now, which the hub doesn’t know.' });
    // No PC is its PC: the list marks none "this PC" and keeps the hub's order.
    expect(tfPcs({ pcs: [{ ...B, same_pc: false }, { ...A, same_pc: true }] }, null)).toEqual([['b', 'pc-b · offline'], ['a', 'pc-a']]);
    expect(blk).toContain("member ? current?.pc?.id || ''");
    expect(tfCheck(lost, ['lead', 'd1'])).toMatchObject({ ok: false, mixed: 'Transfer the members of one PC at a time: Lead on pc-a; Dev 1 on an unknown PC.' });
    expect(blk).toContain("m.pc?.name || 'Unknown PC'");
  });
  it('lists the members\' PC first and marked, and an offline one marked', () => {
    const pcs = { pcs: [{ ...B, same_pc: false }, { ...A, same_pc: true }] };
    expect(tfPcs(pcs)).toEqual([['a', 'pc-a · current connector'], ['b', 'pc-b · offline']]);
    expect(tfPcs(pcs, 'b')).toEqual([['b', 'pc-b · current connector · offline'], ['a', 'pc-a']]);
  });
  it('the App follows what the ticked members use now', () => {
    expect(tfAppOf(o, ['d1'])).toBe('codex');
    expect(tfAppOf(o, ['lead'])).toBe('claude_code');
    expect(tfAppOf(o, ['lead', 'd1'])).toBe(null);
  });
  it('treats a separately paired OS account as a different connector, even with the same app defaults', () => {
    const member = {...o.members[0], pc: {...A, name: 'same computer'}};
    expect(tfSameDestination([member], 'a', 'claude_code', '')).toEqual([member]);
    expect(tfSameDestination([member], 'a', 'claude_code', 'work')).toEqual([]);
    expect(tfSameDestination([member], 'b', 'claude_code', '')).toEqual([]);
    expect(tfSameDestination([{...member, pc: null}], undefined, 'claude_code', '')).toEqual([]);
  });
  it('sends the repo as the hub takes it back: url and branch only', () => {
    expect(blk).toContain('{ repo: { url: o.repo.url, branch: o.repo.branch } }');
  });
  it('shows what moves, destination, app and account before asking for confirmation', () => {
    expect(blk).toContain('Select all eligible');
    expect(blk).toContain('data-tf-local=');
    expect(blk).toContain('mode: modeOf(id)');
    expect(blk).toContain('Leave a coordinator here, or move every member on this connector together.');
    expect(blk).toContain('role="radiogroup" aria-label="Destination PC"');
    expect(blk).toContain('<input type="radio" name="tfPc"');
    expect(blk).toContain("selField('tfApp', 'App', TF_APPS");
    expect(blk).toContain("[['', 'Default app account']");
    expect(blk).toContain('into the new folder');
    expect(blk).toContain("one ? 'It gets a new session key there.' : 'Each gets a new session key there.'");
    // No separate review step: the summary says it all, and the button names the destination.
    expect(blk).not.toContain('Confirm move');
    expect(blk).toContain('button.textContent = destination ? `Move${picked.length > 1 ? ` ${picked.length}` : \'\'} to ${destination.name}` : \'Move\';');
    expect(blk).toContain('pair Conclave Connector as a new PC');
    expect(blk).toContain("openD('tco', t.id)");
    expect(blk).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
  it('uses the same transfer flow with just the selected member and offers a manual handoff there', () => {
    expect(blk).toContain('!memberId || m.agent_id === memberId');
    expect(blk).toContain("memberId ? ' checked hidden' : ''");
    expect(blk).toContain('Copy hand-off steps instead');
    expect(blk).toContain('+ Add team members</button>');
    expect(blk).toContain("if (group) group.onclick = () => tfSheet(t, null, null, from);");
    expect(js).toContain('tfSheet(t, null, member)');
  });
  it('says what the move does in one sentence: who goes where, what the team does meanwhile and where unmerged work ends up', () => {
    const one = tfCheck(o, ['d1']);
    expect(one).toMatchObject({ pauses: false, work: 'Work not yet merged on pc-a stays there.' });
    expect(said(tfSummary(o, ['d1'], one, B, 'codex', ''))).toBe('**Dev 1** moves to **pc-b**. It is away until pc-b starts it; the rest of the team keeps working. Work not yet merged on pc-a stays there. It gets a new session key there.');
    // Another app or account is said; the same one is not.
    expect(said(tfSummary(o, ['d1'], one, B, 'claude_code', 'work'))).toContain('**Dev 1** moves to **pc-b** and runs in Claude Code with the work account. ');
    // Every member moving pauses the team; it resumes when the new PC has started them (no promise of how long).
    const all = { only_coordinator: 'lead', members: o.members.slice(0, 2) };
    const whole = tfCheck(all, ['lead', 'd1'], { d1: 'soul_data' });
    expect(whole).toMatchObject({ pauses: true, work: 'Work not yet merged on pc-a stays there. Dev 1’s unmerged branches, work in progress and memory come along; nothing is pushed.' });
    expect(said(tfSummary(all, ['lead', 'd1'], whole, B, null, ''))).toBe('**2 members** move to **pc-b** and run in Claude Code with the default account. The team pauses, and resumes on its own once pc-b has started them. Work not yet merged on pc-a stays there. Dev 1’s unmerged branches, work in progress and memory come along; nothing is pushed. Each gets a new session key there.');
    expect(said(tfSummary(o, ['d1'], one, undefined))).toBe('Pick a PC to see what the move does.');
    expect(said(tfSummary(o, [], one, B))).toBe('Choose who moves.');
    expect(blk).not.toMatch(/about a minute/);
  });
  it('is one column: from → to, PC cards without the current PC, who moves, two radio cards for unmerged work, app and account folded', () => {
    expect(blk).toContain('Run this agent on another PC. Its tasks, messages and team history go with it; its conversation stays behind.');
    for (const k of ["overline('From → to')", "overline('Pick a PC')", "overline('Who moves')", "overline('Work not merged yet')"]) expect(blk).toContain(k);
    // The PC the members run on is never a card; PCs that need enrolling wait behind Show them, greyed and not pickable.
    expect(blk).toContain('const ready = o.pcs.filter(p => p.enrolled !== false && p.id !== from), off = o.pcs.filter(p => p.enrolled === false && p.id !== from);');
    expect(blk).toContain("not set up yet · <button type=\"button\" class=\"tf-link\" id=\"tfMoreB\"");
    expect(blk).toContain('<div class="tf-opt off" aria-disabled="true">');
    // Still possible: the same PC with another app or account, from the fold.
    expect(blk).toContain('and change only the app or account');
    expect(blk).toContain('<input type="radio" name="tfWork" value="leave" checked>');
    expect(blk).toContain('Safe default. It stays there as it is, and nothing is copied.');
    expect(blk).toContain('unmerged branches, work in progress and memory to ${destination?.name || \'the new PC\'}. Nothing is pushed.');
    expect(blk).toContain('<details class="tf-adv" id="tfAdv"><summary id="tfAdvS">Different app or account</summary>');
    expect(blk).toContain("`Different app or account (${tfAppLabel(appField.value)} · ${accountField.value || 'default account'})`");
    expect(blk).toContain('<p class="tf-sum" id="tfSum" aria-live="polite"></p>');
  });
  it('styles the dialog: three PC cards a row, one on a phone, the destination and the summary accented by their border', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.tf-pcs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--s2)}');
    expect(css).toContain('@media (max-width:767.98px){.tf-pcs{grid-template-columns:1fr}}');
    expect(css).toContain('.tf-to.on{border-style:solid;border-color:var(--accent);background:var(--accent-soft)}');
    // No left accent (docs/design-guidelines.md rule 8): the whole box takes the accent border.
    expect(css).toContain('.tf-sum{margin:0;padding:var(--s3) var(--s4);border:1px solid var(--line-2);');
    expect(css).toContain('.tf-sum.on{border-color:var(--accent)}');
    expect(blk).toContain("$('#tfSum', sh).classList.toggle('on', !!destination && picked.length > 0 && !k.mixed);");
    expect(css).not.toContain('.tf-layout');
  });
  it('Run members holds Transfer members and Open checkout when available', () => {
    expect(js).toContain("title: 'Transfer members'");
    expect(js).toContain("r.dataset.runCase === 'transfer') tfSheet(t, anchor)");
    expect(js).not.toContain("'Check out team'");
    expect(js).toContain("checkoutOpen ? row({ lead: ic('pc'), title: 'Open checkout'");
  });
  it('the team page shows old agents with no PC once, with Remove after a confirm that lists them', () => {
    expect(js).toContain('${coTeamSlot(id)}${tfStaleSlot(id)}');
    expect(blk).toContain("plural(L.length, 'old agent')} with no PC:");
    expect(blk).toContain('/stale-agents/remove');
  });
  it('Add PC warns when a new team is named like one that already runs', () => {
    expect(js).toContain('To move it to this PC, transfer its members instead.');
    expect(js).toContain("newTeam && tfNameClash(E.team.name)");
  });
  it('Remove PC points to the team\'s transfer sheet', () => {
    expect(js).toContain("run here. <button type=\"button\" class=\"btn sm\" data-tf-team=");
    expect(js).toContain('Transfer them first');
  });
  it('the Checkout screen shows the old PC\'s clean-up and the restore\'s notes, and cancel says how many already moved', () => {
    expect(js).toContain("main = waitCard + (open ? coPackCard(t, c) : '') + main + tfAfterCard(t, c);");
    expect(blk).toContain("queued: ['Waiting for the PC', 'idle']");
    expect(blk).toContain("overline('From the restore'");
    expect(js).toContain('already moved; cancel returns');
    expect(js).toContain('Nobody has moved yet; cancel keeps');
    expect(blk).toContain("unmerged_work: 'work not merged'");
    expect(blk).toContain('res.kept?.length ? tfKept(res.kept)');
  });
});
