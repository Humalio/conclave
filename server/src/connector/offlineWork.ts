/**
 * A PC whose connector stopped checking in while its agents hold work (docs/connector.md, "A PC offline with work"): which
 * turns count. One place for both sides of the alert: Connector.tick raises it, and SETTLES (audit.ts) closes it, so the
 * two never disagree.
 */
import { heldByLockdown } from '../teams/turns.js';

export const OFFLINE_ALERT = 'pc_offline_with_work';
/** A PC offline longer than this while its agents hold work raises the alert. */
export const OFFLINE_ALERT_MS = 10 * 60_000;

/**
 * SQL: the open turns that wait on an agent of the PC `pc` (a column or a parameter). An agent's PC is the one its newest
 * active session key is bound to (as in deliveryWhy). Turns of a team that is not running, of an away member and of a
 * member under an operator lockdown wait on nobody's PC.
 */
export const waitingTurns = (pc: string): string => `FROM task_turns u
  JOIN teams t ON t.id=u.team_id AND t.status='running'
  JOIN team_members m ON m.team_id=u.team_id AND m.agent_id=u.holder_agent_id AND m.removed_at IS NULL
  WHERE u.closed_at IS NULL AND COALESCE(m.away_until,0) <= unixepoch()*1000 AND NOT ${heldByLockdown('m.team_id', 'm.agent_id', 'm.credential_id')}
    AND (SELECT c.bound_machine_id FROM credentials c WHERE c.kind='session_key' AND c.agent_id=u.holder_agent_id AND c.status='active'
      ORDER BY c.created_at DESC LIMIT 1)=${pc}`;

/** SQL: the PC `pc` is one the hub expects to check in: active, and not disconnected from this hub. */
export const expected = (pc: string): string => `EXISTS (SELECT 1 FROM machines p WHERE p.id=${pc} AND p.status='active')
  AND NOT EXISTS (SELECT 1 FROM pc_actions d WHERE d.machine_id=${pc} AND d.kind='disconnect' AND d.ended_at IS NULL)`;
