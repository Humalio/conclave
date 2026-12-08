/**
 * What waits for a collaborator, in their console (docs/dashboard-ux.md "Member console"): Home's Needs you, a proposal's
 * Review, Accept and Reject, the Blueprint tab's proposals and own part, and the team page a Teams row opens. Static, like
 * console-member-tabs.test.ts: the functions from public/app.js run with stubs; the hub's side is member-needs-you.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const at = (s: string) => { const i = js.indexOf(`\n${s}`); if (i < 0) throw new Error(`app.js has no ${s}`); return i + 1; };
/* One top-level declaration: a function to its closing brace, a const to the end of its line. */
const fn = (head: string) => { const i = at(head); return js.slice(i, js.indexOf(head.startsWith('const ') ? '\n' : '\n}\n', i) + (head.startsWith('const ') ? 1 : 3)); };
/* A member page from MU_PAGES. */
const page = (start: string, end: string) => { const a = js.indexOf(start), b = js.indexOf(end, a); if (a < 0 || b < 0) throw new Error('no ' + start); return js.slice(a + 1, b).trim().replace(/,$/, ''); };
/* Runs source with the names given; any other free name is a function that returns ''. */
const scoped = (known: Record<string, unknown>, body: string) => {
  const scope = new Proxy({}, { has: (_t, k) => typeof k === 'string' && !(k in globalThis), get: (_t, k) => (k in known ? known[k as string] : () => '') });
  return new Function('SC', `with (SC) { ${body} }`)(scope) as unknown;
};
type Out = { title: string; body: string };
const runPage = (src: string, known: Record<string, unknown>, arg?: string) =>
  (scoped({ muPage: (title: string, body: string) => ({ title, body }), ...known }, `return (async function ${src.slice('async '.length)});`) as (a?: string) => Promise<Out>)(arg);

const esc = (s: unknown) => String(s);
const kd = (t: string, x = '') => `<h3>${t}</h3>${x}`;
const none = (_i: string, t: string) => `<none>${t}</none>`;
const row = (r: { title?: unknown; meta?: unknown; attrs?: Record<string, string>; trail?: string }) =>
  `<row ${Object.entries(r.attrs || {}).map(([k, v]) => `${k}="${v}"`).join(' ')}>${String(r.title ?? '')}|${String(r.meta ?? '')}|${r.trail ?? ''}</row>`;

const proposal = { id: 'proposal:bpp_1', kind: 'proposal', title: 'Record the approach', source: { version: 'open' }, scope: { project_id: 'prj_a', team_id: 'team_own' },
  open: { kind: 'proposal', id: 'bpp_1', project_id: 'prj_a', team_id: 'team_own' }, actions: [{ id: 'apply', label: 'Apply', tone: 'ok' }, { id: 'reject', label: 'Reject', tone: 'bad' }] };

describe('a proposal row in the collaborator console', () => {
  const buttons = (r: unknown) => scoped({ esc, nyActAttrs: () => '' },
    `${fn('const muRow = ')}\n${fn('function muNyOpen(')}\n${fn('const nyRelayDecision = ')}\n${fn('function nyBtns(')}\nreturn (r) => nyBtns(muRow(r), muNyOpen, 'mu-ny');`) as (x: unknown) => string;
  it('offers Review, Accept and Reject', () => {
    const html = buttons(proposal)(proposal);
    expect([...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1])).toEqual(['Review', 'Accept', 'Reject']);
    expect(html).toContain('data-mu-act="review|prj_a|bpp_1"');
    expect(html).toContain('data-mu-ny="proposal:bpp_1|open|apply"');
    expect(html).toContain('data-mu-ny="proposal:bpp_1|open|reject"');
  });
  it('a question keeps Open and goes to its page', () => {
    const q = { id: 'question:dec_1', kind: 'question', title: 'Which one?', source: { version: '1' }, open: { kind: 'question', id: 'dec_1' }, actions: [] };
    const html = buttons(q)(q);
    expect(html).toContain('data-mu-go="dec|dec_1"');
    expect(html).toContain('>Open</button>');
  });
  it('rows are limited to a project and a team', () => {
    const inP = scoped({}, `${fn('const muInP = ')}\nreturn muInP;`) as (p?: string, t?: string) => (r: unknown) => boolean;
    expect([inP()(proposal), inP('prj_a')(proposal), inP('prj_b')(proposal), inP('', 'team_own')(proposal), inP('prj_a', 'team_other')(proposal)]).toEqual([true, true, false, true, false]);
  });
});

describe('the review sheet', () => {
  it('lists every change, and Accept applies the proposal and says what that did', async () => {
    const ops = Array.from({ length: 22 }, (_, i) => ({ op: 'upsert', kind: 'claim', key: `PAP-1/C${i + 1}` }));
    let html = '';
    const posts: string[] = [], toasts: string[] = [], els: Record<string, { onclick?: () => Promise<void> }> = {};
    const open = scoped({
      esc, bpP: (p: string) => '/projects/' + p, bpOpLine: (o: { key: string }) => `<li>${o.key}</li>`,
      api: async (u: string) => (u.includes('/proposals') ? { proposals: [{ id: 'bpp_1', team_id: 'team_own', ops, created_at: 1, reason: 'Record the approach' }] } : { items: [] }),
      openSheet: (o: { html: string }) => { html = o.html; return {}; }, $: (s: string) => (els[s] ??= {}), run: (f: () => Promise<void>) => f(),
      post: async (u: string) => { posts.push(u); return { proposal: { id: 'bpp_1', status: 'applied', applied_ops: 22 } }; }, toast: (t: string) => { toasts.push(t); }, arm: () => {},
      bpAppliedToast: (pr: { status: string; applied_ops: number }) => { toasts.push(`${pr.status} ${pr.applied_ops}`); },
    }, `return (${fn('async function muProposal(').trim()});`) as (p: string, id: string) => Promise<void>;
    await open('prj_a', 'bpp_1');
    expect(html.match(/<li>/g)).toHaveLength(22);
    expect(html).toContain('>Accept</button>');
    expect(html).toContain('>Reject</button>');
    await els['#muPok']!.onclick!();
    expect(posts).toEqual(['/proposals/bpp_1/apply']);
    expect(toasts).toEqual(['applied 22']); // the words themselves: console-proposal-applied.test.ts
  });
  it('reads one that waits for the admin: it says so and offers neither Accept nor Reject', async () => {
    let html = '';
    const asked: string[] = [];
    const open = scoped({
      esc, bpP: (p: string) => '/projects/' + p, bpOpLine: (o: { key: string }) => `<li>${o.key}</li>`, pill: (t: string) => `<pill>${t}</pill>`,
      api: async (u: string) => (u.includes('/proposals') ? { proposals: [{ id: 'bpp_3', team_id: 'team_own', ops: [{ op: 'upsert', kind: 'term', key: 'G-one' }], created_at: 1, needs_admin: true }] } : { items: [] }),
      openSheet: (o: { html: string }) => { html = o.html; return {}; }, $: (s: string) => { asked.push(s); return {}; }, arm: () => { asked.push('arm'); },
    }, `return (${fn('async function muProposal(').trim()});`) as (p: string, id: string) => Promise<void>;
    await open('prj_a', 'bpp_3');
    expect(html).toContain('<li>G-one</li>');
    expect(html).toContain('<pill>Part of this needs the admin</pill>');
    expect(html).not.toMatch(/<button|<textarea/);
    expect(asked).toEqual([]);
  });
});

describe('a change in a proposal', () => {
  const line = scoped({ esc, bpK: (k: string) => k, mdText: esc }, `${fn('const bpOpVerdict = ')}
${fn('function bpOpLine(')}
return bpOpLine;`) as (o: object, cur?: object, open?: boolean, verdict?: object) => string;
  it('says whom it was proposed to and why, as its writer was told', () => {
    const html = line({ op: 'remove', key: 'RK-01' }, undefined, false, { result: 'proposed', to: 'the admin', why: 'deleting RK-01 needs approval' });
    expect(html).toBe('<li>Remove RK-01<span class="meta bp-rf-why">Proposed to the admin · deleting RK-01 needs approval</span></li>');
  });
  it('adds nothing to one filed without that', () => { expect(line({ op: 'remove', key: 'RK-01' })).toBe('<li>Remove RK-01</li>'); });
});

/* The real Teams card, which Home and the one-project screen share. */
const teamsCard = (known: Record<string, unknown>) => scoped(known, `${fn('const muTeamsCard = ')}
return muTeamsCard;`);

describe('Home', () => {
  const home = async (waiting: number, ndErr = false, tasks = true) => {
    const MU = { me: { grants: [] }, ndErr, projects: [{ id: 'prj_a', name: 'Alpha', teams: [] }], teams: { team_own: { id: 'team_own', name: 'Own', project_id: 'prj_a' } } };
    return (await runPage(page('\n  async home() {', '\n  async projects() {'), {
      MU, muAny: () => true, muHas: () => tasks, muNeeds: () => Array(waiting).fill('<row>'), muNeedsCard: () => '<NEEDS>', muChannels: () => '<CHANNELS>',
      muProjCard: () => '<PROJ>', muSums: async () => [null], muHomeCards: async () => '', kd, row, api: async () => ({ events: [] }),
      muTeamsCard: teamsCard({ muAny: () => true, muHas: () => tasks, kd, row }),
    })).body;
  };
  it('starts with Needs you when something waits, or when the queue could not be read', async () => {
    expect(await home(2)).toContain('<div class="kd-col"><NEEDS><CHANNELS><PROJ>');
    expect(await home(0, true)).toContain('<div class="kd-col"><NEEDS><CHANNELS>');
    expect(await home(0)).not.toContain('<NEEDS>');
  });
  it('a Teams row opens the team; without the task board there is nothing to open', async () => {
    expect(await home(0)).toContain('<row data-mu-go="t|team_own">Own|');
    expect(await home(0, false, false)).toContain('<row >Own|');
  });
});

describe('the team page', () => {
  const show = async (waiting: number, draft: string[] = [], sole = false) => {
    const asked: unknown[] = [];
    const out = await runPage(page('\n  async t(id) {', '\n  async p(arg) {'), {
      muSole: () => (sole ? 'prj_a' : null), RID: /^[a-z]+[_-][A-Za-z0-9_-]+$/, MU: { projects: [{ id: 'prj_a', name: 'Alpha' }], ndErr: false }, esc, kd, none, row, cap: String, muHas: () => true,
      api: async () => ({ team: { id: 'team_own', name: 'Own', goal: 'Find out', project_id: 'prj_a', members: [{ label: 'Own coordinator', role: 'coordinator' }], board: [{ title: 'Open one', status: 'open' }, { title: 'Old one', status: 'done' }] } }),
      muNeeds: (p: string, t: string) => { asked.push([p, t]); return Array(waiting).fill('<row>'); }, muNeedsCard: (p: string, t: string) => `<NEEDS ${p}|${t}>`,
      muDraftTeams: async () => draft.map((id) => ({ id })), muStartH: (L: { id: string }[]) => L.map((t) => `<START ${t.id}>`).join(''),
      muLive: (k: { status: string }) => k.status !== 'done', muTaskRow: (k: { title: string }) => `<task>${k.title}</task>`, muCapped: (L: string[]) => L.join(''),
    }, 'team_own');
    return { ...out, asked };
  };
  it('shows what waits there, the open tasks, the agents and a way to the project', async () => {
    const r = await show(1);
    expect(r.title).toBe('Own');
    expect(r.asked).toEqual([['', 'team_own']]);
    expect(r.body).toContain('<NEEDS |team_own>');
    expect(r.body).toContain('<task>Open one</task>');
    expect(r.body).not.toContain('Old one');
    expect(r.body).toContain('Own coordinator');
    expect(r.body).toContain('data-mu-go="p|prj_a"');
  });
  it('offers Start team on top only for this team, while it has not started', async () => {
    expect((await show(0, ['team_other', 'team_own'])).body.startsWith('<START team_own><p')).toBe(true);
    expect((await show(0, ['team_other'])).body).not.toContain('<START');
  });
  it('has no way to the project when Home already is that project', async () => { expect((await show(0, [], true)).body).not.toContain('data-mu-go="p|'); });
  it('draws no Needs you card when nothing waits', async () => { expect((await show(0)).body).not.toContain('<NEEDS'); });
});

describe('the Blueprint tab', () => {
  type Item = { key: string; kind: string; title: string; team_id: string | null };
  const tab = async (items: Item[], waiting: boolean, own: string[]) => {
    const P = { id: 'prj_a', name: 'Alpha', key: 'ALP', kind: 'research', teams: [{ id: 'team_own' }, { id: 'team_other' }], papers: [] };
    return (await runPage(page('\n  async p(arg) {', '\n  async dec(id) {'), {
      MU: { projects: [P], teams: { team_own: { name: 'Own' }, team_other: { name: 'Other' } }, me: {} }, muPid: () => true, bpP: (p: string) => '/projects/' + p,
      api: async (u: string) => (u.endsWith('/summary') ? { project: {}, measures: { bars: {} } } : { items }),
      muHas: () => false, muNeeds: () => [], muCapped: (L: string[]) => L.join(''), muProposalsCard: () => (waiting ? '<PROPOSALS>' : ''), muOwnTeams: () => own,
      muTeamN: (t: string) => (t === 'team_own' ? 'Own' : 'Other'), BP_KIND: {}, bpTM: (k: string) => ({ title: k }), row, kd, none, esc,
    }, 'prj_a/blueprint')).body;
  };
  it('never says the Blueprint is empty while proposals wait', async () => {
    const body = await tab([], true, []);
    expect(body).toContain('<PROPOSALS>');
    expect(body).not.toContain('empty');
  });
  it('shows the person\'s own part with its items, also while it is empty', async () => {
    const empty = await tab([], false, ['team_own']);
    expect(empty).toContain('<h3>Own</h3><span class="meta">Your part</span><none>Nothing in your part yet</none>');
    expect(empty).not.toContain('The Blueprint is empty');
    const full = await tab([{ key: 'L2', kind: 'line', title: 'Mine', team_id: 'team_own' }, { key: 'RK-1', kind: 'risk', title: 'My risk', team_id: 'team_own' }, { key: 'RK-2', kind: 'risk', title: 'Theirs', team_id: 'team_other' }], false, ['team_own', 'team_elsewhere']);
    expect(full.match(/mu-part/g)).toHaveLength(1);
    expect(full.match(/>L2\|/g)).toHaveLength(1);
    // The own part lists its items once: the kind cards below hold the others.
    expect(full.match(/>RK-1\|/g)).toHaveLength(1);
    expect(full.indexOf('>RK-2|')).toBeGreaterThan(full.indexOf('<h3>Risks</h3>'));
  });
  it('the proposals card also lists the team\'s proposals that wait for the admin, as For awareness rows', () => {
    const held = { id: 'admin-proposal:bpp_3', kind: 'proposal_admin', scope: { project_id: 'prj_a', team_id: 'team_own' } };
    const card = scoped({ esc, kd, MU: { nd: { items: [], awareness: { items: [held, { id: 'claim', kind: 'claim_not_supported', scope: { project_id: 'prj_a' } }] } } },
      awRow: (r: { id: string }) => `<aw ${r.id}>` }, `${fn('const muInP = ')}\n${fn('const muRow = ')}\n${fn('function muProposalsCard(')}\nreturn muProposalsCard;`) as (p: string) => string;
    expect(card('prj_a')).toContain('<h3>Proposals · 1</h3><aw admin-proposal:bpp_3></div>');
    expect(card('prj_b')).toBe('');
  });
  it('says it is empty only when there is nothing at all', async () => { expect(await tab([], false, [])).toContain('The Blueprint is empty'); });
  it('the proposals card keeps one set aside with Later, and the member\'s own teams are the grant\'s and the decided ones', () => {
    const LT = { ...proposal, id: 'proposal:bpp_2' };
    const card = scoped({ esc, kd, MU: { nd: { items: [proposal], later: { items: [LT, { kind: 'question', scope: { project_id: 'prj_a' } }] } } },
      nyRow: (r: { id: string }) => `<ny ${r.id}>`, laterRow: (r: { id: string }) => `<later ${r.id}>`, overline: (t: string) => `<ov>${t}</ov>` },
    `${fn('const muInP = ')}\n${fn('const muRow = ')}\n${fn('function muProposalsCard(')}\nreturn muProposalsCard;`) as (p: string) => string;
    expect(card('prj_a')).toContain('<h3>Proposals · 2</h3><ny proposal:bpp_1><ov>Later</ov><later proposal:bpp_2></div>');
    expect(card('prj_b')).toBe('');
    const own = scoped({ MU: { me: { grants: [{ project_id: 'prj_a', contribute: { teams: ['team_own'] } }], deciding_now: ['team_own', 'team_decided'] } } },
      `${fn('const muOwnTeams = ')}\nreturn muOwnTeams;`) as (p: string) => string[];
    expect(own('prj_a')).toEqual(['team_own', 'team_decided']);
  });
});
