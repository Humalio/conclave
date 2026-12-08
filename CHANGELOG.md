# Changelog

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
