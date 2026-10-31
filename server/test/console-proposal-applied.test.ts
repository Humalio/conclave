/**
 * Accepting a Blueprint proposal says what happened, in the same words on the member and the operator console
 * (see the optional module documentation): "Applied" with the number of changes, or, for a proposal the
 * Blueprint moved under, that nothing changed, with Ask for a fresh one. Never "Accepted" for a proposal that did nothing.
 * Static, like console-member-one-project.test.ts: the functions from public/app.js run with the hub calls stubbed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const at = (s: string) => { const i = js.indexOf(`\n${s}`); if (i < 0) throw new Error(`app.js has no ${s}`); return i + 1; };
const fn = (head: string) => { const i = at(head); return js.slice(i, js.indexOf(head.startsWith('const ') ? '\n' : '\n}\n', i) + (head.startsWith('const ') ? 1 : 3)); };
const scoped = (known: Record<string, unknown>, body: string) => {
  const scope = new Proxy({}, { has: (_t, k) => typeof k === 'string' && !(k in globalThis), get: (_t, k) => (k in known ? known[k as string] : () => '') });
  return new Function('SC', `with (SC) { ${body} }`)(scope) as unknown;
};
const words = `${fn('const plural = ')}\n${fn('function bpApplied(')}\n${fn('const bpAppliedToast = ')}`;
type Act = { label: string; fn: () => unknown };
type Said = { text: string; bad: boolean; act?: Act };

const stale = { id: 'bpp_1', status: 'stale', team_id: 'team_orchard', revs: { 'FR-1': 3 }, ops: [{ op: 'upsert', key: 'FR-1' }, { op: 'upsert', key: 'FR-9' }] };

describe('what applying a proposal says', () => {
  const posts: [string, unknown][] = [], toasts: unknown[][] = [];
  const said = scoped({ post: async (p: string, b: unknown) => { posts.push([p, b]); return {}; }, run: (f: () => unknown) => f(), toast: (...a: unknown[]) => toasts.push(a) },
    `${words}\nreturn bpApplied;`) as (pr: unknown, total?: number) => Said;
  it('says Applied with the number of changes', () => {
    expect(said({ status: 'applied', applied_ops: 3, ops: [{}, {}, {}] })).toEqual({ text: 'Applied: 3 changes', bad: false });
    expect(said({ status: 'applied', ops: [{}] }).text).toBe('Applied: 1 change');
    expect(said({ status: 'applied', applied_ops: 2, ops: [{}, {}] }, 5).text).toBe('Applied: 2 of 5 changes');
  });
  it('says a stale proposal changed nothing, and asks its proposer for a fresh one through the hub, whoever decides it', async () => {
    // Proposed by team two's agent, decided by another team's decider: the hub finds who to ask from the proposal itself.
    const w = said({ ...stale, agent_id: 'agent_two', team_id: 'team_two' });
    expect(w.text).toBe('Not applied: this proposal was out of date, so nothing changed.');
    expect(w.bad).toBe(true);
    expect(w.text).not.toMatch(/Accepted|Applied:/);
    expect(w.act?.label).toBe('Ask for a fresh one');
    await w.act!.fn();
    expect(posts).toEqual([['/proposals/bpp_1/ask-fresh', {}]]);
    expect(toasts.at(-1)?.[0]).toBe('Asked for a fresh proposal');
  });
  it('says a start over was applied as a whole, and an out-of-date one stays open with nothing to ask', () => {
    expect(said({ status: 'applied', type: 'replan', ops: [] })).toEqual({ text: 'Applied: the start over', bad: false });
    const old = said({ ...stale, type: 'replan', agent_id: 'agent_two' });
    expect(old.text).toBe('Not applied: the start over was out of date, so nothing changed. It stays open for its coordinator to submit again.');
    expect(old.act).toBeUndefined();
  });
  it('names any other outcome', () => {
    expect(said({ status: 'withdrawn' })).toEqual({ text: 'Not applied: the proposal is withdrawn.', bad: true });
  });
  it('offers to ask when its agent or its team is known, and nothing when neither is', () => {
    expect(said({ ...stale, team_id: null, agent_id: 'agent_two' }).act?.label).toBe('Ask for a fresh one');
    expect(said({ ...stale, team_id: 'team_two' }).act?.label).toBe('Ask for a fresh one');
    expect(said({ ...stale, team_id: null }).act).toBeUndefined();
  });
});

describe('the member\'s Accept', () => {
  const accept = async (result: unknown) => {
    const toasts: unknown[][] = [], el = () => ({ onclick: null as null | (() => unknown), textContent: '' }), els: Record<string, ReturnType<typeof el>> = {};
    const muProposal = scoped({
      api: async (p: string) => (p.includes('/proposals') ? { proposals: [{ id: 'bpp_1', ops: [] }] } : { items: [] }),
      post: async () => result, run: (f: () => unknown) => f(), openSheet: () => ({}), $: (s: string) => (els[s] ??= el()),
      toast: (...a: unknown[]) => toasts.push(a), bpP: (p: string) => `/projects/${p}`, plural: (n: number, w: string) => `${n} ${w}s`,
    }, `${words}\n${fn('async function muProposal(')}\nreturn muProposal;`) as (pid: string, id: string) => Promise<void>;
    await muProposal('prj_a', 'bpp_1');
    await els['#muPok']!.onclick!();
    return toasts;
  };
  it('says it was out of date and nothing changed, for a stale proposal', async () => {
    const t = await accept({ proposal: stale });
    expect(t).toHaveLength(1);
    expect(t[0]![0]).toBe('Not applied: this proposal was out of date, so nothing changed.');
    expect(t[0]![1]).toBe(true);
    expect((t[0]![2] as Act).label).toBe('Ask for a fresh one');
  });
  it('says Applied with the number of changes, for one that applied', async () => {
    const t = await accept({ proposal: { status: 'applied', applied_ops: 2, ops: [{}, {}] } });
    expect(t[0]![0]).toBe('Applied: 2 changes');
  });
  it('offers nothing to ask for an out-of-date start over', async () => {
    const t = await accept({ proposal: { ...stale, type: 'replan', agent_id: 'agent_two' } });
    expect(t[0]![0]).toMatch(/^Not applied: the start over was out of date/);
    expect(t[0]![2]).toBeUndefined();
  });
});

describe('the operator\'s Apply in Needs you', () => {
  const send = async (result: unknown) => {
    const toasts: unknown[][] = [], posts: string[] = [];
    const nyqSend = scoped({
      S: { ny: { items: [] } }, NYQ: {}, nyAfter: async () => {}, run: (f: () => unknown) => f(), toast: (...a: unknown[]) => toasts.push(a),
      post: async (p: string) => { posts.push(p); return p === '/needs-you/act' ? { ok: true, result } : {}; },
    }, `${words}\n${fn('async function nyqSend(')}\nreturn nyqSend;`) as (id: string, version: string, action: string) => Promise<void>;
    await nyqSend('proposal:bpp_1', 'open', 'apply');
    return { toasts, posts };
  };
  it('says another team\'s out-of-date proposal changed nothing, and Ask for a fresh one goes to the hub', async () => {
    const { toasts, posts } = await send({ proposal: { ...stale, agent_id: 'agent_two', team_id: 'team_two' } });
    expect(toasts[0]!.slice(0, 2)).toEqual(['Not applied: this proposal was out of date, so nothing changed.', true]);
    await (toasts[0]![2] as Act).fn();
    expect(posts).toEqual(['/needs-you/act', '/proposals/bpp_1/ask-fresh']);
    expect(toasts.at(-1)![0]).toBe('Asked for a fresh proposal');
  });
  it('offers nothing to ask for an out-of-date start over', async () => {
    const { toasts } = await send({ proposal: { ...stale, type: 'replan', agent_id: 'agent_two' } });
    expect(toasts[0]![2]).toBeUndefined();
  });
});

describe('the same words everywhere', () => {
  it('the operator\'s Apply and the one-click Accept or Apply in Needs you read the result too', () => {
    expect(js).not.toMatch(/toast\(kind === 'apply' \? 'Accepted'/);
    expect(js).not.toMatch(/`Not applied: \$\{r\.proposal\.status\}`/);
    expect(js.match(/bpAppliedToast\(r\.proposal/g)).toHaveLength(3);
    expect(fn('async function nyqSend(')).toContain("action === 'apply' && r.result?.proposal ? bpApplied(r.result.proposal)");
    expect(js.match(/action === 'apply' && r\.result\?\.proposal \? bpApplied\(r\.result\.proposal\)/g)).toHaveLength(2);
    // In Needs you the count follows after a dot: the sentence drops its own full stop, never "changed. · 2 still need you".
    expect(fn('function nyAct(')).toContain("w ? w.text.replace(/\\.$/, '') : b.dataset.nyDone || label");
  });
});
