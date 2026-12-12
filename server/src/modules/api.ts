/**
 * The module API: the only core file a module's source may import (docs/modules.md, "The module API").
 *
 * A module's `.ts` files sit at `server/src/<id>/` when they are built or tested, so they import this file as
 * `../modules/api.js`; a module imports its own files and other modules' files by their own paths. Everything else in
 * `server/src` is core's to change. `MODULE_API` versions this file together with the manifest: a change that would
 * break a module built against the previous version (removing or renaming an export, or changing what one takes or
 * returns) raises it, and the hub then refuses modules built for the old one. Adding an export does not.
 *
 * A built module (build.sh) bundles its own files and asks the hub for this file alone, through `importCore`, so a
 * built module and the hub share one instance of every class and helper below. Module tests import the separate test
 * surface, `server/test/moduleTestApi.ts`, which re-exports this file.
 *
 * Classes a module only receives from the hub (services in its setup, route and tool kits) are exported as types.
 */

// ── The module contract: the manifest, its contributions and the registry a module is given ──
export { defineModule, MODULE_API } from './registry.js';
export type { MachineWorkProvider, MachineWorkRow, ModuleId, ModuleManifest, ModuleRegistry, RouteKit, ToolKit } from './registry.js';
export type { ConnectorCall, Contributes, ModuleNeedsRow, NeedsKit, NeedsSource, OrderKindSpec } from './contributions.js';
export type { CardState } from '../assistant/cards.js';

// ── Storage and errors ──
export { tx } from '../db/db.js';
export type { Db } from '../db/db.js';
/** The error a tool or route throws to answer with a code and a sentence. */
export { KeyError } from '../keys/keys.js';
/** A KeyError with its own HTTP status, for a refusal a route answers with that status. */
export { StatusError } from '../keys/keys.js';
export type { Actor, Audit } from '../audit/audit.js';

// ── Hub services a module is handed (types only) ──
export type { Credential, Keys, Machine } from '../keys/keys.js';
export type { Teams, TaskRow } from '../teams/teams.js';
export { diffLines } from '../vault/diff.js';
export type { Blueprint, Op, ProjectRow } from '../blueprint/blueprint.js';
export type { Channels } from '../channels/channels.js';
export type { Connector } from '../connector/connector.js';
export type { VaultStore } from '../vault/store.js';
export type { LeakGuard, ScanBudget } from '../guard/leakGuard.js';
/** Thrown by the leak guard when a scan runs out of its budget. */
export { ScanBudgetExceeded } from '../guard/leakGuard.js';
export type { FolderIn, Onboarding, TeamRole } from '../onboarding/onboarding.js';
export { TEAM_ROLES } from '../onboarding/onboarding.js';
export type { ThroughRelay } from '../relay/relays.js';
export type { AdminDeps } from '../admin/api.js';
export type { OnboardingApiDeps } from '../admin/onboardingApi.js';
export type { ResetDeps } from '../admin/resetApi.js';

// ── Limits and timings modules keep in step with core ──
export { REACH_MAX_TARGETS, REACH_TTL_MS } from '../connector/connector.js';
export { UNDELIVERED_WAIT_MS } from '../admin/needsYou.js';
/** The checkout statuses that count as open. */
export { OPEN } from '../checkout/checkout.js';
export { ALL_ACTIONS, CEILING_ACTIONS, unknownActions } from '../policy/catalogue.js';
export { ATTACH_LIMITS, IMAGE_TYPES, MB, sniff } from '../shares/taskAttachments.js';
export type { AttachEntry } from '../shares/taskAttachments.js';

// ── Helpers ──
export { hashPassword, randomToken, sha256Hex } from '../util/crypto.js';
export { newId } from '../util/ids.js';
export { physicallyWithin } from '../util/localPaths.js';
export { disposition } from '../vault/media.js';
export { l2 } from '../notices/l2.js';
export { recheckAdmin } from '../admin/resetApi.js';
export { onboardingPairing } from '../admin/onboardingApi.js';

// ── Accounts and access: what an account provider (docs/modules.md, "Account provider") builds on ──
export { NO_AGENT_LINKS } from '../onboarding/agentLinks.js';
export type { AgentLinks, AgentLinksKit, JoinIn, OwnerFolders } from '../onboarding/agentLinks.js';
export { approvalsOf, COMPONENTS, contributeOf, normFolder, ONE_OPERATOR, OperatorPeople } from './people.js';
export type {
  AccountAgentView, AccountFacts, ApprovalRequest, ApprovalsKit, Collab, Component, DelegationInput, FolderGrant, FolderGrantInput,
  FolderGrantRecord, FolderGrantView, FolderMode, GrantInput, GrantView, People, PeopleSql, Person, PersonGrant, PersonRole,
  PersonScope, ProjectGrantRecord, ProjectPerson, ScopeOverride, SwitchChoice, Takeover, TeamApprovals, UserRow,
} from './people.js';
/** The role a provider gives a person in a project; module interface 2 called it CollabRole. */
export type { PersonRole as CollabRole } from './people.js';
export { NEVER } from '../policy/ownerScope.js';
export type { Delegation, OwnerScope } from '../policy/ownerScope.js';
export { parseResource, reservedPrefixes } from '../policy/engine.js';
export { resourceWithin } from '../access/access.js';
export type { RequestRow } from '../access/access.js';
