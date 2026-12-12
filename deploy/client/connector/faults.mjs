/**
 * Every way a chat or a woken run can lose the hub, with how it recovers (docs/connector.md, "When a chat or a run loses the hub").
 *
 * Two lists feed it: the reasons a folder cannot sign in (reasons.mjs, shown in the chat, in `conclave check` and on the connector
 * screen) and the reasons a woken run or a delivered item is refused (orders.mjs ORDER_REASONS, shown on the item and on Needs you).
 * Each code has one entry here: who must act, whether a running chat or the wake retries by itself, and whether a restart is ever needed.
 * `restart` is never true unless `why_restart` says why, and the fault test (connector-faults.test.mjs) fails on a code with no entry.
 *
 * `fix` values:
 *   self    nothing to do: the cause goes away and the next attempt works (a hub back up, a connector that was still starting).
 *   click   the PC user allows the folder on the connector's screen.
 *   run     the person runs the one command in `say`, and the next attempt works.
 *   person  the person sets something up again (pair again, hand over a key, reinstall a client).
 *   none    the answer is final for that item and nothing needs doing (a stop with nothing to stop).
 * `retry` says a chat that started in this state asks again by itself (at most every RETRY_MS) and, once it works, is told to list its tools again.
 */
import { REASONS, line } from './reasons.mjs';
import { ORDER_REASONS } from './orders.mjs';

const E = (fix, retry = false, extra = {}) => ({ fix, retry, restart: false, ...extra });

/** Chat side: a folder that cannot sign in. */
export const CHAT_FAULTS = {
  hub_disconnected: E('person', true),
  keyfile_unreadable: E('run'), keystore_unavailable: E('self', true), broker_unverified: E('self', true), connector_not_running: E('self', true),
  needs_click: E('click', true), allowance_changed: E('click', true), denied: E('click', true),
  vault_unavailable: E('self', true), keyfile_unsafe: E('run'), not_registered: E('run', true), identity_changed: E('run', true), no_hub_key: E('person', true),
  ca_changed: E('person'), ca_bundle: E('person'), key_missing: E('person', true), not_https: E('person'), tls_refused: E('self', true), hub_unreachable: E('self', true),
  login_refused: E('person', true), entry_stale: E('run', false, { why_restart: 'The chat was started from the old entry, so only a new chat start picks up the repaired one.' }),
  trust_withdrawn: E('run'), old_layout: E('run'), folder_changed: E('run'), role_file_missing: E('run'), hermes_env_linked: E('run'), hermes_env_chat_bindings: E('run'),
  hermes_entry_changed: E('run'), hermes_not_set_up: E('person'), hermes_credentials_missing: E('run'), hermes_credentials_drift: E('person'), hermes_config_unreadable: E('run'),
  codex_tools_broken: E('person'), claude_not_found: E('person'), program_not_found: E('person'), role_file_edited: E('run'), role_file_unmarked: E('run'),
  // Refusals the hub explains: a paused team passes when it is resumed; the others need the operator on the hub.
  paused_team: E('self', true), lockdown: E('person', true), key_suspended: E('person', true), agent_removed: E('person'),
};

/** Wake side: an item or a run that was refused or cut off. */
export const WAKE_FAULTS = {
  invalid_order: E('none'), unknown_kind: E('none'), path_or_command: E('none'), auto_update_off: E('person'), measure_only: E('none'),
  agent_unknown: E('run', true), agent_key_refused: E('person'), chat_in_use: E('self', true), wake_held: E('person'), no_run: E('none'), team_paused: E('none'),
  disconnect_elsewhere: E('none'), checks_off: E('none'),
};

export const FAULTS = { ...CHAT_FAULTS, ...WAKE_FAULTS };

/** The codes that have a sentence somewhere but no entry here: the list the fault test keeps empty. */
export function missingFaults() {
  return [...Object.keys(REASONS), ...Object.keys(ORDER_REASONS)].filter((c) => !FAULTS[c]);
}

/** A chat in this state asks the broker again by itself (mcpserver.mjs). */
export const retryable = (code) => CHAT_FAULTS[code]?.retry === true;

/** The one sentence for a person: what happened and the one thing to do. A chat code reads from reasons.mjs, a wake code from orders.mjs. */
export function say(code) {
  if (REASONS[code]) return line(code);
  return ORDER_REASONS[code] ?? 'Conclave could not carry this out. Run: conclave check';
}
