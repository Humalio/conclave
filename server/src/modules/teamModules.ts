/**
 * The per-team override of a module (modules design, M6). A module the hub has on can, for one team, be left at "inherit"
 * (the default: the team follows the hub) or set to "off". The members of a team that has a module off lose its tools in
 * their list, a call to one answers `module_disabled`, and the module's instruction lines are left out of what they are
 * given; the rest of the hub, and every other team, are unchanged. Data is never touched.
 *
 * Only "off" is stored (team_modules, one row per team and module); no row is inherit. A team can only turn off what the
 * hub allows: a module that is off on the hub is off for every team already, and a team cannot turn one back on.
 *
 * An agent that belongs to several live teams loses a module if ANY of them has it off: a tool call does not say which
 * team it is for, so the stricter reading is the safe one.
 */
import type { Db } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { ModuleId, ModuleRegistry } from './registry.js';

export type TeamModuleMode = 'inherit' | 'off';
export interface TeamModuleRow { id: ModuleId; name: string; summary: string; hub_on: boolean; mode: TeamModuleMode; on: boolean; tools: number }

export class TeamModules {
  constructor(private readonly d: { db: Db; audit: Audit; modules: ModuleRegistry; teamExists(id: string): boolean; members(teamId: string): string[]; notify(agentId: string, kind: string, text: string): void; /** Builds one MCP server so the registry learns its tool names (the module switch's probe). */ probeTools?: () => void }) {}

  /** The modules a team has turned off. */
  offFor(teamId: string): Set<ModuleId> {
    return new Set((this.d.db.prepare('SELECT module_id FROM team_modules WHERE team_id=?').all(teamId) as { module_id: ModuleId }[]).map((r) => r.module_id));
  }

  /** The modules turned off for an agent: those a live team it belongs to has off. */
  offForAgent(agentId: string): Set<ModuleId> {
    return new Set((this.d.db.prepare(`SELECT DISTINCT x.module_id FROM team_modules x
      JOIN teams t ON t.id=x.team_id AND t.status NOT IN ('done','stopped')
      JOIN team_members m ON m.team_id=x.team_id AND m.agent_id=? AND m.removed_at IS NULL`).all(agentId) as { module_id: ModuleId }[]).map((r) => r.module_id));
  }

  /** Every module with its hub state, the team's choice and what the team gets. */
  list(teamId: string): TeamModuleRow[] {
    this.must(teamId);
    const off = this.offFor(teamId), reg = this.d.modules;
    if (!reg.knowsTools()) this.d.probeTools?.();
    return reg.all.map((m) => ({ id: m.id, name: m.name, summary: m.summary, hub_on: reg.isOn(m.id), mode: off.has(m.id) ? 'off' : 'inherit', on: reg.isOn(m.id) && !off.has(m.id), tools: reg.toolsOf(m.id).length }));
  }

  /** Why a module can't be turned off for this team (a module that needs it is on for the team), or null. */
  refusal(teamId: string, id: ModuleId): string | null {
    const m = this.d.modules.module(id);
    if (!m) return `There is no module ${id}.`;
    if (!this.d.modules.isOn(id)) return `${m.name} is off on this hub, so it is off for every team already. An administrator can switch it on under Hub settings → Modules.`;
    const off = this.offFor(teamId);
    const users = this.d.modules.enabled().filter((x) => x.dependsOn.includes(id) && !off.has(x.id)).map((x) => x.name);
    return users.length ? `${m.name} can't be turned off for this team while ${users.join(' and ')} ${users.length === 1 ? 'is' : 'are'} on for it, because ${users.length === 1 ? 'it needs' : 'they need'} ${m.name}. Turn ${users.join(' and ')} off for the team first.` : null;
  }

  set(teamId: string, id: string, mode: TeamModuleMode, actor: Actor): TeamModuleRow[] {
    this.must(teamId);
    const m = this.d.modules.module(id);
    if (!m) throw new KeyError('not_found', `There is no module ${id}.`);
    const before = this.offFor(teamId).has(m.id) ? 'off' : 'inherit';
    if (before === mode) return this.list(teamId);
    if (mode === 'off') { const why = this.refusal(teamId, m.id); if (why) throw new KeyError('invalid_state', why); }
    else {
      // Back to inherit: a module that needs this one can't stay on for the team while this one is off, so inherit is refused if a module it depends on is still off for the team.
      const off = this.offFor(teamId), blockers = m.dependsOn.filter((dep) => off.has(dep)).map((dep) => this.d.modules.name(dep));
      if (blockers.length) throw new KeyError('invalid_state', `${m.name} needs ${blockers.join(' and ')}, which ${blockers.length === 1 ? 'is' : 'are'} off for this team. Turn ${blockers.join(' and ')} back to inherit first.`);
    }
    const now = Date.now(), by = actor.id ?? actor.kind;
    if (mode === 'off') this.d.db.prepare('INSERT OR REPLACE INTO team_modules(team_id,module_id,mode,updated_at,updated_by) VALUES (?,?,?,?,?)').run(teamId, m.id, 'off', now, by);
    else this.d.db.prepare('DELETE FROM team_modules WHERE team_id=? AND module_id=?').run(teamId, m.id);
    this.d.audit.event(actor, 'module.team_configure', { kind: 'team', id: teamId }, { module: m.id, name: m.name, from: before, to: mode });
    if (!this.d.modules.knowsTools()) this.d.probeTools?.();
    const tools = this.d.modules.toolsOf(m.id);
    const body = mode === 'off'
      ? `The administrator turned the ${m.name} module off for your team.${tools.length ? ` Its tools (${tools.join(', ')})` : ' Its tools'} are gone from your list from your next turn; its data is kept. Don't work around it: tell your coordinator if your task needs it.`
      : `The administrator turned the ${m.name} module back on for your team (it follows the hub again).${tools.length ? ` Its tools (${tools.join(', ')})` : ' Its tools'} are back in your list from your next turn.`;
    for (const a of this.d.members(teamId)) { try { this.d.notify(a, 'module_changed', body); } catch { /* a notice never blocks the change */ } }
    return this.list(teamId);
  }

  private must(teamId: string): void { if (!this.d.teamExists(teamId)) throw new KeyError('not_found', 'team not found'); }
}
