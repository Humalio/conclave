/**
 * A Codex agent's role file (docs/checkout.md §6 step 5, docs/connector.md "Codex folders"). Codex reads one of
 * `AGENTS.override.md` or `AGENTS.md` per folder, the override first. The connector writes the hub's text as
 * `AGENTS.override.md`, starting with its marker line, keeps it out of git (`.git/info/exclude`) and leaves a project's own
 * `AGENTS.md` exactly as it is; the override tells the agent to read that file as well.
 *
 * The agent can edit its own override, so `conclave check` reports one that is missing, edited (not the text the connector
 * recorded) or unmarked, and `conclave repair` writes the recorded text back. An unmarked override is someone else's file:
 * restore refuses rather than overwrite it. One written by the old `codex.mjs` (its own first line) is an old piece that
 * `conclave migrate` replaces.
 */
export { OVERRIDE, OVERRIDE_MARKER, CODEX_EXCLUDE, overrideText, overrideState, oldOverrideBody, excludeInRepo, writeOverride, recordedOverride, roleFileProblem, repairOverride } from './clients/codex.mjs';
