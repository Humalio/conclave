/**
 * The client adapters (design-hermes H0). Every Claude Code and Codex specific lives in clients/claude.mjs and clients/codex.mjs;
 * a call site asks `clientFor(binding.provider)` and never compares a provider name itself. A new client is one new file here
 * and one line in CLIENTS.
 */
import { claude } from './claude.mjs';
import { codex } from './codex.mjs';
import { hermes } from './hermes.mjs';

/** Every client, the default first. */
export const CLIENTS = [claude, codex, hermes];

/**
 * The adapter for a binding's provider (`'codex'`, or none/anything else for Claude Code, the default), a profile or approval
 * `kind` (`'claude'`, `'codex'`) or a hub client id (`'claude_code'`, `'codex'`).
 */
export function clientFor(provider) {
  return CLIENTS.find((c) => provider !== null && provider !== undefined && (c.provider === provider || c.kind === provider || c.id === provider)) ?? claude;
}

/** The adapter for a hub client id (`claude_code`, `codex`), or null for one the connector has no adapter for. */
/** The adapter for a client named in a request or an invite (`claude-code`, `codex`): the default when the name matches none. */
export const clientByName = (name) => CLIENTS.find((c) => c.matches?.test(String(name ?? ''))) ?? claude;

export const clientById = (id) => CLIENTS.find((c) => c.id === id) ?? null;
