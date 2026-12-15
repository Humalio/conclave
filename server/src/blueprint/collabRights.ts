/**
 * What a person other than the operator may do in a Blueprint (ADR-017, docs/blueprint.md §4). A person who works in
 * a project is a Teammate or Independent; their rights are the ones the Blueprint already gives an agent of the team:
 *  - by default, a team agent's (§4): findings directly, the rest proposed to the team's approvers;
 *  - when they approve for the team (`approves`, TeamApprovals): the team coordinator's in its own part, plus the operator
 *    acts there (agree a requirement, submit a paper).
 * An **Independent** person works only in their own walled workspace (ADR-016): what touches any other part is refused with
 * nothing proposed (`walled`). A Teammate's write outside their teams follows the team-agent column (proposed or refused).
 * Pure: the caller passes a lookup of live rows, so this runs before anything is written.
 */
import type { Op, ItemRow } from './blueprint.js';
import { isOperatorAct } from './kinds.js';
import { opRight, type Verdict } from './rights.js';

export interface CollabRight {
  verdict: Verdict; why: string;
  /** The team whose approvers a proposal goes to, and whose part the item is in (null: project level). */
  team: string | null;
  /** Refused because it touches a part walled off from him (Independent): the answer names the part, not the items. */
  walled?: boolean;
}
export interface CollabCtx {
  collab: 'teammate' | 'independent';
  /** They approve for their own teams (TeamApprovals), as the team coordinator does. */
  approves: boolean;
  /** The teams of this project where he works: a Teammate's teams, or an Independent person's workspace. */
  teams: ReadonlySet<string>;
  row: (key: string) => ItemRow | undefined;
  /** Is another team the project's lead team, as far as this team goes (docs/blueprint.md §3)? */
  othersLead?: (team: string) => boolean;
}

/** The team an op lands in: the item's own, its parent's, or the one the op names (a paper, a line). */
function teamOf(op: Op, row: CollabCtx['row']): string | null {
  if (op.op === 'link' || op.op === 'unlink') return row(op.from)?.team_id ?? null;
  if (op.op === 'remove') return row(op.key)?.team_id ?? null;
  const o = op as { key: string; parent_key?: string | null; team_id?: string | null };
  const cur = !o.key.endsWith('*') ? row(o.key) : undefined;
  if (cur) return cur.team_id;
  const parentKey = o.parent_key ?? null;
  const parent = parentKey ? row(parentKey) : undefined;
  return parent ? parent.team_id : (o.team_id ?? null);
}

/** The team an op moves an existing item to (the new parent's, else the one it names), or undefined when it stays in place. */
function movesTo(op: Op, row: CollabCtx['row']): string | null | undefined {
  if (op.op !== 'upsert' && op.op !== 'move') return undefined;
  const cur = !op.key.endsWith('*') ? row(op.key) : undefined;
  if (!cur) return undefined;
  const named = op.op === 'upsert' ? op.team_id : undefined;
  const reparented = op.parent_key !== undefined && op.parent_key !== cur.parent_key;
  if (!reparented && (named === undefined || named === cur.team_id)) return undefined;
  const parentKey = op.parent_key === undefined ? cur.parent_key : op.parent_key;
  const parent = parentKey ? row(parentKey) : undefined;
  return parent ? parent.team_id : named === undefined ? cur.team_id : named;
}

/** The end of a link that is his own when it crosses a wall: evidence lands on his claim, studies leave his paper (ADR-016); any other link crosses nowhere. */
function ownEnd(op: Extract<Op, { op: 'link' | 'unlink' }>): 'from' | 'to' | null { return (op.rel === 'evidence' || op.rel === 'contradicts') ? 'to' : op.rel === 'studies' ? 'from' : null; }

/**
 * ADR-035, checked before anything is lifted: does this op stay inside one team's own part? Project-level items (even for
 * the project's only or lead team), another team's part, moving an item out of the part and a link with an end outside it
 * all answer false, so they keep today's route whatever the collaborator's rights say.
 */
export function inOwnPart(op: Op, teamId: string, row: CollabCtx['row']): boolean {
  if (op.op === 'link' || op.op === 'unlink') return (row(op.from)?.team_id ?? null) === teamId && (row(op.to)?.team_id ?? null) === teamId;
  if (teamOf(op, row) !== teamId) return false;
  const to = movesTo(op, row);
  return to === undefined || to === teamId;
}

export function collabRight(op: Op, c: CollabCtx): CollabRight {
  let team = teamOf(op, c.row);
  let mine = !!team && c.teams.has(team);
  if (c.collab === 'independent') {
    if (op.op === 'link' || op.op === 'unlink') {
      const a = c.row(op.from)?.team_id ?? null, b = c.row(op.to)?.team_id ?? null;
      const inA = !!a && c.teams.has(a), inB = !!b && c.teams.has(b);
      const end = ownEnd(op);
      const ok = inA && inB ? true : end === 'to' ? inB : end === 'from' ? inA : false;
      if (!ok) return { verdict: 'deny', why: 'that link crosses into a walled part', team, walled: true };
      team = end === 'to' ? b : end === 'from' ? a : team;
      mine = true;
    } else if (!mine) return { verdict: 'deny', why: 'that part is walled off from your workspace', team, walled: true };
    else {
      const to = movesTo(op, c.row);
      if (to !== undefined && !(to && c.teams.has(to))) return { verdict: 'deny', why: 'that would move it out of your workspace', team, walled: true };
    }
  }
  const approver = c.approves;
  const at = mine ? team! : [...c.teams][0]!;
  const r = opRight(op, { role: approver && mine ? 'coordinator' : 'member', teamId: at, row: c.row, decides: approver && mine, othersLead: c.othersLead?.(at) });
  let verdict = r.verdict;
  // An approver takes the operator's acts of their own part (agreeing a requirement, submitting a paper, taking one back) while the item stays in it.
  if (approver && mine && verdict === 'propose' && op.op === 'upsert' && op.status !== undefined) {
    const cur = typeof op.key === 'string' && !op.key.endsWith('*') ? c.row(op.key) : undefined;
    const to = movesTo(op, c.row);
    if (cur && (to === undefined || to === cur.team_id) && cur.status !== op.status && isOperatorAct(cur.kind, cur.status, op.status)) verdict = 'apply';
  }
  return { verdict, why: verdict === 'apply' ? '' : r.why, team };
}
