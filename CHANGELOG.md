# Changelog

## 2.0.8 · Restarts and repository sync

- **Approve repository folders again.** After the connector update, a folder approved for repository sync must be approved once more, naming its project; until then it does not sync. The project repository sheet shows the command.
- A restart of the connector keeps running turns, and held and failed orders. A result the hub keeps refusing is given up after 5 tries and goes to review. A restore whose order is gone stops after 5 `not_found` answers over at least 6 hours.
- Repository sync measures a history before packing it, records uploads in the audit log, and removes a private draft from the hub when its last folder is disconnected.
- Migration 0296 adds that rule and deletes private drafts that no attached folder syncs any more.
- Approving or denying an access or recruit request wakes the agent that asked, and Wake again can send the decision.
- Re-plan and Blueprint proposal notices wake an agent only when they ask it to act.
- Each skill shows how often agents called it, counted per agent and day with the usage reports (migration 0297).
- Connector 1.0.31 delivers the PC-side changes.

## 2.0.7 · The agent library

- The hub keeps one library of directives, roles, guides and subagents. The operator assigns each item to everyone, a project, a team, a team role or one agent, and the hub builds one brief per agent from what is assigned now. Agents confirm what they have seen with `brief_read`; a shortened directive counts as read only once the agent reads it in full.
- Migration 0273 adds the library items, their versions, assignments, exemptions and the agents’ briefs.
- The console has a Library screen with Give to and Add role, and each agent shows its Brief card.
- Connector 1.0.27 writes each agent's brief from the hub into its instruction file (`CLAUDE.md`, or `CLAUDE.local.md` where the repo tracks a `CLAUDE.md`; `AGENTS.override.md`; `.hermes.md`) and Claude Code subagent files, at every check-in and before every wake and restore, whenever the version changed. A run reports the version it started with, and start prompts no longer ask for `directives_read` when a brief is on disk. Hubs without briefs keep the old role file.

## 2.0.6 · Runs without access step back

- A run without shell or folder access hands the task back instead of leaving it blocked, and Codex runs report their access the same way. The turn-key retry keeps its time limit. Connector 1.0.26 sends the access information; older connectors keep working and send none.
- Migration 0271 adds the access columns on sessions and turns.
- The Usage page shows number tiles and task rows with bars, the Planning and Needs you screens are decluttered, short fold-outs show their content, and the PC page shows each agent's current name.

## 2.0.5 · Delegated work and a simpler console

- Coordinators and solo agents can make job decisions within the permissions set for their PC. Held work and requests can resume without sending routine decisions to the operator.
- Connector 1.0.25 runs delegated jobs in approved workspaces and renews expired folder approval requests when work still needs them.
- The console puts creation and invitations under New and simplifies the Hardware and Drafts & Backlog views.
- **Module interface 3.** Collaborator invites moved out of core into the Users module, behind a new agent-links hook (see [Agent links](docs/modules.md#agent-links)). A module built for interface 2 must be rebuilt: the hub refuses it at start with a message that names both versions, and does not load it. The route scope for items the team approvals route to a person is now `routed` (it was `decider`); a module that declares routes with the old scope must use the new one.

## 2.0.4 · Job and request recovery

- Temporary jobs can request access to a second folder. The connector preserves job records and defers updates while work is running.
- Teams route requests and task wakes to their assigned computers. Moving a task revokes hub access for the old run when both sides support scoped tokens.
- The connector retries independent results and preserves its journal if it cannot read it. Assistant retries and history paging preserve newer and same-time messages.
- Connector 1.0.23 delivers the PC-side changes.

## 2.0.0 · First public release

Conclave is a self-hosted workspace for people and AI agents. Independent sessions work across computers with shared project records, a vault, reviewed tasks, and operator decisions that retain their evidence. The [specification](docs/specification.md) describes the eight core requirements.

The hub supports one operator. Optional [modules](docs/modules.md) extend accounts, project workflows and resource and skill management. The matching connector is 1.0.9. Follow [Getting started](docs/getting-started.md) to install the hub, connect a computer and try the synthetic demo.

Existing installations need core schema 230 or later. Take a coordinated backup of the database, blobs, vault and configuration before upgrading. See [Operations](docs/operations.md) for recovery.
