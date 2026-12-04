/**
 * Contribution points (docs/architecture.md, "What the manifest holds"): core's lists hold core's own entries, and a loaded
 * module adds its own through its manifest's `contributes`. An entry of a module that is not loaded does not exist.
 * Switching a loaded module off removes nothing here: the switch changes what answers (modules/registry.ts).
 *
 * The merge is per registry (never global state), so each hub reads only the modules it loaded.
 */
import { declareAuditActions, type AuditEntry } from '../audit/categories.js';
import type { Db } from '../db/db.js';
import type { Actor } from '../audit/audit.js';
import type { Scope } from '../admin/scopes.js';
import type { AssistantTag } from '../admin/assistantTags.js';
import type { CardState } from '../assistant/cards.js';
import type { AssistantThing } from '../assistant/things.js';
import type { AwareRow, NeedsRow, Tier } from '../admin/needsYou.js';
import { DEFAULT_TOOLS, GRANTED_TOOLS } from '../policy/catalogue.js';

/** A Needs you row kind: its tier, its main action (an action id, or why there is no one-click one) and its why line. */
export interface NeedsKind {
  tier: Tier;
  quick: string | { open: string };
  /** The row waits on one agent (reach 1): what the why line says about it, after "1 agent". */
  oneAgent?: string;
  /** The why line of a row that stops no agent. */
  noReach?: string;
}
/** A row as a module writes it: core sets its tier, reach, why, main action and pins, and keeps its own rows' extras. */
export type ModuleNeedsRow = Omit<NeedsRow, 'tier' | 'reach' | 'why' | 'quick' | 'pinned' | 'back_from_later' | 'detail' | 'design' | 'ask' | 'item' | 'group'>;
export interface NeedsKit {
  db: Db;
  now: number;
  /** Names as the operator reads them. */
  agentName(agentId: string | null): string;
  projectName(projectId: string): string;
}
/** A module's Needs you rows, for the operator. A row's id starts with `<source>:`. */
export interface NeedsSource {
  source: string;
  kinds: Record<string, NeedsKind>;
  rows?(kit: NeedsKit): ModuleNeedsRow[];
  /** For awareness rows (no decision asked). */
  aware?(kit: NeedsKit): AwareRow[];
}

export type DeliveryOutcome = { delivered: true } | { delivered: false; reason: string | null };
export interface NoticeSpec {
  /** The notice needs a turn of its agent: it makes a delivery order. Built-in modules only until a connector takes any name. */
  wake?: boolean;
  /** The oldest connector that accepts an order with this notice. */
  minConnector?: string;
  /** Every deployed connector already takes this notice (it was core's before it moved into a module), so it may wake without minConnector. */
  anyConnector?: boolean;
  /** What the module does when a delivery order that carried it has a result. */
  delivered?(kit: { db: Db; now: number }, agentId: string, outcome: DeliveryOutcome): void;
}

/** A PC order kind (the pc_actions table's `kind`). */
export interface OrderKindSpec {
  /** The oldest connector that takes it: an older PC is never handed one. */
  minConnector: string;
  /** A fetched order with no result expires this long after its own expiry, saying why. Without it, core's 24 hours. */
  fetched?: { ms: number; why: string };
  /** Checks a result the PC reports (zod parse): what it returns is stored on the order. */
  result(state: 'done' | 'failed', result: unknown): unknown;
  /** Where the checked result goes. */
  onResult(hub: any, pcId: string, orderId: string, state: 'done' | 'failed', result: unknown): void;
}

/**
 * Switches the connector reports in its check-in for a module (docs/connector.md, "Check-in"): fields named `<word>_opt_in`,
 * each true, false or null. Core keeps none of them: it passes a module its own fields in the check-in's transaction, after
 * core's report is written, with null for a field the check-in left out.
 */
export interface CheckInSwitches {
  fields: readonly string[];
  report(kit: { db: Db; now: number }, machineId: string, values: Record<string, boolean | null>): void;
}

/** Tasks made from a module's own records (a promoted idea). */
export interface TaskOrigin {
  /** The task history event, one of the module's auditEvents. */
  event: string;
  /** The history line. `ref` is the module's record id. */
  note(ref: string, status: 'open' | 'backlog'): string;
  /** Stores the link from the new task to the record, in the transaction that makes the task. */
  link?(db: Db, taskId: string, ref: string, actor: Actor): void;
  /** What the task view shows for a task row of this origin: extra fields, or null. */
  view?(task: Record<string, unknown>): Record<string, unknown> | null;
  /** An id of the module's records given where a task id belongs: the refusal. */
  notATask?: { prefix: string; message(id: string): string };
}

/** What a module's connector route gets for one request, after the hub checked the PC's app key. */
export interface ConnectorCall {
  /** The PC behind the app key. */
  pc: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  /** For an answer that is not JSON (bytes, headers, another status): send it and return the reply. */
  reply: import('fastify').FastifyReply;
  /** The agents whose session key is bound to this PC: the only ones it may ask for or report on. */
  agents(): Set<string>;
  /** Text from the PC through the hub's leak guard: a key shape refuses the request (400 contains_key), other secrets are redacted. */
  scrub<T>(value: T): T;
}
/**
 * A route the connector on a PC calls, authenticated with that PC's app key (docs/modules.md, "Connector routes"). A thrown
 * KeyError answers with its code (400, 403, 404, 409, 423 as core's connector routes); a zod error answers 400 invalid_argument.
 */
export interface ConnectorRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** The whole path, under the module's own `/connector/v1/<module id>`. */
  url: string;
  handler(hub: any, call: ConnectorCall): unknown;
  /** While the module is off the route answers 404 module_disabled, or calls this instead: for a route connectors in the field call whatever the module's state. */
  whenOff?(hub: any, call: ConnectorCall): unknown;
  /** While the PC is locked down, answer 423 lockdown with this sentence instead of calling the route. */
  lockdown?: string;
  /** A PC whose key Disconnect suspended is handed its cleanup receipt (401 disconnected), as on the check-in; false answers it the plain 401. */
  receipt?: boolean;
}
/** What a module adds to the connector's check-in answer: the value of its field, for this PC. */
export type CheckInField = (hub: any, pc: { pc: string; agents: string[]; locked: boolean }) => unknown;

/** A channel's sender, as a channel target checks it. */
export type ChannelUploader = { from_agent_id: string; from_credential_id: string; from_app_credential_id?: string | null; from_machine_id: string | null; opened_with?: string | null; target: string };
/**
 * Files a module takes from an agent's PC through a data channel (docs/modules.md, "Channel targets"): the tool that opens the
 * channel names the target's kind as `openedWith`, and the channel's target is the module's record id.
 */
export interface ChannelTarget {
  /** How channel_status names the destination. */
  describe(target: string): string;
  /** Why the upload may not go on (checked before each chunk is staged and again as the files land), or null. */
  refusal(hub: any, c: ChannelUploader): { reason: string; message: string } | null;
  /** The files, complete and scanned by the leak guard: store them. What it returns is the channel's result. */
  commit(hub: any, c: ChannelUploader & { id: string }, files: { path: string; bytes: Buffer }[]): Promise<Record<string, unknown>>;
  /** The most one upload may carry, and one file. */
  maxBytes: number; fileMax: number;
}

export interface Contributes {
  /** Tool rules a team member's role gets on top of the team tools: a tool or a prefix, never `tool:*`. */
  roleTools?(role: string): string[];
  tools?: { default?: readonly string[]; granted?: readonly string[]; readOnly?: readonly string[] };
  /** Whether a session of this agent lists the module's tools; without it, as any tool. Calls are checked as usual. */
  listsTools?(hub: any, agentId: string): boolean;
  /** Routes the connector calls with the PC's app key. */
  connectorRoutes?: readonly ConnectorRoute[];
  /** Fields the module adds to every check-in answer, asked whatever the module's state (off, it can tell the PC to undo what it installed). A measure-only PC gets none. */
  checkIn?: Record<string, CheckInField>;
  /** Files the module takes from a PC through a data channel, by the kind the opening tool names. */
  channelTargets?: Record<string, ChannelTarget>;
  /** "METHOD /api/..." of the module's own admin routes. An undeclared route is admin-only. */
  adminScopes?: Record<string, Scope>;
  memberRoutes?: Record<string, import('./people.js').Component>;
  /** What the Assistant may do with those routes (admin/assistantTags.ts). Built-in modules only; without one, never. */
  assistantTags?: Record<string, AssistantTag>;
  assistantCardStates?: Record<string, CardState>;
  assistantThings?: readonly AssistantThing[];
  needsYou?: NeedsSource;
  needsSources?: readonly NeedsSource[];
  notices?: Record<string, NoticeSpec>;
  deliveryReasons?: readonly string[];
  orderKinds?: Record<string, OrderKindSpec>;
  onboardingRequests?: Record<string, (client: import('../keys/keys.js').Credential, record: string, ip: string,
    onboarding: import('../onboarding/onboarding.js').Onboarding) => unknown>;
  /**
   * The audit and task-history event names the module records. As a map, each audit action with its category
   * (audit/categories.ts): Audit.event refuses an action nobody declared. A plain list names events without a category,
   * which is enough for task-history events only.
   */
  auditEvents?: readonly string[] | Readonly<Record<string, AuditEntry>>;
  taskOrigin?: TaskOrigin;
  /** The PC user's switches for the module in the check-in report; `checkIn` is what the answer carries. */
  checkInSwitches?: CheckInSwitches;
}

/** Every loaded module's entries, merged. Core's own entries stay where core declares them, except the tool lists below. */
export interface Contributions {
  roleTools(role: string): string[];
  /** Core's default tools with the modules' own, and the same for the tools that need a grant. */
  defaultTools: readonly string[];
  grantedTools: readonly string[];
  /** The scope a module declares for one of its routes. */
  adminScope(moduleId: string, key: string): Scope | undefined;
  /** Every module's Assistant tags, by "METHOD /pattern". */
  assistantTags: Readonly<Record<string, AssistantTag>>;
  assistantCardStates: Readonly<Record<string, CardState>>;
  assistantThings: readonly AssistantThing[];
  needsSources: readonly NeedsSource[];
  needsKinds: Readonly<Record<string, NeedsKind>>;
  notices: ReadonlyMap<string, NoticeSpec>;
  deliveryReasons: readonly string[];
  orderKinds: ReadonlyMap<string, OrderKindSpec>;
  auditEvents: readonly string[];
  taskOrigins: ReadonlyMap<string, TaskOrigin>;
  /** Every module's check-in fields, by field name. */
  checkInFields: ReadonlyMap<string, CheckInField>;
  /** Every module's channel targets, by kind, with the module that takes them. */
  channelTargets: ReadonlyMap<string, { module: string; target: ChannelTarget }>;
  /** The loaded modules' switches in the check-in report, each with its module's handler. */
  checkInSwitches: readonly CheckInSwitches[];
}

/** Module default tools go before these core ones, so the order the console and the key prompts show stays as it was. */
const LAST_DEFAULTS: readonly string[] = ['channel_status'];

/** The event names a module's auditEvents gives, in either form. */
export const auditEventNames = (c: Pick<Contributes, 'auditEvents'>): string[] => (Array.isArray(c.auditEvents) ? [...c.auditEvents] : Object.keys(c.auditEvents ?? {}));

export function contributionsOf(modules: readonly { id: string; contributes?: Contributes }[]): Contributions {
  const list = modules.flatMap((m) => (m.contributes ? [{ id: String(m.id), c: m.contributes }] : []));
  // Each module's audit actions get their categories, for every Audit instance and log read in this process.
  for (const { id, c } of list) if (c.auditEvents && !Array.isArray(c.auditEvents)) declareAuditActions(id, c.auditEvents as Readonly<Record<string, AuditEntry>>);
  const scopes = new Map(list.map(({ id, c }) => [id, c.adminScopes ?? {}]));
  const needsSources = list.flatMap(({ c }) => [...(c.needsYou ? [c.needsYou] : []), ...(c.needsSources ?? [])]);
  const core = DEFAULT_TOOLS as readonly string[];
  return {
    roleTools: (role) => list.flatMap(({ c }) => c.roleTools?.(role) ?? []),
    defaultTools: [...core.filter((t) => !LAST_DEFAULTS.includes(t)), ...list.flatMap(({ c }) => c.tools?.default ?? []), ...core.filter((t) => LAST_DEFAULTS.includes(t))],
    grantedTools: [...(GRANTED_TOOLS as readonly string[]), ...list.flatMap(({ c }) => c.tools?.granted ?? [])],
    adminScope: (moduleId, key) => { const s = scopes.get(moduleId); return s && Object.hasOwn(s, key) ? s[key] : undefined; },
    assistantTags: Object.assign(Object.create(null) as Record<string, AssistantTag>, ...list.map(({ c }) => c.assistantTags ?? {})),
    assistantCardStates: Object.assign(Object.create(null) as Record<string, CardState>, ...list.map(({ c }) => c.assistantCardStates ?? {})),
    assistantThings: list.flatMap(({ c }) => c.assistantThings ?? []),
    needsSources,
    needsKinds: Object.assign(Object.create(null) as Record<string, NeedsKind>, ...needsSources.map((s) => s.kinds)),
    notices: new Map(list.flatMap(({ c }) => Object.entries(c.notices ?? {}))),
    deliveryReasons: list.flatMap(({ c }) => c.deliveryReasons ?? []),
    orderKinds: new Map(list.flatMap(({ c }) => Object.entries(c.orderKinds ?? {}))),
    auditEvents: list.flatMap(({ c }) => auditEventNames(c)),
    taskOrigins: new Map(list.flatMap(({ id, c }) => (c.taskOrigin ? [[id, c.taskOrigin] as const] : []))),
    checkInFields: new Map(list.flatMap(({ c }) => Object.entries(c.checkIn ?? {}))),
    channelTargets: new Map(list.flatMap(({ id, c }) => Object.entries(c.channelTargets ?? {}).map(([kind, target]) => [kind, { module: id, target }] as const))),
    checkInSwitches: list.flatMap(({ c }) => (c.checkInSwitches ? [c.checkInSwitches] : [])),
  };
}

/** No module loaded: what core classes hold until the hub gives them its registry's entries. */
export const NO_CONTRIBUTIONS: Contributions = contributionsOf([]);
