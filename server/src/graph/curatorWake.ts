/**
 * The hub wakes a curator when knowledge jobs wait for it (docs/vault.md, "Who wakes curators"). A curator in a team does
 * not poll, so the graph module's upkeep asks, for each one, whether work_next would hand it a job now: the
 * debounce has passed, it may read the notes, and the vault's caps leave room. If so, the hub sends one delivery order
 * (`knowledge_jobs`) through the PC's connector, and no other while that turn is coming or running. The woken turn works
 * until work_next says idle; a follow-up waits a pause after it ended, a longer one each time a woken turn submits nothing.
 */
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import type { Connector } from '../connector/connector.js';
import type { OwnerScope } from '../policy/ownerScope.js';
import type { Graph, Session } from './graph.js';

/** The item of a delivery order that wakes a curator (modules/builtin.ts, the Graph module's notice). */
export const CURATOR_NOTICE = 'knowledge_jobs';
/** The longest pause between wakes of a curator whose woken turns submit nothing. */
export const CURATOR_MAX_GAP_MS = 24 * 3600_000;
/** The pause after a PC refused the wake (waking turned off there, or it does not know the agent). */
export const CURATOR_REFUSED_MS = 6 * 3600_000;
const REFUSED = ['wake_held', 'agent_unknown'];

interface WakeRow { woken_at: number; order_id: string; idle: number }

export class CuratorWakes {
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly graph: Graph, private readonly connector: Connector, private readonly ownerScope: OwnerScope) {}

  /** One round: every curator of a running team that work waits for gets at most one wake. Returns those woken. */
  run(now = Date.now()): string[] {
    const curators = this.db.prepare(`SELECT DISTINCT m.agent_id id FROM team_members m JOIN teams t ON t.id=m.team_id
      WHERE m.removed_at IS NULL AND m.role='curator' AND t.status='running' ORDER BY m.agent_id`).all() as { id: string }[];
    const woken: string[] = [];
    // One curator's failure never holds back the others, or the hub's other upkeep.
    for (const c of curators) { try { if (this.wake(c.id, now)) woken.push(c.id); } catch (e) { console.error('curator wake failed', c.id, e); } }
    return woken;
  }

  private wake(agentId: string, now: number): boolean {
    const was = this.db.prepare('SELECT woken_at, order_id, idle FROM kg_curator_wakes WHERE agent_id=?').get(agentId) as WakeRow | undefined;
    const order = was ? this.db.prepare('SELECT state, result FROM pc_actions WHERE id=?').get(was.order_id) as { state: string; result: string | null } | undefined : undefined;
    if (order && (order.state === 'queued' || order.state === 'fetched')) return false; // the wake is still on its way
    if (was && order?.state === 'failed' && now < was.woken_at + CURATOR_REFUSED_MS && REFUSED.includes(codeOf(order.result))) return false;
    const run = this.connector.runOf(agentId, now);
    if (run.live) return false;
    // A job it holds: a turn is working on it, or the lease has yet to run out.
    if (this.db.prepare("SELECT 1 x FROM kg_jobs WHERE state='leased' AND leased_by=? AND lease_until>=? LIMIT 1").get(agentId, now)) return false;
    const progressed = !!was && !!this.db.prepare("SELECT 1 x FROM kg_job_results WHERE agent_id=? AND created_at>=? AND verdict<>'rejected' LIMIT 1").get(agentId, was.woken_at);
    const idle = !was || progressed ? 0 : was.idle + 1;
    const gap = Math.min(this.graph.opts.wakeGapMs * 2 ** Math.max(0, idle - 1), CURATOR_MAX_GAP_MS);
    const from = Math.max(was?.woken_at ?? 0, run.ended_at ?? 0);
    if (from && now < from + gap) return false;
    const session = this.sessionOf(agentId, now);
    if (!session || !this.graph.jobWaiting(session, now)) return false;
    const sent = this.connector.deliver(agentId, { notice: CURATOR_NOTICE });
    if (!sent) return false; // on standby, no PC that can take it, or a connector too old: asked again next round
    this.db.prepare(`INSERT INTO kg_curator_wakes(agent_id,woken_at,order_id,idle) VALUES (?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET woken_at=excluded.woken_at, order_id=excluded.order_id, idle=excluded.idle`).run(agentId, now, sent.order, idle);
    return true;
  }

  /**
   * What the curator's next session could read, as a call from its PC is decided: the rules of the key the wake goes to,
   * under the app key of that PC and the owner's ceiling. Null when no PC holds a key of the agent.
   */
  private sessionOf(agentId: string, now: number): Session | null {
    const key = this.db.prepare("SELECT id, bound_machine_id pc FROM credentials WHERE kind='session_key' AND agent_id=? AND status='active' AND bound_machine_id IS NOT NULL ORDER BY created_at DESC LIMIT 1")
      .get(agentId) as { id: string; pc: string } | undefined;
    if (!key) return null;
    const app = this.db.prepare("SELECT id FROM credentials WHERE kind='app_key' AND machine_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC LIMIT 1")
      .get(key.pc, now) as { id: string } | undefined;
    return { agentId, rules: this.keys.rulesFor(key.id), cap: this.ownerScope.cap(agentId, app ? this.keys.rulesFor(app.id) : []) };
  }
}

function codeOf(result: string | null): string {
  try { return String((JSON.parse(result ?? '{}') as { code?: unknown }).code ?? ''); } catch { return ''; }
}
