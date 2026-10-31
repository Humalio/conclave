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
const pure = new Function('plural', `${blk.slice(blk.indexOf('const TF_APPS'), blk.indexOf('const tfAccounts'))}; return { tfCheck, tfPcs, tfAppOf };`);
const { tfCheck, tfPcs, tfAppOf } = pure((n: number, w: string) => `${n} ${n === 1 ? w : w + 's'}`) as {
  tfCheck: (o: unknown, ticked: string[], modes?: Record<string, string>, repo?: boolean, app?: string | null) => { ok: boolean; coord: string[] | null; mixed: string | null; src: string | null; whole: boolean; stays: string; repo: string | null; codex: string | null };
  tfPcs: (o: unknown, srcId?: string | null) => [string, string][];
  tfAppOf: (o: unknown, ticked: string[]) => string | null;
};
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
    expect(blk).toContain('if (k.src) fillPcs(k.src); else if (ticked().length && !k.mixed) fillPcs(null);');
    expect(tfCheck(lost, ['lead', 'd1'])).toMatchObject({ ok: false, mixed: 'Transfer the members of one PC at a time: Lead on pc-a; Dev 1 on an unknown PC.' });
    expect(blk).toContain("${m.pc ? (m.pc.name ? ` · on ${esc(m.pc.name)}` : '') : ' · PC unknown'}");
  });
  it('lists the members\' PC first and marked, and an offline one marked', () => {
    const pcs = { pcs: [{ ...B, same_pc: false }, { ...A, same_pc: true }] };
    expect(tfPcs(pcs)).toEqual([['a', 'pc-a · this PC'], ['b', 'pc-b · offline']]);
    expect(tfPcs(pcs, 'b')).toEqual([['b', 'pc-b · this PC · offline'], ['a', 'pc-a']]);
  });
  it('the App follows what the ticked members use now', () => {
    expect(tfAppOf(o, ['d1'])).toBe('codex');
    expect(tfAppOf(o, ['lead'])).toBe('claude_code');
    expect(tfAppOf(o, ['lead', 'd1'])).toBe(null);
  });
  it('sends the repo as the hub takes it back: url and branch only', () => {
    expect(blk).toContain('{ repo: { url: o.repo.url, branch: o.repo.branch } }');
  });
  it('has the rows: Soul only or Soul and data (greyed with the hub reason), To PC, App, the account, the repo, and one confirm naming who, where and with what', () => {
    expect(blk).toContain('>Soul only</button>');
    expect(blk).toContain('data-mode="soul_data"${m.data ? ` disabled title="${esc(m.data)}"` : \'\'}>Soul and data</button>');
    expect(blk).toContain('mode: modeOf(id)');
    expect(blk).toContain("${withData ? ', data too' : ''}");
    expect(blk).toContain('Pick another coordinator first, or tick every member on its PC too.');
    expect(blk).toContain("selField('tfPc', 'To PC'");
    expect(blk).toContain("selField('tfApp', 'App', TF_APPS");
    expect(blk).toContain("[['', 'Default account']");
    expect(blk).toContain('into the new folder');
    expect(blk).toContain("modes[id] || 'soul'");
    expect(blk).toContain('arm($(\'#tfGo\', sh), go, `Transfer ${names} to ${pc()?.name} with');
    expect(blk).toContain("openD('tco', t.id)");
    expect(blk).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
  it('the Team popup holds Transfer members…, and Open checkout only while one is open: Check out team is gone', () => {
    expect(js).toContain("{ label: 'Transfer members…', icon: 'pc', fn: (a) => tfSheet(t, a) }");
    expect(js).not.toContain("'Check out team'");
    expect(js).toContain("const coMenuItem = (t) => (CO.team[t.id] || coHeld(t) ? { label: 'Open checkout'");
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
