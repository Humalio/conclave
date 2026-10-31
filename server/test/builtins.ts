/**
 * Core's lists with the built-in modules' own entries (docs/architecture.md, "What the manifest holds"): what the hub reads
 * when no module is loaded from a folder. A test that covers "every route" or "every row kind" reads these, so a module's
 * entry is covered like core's.
 */
import { ROUTE_SCOPES, type Scope } from '../src/admin/scopes.js';
import { QUICK, TIER } from '../src/admin/needsYou.js';
import { TURN_NOTICES } from '../src/connector/connector.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { contributionsOf } from '../src/modules/contributions.js';

export const BUILTIN = contributionsOf(BUILTIN_MODULES);
export const HAS_ACCOUNT_PROVIDER = Boolean(process.env.CONCLAVE_TEST_MODULES_DIR) || BUILTIN_MODULES.some((module) => module.accounts !== undefined);
export const ALL_SCOPES: Record<string, Scope> = Object.assign({}, ...BUILTIN_MODULES.map((m) => m.contributes?.adminScopes ?? {}), ROUTE_SCOPES);
export const ALL_TIER = { ...TIER, ...Object.fromEntries(Object.entries(BUILTIN.needsKinds).map(([k, v]) => [k, v.tier])) };
export const ALL_QUICK = { ...QUICK, ...Object.fromEntries(Object.entries(BUILTIN.needsKinds).map(([k, v]) => [k, v.quick])) };
export const ALL_TURN_NOTICES: ReadonlySet<string> = new Set([...TURN_NOTICES, ...[...BUILTIN.notices].filter(([, n]) => n.wake).map(([k]) => k)]);
