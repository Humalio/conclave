/**
 * Contribution points (docs/architecture.md, "What the manifest holds"): core's lists hold core's own entries, and a loaded
 * module adds its own through its manifest's `contributes`. An entry of a module that is not loaded does not exist.
 * Switching a loaded module off removes nothing here: the switch changes what answers (modules/registry.ts).
 *
 * The merge is per registry (never global state), so each hub reads only the modules it loaded.
 */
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

export interface Contributes {
  /** Tool rules a team member's role gets on top of the team tools: a tool or a prefix, never `tool:*`. */
  roleTools?(role: string): string[];
  tools?: { default?: readonly string[]; granted?: readonly string[]; readOnly?: readonly string[] };
  /** "METHOD /api/..." of the module's own admin routes. An undeclared route is admin-only. */
  adminScopes?: Record<string, Scope>;
  memberRoutes?: Record<string, import('../admin/operatorAccounts.js').Component>;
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
  auditEvents?: readonly string[];
  taskOrigin?: TaskOrigin;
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
}

/** Module default tools go before these core ones, so the order the console and the key prompts show stays as it was. */
const LAST_DEFAULTS: readonly string[] = ['channel_status'];

export function contributionsOf(modules: readonly { id: string; contributes?: Contributes }[]): Contributions {
  const list = modules.flatMap((m) => (m.contributes ? [{ id: String(m.id), c: m.contributes }] : []));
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
    auditEvents: list.flatMap(({ c }) => c.auditEvents ?? []),
    taskOrigins: new Map(list.flatMap(({ id, c }) => (c.taskOrigin ? [[id, c.taskOrigin] as const] : []))),
  };
}

/** No module loaded: what core classes hold until the hub gives them its registry's entries. */
export const NO_CONTRIBUTIONS: Contributions = contributionsOf([]);
