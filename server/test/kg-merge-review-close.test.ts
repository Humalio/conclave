/**
 * Entity merge reviews reach someone who can decide them, and close when settled (docs/vault.md, "Entity merges"). The
 * operator found ten "Review entity merge" tasks waiting for their Go in a team where no one could decide them: graph_decide needs
 * graph.review, which only the reviewer role holds, and a reviewer could not be a task's assignee. Now:
 *  - a merge review is raised only in a team with a reviewer, is assigned to that reviewer (the task's own reviewer is a
 *    coordinator), and never waits at Ready in Preparation; with no one to decide, it waits for the operator in Needs you;
 *  - the operator approves or rejects a pending merge in Knowledge → Merges, seeing both entities and their evidence;
 *  - approve and reject close the task as done, an obsolete merge closes with its task cancelled, and upkeep clears stuck
 *    ones (decided, obsolete, parked at Ready, or waiting in a team with no reviewer);
 *  - an untouched Vault inconsistency task whose flags all closed is cancelled.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '', n = 0;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahkgclose-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app?.close(); });

const rest = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: (await r.json()) as any };
};
const agent = (label: string) => {
  const id = app.keys.createAgent(`${label} ${++n}`, null, sys).id;
  app.keys.createSessionKey({ agentId: id, label }, sys);
  return id;
};
type Team = { id: string; coordinator: string; curator: string; reviewer: string | null; worker: string };
/** A running knowledge team of its own, with its own agents, so neither finding limits nor "the curator's team" leak between cases. */
function team(o: { reviewer?: boolean } = {}): Team {
  const t = { coordinator: agent('coordinator'), curator: agent('curator'), reviewer: o.reviewer === false ? null : agent('reviewer'), worker: agent('worker') };
  const members = [{ agent_id: t.coordinator, role: 'coordinator' }, { agent_id: t.curator, role: 'curator' }, { agent_id: t.worker, role: 'worker' },
    ...(t.reviewer ? [{ agent_id: t.reviewer, role: 'reviewer' }] : [])];
  const created = app.teams.create({ name: `Knowledge ${++n}`, goal: 'Curate the vault', members }, sys);
  // Coordinators may review by default, so the cases below that expect a coordinator as the task's reviewer hold; the
  // cases that need the team's rule to refuse one set it off.
  app.teams.update(created.id, { coordinator_reviews: true }, sys);
  app.teams.start(created.id, sys);
  return { id: created.id, ...t };
}
/** An entity with one accepted claim (`clm_<entity id>`) as its evidence. */
function entity(name: string, status = 'active'): string {
  const id = `ent_${name.toLowerCase().replace(/\W+/g, '')}_${++n}`;
  app.db.prepare('INSERT INTO kg_entities(id,name,status,created_at) VALUES (?,?,?,?)').run(id, name, status, Date.now());
  app.db.prepare("INSERT INTO kg_claims(id,subject_id,predicate,text,src_file,src_anchor,src_rev,quote,quote_hash,recorded_at,status,confidence) VALUES (?,?,'is',?,'file_a','a','rev','q','h',?,'accepted',0.9)")
    .run(`clm_${id}`, id, `${name} is a company.`, Date.now());
  return id;
}
/** A pending merge proposed by the team's curator, with no task yet: as doMerge stores it before raising the review. */
function pending(t: Team, keep: string, drop: string, state = 'pending'): string {
  const id = `kmp_test${++n}`;
  app.db.prepare('INSERT INTO kg_merge_proposals(id,keep_id,drop_id,state,reason,task_id,proposed_by,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, keep, drop, state, 'same thing', null, t.curator, Date.now());
  return id;
}
/** A merge and its review task as the hub now raises them: assigned to the team's reviewer. */
function proposal(t: Team, keep: string, drop: string): { id: string; task: string } {
  const id = pending(t, keep, drop);
  app.graph.ext.settleMergeReviews();
  return { id, task: merge(id).task_id! };
}
/** A legacy review task, raised before this fix: unassigned, and at Ready in Preparation when the finding limit was full. */
function legacy(t: Team, keep: string, drop: string, o: { state?: string; full?: boolean } = {}): { id: string; task: string } {
  if (o.full) for (let i = 0; i < 5; i++) app.teams.hubTask(t.id, { title: `Finding ${i}`, description: 'd' });
  const id = pending(t, keep, drop, o.state);
  const task = app.teams.hubTask(t.id, { title: `Review entity merge ${id}`, description: 'd' })!;
  app.db.prepare('UPDATE kg_merge_proposals SET task_id=? WHERE id=?').run(task.id, id);
  return { id, task: task.id };
}
const task = (id: string) => app.teams.task(id)!;
const lastEvent = (id: string) => app.db.prepare('SELECT tool, from_status, to_status, note FROM task_events WHERE task_id=? ORDER BY id DESC LIMIT 1').get(id) as { tool: string; from_status: string; to_status: string; note: string };
const merge = (id: string) => app.db.prepare('SELECT state, decided_by, task_id FROM kg_merge_proposals WHERE id=?').get(id) as { state: string; decided_by: string | null; task_id: string | null };
const keptApart = (a: string, b: string) => !!app.db.prepare('SELECT 1 FROM kg_keepapart WHERE (a=? AND b=?) OR (a=? AND b=?)').get(a, b, b, a);
const taskCount = () => (app.db.prepare('SELECT COUNT(*) n FROM tasks').get() as { n: number }).n;
const needsMerge = async (id: string) => ((await rest('GET', '/needs-you?limit=200')).body.items as any[]).find((r) => r.id === `merge:${id}`);

describe('a merge review goes to someone who can decide it', () => {
  it('is assigned to a reviewer, with another reviewer as the task reviewer (never the coordinator here), and never waits at Ready', () => {
    const t = team();
    app.teams.update(t.id, { coordinator_reviews: false }, sys);
    const second = agent('reviewer');
    app.teams.addMember(t.id, { agent_id: second, role: 'reviewer' }, sys);
    for (let i = 0; i < 5; i++) app.teams.hubTask(t.id, { title: `Finding ${i}`, description: 'd' });
    expect(app.teams.hubTask(t.id, { title: 'One too many', description: 'd' })!.status).toBe('backlog');
    const p = proposal(t, entity('Acme'), entity('Acme Inc'));
    const made = task(p.task);
    expect(made.status).toBe('assigned');
    expect(new Set([made.assignee_agent_id, made.reviewer_agent_id])).toEqual(new Set([t.reviewer, second]));
    expect(made.assignee_agent_id).not.toBe(made.reviewer_agent_id);
  });

  it('with no one else who may review it (coordinators may not), raises no task: the merge shows in Needs you with the reason', async () => {
    const t = team();
    app.teams.update(t.id, { coordinator_reviews: false }, sys);
    const p = proposal(t, entity('Initech'), entity('Initech Corp'));
    expect(merge(p.id).task_id).toBeNull();
    expect(await needsMerge(p.id)).toMatchObject({ kind: 'merge_review', reason: expect.stringContaining('review rule') });
  });

  it('with no reviewer in the team raises no task: the merge waits for the operator in Needs you', async () => {
    const t = team({ reviewer: false });
    const before = taskCount();
    const id = pending(t, entity('Wayne'), entity('Wayne Enterprises'));
    app.graph.ext.settleMergeReviews();
    expect(merge(id).task_id).toBeNull();
    expect(taskCount()).toBe(before);
    expect(await needsMerge(id)).toMatchObject({ kind: 'merge_review', title: 'Merge Wayne Enterprises into Wayne?', tier: 3, open: { kind: 'merge', id }, quick: null });
  });
});

describe('deciding a merge closes its review task', () => {
  it('the reviewer approves: the entities merge and the task is done with the outcome', () => {
    const t = team(), keep = entity('Globex'), drop = entity('Globex Corp');
    const p = proposal(t, keep, drop);
    expect(app.graph.ext.decide(t.reviewer!, p.id, 'approve')).toEqual({ id: p.id, state: 'merged' });
    expect(merge(p.id)).toMatchObject({ state: 'merged', decided_by: t.reviewer });
    expect(app.db.prepare('SELECT status, merged_into FROM kg_entities WHERE id=?').get(drop)).toEqual({ status: 'merged', merged_into: keep });
    expect(task(p.task)).toMatchObject({ status: 'done', summary: `Merge ${p.id} approved: entity ${drop} was merged into ${keep}.` });
    expect(lastEvent(p.task)).toMatchObject({ tool: 'knowledge_settled', from_status: 'assigned', to_status: 'done' });
    expect(app.db.prepare("SELECT 1 FROM agent_notices WHERE agent_id=? AND kind='task_done' AND body LIKE ?").get(t.reviewer, `%${p.task}%`)).toBeTruthy();
  });

  it('reject keeps the entities apart and marks the task done', () => {
    const t = team(), keep = entity('Initech'), drop = entity('Initech Labs');
    const p = proposal(t, keep, drop);
    expect(app.graph.ext.decide(t.reviewer!, p.id, 'reject')).toEqual({ id: p.id, state: 'rejected' });
    expect(keptApart(keep, drop)).toBe(true);
    expect(task(p.task)).toMatchObject({ status: 'done', summary: `Merge ${p.id} rejected: entities ${keep} and ${drop} stay apart.` });
  });

  it('a refused decision changes nothing: the proposer cannot decide, and the task stays as it was', () => {
    const t = team(), p = proposal(t, entity('Hooli'), entity('Hooli Inc'));
    expect(() => app.graph.ext.decide(t.curator, p.id, 'approve')).toThrow(/cannot be the curator/);
    expect(() => app.graph.ext.decide(t.reviewer!, p.id, 'uphold')).toThrow(/approve or reject/);
    expect(merge(p.id).state).toBe('pending');
    expect(task(p.task).status).toBe('assigned');
  });

  it('a merge whose entity was already merged closes as obsolete, and its task is cancelled', () => {
    const t = team(), keep = entity('Umbrella'), drop = entity('Umbrella Corp');
    const p = proposal(t, keep, drop);
    app.graph.ext.applyMerge(entity('Umbrella Group'), drop);
    const r = app.graph.ext.decide(t.reviewer!, p.id, 'approve');
    expect(r).toMatchObject({ id: p.id, state: 'rejected', obsolete: true });
    expect(r.reason).toContain('already merged');
    expect(merge(p.id)).toMatchObject({ state: 'rejected', decided_by: null });
    expect(keptApart(keep, drop)).toBe(false);
    expect(task(p.task).status).toBe('cancelled');
    expect(lastEvent(p.task)).toMatchObject({ tool: 'knowledge_settled', to_status: 'cancelled' });
  });
});

describe('the operator decides in Knowledge → Merges', () => {
  it('lists pending merges with both entities and their evidence', async () => {
    const t = team({ reviewer: false }), keep = entity('Stark'), drop = entity('Stark Industries');
    const id = pending(t, keep, drop);
    const r = await rest('GET', '/graph/merges');
    expect(r.status).toBe(200);
    const m = r.body.merges.find((x: any) => x.id === id);
    expect(m).toMatchObject({ keep: { id: keep, name: 'Stark', active: true }, drop: { id: drop, name: 'Stark Industries' }, reason: 'same thing', task: null, trust: 'L2' });
    expect(m.keep.claims.map((c: any) => c.text)).toEqual(['Stark is a company.']);
    expect((await rest('GET', '/graph/health')).body.pending_merges).toBeGreaterThan(0);
  });

  it('approves one, which leaves Needs you; a decided one is refused; a merge with a task closes its task too', async () => {
    const t = team({ reviewer: false }), keep = entity('Oscorp'), drop = entity('Oscorp Labs');
    const id = pending(t, keep, drop);
    expect(await needsMerge(id)).toBeTruthy();
    const r = await rest('POST', `/graph/merges/${id}/decide`, { decision: 'approve' });
    expect(r).toMatchObject({ status: 200, body: { id, state: 'merged' } });
    expect(merge(id)).toMatchObject({ state: 'merged', decided_by: 'admin' });
    expect(app.db.prepare("SELECT 1 FROM audit_events WHERE action='graph.merge_decide' AND target_id=?").get(id)).toBeTruthy();
    expect(await needsMerge(id)).toBeUndefined();
    expect((await rest('POST', `/graph/merges/${id}/decide`, { decision: 'reject' })).status).toBe(404);
    expect((await rest('POST', `/graph/merges/${id}/decide`, { decision: 'maybe' })).status).toBe(400);

    const t2 = team(), p = proposal(t2, entity('Cyberdyne'), entity('Cyberdyne Systems'));
    expect((await rest('POST', `/graph/merges/${p.id}/decide`, { decision: 'reject' })).body.state).toBe('rejected');
    expect(task(p.task).status).toBe('done');
  });
});

describe('upkeep clears merge reviews that are stuck', () => {
  it('closes obsolete merges and tasks of decided ones, and hands parked ones to the reviewer, deleting nothing', () => {
    const t = team();
    const stuck = legacy(t, entity('Wonka'), entity('Wonka Inc', 'merged'));
    const decided = legacy(t, entity('Tyrell'), entity('Tyrell Corp'), { state: 'merged' });
    app.db.prepare('UPDATE kg_merge_proposals SET decided_by=? WHERE id=?').run(t.reviewer, decided.id);
    // The coordinator is the reviewer of a hand-off only where coordinators may review.
    app.teams.update(t.id, { coordinator_reviews: true }, sys);
    const parked = legacy(t, entity('Soylent'), entity('Soylent Co'), { full: true });
    expect(task(parked.task)).toMatchObject({ status: 'backlog', assignee_agent_id: null });
    const before = taskCount();

    app.graph.ext.settleMergeReviews();

    expect(merge(stuck.id)).toMatchObject({ state: 'rejected', decided_by: null });
    expect(task(stuck.task).status).toBe('cancelled');
    expect(task(decided.task)).toMatchObject({ status: 'done', summary: `Merge ${decided.id} was already decided (merged).` });
    expect(task(parked.task)).toMatchObject({ status: 'assigned', assignee_agent_id: t.reviewer, reviewer_agent_id: t.coordinator, prep_stage: null });
    expect(lastEvent(parked.task)).toMatchObject({ tool: 'knowledge_assign', from_status: 'backlog', to_status: 'assigned' });
    expect(merge(parked.id).state).toBe('pending');
    expect(taskCount()).toBe(before);

    const events = (app.db.prepare('SELECT COUNT(*) n FROM task_events').get() as { n: number }).n;
    app.graph.ext.settleMergeReviews();
    expect((app.db.prepare('SELECT COUNT(*) n FROM task_events').get() as { n: number }).n).toBe(events);
  });

  it('in a team with no reviewer cancels the parked task, and the merge waits for the operator', async () => {
    const t = team({ reviewer: false });
    const parked = legacy(t, entity('Massive'), entity('Massive Dynamic'), { full: true });
    expect(task(parked.task).status).toBe('backlog');
    app.graph.ext.settleMergeReviews();
    expect(task(parked.task).status).toBe('cancelled');
    expect(lastEvent(parked.task).note).toContain('waits for the operator');
    expect(merge(parked.id).state).toBe('pending');
    expect(await needsMerge(parked.id)).toBeTruthy();
  });

  it('runs in the hub upkeep job', () => {
    const t = team(), p = legacy(t, entity('Vandelay'), entity('Vandelay Industries', 'merged'));
    app.modules.jobs('upkeep').find((j) => j.id === 'flag-tasks')!.run(app as never);
    expect(task(p.task).status).toBe('cancelled');
  });
});

describe('Vault inconsistency tasks', () => {
  function flagTask(t: Team, count: number, o: { claim?: string; assignee?: string } = {}): { task: string; flags: string[] } {
    const k = app.teams.hubTask(t.id, { title: 'Review Vault inconsistency', description: 'd', assignee: o.assignee ?? null })!;
    const flags = Array.from({ length: count }, () => {
      const id = `flg_test${++n}`;
      app.db.prepare("INSERT INTO kg_flags(id,file_id,cause_file,cause_rev,kind,evidence_claims,status,created_at,task_id,raised_by) VALUES (?,?,?,?,?,?,'open',?,?,?)")
        .run(id, 'file_a', 'file_b', 'rev', o.claim ? 'contradiction' : 'stale', JSON.stringify(o.claim ? [o.claim] : []), Date.now(), k.id, t.curator);
      return id;
    });
    return { task: k.id, flags };
  }

  it('an untouched task is cancelled once its last flag is closed', () => {
    const t = team(), f = flagTask(t, 2);
    app.graph.ext.resolveFlag(f.flags[0]!, t.reviewer!, 'dismissed');
    expect(task(f.task).status).toBe('open');
    app.graph.ext.resolveFlag(f.flags[1]!, t.reviewer!, 'dismissed');
    expect(task(f.task).status).toBe('cancelled');
    expect(lastEvent(f.task).note).toContain('closed before anyone started it');
  });

  it('deciding the disputed claim closes its flag and an untouched task with it', () => {
    const t = team(), subject = entity('Claim subject'), claim = `clm_${subject}`;
    app.db.prepare("UPDATE kg_claims SET status='disputed' WHERE id=?").run(claim);
    const f = flagTask(t, 1, { claim });
    app.graph.ext.decide(t.reviewer!, claim, 'uphold');
    expect(app.db.prepare('SELECT status FROM kg_flags WHERE id=?').get(f.flags[0])).toEqual({ status: 'dismissed' });
    expect(task(f.task).status).toBe('cancelled');
  });

  it('a task someone holds is left to its assignee, and upkeep cancels untouched ones whose flags closed earlier', () => {
    const t = team(), held = flagTask(t, 1, { assignee: t.worker }), untouched = flagTask(t, 1);
    app.graph.ext.resolveFlag(held.flags[0]!, t.reviewer!, 'dismissed');
    expect(task(held.task).status).toBe('assigned');
    app.db.prepare("UPDATE kg_flags SET status='dismissed' WHERE id=?").run(untouched.flags[0]);
    app.graph.ext.settleFlagTasks();
    expect(task(untouched.task).status).toBe('cancelled');
    expect(task(held.task).status).toBe('assigned');
  });
});
