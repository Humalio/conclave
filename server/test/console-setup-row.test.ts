/**
 * The team page's Setup (docs/onboarding.md#setup-progress): for an admin the setup is a section of Project settings in every
 * state, opened from the Project popup's last row (the state as a pill, the source in full, Set the source); a team with no
 * Blueprint to show, a setup with no request id, or a viewer without Project settings keeps the card. Static, like console-nav.test.ts: the functions from public/app.js run in vm.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const at = (s: string) => { const i = js.indexOf(`\n${s}`); if (i < 0) throw new Error(`app.js has no ${s}`); return i + 1; };
const part = (s: string, end: string) => { const i = at(s); return js.slice(i, js.indexOf(end, i) + end.length); };
const line = (name: string) => part(`const ${name} = `, '\n');

const SRC = [...['esc', 'cap', 'pill', 'OB_SRC', 'OB_SETUP', 'obSrcText', 'OB_NOACCESS', 'obSetBtn', 'obSetupFolds', 'obSetupControls'].map(line),
  part('const obSetupRows = ', '\n};\n'), part('function obSetupActions(', '\n}\n'), part('const obSetupCard = ', '\n};\n'), part('const obSetupSection = ', '\n};\n'), part('async function obSetupSheet(', '\n}\n'),
  part('const bpLine = ', '</button>`;\n'), part('function nyOpenAttr(', '\n}\n')].join('');
const sheets: { html: string }[] = [];
const teams: Record<string, unknown> = {};
const viewer = { me: { role: 'admin' } };
const messages: string[] = [];
const ctx = vm.createContext({
  ic: (n: string) => `<i data-ic="${n}"></i>`, kd: (t: string, r = '') => `<h3>${t}</h3>${r}`, kv: (k: string, v: string) => `<div class="kv"><span>${k}</span><b>${v}</b></div>`,
  bpArg: () => 'arg', bpItemArg: () => 'item', bpTrack: () => '', openSheet: (o: { html: string }) => sheets.push(o), toast: (m: string) => messages.push(m),
  S: viewer, DR: {}, refresh: async () => {},
  api: async (p: string) => teams[decodeURIComponent(p.split('/')[2]!)],
});
vm.runInContext(SRC + '\nthis.F = { obSetupFolds, obSetupSection, obSetupCard, obSetupSheet, nyOpenAttr };', ctx);
const F = (ctx as unknown as { F: Record<string, any> }).F;
const STATES = ['not_asked', 'from_source', 'coordinator_derives', 'operator_supplies', 'in_review', 'done', 'returned'] as const;
const LONG = 'C:/Users/someone/Vault/Projects/Project Tracking.md';
const setup = (state: string, source: unknown = { from: 'existing', ref: LONG }, id = 'obr_1') => ({ state, responsible: null, next: 'Next step.', source, request_id: id, proposal: null, filed: [] });
const team = { id: 'tm_1', status: 'running', lead_id: 'lead' };
const sheet = async (s: ReturnType<typeof setup>, project: string | null) => {
  teams[team.id] = { team: { ...team, project_id: project }, setup: s };
  sheets.length = 0;
  await F.obSetupSheet({ dataset: { obSetup: s.request_id, obTeam: team.id } });
  return sheets[0]!.html;
};

describe('the setup is a section of Project settings in every state', () => {
  it('folds every state when the team has a Blueprint and the setup a request id; otherwise the card stays', () => {
    for (const st of STATES) expect(F.obSetupFolds(setup(st), { project: {} })).toBe(true);
    expect(F.obSetupFolds(setup('done'), null)).toBe(false); // no Blueprint to show
    expect(F.obSetupFolds({ ...setup('not_asked'), request_id: undefined }, { project: {} })).toBe(false); // no request id: no row, so the card
    expect(F.obSetupFolds(null, { project: {} })).toBe(false);
  });

  it('shows the state as a pill in the state\'s tone, the source in full and the access note', () => {
    const want: Record<string, [string, string]> = {
      not_asked: ['Source not asked', 'warn'], from_source: ['From a source', 'info'], coordinator_derives: ['Coordinator derives', 'info'],
      operator_supplies: ['Waiting for you', 'warn'], in_review: ['Proposal to review', 'warn'], done: ['Done', 'ok'], returned: ['Returned', 'bad'],
    };
    for (const st of STATES) {
      const h = F.obSetupSection(setup(st), 'prj_1');
      expect(h, st).toContain('<section class="kvc prj-setup" aria-label="Setup"><h3>Setup</h3>');
      expect(h, st).toContain('>' + want[st]![0] + '<');
      expect(h, st).toContain('grants no access to read it');
      expect(h, st).toContain(LONG);
    }
    expect(F.obSetupSection(setup('operator_supplies', { from: 'operator' }), 'prj_1')).toContain('Waiting for you');
    expect(F.obSetupSection(setup('done', null), 'prj_1')).toContain('Done');
  });

  it('offers Set the source in every state but a proposal in review, and only with a project', () => {
    for (const st of STATES) expect(F.obSetupSection(setup(st), 'prj_1').includes('data-ob-src="obr_1"'), st).toBe(st !== 'in_review');
    expect(F.obSetupSection(setup('not_asked'), null)).not.toContain('data-ob-src');
  });

  it('keeps every popup row\'s title whole: the value gives way with an ellipsis, at most 45% of the row', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.lrow.bp-li .lrow-main{flex:1 0 auto}');
    expect(css).toContain('.lrow.bp-li .lrow-trail{flex:0 1 auto;min-width:0;max-width:45%}');
    expect(css).toContain('.bp-li-v{min-width:80px;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
    expect(css).toContain('.lrow.bp-li .lrow-trail .chev{flex:none}');
  });

  it('the sheet shows the state\'s pill and the rows; Set the source in every state but a proposal in review, and only with a project', async () => {
    for (const st of STATES) {
      const h = await sheet(setup(st), 'prj_1');
      expect(h, st).toContain('grants no access to read it');
      expect(h.includes('data-ob-src="obr_1"'), st).toBe(st !== 'in_review');
    }
    expect(await sheet(setup('returned'), 'prj_1')).toContain('Returned');
    expect(await sheet(setup('not_asked'), null)).not.toContain('data-ob-src');
  });

  it('a Needs you "Setup:" row opens the same sheet, read from the team when the page has not drawn it', async () => {
    expect(F.nyOpenAttr({ kind: 'setup', id: 'obr_9', team_id: 'tm_9' })).toBe('data-ob-setup="obr_9" data-ob-team="tm_9"');
    teams.tm_9 = { team: { project_id: 'prj_9' }, setup: setup('operator_supplies', { from: 'operator' }, 'obr_9') };
    sheets.length = 0;
    await F.obSetupSheet({ dataset: { obSetup: 'obr_9', obTeam: 'tm_9' } });
    expect(sheets[0]!.html).toContain('Waiting for you');
    expect(sheets[0]!.html).toContain('data-ob-src="obr_9"');
  });

  it('does not open a replacement setup from a stale Needs you row', async () => {
    teams.tm_9 = { team: { ...team, project_id: 'prj_9' }, setup: setup('not_asked', null, 'obr_new') };
    sheets.length = 0;
    await F.obSetupSheet({ dataset: { obSetup: 'obr_old', obTeam: 'tm_9' } });
    expect(sheets).toHaveLength(0);
    expect(messages.at(-1)).toBe('This team has no pending setup');
  });

  it('offers the same next action from Setup and Project settings for the operator', async () => {
    const waiting = { ...setup('operator_supplies', { from: 'operator' }), responsible: 'operator' };
    for (const action of [F.obSetupCard, F.obSetupSection]) {
      expect(action(waiting, 'prj_1', team)).toContain('data-ob-brief="tm_1"');
      expect(action(waiting, 'prj_1', { ...team, status: 'draft' })).toContain('Open team request');
      expect(action(waiting, 'prj_1', { ...team, lead_id: null })).toContain('Open team');
      expect(action(waiting, 'prj_1', { ...team, status: 'stopped' })).not.toContain('Set the source');
    }
    expect(await sheet(waiting, 'prj_1')).toContain('data-ob-brief="tm_1"');
    viewer.me.role = 'member';
    try { expect(F.obSetupCard(waiting, 'prj_1', team)).not.toMatch(/data-ob-src|data-ob-brief/); }
    finally { viewer.me.role = 'admin'; }
  });

  it('keeps the full card where there is no row: its state, its action and the access note', () => {
    const c = F.obSetupCard({ ...setup('not_asked', null), responsible: 'operator' }, 'prj_1');
    expect(c).toContain('Source not asked');
    expect(c).toContain('data-ob-src="obr_1"');
    expect(c).toContain('grants no access to read it');
    expect(F.obSetupCard(setup('in_review'), 'prj_1')).not.toContain('data-ob-src');
  });

  it('is wired: Project settings holds the section, the card stays for anyone without it, the popup has no Setup row', () => {
    expect(js).toContain("${t.setup && !(S.me?.role === 'admin' && obSetupFolds(t.setup, bps)) ? obSetupCard(t.setup, t.project_id, t) : ''}");
    expect(js).toContain("PRJ_SET_OF.set(id, { pid, setup: obSetupFolds(t.setup, s) ? t.setup : null, project: t.project_id, team: t });");
    expect(js).toContain("+ (setup ? obSetupSection(setup, setupProject, setupTeam) : '')");
    expect(js).toContain("const obd = t.closest('[data-ob-setup]'); if (obd) { run(() => obSetupSheet(obd)); return; }");
    expect(js).toContain('${obSetupCard(R.setup, null)}'); // the request page
    expect(js).not.toContain('obSetupLine');
    expect(js).not.toContain("bpLine('Setup'");
  });
});
