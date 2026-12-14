/**
 * The module registry (modules design): one manifest per built-in module, in mount order. The hub's agent tools, admin
 * routes, background jobs and console nav are driven by it. Core (sign-in, PCs and the connector, keys, teams, tasks and
 * their attachments, messages and channels, directives, Checkout, Relay, audit, database health and the vault's blob
 * store) is not a module and is always on. A module is built in (builtin.ts) or loaded from a folder at start (loader.ts);
 * what it adds to core's lists is in `contributes` (contributions.ts).
 *
 * A module can be switched on and off while the hub runs (M2, modules/switch.ts). Everything a module has is mounted at
 * start whether it is on or not, and the switch only changes what answers:
 * - tools: registered for every module; a module that is off has them left out of the list, and a call answers
 *   module_disabled;
 * - routes: tagged with their module (route config `module`); one of a module that is off answers 404 module_disabled;
 * - jobs: only those of modules that are on run, except a job that protects data, which runs whatever the state;
 * - console: /api/me lists the modules, and the console hides the nav and screens of one that is off.
 * Where core calls into a module, it goes through an optional interface with a null fallback (fallbacks.ts). Data is never
 * touched by a switch: no table is dropped and no migration runs.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import type { OptionalModuleKit, OptionalModulePorts } from './fallbacks.js';
import type { TeamModules } from './teamModules.js';
import { contributionsOf, type ConnectorRoute, type Contributes, type Contributions } from './contributions.js';

/** The ids of the modules in this repository: core code names a module only by one of these. */
export type CoreModuleId = 'vault' | 'blueprint' | 'graph' | 'feedback' | 'designs' | 'assistant';
declare const external: unique symbol;
/** The id of a module loaded from a folder: any string, cast by the loader. */
export type ExternalModuleId = string & { readonly [external]: true };
export type ModuleId = CoreModuleId | ExternalModuleId;
/**
 * The version of the module interface (docs/architecture.md): the manifest and the module API (api.ts), the only core file a
 * module imports. A module built for another one is refused. Version 2: a module imports core through api.ts alone.
 * Version 3: agent links (People.agentLinks) replace the account module's own link records on People and in this API.
 */
export const MODULE_API = 3;
/** The version of the console module interface (window.conclave.moduleApi in public/app.js), sent to the console as console_api. */
export const CONSOLE_API = 1;
/** What the hub knows of a module it loaded from a folder. */
export interface ModuleSource { dir: string; hash: string }
/** Which modules a mount takes: the built-in ones, or those loaded from a folder. */
export type ModuleFrom = 'builtin' | 'folder';
/** A folder the hub did not load, and why. */
export interface RefusedModule { name: string; reason: string }

/**
 * Where a module's tools go in the tool list. Core registers its own tools and calls the registry at each stage, so the
 * list keeps one fixed order: within a stage, modules follow the registry's order.
 * - files: after the access tools (the vault's read tools);
 * - work: after the team and checkout tools (blueprint, vault writes and shares, graph);
 * - extras: after the channel and directive tools (feedback, and every folder module's).
 */
export type ToolStage = 'files' | 'work' | 'extras';
/** Where a module's job runs: once at start, or in the hub's upkeep round (every 30 s, after the core steps of that stage). */
export type JobStage = 'start' | 'upkeep';

type Out = { text: string; data: Record<string, unknown>; authorizedSecrets?: string[]; images?: { data: string; mimeType: string }[] };
export type Reg = (name: string, description: string, shape: z.ZodRawShape, needsToken: boolean, fn: (ctx: any, a: any) => Promise<Out>) => void;

/** What a module's tools get from the MCP server of one request (mcp/tools.ts). */
export interface ToolKit {
  reg: Reg;
  /** The hub's services, as mcp/tools.ts has them (McpDeps). */
  deps: any;
  ToolError: new (code: string, message: string, extra?: Record<string, unknown>) => Error;
  /** The per-agent message budget (message_send and the tools that post). */
  charge(credId: string): void;
  /** The messaging service with its link rules. */
  msgr: any;
  /** The canonical link if this session may read it now, else null (feedback links). */
  linkAccess(sess: unknown, link: string): string | null;
  /** Every tool registered on this server so far and after (feedback names a tool). */
  toolNames(): Set<string>;
  /** The MCP client's name and version, when it gave one. */
  client(): { name: string; version: string } | null;
  /** The hub's own zod, for a folder module's tool shapes. */
  z: typeof import('zod').z;
}

/** What a module's admin routes get (admin/api.ts): the scoped /api plugin, the admin deps, and who is acting. */
export interface RouteKit { api: FastifyInstance; d: any; actor: (req: FastifyRequest) => Actor }
/** What a module's hub-level routes and jobs get (app.ts): the Fastify instance and every service the hub built. */
export interface HubKit { fastify: FastifyInstance; hub: any }

/**
 * A sub-feature of a module. A bool setting that is off switches off what it names: tools (answer module_disabled and leave the
 * list), routes ("METHOD /path" or "/path"; a trailing * matches a prefix), console nav entries and screens. Code that cannot be
 * named by a route checks registry.featureOn(). `instructions` are lines agents get while it is on; `offLine` is said while it is off.
 */
/** A line for agents' instructions: for every role, or only for the roles named (a team role such as coordinator or worker). */
export type InstructionLine = string | { text: string; roles: string[] };
const lineFor = (l: InstructionLine, role?: string): string | null => (typeof l === 'string' ? l : !role || l.roles.includes(role) ? l.text : null);

export interface SettingSpec {
  type: 'bool' | 'number' | 'string'; default: boolean | number | string; label: string;
  /** One plain sentence for the Settings panel: what it adds. */
  help?: string;
  tools?: string[]; routes?: string[]; nav?: string[]; screens?: string[]; instructions?: InstructionLine[];
  /** What an agent is told when it is off ("Meeting notes are off: …"). */
  offLine?: string;
}
export interface NavEntry {
  /** The console's view id: the rail button (data-go), a section tab (data-go) or a member nav button (data-mu-nav). */
  id: string;
  label: string;
}
export interface JobSpec {
  id: string;
  /** What the job does, for the Modules screen and the operator. */
  title: string;
  stage: JobStage;
  /** A job that protects data (a deferred purge) keeps running while its module is off. */
  protectsData?: boolean;
  run(hub: any): void;
  /** Stops a job started at start: when the hub closes, or when its module goes off (unless it protects data). */
  stop?(hub: any): Promise<void> | void;
}
/**
 * One row a module adds to a PC page's Work on this machine card (docs/connector.md, "Work on this machine"): a machine hold,
 * a GPU lease. Ids only; core looks up the labels. `ends`: about for an estimate, fixed for an end the module enforces.
 */
export interface MachineWorkRow {
  source: 'hold' | 'lease';
  agent_id: string | null; team_id: string | null; task_id: string | null;
  what: string;
  started_at: number; reported_at: number | null;
  ends_at: number | null; ends: 'about' | 'fixed';
  ended_at: number | null;
}
/**
 * A module's part in Work on this machine. `resolve`: the machine id a name means when no machine has that name (such as
 * an SSH alias), for an agent of `team`; the module applies its own rules on which teams may name it. `rows`: its open
 * rows on the machine and those that ended since `since`.
 */
export interface MachineWorkProvider {
  resolve?(db: Db, name: string, team: string): string | null;
  rows?(db: Db, machine: string, since: number): MachineWorkRow[];
}

/** Work a module has in flight: while any count is above zero, the module can't go off (the preview lists it). */
export interface InFlight { label: string; count: number }

export interface ConsolePlacements {
  sidebar?: boolean;
  projectMenu?: boolean;
  memberRunLocation?: boolean;
  projectOverview?: boolean;
  settings?: boolean;
  memberProject?: import('./people.js').Component;
}

export interface ModuleManifest {
  /** Include the module's owned tables when this category of data is reset. */
  resetPart?: string;
  /** Names for its tables, singular and plural, when a reset preview says which kept records lose links ("2 widget records lose their agent"). */
  resetNames?: Readonly<Record<string, readonly [singular: string, plural: string]>>;
  afterReset?(db:Db,parts:readonly string[]):void;
  taskPanel?(db:Db,task:string): { label:string; detail:string }[];
  /** Work on this machine (docs/connector.md): rows the module adds to a PC page's card, and machine names it knows beyond core's. */
  machineWork?: MachineWorkProvider;
  /** Stored PC relationships that remain relevant even when a module's routes are switched off. */
  pcStorage?: {
    followsRemoval?: readonly string[];
    restrictsConnector?(db: Db, pc: string): boolean;
    removalWarning?(db:Db,pc:string): string | null;
    clearSoftReferences?(db: Db, pc: string): void;
  };
  projectStorage?: {
    names?: Readonly<Record<string, readonly [singular: string, plural: string]>>;
    beforeDelete?(db: Db, project: string): void;
  };
  /** The module interface it is built for (MODULE_API). */
  moduleApi: number;
  id: ModuleId;
  name: string;
  /** One or two sentences for the Modules screen. */
  summary: string;
  /** The tables that hold its data ("prefix_*" for a family); shown as a record count, never touched by a switch. */
  tables: string[];
  version: string;
  /** Modules this one needs on: it can't be on without them, and they can't go off while it is on. */
  dependsOn: ModuleId[];
  /** Sub-feature settings, changed with module.configure (none yet). */
  settings: Record<string, SettingSpec>;
  tools: { stage: ToolStage; register(k: ToolKit): void }[];
  /** Tools that put forward new work, refused to a coordinator whose team's way of working has it propose nothing (docs/team-dynamics.md). */
  proposeTools?: string[];
  /** Admin routes, mounted inside the scoped /api plugin; hub routes, mounted on the hub itself (connector-facing). */
  routes: { admin?(k: RouteKit): void; hub?(k: HubKit): void };
  console: { nav: NavEntry[]; screens: string[] };
  placements?: ConsolePlacements;
  /** Named console surfaces on which extensions can offer or render cards. */
  cardSurfaces?: { offers?: readonly string[]; uses?: readonly string[] };
  /** The module-owned console entry point. */
  consoleAsset?: URL;
  consoleStyle?: URL;
  /** The lines the module adds to agents' instructions while it is on (instructionText()). */
  instructions: InstructionLine[];
  /** The migrations that made its tables. Tables stay when a module is off; no migration runs on a switch. */
  migrations: string[];
  /** When provided, these are independent migrations shipped with the module. */
  migrationDirectory?: URL;
  /** Bounds of the pre-split core migrations for a module that shipped in that schema. */
  legacyMigrations?: { first: string; last: string };
  /** Optional services a bundled module supplies to core when it is registered. */
  setup?(kit: OptionalModuleKit): OptionalModulePorts;
  accounts?(kit: { db: import('../db/db.js').Db; audit: import('../audit/audit.js').Audit }): import('./people.js').People;
  jobs: JobSpec[];
  /** Open work that a switch off would strand (a booking, an upload); reads only. */
  inFlight?(db: any): InFlight[];
  /** Runs when the module is switched off: drops what must not happen later, once it is on again. */
  onOff?(hub: any): void;
  /** The module's entries in lists core keeps (contributions.ts). They exist while the module is loaded. */
  contributes?: Contributes;
  /** Off until an administrator switches it on. Without this a module is on unless it was switched off. */
  offByDefault?: boolean;
}

export const defineModule = (m: ModuleManifest): ModuleManifest => m;

/** The console files a module folder offers, as the hub serves them: console.js, and console.css only beside it. The folder
 * loader and the module test run (scripts/test-folder-modules.mjs) both take them from here. */
export function consoleFiles(dir: URL, has: (name: string) => boolean): Pick<ModuleManifest, 'consoleAsset' | 'consoleStyle'> {
  const script = has('console.js');
  return { consoleAsset: script ? new URL('console.js', dir) : undefined, consoleStyle: script && has('console.css') ? new URL('console.css', dir) : undefined };
}

/** A module's state as the console reads it (GET /api/me): its nav and screens, and whether it is on. */
export interface ModuleView { id: ModuleId; name: string; on: boolean; nav: string[]; screens: string[]; placements?: ConsolePlacements; cardSurfaces?: ModuleManifest['cardSurfaces']; /** Sub-features that are off (keys), with the nav and screens they hide. */ features_off: string[]; hidden_nav: string[]; hidden_screens: string[]; console_script?: true; console_style?: true; console_api?: number }

export const CORE_CARD_SURFACES = ['pc.detail', 'pc.compute', 'pc.overview', 'pc.tiles'] as const;

/** The answer of a tool or route of a sub-feature that is off. */
export const featureOff = (module: string, feature: string): KeyError =>
  new KeyError('module_disabled', `${feature} is off in the ${module} module on this hub, so this is not available. An administrator can switch it on under Hub settings → Modules → ${module} → Settings.`);

/** The answer of a tool, route or core call of a module that is off. */
export const moduleOff = (name: string): KeyError =>
  new KeyError('module_disabled', `The ${name} module is off on this hub, so this is not available. An administrator can switch it on under Hub settings → Modules.`);

export class ModuleRegistry {
  /** Names registered by the last MCP build, including core and optional module tools. */
  mcpTools?: { names: ReadonlySet<string>; tokenless: ReadonlySet<string> };
  private readonly on: Set<ModuleId>;
  /** The tool names each module registered (filled when an MCP server is built; every build registers the same). */
  private readonly toolsBy = new Map<ModuleId, string[]>();
  /** The first line of each tool's description, for the Modules screen. */
  private readonly toolLines = new Map<string, string>();
  /** The stored setting values of each module (over the defaults); set at start and on every configure. */
  private readonly values = new Map<ModuleId, Record<string, unknown>>();
  /** Every loaded module's entries in core's lists. */
  readonly contributions: Contributions;
  /** The modules loaded from a folder, and the folders refused (loader.ts). */
  readonly sources: ReadonlyMap<ModuleId, ModuleSource>;
  private readonly refusals: RefusedModule[];
  private accepted: readonly ModuleManifest[];
  get all(): readonly ModuleManifest[] { return this.accepted; }
  get refused(): readonly RefusedModule[] { return this.refusals; }
  constructor(all: readonly ModuleManifest[], enabled: Iterable<ModuleId> = all.map((m) => m.id), folder: { sources?: ReadonlyMap<ModuleId, ModuleSource>; refused?: readonly RefusedModule[] } = {}) {
    this.accepted = all;
    this.sources = folder.sources ?? new Map();
    this.refusals = [...(folder.refused ?? [])];
    this.contributions = contributionsOf(all);
    const ids = new Set(all.map((m) => m.id));
    if (ids.size !== all.length) throw new Error('Two modules share an id.');
    for (const m of all) for (const dep of m.dependsOn) if (!ids.has(dep)) throw new Error(`Module ${m.id} depends on ${dep}, which is not a module.`);
    this.on = new Set(enabled);
    for (const id of this.on) {
      const m = all.find((x) => x.id === id);
      if (!m) throw new Error(`No module ${id}.`);
      const off = m.dependsOn.filter((dep) => !this.on.has(dep));
      if (off.length) throw new Error(`Module ${id} needs ${off.join(', ')} on.`);
    }
  }
  /** Called only at startup, before mounting routes, registering tools or starting jobs. */
  refuseSetup(id: ModuleId, reason: string): void {
    const refused = new Set([id]);
    let previous = 0;
    while (previous !== refused.size) {
      previous = refused.size;
      for (const module of this.all) if (module.dependsOn.some((dependency) => refused.has(dependency))) refused.add(module.id);
    }
    this.accepted = this.all.filter((module) => !refused.has(module.id));
    for (const name of refused) {
      this.on.delete(name);
      this.refusals.push({ name, reason: name === id ? reason : `Service setup depends on the refused module ${id}.` });
    }
    Object.assign(this.contributions, contributionsOf(this.all));
  }
  /** The per-team override (M6, teamModules.ts); set by the hub at start. Without it no team overrides anything. */
  teamModules: TeamModules | null = null;
  /** The modules turned off for an agent by a live team of it (never the hub-wide switch, which isOn() answers). */
  offForAgent(agentId: string): Set<ModuleId> { return this.teamModules?.offForAgent(agentId) ?? new Set(); }
  /** The tools of those modules: left out of this agent's list. */
  offToolsForAgent(agentId: string): Set<string> { return new Set([...this.offForAgent(agentId)].flatMap((id) => this.toolsOf(id))); }
  /** Every module's tools that put forward new work (ModuleManifest.proposeTools). */
  proposeTools(): string[] { return this.all.flatMap((m) => m.proposeTools ?? []); }
  /** The module this tool belongs to, when a team of this agent has it off; null when the call may go on. */
  teamOffTool(tool: string, agentId: string): ModuleManifest | null {
    const off = this.offForAgent(agentId);
    if (!off.size) return null;
    for (const id of off) if (this.toolsOf(id).includes(tool)) return this.module(id) ?? null;
    return null;
  }
  module(id: string): ModuleManifest | undefined { return this.all.find((m) => m.id === id); }
  name(id: ModuleId): string { return this.module(id)?.name ?? id; }
  isOn(id: ModuleId): boolean { return this.on.has(id); }
  enabled(): ModuleManifest[] { return this.all.filter((m) => this.on.has(m.id)); }

  /**
   * Why this module can't be set to this state now, naming the module that blocks it, or null when it can. Off: no module
   * that is on may depend on it. On: every module it depends on must be on.
   */
  refusal(id: ModuleId, on: boolean): string | null {
    const m = this.module(id);
    if (!m) return `There is no module ${id}.`;
    if (on) {
      const need = m.dependsOn.filter((dep) => !this.on.has(dep)).map((dep) => this.name(dep));
      return need.length ? `${m.name} needs ${need.join(' and ')} on. Turn ${need.join(' and ')} on first.` : null;
    }
    const users = this.enabled().filter((x) => x.dependsOn.includes(id)).map((x) => x.name);
    return users.length ? `${m.name} can't go off while ${users.join(' and ')} ${users.length === 1 ? 'is' : 'are'} on, because ${users.length === 1 ? 'it needs' : 'they need'} ${m.name}. Turn ${users.join(' and ')} off first.` : null;
  }
  /** Sets one module's state after refusal() (the caller checks it and stores the state). */
  set(id: ModuleId, on: boolean): void {
    const why = this.refusal(id, on);
    if (why) throw new KeyError('invalid_state', why);
    if (on) this.on.add(id); else this.on.delete(id);
  }

  /**
   * Registers every module's tools for one stage, in registry order. A module that is off keeps its tools registered, so a
   * call is answered module_disabled instead of "tool not found"; offTools() names them so the list leaves them out. A folder
   * module's tools all go in the last stage, so a name core or a built-in module has is refused to it, not to them.
   */
  tools(stage: ToolStage, k: ToolKit): void {
    for (const m of this.all) for (const t of m.tools) {
      if ((this.sources.has(m.id) ? 'extras' : t.stage) !== stage) continue;
      const names: string[] = [];
      t.register({ ...k, reg: (name, description, shape, needsToken, fn) => {
        const line = description.split(/(?<=[.!?])\s/)[0]!.slice(0, 200);
        k.reg(name, description, shape, needsToken, async (ctx: any, a: any) => {
          if (!this.on.has(m.id)) throw new k.ToolError('module_disabled', moduleOff(m.name).message);
          const f = this.featureOfTool(m, name);
          if (f) throw new k.ToolError('module_disabled', featureOff(m.name, f.label).message);
          return fn(ctx, a);
        });
        names.push(name); // after the server took it: a name it refuses is not the module's
        this.toolLines.set(name, line);
      } });
      const seen = this.toolsBy.get(m.id) ?? [];
      this.toolsBy.set(m.id, [...new Set([...seen, ...names])]);
    }
  }
  toolLine(name: string): string { return this.toolLines.get(name) ?? ''; }
  /** The tool names a module registers; empty until an MCP server has been built (see knowsTools()). */
  toolsOf(id: ModuleId): string[] { return [...(this.toolsBy.get(id) ?? [])]; }
  /**
   * Whether a session of this agent lists a tool, by its module's `listsTools`: asked at most once per module for one
   * list, only for a module that is on; an error lists the tools.
   */
  toolListing(agentId: string, hub: unknown): (tool: string) => boolean {
    const asked = new Map<ModuleId, boolean>();
    return (tool) => {
      const m = this.all.find((x) => x.contributes?.listsTools && this.on.has(x.id) && this.toolsOf(x.id).includes(tool));
      if (!m) return true;
      if (!asked.has(m.id)) asked.set(m.id, (() => { try { return m.contributes!.listsTools!(hub, agentId) !== false; } catch { return true; } })());
      return asked.get(m.id)!;
    };
  }
  readOnlyTool(tool: string): boolean {
    return this.all.some((m) => this.on.has(m.id) && m.contributes?.tools?.readOnly?.includes(tool) && this.toolsOf(m.id).includes(tool));
  }
  knowsTools(): boolean { return this.toolsBy.size > 0 || this.all.every((m) => !m.tools.length); }
  /** The tools of the modules that are off: registered, but not listed. */
  offTools(): Set<string> {
    const off = new Set(this.all.filter((m) => !this.on.has(m.id)).flatMap((m) => this.toolsOf(m.id)));
    for (const m of this.enabled()) for (const k of this.featuresOff(m.id)) for (const t of m.settings[k]!.tools ?? []) off.add(t);
    return off;
  }

  /** Stores a module's setting values (the stored ones over the defaults). */
  setValues(id: ModuleId, v: Record<string, unknown>): void { this.values.set(id, { ...v }); }
  /** One setting's value now: the stored one if it has the declared type, else the default. */
  value(id: ModuleId, key: string): unknown {
    const s = this.module(id)?.settings[key];
    if (!s) return undefined;
    const v = this.values.get(id)?.[key];
    return typeof v === typeof s.default ? v : s.default;
  }
  /** Whether a yes/no sub-feature is on: false when its module is off, or the setting is off. */
  featureOn(id: ModuleId, key: string): boolean { return this.on.has(id) && this.value(id, key) !== false; }
  /** The yes/no settings of a module that is on and have been turned off. */
  featuresOff(id: ModuleId): string[] {
    const m = this.module(id);
    if (!m || !this.on.has(id)) return [];
    return Object.entries(m.settings).filter(([k, s]) => s.type === 'bool' && this.value(id, k) === false).map(([k]) => k);
  }
  private featureOfTool(m: ModuleManifest, tool: string): SettingSpec | undefined {
    return this.featuresOff(m.id).map((k) => m.settings[k]!).find((s) => s.tools?.includes(tool));
  }
  /** The feature of a module that is on and has been turned off, when this route belongs to it (by method and path). */
  featureOffFor(req: FastifyRequest): { module: ModuleId; label: string } | null {
    const id = (req.routeOptions?.config as { module?: ModuleId } | undefined)?.module, m = id ? this.module(id) : undefined;
    if (!m) return null;
    const url = req.routeOptions?.url ?? '', method = req.method.toUpperCase();
    for (const k of this.featuresOff(m.id)) {
      const s = m.settings[k]!;
      for (const r of s.routes ?? []) {
        const [meth, path] = r.includes(' ') ? [r.split(' ')[0]!, r.split(' ')[1]!] : ['', r];
        if (meth && meth !== method && !(meth === 'GET' && method === 'HEAD')) continue;
        if (path.endsWith('*') ? url.startsWith(path.slice(0, -1)) : url === path) return { module: m.id, label: s.label };
      }
    }
    return null;
  }
  /**
   * The lines added to agents' instructions, built only from what is on: each enabled module's lines and those of its enabled
   * sub-features, then one line naming what is off (modules with their tool names, and sub-features), so an agent does not try it.
   */
  instructionText(who: { role?: string; agentId?: string } = {}): string {
    const on: string[] = [], off: string[] = [], teamOff = who.agentId ? this.offForAgent(who.agentId) : new Set<ModuleId>();
    const add = (ls: InstructionLine[] | undefined) => { for (const l of ls ?? []) { const t = lineFor(l, who.role); if (t) on.push(t); } };
    for (const m of this.all) {
      const tools = this.toolsOf(m.id).length ? ` (tools ${this.toolsOf(m.id).join(', ')})` : '';
      // A module that is off until switched on was never offered to agents, so it is not named as turned off.
      if (!this.on.has(m.id)) { if (!m.offByDefault) off.push(`${m.name}${tools}`); continue; }
      if (teamOff.has(m.id)) { off.push(`${m.name}${tools}, off for your team`); continue; } // a team of this agent turned it off (M6)
      add(m.instructions);
      for (const [k, s] of Object.entries(m.settings)) {
        if (s.type !== 'bool') continue;
        if (this.value(m.id, k) === false) off.push(`${m.name}: ${s.offLine ?? s.label}${s.tools?.length ? ` (tools ${s.tools.join(', ')})` : ''}`);
        else add(s.instructions);
      }
    }
    return [...on, ...(off.length ? [`Turned off, do not use: ${off.join('; ')}.`] : [])].join('\n');
  }

  /**
   * Mounts every module's admin routes, each tagged with its module (route config `module`); the admin API's gate answers
   * 404 module_disabled for a module that is off. The tag is set by an onRoute hook while the module mounts. The built-in
   * modules mount among core's routes; a folder module only after all of them (`from: 'folder'`), so that a path already
   * taken fails the module's route and never core's. A folder module's own plugin sets its tag (loader.ts).
   */
  adminRoutes(k: RouteKit, from: ModuleFrom): void { this.mount(k.api, from, (m) => m.routes.admin?.(k)); }
  hubRoutes(k: HubKit, from: ModuleFrom): void { this.mount(k.fastify, from, (m) => m.routes.hub?.(k)); }
  /**
   * Mounts every module's connector routes (contributes.connectorRoutes), each tagged with its module like a hub route;
   * `route` adds one behind the connector's PC authentication (connector/http.ts).
   */
  connectorRoutes(f: FastifyInstance, from: ModuleFrom, route: (m: ModuleManifest, r: ConnectorRoute) => void): void {
    this.mount(f, from, (m) => { for (const r of m.contributes?.connectorRoutes ?? []) route(m, r); });
  }
  private mount(f: FastifyInstance, from: ModuleFrom, each: (m: ModuleManifest) => void): void {
    let current: ModuleId | null = null;
    f.addHook('onRoute', (r) => { if (current) r.config = { ...(r.config as object ?? {}), module: current } as never; });
    for (const m of this.all) {
      if (this.sources.has(m.id) !== (from === 'folder')) continue;
      current = m.id;
      try { each(m); } finally { current = null; }
    }
  }
  /** The module a route belongs to when it is off, from its config tag; null when the route may answer. */
  /** (a module that is off; for one of its sub-features that is off, see featureOffFor). A route tagged `answersWhenOff` (a connector route with whenOff) answers for itself. */
  offFor(req: FastifyRequest): ModuleId | null {
    const config = req.routeOptions?.config as { module?: ModuleId; answersWhenOff?: boolean } | undefined, id = config?.module;
    return id && !config?.answersWhenOff && this.module(id) && !this.on.has(id) ? id : null;
  }

  /** The jobs to run for one stage: those of modules that are on, and every job that protects data. */
  jobs(stage: JobStage): JobSpec[] { return this.all.flatMap((m) => m.jobs.filter((j) => j.stage === stage && (j.protectsData || this.on.has(m.id)))); }
  views(): ModuleView[] {
    return this.all.map((m) => {
      const fo = this.featuresOff(m.id);
      return { id: m.id, name: m.name, on: this.on.has(m.id), ...(m.consoleAsset ? { console_script: true as const, console_api: CONSOLE_API } : {}), ...(m.consoleStyle ? { console_style: true as const } : {}), nav: (m.placements?.sidebar === false || (m.consoleAsset && m.placements?.sidebar !== true) ? [] : m.console.nav).map((n) => n.id), screens: [...m.console.screens],
        ...(m.placements ? { placements: m.placements } : {}),
        ...(m.cardSurfaces ? { cardSurfaces: m.cardSurfaces } : {}),
        features_off: fo, hidden_nav: fo.flatMap((k) => m.settings[k]!.nav ?? []), hidden_screens: fo.flatMap((k) => m.settings[k]!.screens ?? []) };
    });
  }
}
