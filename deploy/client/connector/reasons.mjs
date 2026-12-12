/**
 * The fixed reasons the connector gives when a folder cannot sign in, and what to run. They are fixed sentences: no hub
 * text, no key and no path is ever put into them, so the line is safe to show on this PC and in the console.
 * `conclave check` reports the first reason that applies, in ORDER, with its line. A chat never shows that line: its user
 * may not be technical, so `conclave mcp` says the one plain sentence `plain()` gives for the reason. The one piece of hub text in
 * any sentence is a paused team's name, in the chat's sentence only, cut to plain words.
 */
export const REASONS = {
  keyfile_unreadable: { why: "This PC's Conclave key file cannot be read.", run: 'conclave check' },
  keystore_unavailable: { why: "This PC's key store did not open the Conclave key file (its secret is gone or the platform store is locked).", run: 'conclave check' },
  broker_unverified: { why: "Something answered at the connector's local address but could not prove it is this PC's connector, so this session did not trust it.", run: 'conclave service status' },
  connector_not_running: { why: "The Conclave connector is not running on this PC, so this session cannot get its turn token.", run: 'conclave service status' },
  needs_click: { why: "This is the first Conclave chat in this folder: the PC's user has to allow it once on the connector's screen.", run: 'conclave setup' },
  allowance_changed: { why: "This folder was allowed before, but what a chat here would run has changed since (another setting, hook or server, or a broad permission such as a whole tool or a wildcard). The PC's user has to allow it again on the connector's screen." },
  denied: { why: 'This chat was not allowed on this PC. If you opened it, ask the PC user to allow it on the connector screen.', run: null },
  vault_unavailable: { why: "The Conclave key service of this PC (hardened isolation) is not running or cannot be reached.", run: 'conclave check' },
  keyfile_unsafe: { why: "This PC's Conclave key file can be read by other users.", run: 'conclave check' },
  not_registered: { why: "This folder isn't registered with Conclave on this PC (it may be a copy or a clone).", run: 'conclave check' },
  identity_changed: { why: 'This folder was replaced or copied since it was registered, so it gets no identity.', run: 'conclave check' },
  hub_disconnected: { why: 'This PC was disconnected from this hub. Pair this PC again to reconnect.' },
  no_hub_key: { why: 'This folder belongs to a hub that this PC has no key for.', run: 'conclave check' },
  ca_changed: { why: "The hub's certificate authority is not the one this PC paired with.", run: 'conclave check' },
  ca_bundle: { why: "This PC's pinned hub certificate holds more than one certificate, so the connector will not use it. Pair with the hub again.", run: 'conclave check' },
  key_missing: { why: "This PC's key file has no key for this agent.", run: 'conclave check' },
  not_https: { why: "This hub's address is not a pinned https address, so the connector will not use it.", run: 'conclave check' },
  tls_refused: { why: "The hub's certificate is not the one this PC trusts: its pinned CA, or the public certificate authorities for a hub paired in Public mode.", run: 'conclave check' },
  hub_unreachable: { why: 'The hub could not be reached.', run: 'conclave check --probe' },
  login_refused: { why: "The hub refused this agent's key (revoked, rotated, or issued by another hub).", run: 'conclave check --probe' },
  // The hub refused the turn and said why (docs/connector.md, "A paused team"): nothing on this PC is broken, or only the hub can lift it.
  paused_team: { why: "This agent's team is paused by the operator, so no turn starts until the team is resumed. Nothing on this PC needs fixing.", run: 'conclave check --probe' },
  lockdown: { why: 'A lockdown on the hub holds this agent or this PC. The operator lifts it on the hub.', run: 'conclave check --probe' },
  key_suspended: { why: "The hub suspended this agent's key or this PC. The operator turns it back on on the hub.", run: 'conclave check --probe' },
  agent_removed: { why: 'This agent was removed from the hub, so its key no longer works. Set the agent up again if it is still needed.', run: 'conclave check --probe' },
  entry_stale: { why: "This folder's Conclave entry points to a Node or connector file that has moved.", run: 'conclave repair' },
  trust_withdrawn: { why: 'Folder trust for this agent was turned off.', run: 'conclave repair' },
  old_layout: { why: 'This folder still uses the old Conclave setup (the headers helper or the Codex bridge); `conclave migrate` moves it to the connector.', run: 'conclave migrate' },
  folder_changed: { why: 'This folder gained or changed agent settings since it was registered.', run: 'conclave repair' },
  role_file_missing: { why: "This Codex folder's role file (AGENTS.override.md) is missing, so the agent does not get the hub's playbook.", run: 'conclave repair' },
  hermes_env_linked: { why: "This Hermes agent's .env is still a link to your own Hermes .env, so the agent could read every key in it (chat and gateway tokens included). The connector replaces it with a private file that holds the model's credentials only.", run: 'conclave repair' },
  hermes_env_chat_bindings: { why: "This Hermes agent's .env holds more than the model's credentials (a chat or gateway variable). The connector rewrites it with the model's credentials only.", run: 'conclave repair' },
  hermes_entry_changed: { why: "This Hermes agent home no longer has the connector's conclave entry for this folder.", run: 'conclave repair' },
  hermes_not_set_up: { why: "Hermes has not been set up on this PC: run hermes model once as the PC's user, then check again.", run: 'conclave check' },
  hermes_credentials_missing: { why: "This Hermes agent home is missing its link to your Hermes login (auth.json).", run: 'conclave repair' },
  hermes_credentials_drift: { why: "This Hermes agent home holds a copy of the login that is no longer your own Hermes login, so the connector will not touch it. Remove the copy, then repair.", run: 'conclave repair' },
  hermes_config_unreadable: { why: "This Hermes agent home's config.yaml could not be read or written.", run: 'conclave check' },
  claude_not_found: { why: 'Claude Code not found on this PC, so no woken turn can start for this agent. Install it, or name its file with conclave settings claude-path.', run: 'conclave check --probe' },
  program_not_found: { why: "The program that runs this agent's woken turns was not found on this PC, so none can start. Install it, then check again.", run: 'conclave check --probe' },
  codex_tools_broken: { why: "Codex on this PC cannot run any tool: its code-mode host program is missing, so every tool call fails. Reinstall Codex, then check again.", run: "conclave check" },
  role_file_edited: { why: "This Codex folder's role file (AGENTS.override.md) was changed since the connector wrote it.", run: 'conclave repair' },
  role_file_unmarked: { why: "This Codex folder's AGENTS.override.md was not written by the connector, so the agent reads it instead of the hub's playbook. Move it away first (for an old one from codex.mjs, run conclave migrate).", run: 'conclave repair' },
};

/** The order in which `conclave check` looks, so it always names one reason. */
export const ORDER = ['old_layout', 'keyfile_unreadable', 'keystore_unavailable', 'vault_unavailable', 'keyfile_unsafe', 'not_registered', 'identity_changed', 'no_hub_key', 'hub_disconnected', 'ca_bundle', 'ca_changed', 'key_missing', 'not_https', 'entry_stale', 'trust_withdrawn', 'folder_changed', 'role_file_unmarked', 'role_file_missing', 'role_file_edited', 'codex_tools_broken', 'tls_refused', 'hub_unreachable', 'login_refused', 'claude_not_found', 'program_not_found'];

/**
 * What a chat says, one sentence each, in the words of the person using it: no command, no server or protocol name, no
 * timing and nothing to repair. The reason code goes with it for the agent and into connector.log.
 */
export const PLAIN = {
  wait: 'Conclave is reconnecting; try again in a minute.',
  busy: 'Conclave is busy; try again in a minute.',
  lost: 'Conclave lost its connection before answering, so check whether this went through before trying it again.',
  refused: 'Conclave could not accept this request.',
  allow: 'Conclave is waiting for this folder to be allowed: click Allow on the Conclave screen of this PC.',
  allow_again: "Conclave is waiting for you to click Allow again on this PC's Conclave screen, because this folder's settings changed.",
  denied: 'Conclave was not allowed for this chat on this PC.',
  attention: "Conclave can't connect from this folder, and whoever set Conclave up on this PC needs to look at it.",
  paused_team: 'Your team was paused by the operator; nothing is broken, there is no work for you until the team is resumed, and your tasks and messages wait for you.',
  lockdown: "The operator put this agent or this PC under a lockdown, so Conclave is closed to it until the lockdown is lifted; whoever set Conclave up on this PC needs to look at it.",
  key_suspended: "This agent's Conclave key or this PC was suspended by the operator, so Conclave can't connect until it is turned back on; whoever set Conclave up on this PC needs to look at it.",
  agent_removed: "This agent was removed from Conclave, so it can't connect any more; whoever set Conclave up on this PC needs to look at it.",
};
/** A team name from the hub, as words only: no line breaks or markup, and short. */
const words = (v) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f*_`<>[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '');
/** "23 Nov at 14:05", in this PC's time. */
const when = (ms) => {
  const d = new Date(ms);
  return `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
/** The paused-team sentence with the team's name and when it was paused, when the hub said them. */
function pausedLine(detail) {
  const team = words(detail?.team);
  const since = Number.isFinite(detail?.since) && detail.since > 0 ? ` on ${when(detail.since)}` : '';
  if (!team && !since) return PLAIN.paused_team;
  return `Your team${team ? ` "${team}"` : ''} was paused by the operator${since}; nothing is broken, there is no work for you until the team is resumed, and your tasks and messages wait for you.`;
}
/** The reasons that pass by themselves: the connector or the hub is starting, restarting or out of reach. */
const PASSING = new Set(['connecting', 'connector_not_running', 'hub_unreachable', 'keystore_unavailable', 'vault_unavailable', 'broker_unverified', 'broker_error']);

/** The plain sentence of a reason code (or of a PLAIN key itself). `detail` is what the hub said with a paused team: `{team, since}`. */
export function plain(code, detail = null) {
  if (!code || PASSING.has(code)) return PLAIN.wait;
  if (code === 'paused_team') return pausedLine(detail);
  if (code === 'needs_click') return PLAIN.allow;
  if (code === 'allowance_changed') return PLAIN.allow_again;
  return Object.hasOwn(PLAIN, code) ? PLAIN[code] : PLAIN.attention;
}

/** "Why. Run: what" for a reason code, in the fixed words. The commands act on the working folder, so no path is named. */
export function line(code) {
  const r = REASONS[code];
  if (!r) return 'Conclave could not sign this folder in. Run: conclave check';
  return r.run ? `${r.why} Run: ${r.run} (in this folder)` : r.why;
}
