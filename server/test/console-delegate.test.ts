/**
 * A delegated agent in core's console (docs/dashboard-ux.md "Delegate an agent"). The agent page draws the Delegation row,
 * its Contributor tag and its actions only from the agent.delegate slot (the Users module's sheet is tested there, in
 * users/test/console-delegate.test.ts). What waits on a member's Home comes from the member.home slot (its cards are tested
 * in users/test/console-member-home.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

describe('console: a delegated agent on the agent page', () => {
  it('reads, draws and acts only through the agent.delegate slot', () => {
    expect(js).toContain("slot('agent.delegate') ? Promise.resolve().then(() => slot('agent.delegate').load(u)).catch(() => null) : null,");
    // The delegation row closes the Access and ownership list, after Owner, Team and Project.
    expect(js).toContain("${a.project ? kv('Project', esc(a.project)) : ''}\n        ${dl ? slot('agent.delegate')?.row(dl, dlgUi()) || '' : ''}</div>");
    expect(js).toContain("...(dl ? slot('agent.delegate')?.actions(a, dl, reopen, dlgUi()) || [] : []),");
    expect(js).toContain("${dl ? slot('agent.delegate')?.badge(dl) || '' : ''}</h2>");
    expect(js).toContain("const dlgUi = () => ({ kv, clients: clientLabels, permNames: CO_PERM, pcs: () => S.pcs || [], meId: S.me?.id });");
  });
  it('core alone has no Delegate sheet, no delegation routes for the operator and no Contributor tag', () => {
    for (const gone of ['function dlgSheet', 'dlgActions', 'dlgRow', '/delegations?agent_id=', '/delegate/preview', '/take-back', '>Contributor</span>', 'Keep delegated']) expect(js).not.toContain(gone);
  });
});

describe('console: what waits on a member\'s Home', () => {
  it('draws the cards and acts only through the member.home slot (the Users module draws a delegated agent there)', () => {
    expect(js).toContain("const muHomeWaiting = async () => (await slot('member.home')?.load().catch(() => null)) || [];");
    expect(js).toContain("const muHomeCards = async () => { const home = slot('member.home'); return home ? home.html(await muHomeWaiting()) : ''; };");
    expect(js).toContain('const dm = await muHomeCards();');
    expect(js).toContain('waiting = await muHomeCards();');
    expect(js).toContain("const mh = t.closest('[data-mu-home]'), home = slot('member.home'); if (mh && home) { run(() => home.act(mh.dataset.muHome, mh.dataset.id)); return; }");
  });
  it('core alone has no delegation card, prompt or routes on the member\'s Home', () => {
    for (const gone of ['dlgMine', 'dlgMemberHtml', 'dlgMemberAct', 'data-dlg-mu', '/me/delegations', "'dlgSeen'", "A delegated agent, on the member's Home"]) expect(js).not.toContain(gone);
  });
  it('a member with something waiting on Home lands there, not on Vault', () => {
    expect(js).toContain("if ((await muHomeWaiting()).length) return '';");
  });
  it('the member shell loads every module console the hub lists for the account, as the operator\'s does', () => {
    expect(js).toContain('async function loadModuleConsole(me) {');
    expect(js).toContain('  await loadModuleConsole(me);\n  MU.projects = ');
    expect(js).not.toContain('projectOnly');
  });
});

describe('console: "via <member>" where an item names who wrote it', () => {
  it('labels the agent "via" the member it works for', () => {
    expect(js).toContain('esc(e.actor.label + viaTxt(e.actor))');
    // A proposal's meta line escapes each part, the author "via" their member first.
    expect(js).toContain('const meta = [who + viaTxt(pr), bpPropTeam(pr),');
    expect(js).toContain('const viaTxt = (o) => { const n = typeof o?.via === \'string\'');
  });
  it('one helper adds "via <member>" to every place that names who wrote', () => {
    expect(js).toContain('const bpWho = (s, o) => bpWho0(s) + viaTxt(o);');
    expect(js).toContain('const by = e.actor.label + viaTxt(e.actor);');
    expect(js).toContain("e.actor?.label ? e.actor.label + viaTxt(e.actor) : ''");
    expect(js).toContain('bpWho0(r.actor)) + viaTxt(r);');
  });
});
