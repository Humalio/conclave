/**
 * Calls from core into a module (modules design, spec review change 4): each goes through an optional interface, and when
 * the module is off core gets the null implementation here and keeps working. A module can be switched while the hub runs,
 * so app.ts wires a switched() view that picks the real service or the fallback on every call.
 */
import type { Blueprint } from '../blueprint/blueprint.js';
import type { Audit } from '../audit/audit.js';
import type { IdeaAttachHook } from '../channels/channels.js';
import type { Connector } from '../connector/connector.js';
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import type { LeakGuard } from '../guard/leakGuard.js';
import type { Lockdown } from '../safety/lockdown.js';
import type { TaskAttachments } from '../shares/taskAttachments.js';
import type { Teams } from '../teams/teams.js';
import type { VaultStore } from '../vault/store.js';
import { moduleOff, type ModuleId, type ModuleRegistry } from './registry.js';

const off = (name: string) => moduleOff(name);

/** What teams ask of Blueprint: a team's project, and the status, plan and refine requests that live there. */
export type TeamsBlueprint = Pick<Blueprint, 'soleTeam' | 'keepsProjectLevel' | 'releaseLead' | 'projectOfTeam' | 'ensureTeamProject' | 'requestReport' | 'requestPlan' | 'requestRefine' | 'openRefineOf'>;
/** Blueprint off: no team owns a whole project or its project-level items, no project is made, and a request for a report or plan is refused plainly. */
export const NO_BLUEPRINT_FOR_TEAMS: TeamsBlueprint = {
  soleTeam: () => null,
  keepsProjectLevel: () => false,
  releaseLead: () => {},
  projectOfTeam: () => undefined,
  ensureTeamProject: () => { throw off('Blueprint'); },
  requestReport: () => { throw off('Blueprint'); },
  requestPlan: () => { throw off('Blueprint'); },
  requestRefine: () => { throw off('Blueprint'); },
  openRefineOf: () => undefined,
};

/** What decisions ask of Blueprint: record an answer as a decision entry, clear an unclear mark, find a question's design. */
export type DecisionsBlueprint = Pick<Blueprint, 'recordDecision' | 'clarify' | 'designOf'>;
/** Blueprint off: decisions are kept in the hub only, with nothing written to a blueprint and no design to review. */
export const NO_BLUEPRINT_FOR_DECISIONS: DecisionsBlueprint = {
  recordDecision: () => null,
  clarify: () => null,
  designOf: () => null,
};

/** What the PC check-in gives Hardware: a compute machine's samples. */
export const SAMPLE_MAX = 120;
export interface GpuIn { util_pct: number; mem_used_gb: number; mem_total_gb: number }
export interface SampleIn { at: number; cpu_pct: number; cpu_count?: number; mem_used_gb: number; mem_total_gb: number; gpus?: GpuIn[] }
export interface HardwareCheckin {
  ingest(machineId: string, samples: SampleIn[]): { accepted: number; duplicates: number; skewed: number };
}
/** Hardware off: the check-in accepts the samples and drops them, so a connector that measures never sees an error. */
export const NO_HARDWARE_CHECKIN: HardwareCheckin = {
  ingest: () => ({ accepted: 0, duplicates: 0, skewed: 0 }),
};

export interface HardwarePort extends HardwareCheckin { offers(agentId: string): boolean }
export const NO_HARDWARE: HardwarePort = { ...NO_HARDWARE_CHECKIN, offers: () => false };

export interface SkillsConnectorPort {
  download(machineId: string, agents: Set<string>, agentId: string, skillId: string, version: number, path: string): Promise<{ bytes: Buffer; sha256: string } | { error: 'skill_not_assigned' | 'stale_manifest' | 'not_found'; message: string }>;
  report(machineId: string, agents: Set<string>, events: { agent_id: string; skill_id: string; version: number; state: 'installed' | 'removed' | 'quarantined' | 'refused'; reason?: string; files?: string[] }[]): unknown;
}
export interface SkillsNeedsPort {
  quarantined(): { skill_id: string; name: string; project_id: string; machine_id: string; agent_id: string; agent: string; version: number; files: string[]; reported_at: number; restore_at: number | null }[];
  suggestions?: { open(): { id: string; name: string; project_id: string; new_skill: boolean; agent: { label: string }; task: { team_id: string } | null; note: string; changes: { added: number; changed: number; removed: number }; created_at: number }[] };
}

export interface SkillsPort extends SkillsConnectorPort, SkillsNeedsPort {
  manifest(machineId: string, agents: string[], locked: boolean): unknown;
}

export interface OptionalModulePorts {
  hardware?: HardwarePort;
  skills?: SkillsPort;
  ideaAttach?: IdeaAttachHook;
  services?: Readonly<Record<string, unknown>>;
  /** Factories for services whose permissions or records depend on the consuming module. */
  scopedServices?: Readonly<Record<string, (consumer: ModuleId) => unknown>>;
}

export interface OptionalModuleKit {
  config: Pick<import('../config.js').Config,'dataDir'|'vaultDir'|'publicUrl'|'demoMode'>;
  db: Db; keys: Keys; audit: Audit; guard: LeakGuard; connector: Connector; teams: Teams;
  store: VaultStore; lockdown: Lockdown; taskAttachments: TaskAttachments; modules: ModuleRegistry;
  requireService<T>(provider: ModuleId, name: string): T;
}

export function optionalModulePorts(kit: Omit<OptionalModuleKit, 'requireService'>): OptionalModulePorts {
  const ports: OptionalModulePorts = {};
  const published = new Map<ModuleId, Pick<OptionalModulePorts, 'services' | 'scopedServices'>>();
  const pending = new Map(kit.modules.all.map((module) => [module.id, module]));
  while (pending.size) {
    for (const id of pending.keys()) if (!kit.modules.module(id)) pending.delete(id);
    if (!pending.size) break;
    const next = [...pending.values()].find((module) => module.dependsOn.every((id) => !pending.has(id)));
    if (!next) {
      const blocked = [...pending.keys()].find((id) => kit.modules.sources.has(id));
      if (!blocked) throw new Error('Built-in module services have a dependency cycle.');
      kit.modules.refuseSetup(blocked, 'Service setup is blocked by a dependency cycle.');
      continue;
    }
    pending.delete(next.id);
    try {
      if (!next.setup) continue;
      const { services, scopedServices, ...corePorts } = next.setup({
        ...kit,
        requireService<T>(provider: ModuleId, name: string): T {
          if (!next.dependsOn.includes(provider)) throw new Error(`Undeclared service dependency: ${provider}.`);
          const available = published.get(provider);
          if (available?.scopedServices && Object.hasOwn(available.scopedServices, name)) {
            return available.scopedServices[name]!(next.id) as T;
          }
          if (available?.services && Object.hasOwn(available.services, name)) return available.services[name] as T;
          throw new Error(`Required service is unavailable: ${provider}/${name}.`);
        },
      });
      if (scopedServices && services && Object.keys(scopedServices).some((name) => Object.hasOwn(services, name))) {
        throw new Error('A service name cannot be both shared and scoped.');
      }
      if (services || scopedServices) published.set(next.id, { services, scopedServices });
      Object.assign(ports, corePorts);
    } catch (error) {
      if (!kit.modules.sources.has(next.id)) throw error;
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);
      kit.modules.refuseSetup(next.id, `Service setup failed: ${reason}`);
    }
  }
  return ports;
}

/**
 * The real service while the module is on and the fallback while it is off, chosen on every call, so a switch applies at
 * once without rewiring core. Only the fallback's members are reachable.
 */
export function switched<T extends object>(modules: ModuleRegistry, id: ModuleId, real: T | undefined, fallback: T): T {
  return new Proxy(fallback, {
    get(_t, key) {
      if (!Object.hasOwn(fallback, key)) return undefined;
      const target = modules.isOn(id) ? (real ?? fallback) : fallback;
      const v = (target as Record<PropertyKey, unknown>)[key];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Find retained PC references whose tables have the given marker column. */
export function retainedPcReference(db: Db, marker: string): (pc: string) => boolean {
  const relations = db.prepare(`SELECT s.name FROM sqlite_schema s WHERE s.type='table'
    AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(s.name) fk WHERE fk."table"='machines' AND fk."from"='machine_id')
    AND EXISTS (SELECT 1 FROM pragma_table_info(s.name) c WHERE c.name=?)`)
    .all(marker) as { name: string }[];
  const queries = relations.map(({ name }) =>
    db.prepare('SELECT 1 FROM "' + name.replaceAll('"', '""') + '" WHERE machine_id=? LIMIT 1'));
  return (pc) => queries.some((query) => !!query.get(pc));
}
