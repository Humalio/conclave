import { BASE_TOOLS } from '../policy/catalogue.js';
import { authorize, explicitlyDenied, type Cap, type Rule } from '../policy/engine.js';
import type { ModuleRegistry } from '../modules/registry.js';
import type { Teams } from '../teams/teams.js';
import type { Lockdown } from '../safety/lockdown.js';
import { ASSISTANT_TOOLS } from './assistantTools.js';

export const isAssistantTool = (name: string): boolean => (ASSISTANT_TOOLS as readonly string[]).includes(name);
export const TURN_DENIED = new Set(['session_login', 'setup_pc', 'setup_status']);

export function currentRules(rules: Rule[]): Rule[] {
  const now = Date.now();
  return rules.filter((r) => (r.not_before === undefined || r.not_before <= now) && (r.not_after === undefined || now < r.not_after));
}

/** Grant policy shared by invocation, discovery and the two permission inspectors. */
export function toolGrant(name: string, rules: Rule[], cap: Cap, withLinks: () => Rule[], tokenless: ReadonlySet<string>, defaults: readonly string[]) {
  const action = 'tool.invoke', resource = `tool:${name}`;
  if (tokenless.has(name) || (BASE_TOOLS as readonly string[]).includes(name)) {
    return { allowed: true, action, resource, source: 'base_tool', rule: null, reason: 'available without a tool grant' };
  }
  if (defaults.includes(name) || isAssistantTool(name)) {
    const denied = explicitlyDenied(rules, cap, action, resource);
    return { allowed: !denied, action, resource, source: 'default_tool', rule: null,
      reason: denied ? 'refused by an explicit deny rule' : 'available without an explicit allow rule' };
  }
  return authorize(withLinks(), cap, action, resource);
}

const fileWriteTools: Record<string, string> = {
  'fs.create': 'file_create', 'fs.update': 'file_update', 'fs.rename': 'file_rename', 'fs.delete': 'file_delete', 'fs.restore': 'file_restore',
};

/** One policy inspection. Workflow arguments, recipient consent and data-dependent checks still belong to the call. */
export function inspectPermission(action: string, resource: string, ctx: {
  rules: Rule[]; cap: Cap; withLinks: () => Rule[]; agentId: string | null; machineId: string | null; turn?: boolean;
  modules: ModuleRegistry; teams: Teams; lockdown: Lockdown; offersAssistant: () => boolean;
  unavailable?: (name: string, tokenless: boolean) => boolean;
}) {
  const { rules, cap, withLinks, agentId, machineId, modules, teams, lockdown } = ctx;
  const refused = (source: string, reason: string) => ({ allowed: false, action, resource, rule: null, source, reason });
  const name = resource.startsWith('tool:') ? resource.slice(5) : '';
  if (action === 'tool.invoke' && name && !name.includes('*')) {
    const inventory = modules.mcpTools;
    if (!inventory?.names.has(name)) return refused('unavailable', 'tool unavailable on this hub');
    const tokenless = inventory.tokenless.has(name), caller = tokenless ? null : agentId;
    const unavailable = ctx.unavailable ? ctx.unavailable(name, tokenless) : modules.offTools().has(name) || (caller && modules.teamOffTool(name, caller));
    if (unavailable) return refused('unavailable', 'tool unavailable on this hub or for this team');
    if (ctx.turn && TURN_DENIED.has(name)) return refused('turn_scope', 'a turn token cannot use this tool');
    const locked = lockdown.blocks(name, caller, machineId);
    if (locked) return refused('lockdown', locked);
    if (isAssistantTool(name) && !ctx.offersAssistant()) return refused('role', 'the Assistant role is required');
    return toolGrant(name, rules, cap, withLinks, inventory.tokenless, modules.contributions.defaultTools);
  }
  const write = resource.startsWith('path:') && fileWriteTools[action];
  if (write) {
    const locked = lockdown.blocks(write, agentId, machineId);
    if (locked) return refused('lockdown', locked);
  }
  const decision = authorize(resource.startsWith('agent:') || resource.startsWith('tool:') ? withLinks() : rules, cap, action, resource, { isPaused: teams.policyHold });
  if (write && decision.allowed && agentId && teams.teamsOf(agentId).some((t) => t.status === 'paused')) return refused('paused', 'the team is paused');
  return decision;
}
