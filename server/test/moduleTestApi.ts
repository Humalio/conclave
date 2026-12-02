/**
 * The module test API: the only core file a module's tests may import (docs/modules.md, "The module API").
 *
 * A module's tests are copied into `server/test/` for a module test run (scripts/test-folder-modules.mjs), so they import
 * this file as `./moduleTestApi.js` (a helper in a sub-folder, as `../moduleTestApi.js`), and the module's own files and
 * other modules' files as `../src/<id>/<file>.js`. It holds the whole module API, the test hub and its helpers, and the
 * core values and classes module tests check against or watch. It is not versioned: module tests run against the core
 * checkout they are tested with, so a change here is made together with the module tests that use it.
 */
export * from '../src/modules/api.js';

// ── A test hub and its helpers ──
export { buildApp } from '../src/app.js';
export type { App } from '../src/app.js';
export type { Config } from '../src/config.js';
export { ADMIN_PASSWORD, ADMIN_USERNAME, adminLogin, testConfig } from './hub.js';
export { ALL_QUICK, ALL_SCOPES, ALL_TIER, ALL_TURN_NOTICES, BUILTIN, HAS_ACCOUNT_PROVIDER } from './builtins.js';
export { intakeOpen } from './intake.js';
export { BROWSER, drawn } from './headless-browser.js';
export { RESTORE_TEMPLATE, scanClean } from './restoreTemplate.js';
export { testCa } from './test-ca.mjs';

// ── The module system, as a test builds its own registry or database ──
export { ModuleRegistry } from '../src/modules/registry.js';
export { BUILTIN_MODULES, allModulesOn } from '../src/modules/builtin.js';
export { storedModules } from '../src/modules/switch.js';
export { retainedModules } from '../src/modules/moduleData.js';
export { NO_BLUEPRINT_FOR_DECISIONS, NO_BLUEPRINT_FOR_TEAMS } from '../src/modules/fallbacks.js';
export { migrate, migrateModule } from '../src/db/db.js';

// ── Core classes a test constructs or watches (the module API has most of them as types only) ──
export { Teams } from '../src/teams/teams.js';
export type { Who } from '../src/teams/teams.js';
export { Channels } from '../src/channels/channels.js';
export { Connector } from '../src/connector/connector.js';
export { VaultStore } from '../src/vault/store.js';
export { LeakGuard } from '../src/guard/leakGuard.js';
export { OwnerScope, FOLDER_CONTRIBUTE, FOLDER_READ } from '../src/policy/ownerScope.js';
export { ownerAllows, withOwners } from '../src/policy/engine.js';
export { BpRouting, heldForAdmin } from '../src/admin/bpRouting.js';
export { Handovers } from '../src/keys/handover.js';
export type { Credential } from '../src/keys/keys.js';
export { TaskAttachments } from '../src/shares/taskAttachments.js';
export { Mirror } from '../src/mirror/mirror.js';
export { Maintenance } from '../src/safety/retention.js';
export { Reset } from '../src/safety/reset.js';
export { registerBlueprintApi } from '../src/admin/blueprintApi.js';
export { registerDecisionsApi } from '../src/admin/decisionsApi.js';
export { opRight } from '../src/blueprint/rights.js';
export type { RightCtx } from '../src/blueprint/rights.js';
export type { ItemRow } from '../src/blueprint/blueprint.js';

// ── Core values a test compares with ──
export { HUB_VERSION, compareVersions } from '../src/version.js';
export { totp } from '../src/util/crypto.js';
export { DELIVER_REASONS, ORDER_MIN_VERSION, TURN_NOTICES } from '../src/connector/connector.js';
export { SUSPENDED_PC_LINE } from '../src/connector/identity.js';
export { CONDITIONAL_ROUTES, MEMBER_LIVE, ROUTE_SCOPES, scopeOf } from '../src/admin/scopes.js';
export { ASSISTANT_TAGS } from '../src/admin/assistantTags.js';
export type { AssistantTag } from '../src/admin/assistantTags.js';
export { ASSISTANT_LIMITS } from '../src/assistant/assistant.js';
export { CARD_STATES } from '../src/assistant/cards.js';
export { PASS_HEADER } from '../src/assistant/pass.js';
export { REMOVED, withoutSecrets } from '../src/assistant/redact.js';
export { cardThings } from '../src/assistant/things.js';
export { UNDO_ROUTES } from '../src/assistant/undo.js';
export { ASSISTANT_TOOLS } from '../src/mcp/assistantTools.js';
export { LEFTOVER_KINDS } from '../src/checkout/fields.js';
export { hubShortSummary } from '../src/teams/shortSummary.js';

// ── The console's Markdown renderer and the connector's own code, for tests that run them ──
export { esc, mdInline, mdPlain, mdRender } from '../public/md.js';
export { ORDER_REASONS, validateOrder } from '../../deploy/client/connector/orders.mjs';
export { bindFolder } from '../../deploy/client/connector/registry.mjs';
export { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';
export { createWake, setWake } from '../../deploy/client/connector/wake.mjs';
