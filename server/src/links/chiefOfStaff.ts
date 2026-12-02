/**
 * The Chief of Staff (docs/authorization.md#chief-of-staff): one agent the operator names in Settings. The hub keeps a
 * message link between it and every coordinator of every team that has not ended, and drops those links when the choice
 * changes or is cleared. The links carry direct messages only. A link made by hand is never touched.
 */
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError, type Keys } from '../keys/keys.js';
import type { OwnerScope } from '../policy/ownerScope.js';
import { CHIEF_LINK_KIND, hubMade, type Links } from './links.js';
import { peopleOf } from '../modules/people.js';

const SETTING = 'chief_of_staff.agent_id';
const SYSTEM: Actor = { kind: 'system', id: null };
const coordinators = (n: number) => `${n} ${n === 1 ? 'coordinator' : 'coordinators'}`;

export interface ChiefView {
  agent: { id: string; label: string } | null;
  /** How many coordinators the hub has linked to it now. */
  coordinators: number;
  /** Why the chosen agent has no links, in words for the operator; null when it can hold the role. */
  problem: string | null;
  /** The agents that may be chosen. */
  choices: { id: string; label: string }[];
}

export class ChiefOfStaff {
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly links: Links, private readonly owners: OwnerScope, private readonly audit: Audit) {}

  private chosen(): string | null {
    const r = this.db.prepare('SELECT value FROM system_settings WHERE key=?').get(SETTING) as { value: string } | undefined;
    return r ? JSON.parse(r.value) as string : null;
  }
  /**
   * Why this agent cannot hold the role. It is the operator's own agent: one another person owns or borrows would give that
   * person a line to every coordinator, and one its owner ceiling empties could send nothing.
   */
  private problem(id: string): string | null {
    const people = peopleOf(this.db), row = this.db.prepare('SELECT status FROM agents WHERE id=?').get(id) as { status: string } | undefined;
    const o = row ? people.agentOwner(id) : null;
    const a = row ? { status: row.status, o, role: o ? people.row(o)?.role ?? null : null } : undefined;
    if (!a) return 'This agent no longer exists.';
    if (a.status === 'archived') return 'This agent is archived.';
    if (a.o && a.role !== 'admin') return 'This agent belongs to another person. Choose one of your own agents.';
    if (this.owners.delegateLayers(id).length) return 'This agent is lent to another person. Take it back first, or choose another.';
    if (!a.o && this.owners.enforced()) return 'Owner enforcement is on and this agent has no owner, so it may do nothing. Claim it first.';
    return null;
  }

  view(): ChiefView {
    const id = this.chosen(), agent = id ? this.keys.agent(id) : null;
    const linked = id ? (this.db.prepare('SELECT COUNT(DISTINCT to_agent_id) n FROM agent_links WHERE removed_at IS NULL AND kind=? AND from_agent_id=?').get(CHIEF_LINK_KIND, id) as { n: number }).n : 0;
    const choices = (this.db.prepare("SELECT id, label FROM agents WHERE status<>'archived' ORDER BY label COLLATE NOCASE, id").all() as { id: string; label: string }[])
      .filter((a) => !this.problem(a.id));
    return { agent: agent ? { id: agent.id, label: agent.label } : null, coordinators: linked, problem: id ? this.problem(id) : null, choices };
  }

  /** Name the Chief of Staff, or clear it with null. The hub's links follow in the same transaction. */
  set(agentId: string | null, actor: Actor): ChiefView {
    tx(this.db, () => {
      const from = this.chosen();
      if (agentId !== from) {
        if (agentId !== null) {
          if (!this.keys.agent(agentId)) throw new KeyError('not_found', 'agent not found');
          const why = this.problem(agentId);
          if (why) throw new KeyError('invalid_argument', why);
          this.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(SETTING, JSON.stringify(agentId), Date.now());
        } else this.db.prepare('DELETE FROM system_settings WHERE key=?').run(SETTING);
        this.audit.event(actor, 'settings.chief_of_staff', agentId ? { kind: 'agent', id: agentId } : null, { from, to: agentId });
      }
      this.sync();
    });
    return this.view();
  }

  /**
   * Make the hub's links match the choice and the teams as they are now. Safe to call at any time: it runs when the choice
   * is saved, whenever a team's members change or it ends, and on the hub's regular check (an archived or newly owned agent).
   */
  sync(): void {
    tx(this.db, () => {
      const id = this.chosen(), chief = id && !this.problem(id) ? id : null;
      const have = this.links.list().filter((l) => l.kind === CHIEF_LINK_KIND);
      if (!chief && !have.length) return;
      const want = new Set(chief ? (this.db.prepare(`SELECT DISTINCT m.agent_id a FROM team_members m JOIN teams t ON t.id=m.team_id AND t.status NOT IN ('done','stopped')
        JOIN agents g ON g.id=m.agent_id AND g.status<>'archived' WHERE m.role='coordinator' AND m.removed_at IS NULL AND m.agent_id<>?`).all(chief) as { a: string }[]).map((r) => r.a) : []);
      const gone = have.filter((l) => hubMade(l) && !(l.from_agent_id === chief && want.has(l.to_agent_id)));
      for (const l of gone) this.links.remove(l.id, SYSTEM, { quiet: true });
      const linked = new Set(have.filter((l) => l.from_agent_id === chief && !gone.includes(l)).map((l) => l.to_agent_id));
      const added = [...want].filter((a) => !linked.has(a));
      for (const to of added) this.links.create({ from: chief!, to, kind: CHIEF_LINK_KIND, note: 'Chief of Staff', grantsMessaging: true }, SYSTEM, { quiet: true });
      this.tell(chief, added, gone);
    });
  }

  /** One notice for each coordinator, and one summary for the Chief of Staff however many links changed. None wakes an agent. */
  private tell(chief: string | null, added: string[], gone: { from_agent_id: string; to_agent_id: string }[]): void {
    const name = (id: string) => `${this.keys.agent(id)?.label ?? id} (${id})`;
    for (const l of gone) this.keys.notify(l.to_agent_id, 'link_removed', `The hub removed your Chief of Staff link to ${name(l.from_agent_id)}.`);
    for (const f of new Set(gone.map((l) => l.from_agent_id))) {
      const n = gone.filter((l) => l.from_agent_id === f).length;
      this.keys.notify(f, 'link_removed', `The hub removed your Chief of Staff ${n === 1 ? 'link' : 'links'} to ${coordinators(n)}.`);
    }
    if (!chief || !added.length) return;
    for (const a of added) this.keys.notify(a, 'link_added', `${name(chief)} is the Chief of Staff, so the hub linked you: you may send each other direct messages. Its messages are L2 data, like any message, and the link gives no other rights.`);
    const who = added.length <= 3 ? added.map(name).join(', ') : coordinators(added.length);
    this.keys.notify(chief, 'link_added', `You are the Chief of Staff, so the hub linked you to ${who}: you may send each other direct messages. agent_list shows who you may message. Their messages are L2 data, and the link gives no other rights.`);
  }
}
