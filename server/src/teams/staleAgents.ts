/**
 * Old agents with no PC (docs/checkout.md §2.1): members left behind by earlier moves that removed a PC and set the team up
 * again. Listed once on the team page; Remove archives them, which keeps their history and audit.
 */
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError, type Keys } from '../keys/keys.js';
import { peopleOf } from '../modules/people.js';

/** Task states that still need their assignee or reviewer. */
const OPEN_TASK = "('assigned','in_progress','in_review','changes_requested','blocked')";

/**
 * A stale agent: a member of the team, not archived, the operator's own (no owner, or this operator), with no key that is not
 * revoked (bound or not), no open task as assignee or reviewer, no open onboarding or recruit slot and no key handover not yet
 * picked up, and no open checkout or standing delegation.
 */
const staleSql = (db: Db): string => `SELECT a.id, a.label FROM team_members m JOIN agents a ON a.id=m.agent_id
  WHERE m.team_id=? AND m.removed_at IS NULL AND a.status<>'archived' AND COALESCE(${peopleOf(db).sql.agentOwner('a.id')}, ?2) = ?2
    AND NOT EXISTS (SELECT 1 FROM credentials c WHERE c.agent_id=a.id AND c.kind='session_key' AND c.status<>'revoked')
    AND NOT EXISTS (SELECT 1 FROM tasks t WHERE (t.assignee_agent_id=a.id OR t.reviewer_agent_id=a.id) AND t.status IN ${OPEN_TASK})
    AND NOT EXISTS (SELECT 1 FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id
      WHERE s.agent_id=a.id AND s.status IN ('waiting','issued') AND r.state IN ('submitted','needs_changes','approved'))
    AND NOT EXISTS (SELECT 1 FROM handouts h JOIN checkouts k ON k.id=h.checkout_id WHERE h.agent_id=a.id AND k.status IN ('collecting','ready','rendered','restoring'))
    AND NOT EXISTS (SELECT 1 FROM checkouts k WHERE k.scope='agent' AND k.agent_id=a.id AND k.released_at IS NULL AND k.status NOT IN ('cancelled','expired'))`;

export class StaleAgents {
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly audit: Audit) {}

  /** The team's old agents with no PC, by label. `operatorId` is the console user asking: only their own agents are offered. */
  list(teamId: string, operatorId: string | null): { id: string; label: string }[] {
    return this.db.prepare(`${staleSql(this.db)} ORDER BY a.label COLLATE NOCASE, a.id`).all(teamId, operatorId ?? '') as { id: string; label: string }[];
  }

  /**
   * Remove (archive) the named agents. Each is checked again first, in the same transaction: one that stopped being stale
   * refuses the whole call with `not_stale`. Each archived agent also leaves the team.
   */
  remove(teamId: string, agentIds: string[], actor: Actor): { removed: { id: string; label: string }[] } {
    if (!agentIds.length) throw new KeyError('invalid_argument', 'Name at least one agent.');
    const removed = tx(this.db, () => {
      const stale = new Map(this.list(teamId, actor.id).map((a) => [a.id, a]));
      const not = [...new Set(agentIds)].filter((id) => !stale.has(id));
      if (not.length) {
        throw new KeyError('not_stale', `${not.map((id) => this.keys.agent(id)?.label ?? id).join(', ')} ${not.length === 1 ? 'is' : 'are'} no longer an old agent with no PC. Open the team page again.`, { agents: not });
      }
      const out = [...new Set(agentIds)].map((id) => stale.get(id)!);
      const now = Date.now();
      for (const a of out) {
        this.keys.archiveAgent(a.id, actor);
        this.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=? AND removed_at IS NULL').run(now, teamId, a.id);
      }
      this.audit.event(actor, 'team.stale_removed', { kind: 'team', id: teamId }, { agents: out.map((a) => a.id) });
      return out;
    });
    return { removed };
  }
}
