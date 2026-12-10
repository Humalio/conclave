import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tx, type Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';

const cents = z.number().int().min(0).max(100_000_000_000);
export const budgetSnapshot = z.strictObject({
  system: z.literal('ekhinox'), external_id: z.string().regex(/^[1-9]\d{0,8}$/),
  collected_at: z.number().int().positive(), report_date: z.iso.date().nullable(),
  currency: z.literal('EUR'),
  phases: z.array(z.strictObject({
    id: z.string().regex(/^[1-9]\d{0,8}$/), number: z.number().int().nonnegative(),
    title: z.string().min(1).max(300), starts_on: z.iso.date(), ends_on: z.iso.date(),
    allocated: cents, spent: cents, suggested: z.boolean(),
  })).min(1).max(250),
});
export const budgetScopeProposal = z.strictObject({
  phase_ids: z.array(z.string()).min(1).max(250), rationale: z.string().trim().min(1).max(2000),
});
type Snapshot = z.infer<typeof budgetSnapshot>;
type Proposal = z.infer<typeof budgetScopeProposal>;
type Handoff = { id: string; project_id: string; agent_id: string; team_id: string; snapshot: string;
  instructions: string; proposal: string | null; status: 'queued' | 'proposed' | 'applied' | 'dismissed'; created_at: number };
const invalid = (message: string) => new KeyError('invalid_argument', message);
const unavailable = () => new KeyError('not_found', 'No budget handoff is available.');

export function budgetHandoffs(db: Db) {
  const coordinator = (project: string, team: string, agent: string) => !!db.prepare(`
    SELECT 1 FROM teams t JOIN team_members m ON m.team_id=t.id JOIN agents a ON a.id=m.agent_id
    WHERE t.id=? AND t.project_id=? AND m.agent_id=? AND m.role='coordinator' AND m.removed_at IS NULL
      AND t.status IN ('running','paused') AND a.archived_at IS NULL`).get(team, project, agent);
  const get = (id: string) => db.prepare('SELECT * FROM project_budget_handoffs WHERE id=?').get(id) as Handoff | undefined;
  const agentJob = (id: string, agent: string) => {
    const job = get(id);
    if (!job || job.agent_id !== agent || job.status !== 'queued' || !coordinator(job.project_id, job.team_id, agent)) throw unavailable();
    return job;
  };
  const view = (row: Handoff) => {
    const snapshot = JSON.parse(row.snapshot) as Snapshot, proposal = row.proposal ? JSON.parse(row.proposal) as Proposal : null;
    const phases = proposal ? snapshot.phases.filter((phase) => proposal.phase_ids.includes(phase.id)) : snapshot.phases;
    return { id: row.id, project_id: row.project_id, status: row.status, instructions: row.instructions,
      snapshot: { ...snapshot, phases }, rationale: proposal?.rationale ?? null };
  };
  return {
    queue(project: string, team: string, agent: string, payload: unknown, instructions: string) {
      if (!coordinator(project, team, agent)) throw invalid('Choose a coordinator of a team on this project.');
      const snapshot = budgetSnapshot.parse(payload);
      if (new Set(snapshot.phases.map((phase) => phase.id)).size !== snapshot.phases.length) throw invalid('Phase IDs must be unique.');
      const id = randomUUID();
      db.prepare(`INSERT INTO project_budget_handoffs(id,project_id,team_id,agent_id,snapshot,instructions,status,created_at)
        VALUES (?,?,?,?,?,?,'queued',?)`).run(id, project, team, agent, JSON.stringify(snapshot), instructions, Date.now());
      return id;
    },
    workItem(id: string, agent: string) {
      const job = get(id);
      if (!job || job.status !== 'queued' || job.agent_id !== agent || !coordinator(job.project_id, job.team_id, agent)) return null;
      return { content: `Review budget handoff ${id}. Use the budget read tool from the connected finance module, then use its budget proposal tool with the selected phase IDs and a rationale.`, source: { from: 'operator' } };
    },
    readForAgent(id: string, agent: string) { return view(agentJob(id, agent)); },
    propose(id: string, agent: string, payload: unknown) {
      return tx(db, () => {
        const job = agentJob(id, agent), proposal = budgetScopeProposal.parse(payload), allowed = new Set(view(job).snapshot.phases.map((phase) => phase.id));
        if (new Set(proposal.phase_ids).size !== proposal.phase_ids.length || proposal.phase_ids.some((phase) => !allowed.has(phase))) {
          throw invalid('Choose distinct phase IDs from the source report.');
        }
        db.prepare("UPDATE project_budget_handoffs SET proposal=?,status='proposed' WHERE id=?").run(JSON.stringify(proposal), id);
      });
    },
    list(project: string) {
      return (db.prepare(`SELECT * FROM project_budget_handoffs WHERE project_id=? AND status IN ('queued','proposed','applied')
        ORDER BY created_at DESC,id`).all(project) as unknown as Handoff[]).map(view);
    },
    decide(project: string, id: string, action: 'applied' | 'dismissed') {
      return tx(db, () => {
        const job = get(id);
        if (!job || job.project_id !== project || job.status !== 'proposed') throw unavailable();
        if (action === 'applied') {
          const incoming = view(job).snapshot;
          for (const previous of this.list(project).filter((entry) => entry.status === 'applied' &&
            entry.snapshot.system === incoming.system && entry.snapshot.external_id === incoming.external_id)) {
            if (previous.snapshot.collected_at > incoming.collected_at) throw new KeyError('conflict', 'A newer snapshot is already in the budget.');
            db.prepare("UPDATE project_budget_handoffs SET status='dismissed' WHERE id=?").run(previous.id);
          }
        }
        db.prepare('UPDATE project_budget_handoffs SET status=? WHERE id=?').run(action, id);
      });
    },
  };
}
