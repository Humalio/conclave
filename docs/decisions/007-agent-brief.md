# ADR-007: The hub generates each agent's instructions

**Status:** accepted 2026-12-10. Governs: what an agent is told, its source of truth, and which files on a PC the connector owns. Contract: [Agent library and the agent brief](../agent-library.md).

## Context

An agent's instructions came from a role file written once at folder setup and refreshed only by a manual `conclave repair`, plus directives the agent had to fetch with a tool call. The file went stale, an agent that skipped the call worked without its rules, and there was no reusable role or subagent the operator could assign.

## Decision

- The hub is the only source of truth for what an agent is told. It keeps a library of items (directives, roles, guides, subagents) with versions and assignments, and builds one brief per agent.
- The connector owns the instruction file in every agent folder it created and rewrites it from the hub before each start and wake whenever the brief version changed. Hand edits there are overwritten. Work folders are never written.
- Directives are delivered in full inside the brief instead of by pointer. A run that starts with a brief counts as having received it.

## Trade-offs

- Every item in the brief costs tokens on every turn, so the brief has a size budget and shortens low-precedence items, visibly.
- Writing before a wake moves file writes into the unattended path. Only the connector writes, only files it owns, and the agent's turn still cannot edit agent settings.
- Subagent files sit under `.claude/`, which the guard watches; they need the same approved-hash exemption skills have.

## Alternatives

- **Keep pointing to the hub** (`directives_read` at start). Keeps files small, but rules are missing whenever the call is skipped, and nothing else gets fresher.
- **Inject the brief into the prompt** (`--append-system-prompt` or the wake prompt). No file to own, but interactive chats would not get it, and Codex and Hermes have no equal flag.
- **Use an external tool such as magpie** to sync a library into agent configs. It manages the user's own agent configs and accounts, which conflicts with the signed connector and the guard; the idea is taken, not the tool.
