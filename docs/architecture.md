# Architecture

This page maps the platform's runtime boundaries and durable state. The [specification](specification.md) describe the contracts these boundaries support.

One Fastify process on Node.js 26 serves the console, MCP and bridge HTTP endpoints. SQLite in WAL mode stores policy, durable workflow state, audit records, and vault/graph metadata. The vault on disk owns the current note bytes; content-addressed blobs under the data directory preserve supported history and shares. The browser console is an admin API client.

```mermaid
flowchart LR
  Operator -->|cookie and CSRF| Admin[Console and admin API]
  Agent -->|app bearer and session token| MCP[MCP tools]
  Bridge -->|pairing then bridge bearer| Transfers[Bridge HTTP and channels]
  Admin --> Domain[Domain services and policy]
  MCP --> Domain
  Transfers --> Domain
  Domain --> SQLite[(SQLite)]
  Domain --> Vault[(Vault folder)]
  Domain --> Blobs[(Blob store)]
  Vault -->|watch and scan| Domain
```

| Boundary | Code and responsibility |
|---|---|
| Composition and lifecycle | [app.ts](../server/src/app.ts), [config.ts](../server/src/config.ts): routes, limits, startup recovery, maintenance, shutdown. |
| Authentication and policy | [keys](../server/src/keys/), [policy](../server/src/policy/), [access](../server/src/access/): agent and app credentials, deterministic decisions, permission catalogue, and temporary grants. Console accounts and project scope live in [admin](../server/src/admin/). |
| Entry points | [MCP](../server/src/mcp/), [admin](../server/src/admin/), [bridge HTTP](../server/src/bridge/): validate protocol inputs, identify actors, call services, format outcomes. |
| Collaboration and delivery | [messaging](../server/src/messaging/), [teams](../server/src/teams/), [shares](../server/src/shares/), [channels](../server/src/channels/): current access, task transitions, queued work, version manifests, transfer state. |
| Vault and derived data | [vault](../server/src/vault/), [graph](../server/src/graph/): resolve paths, read/write bytes, preserve revisions, derive provenance and queue curator work. |
| Operations | [safety](../server/src/safety/), [audit](../server/src/audit/), [database](../server/src/db/): lockdown, alerts, retention, versioned schema, and counters. |

For an agent call, authenticate the app at HTTP entry, validate the session token where required, check current credential state and lockdown, scan incoming data, then apply tool and resource checks in the appropriate handler. The wrapper records the result and checks for credentials in outbound content. Domain services also guard work that continues after the MCP request returns. In particular, bridge authentication alone never authorizes a vault write.

Messages have ordered room sequences and explicit cursors. The hub stores team work and its hand-off state. A connector can deliver queued work to an agent, and eligible legacy clients can pick it up through a bounded poll. The hub records acknowledgment separately. In-process wakeups and transfer buffers keep the deployment simple, but prevent independent replicas from behaving as one hub. Migrations in [db/migrations](../server/src/db/migrations/) define the schema; keep them append-only and test upgrades with representative state. See [authorization](authorization.md) for rule evaluation and [decisions](decisions/README.md) for tradeoffs.

## Durable data map

| State | Recovery boundary |
|---|---|
| Identity and policy | SQLite stores credentials, logins, rule versions, temporary grants and operator sessions. Restore the pepper with the database. |
| Collaboration | SQLite stores room sequences, login cursors, task transitions and turns, work items, questions, and checkout state. A new login has its own cursors. |
| Vault and shares | The vault holds live files. SQLite stores revisions, conflicts, write intents and share manifests. History and shares also need referenced blobs. |
| Transfers | SQLite stores metadata and offsets. Relay buffers are local to the process. Resume depends on the source remaining available to retransmit. |
| Project governance | SQLite stores Blueprint items and revisions, team ownership, proposals, and directive versions and confirmations. Project exports and hub-generated Markdown copies are derived records. |
| Knowledge | Sections and signals derive from notes. Evidence, review decisions and job state persist separately and cannot be recreated by a vault scan. |

Migrations start from `0230_core_baseline.sql` on a fresh database. A release 2.0.0 database (schema 225, the same schema) is adopted by recording 0230 once its ledger and schema check out. The runner verifies the shipped migration files and the recorded checksums on supported databases. Keep applied migrations immutable and restore a compatible snapshot for rollback. See the [migration runner](../server/src/db/db.ts) and [upgrade procedure](getting-started.md#upgrading-the-hub-schema).

## Modules

Core is always on: sign-in and 2FA, PCs and the connector, keys, teams, tasks and their attachments, messages and channels, directives, Checkout, Relay, audit, database health, and the vault's blob store. The other features are built-in modules, each defined by one manifest in [server/src/modules/builtin.ts](../server/src/modules/builtin.ts): Vault (the notes vault, vault sync, the "99 Conclave" mirror, outside shares), Blueprint, Graph, Hardware, Feedback, Designs & review, and [the Assistant](assistant.md). A module is on unless an administrator switched it off; one whose manifest says `offByDefault` (the Assistant) is off until an administrator switches it on.

- A manifest names the module's dependencies, settings, agent tools, admin and hub routes, console nav and screens, instruction lines, migrations and background jobs.
- The [registry](../server/src/modules/registry.ts) drives the MCP tool list, the route mounting, the jobs and the console nav. Core places each module's tools at a fixed stage of the list, so the order never depends on which modules are on.
- Where core calls a module (teams and decisions into Blueprint), it goes through an interface with a null fallback in [fallbacks.ts](../server/src/modules/fallbacks.ts), so core keeps working when the module is off. What a module adds to the connector (its routes, check-in fields and channel targets) it declares in its contribution ([modules](modules.md#connector-contributions)).
- An administrator switches a module on or off while the hub runs (`hub_modules`, migration 0174; [switch.ts](../server/src/modules/switch.ts)). The switch changes what answers and touches no table:
  - **Tools.** Every module's tools stay registered; one that is off is left out of every list, so agents see the change on their next turn through the tools digest, and a call to it answers `module_disabled`.
  - **Routes.** A route of a module that is off answers 404 `module_disabled` (after sign-in). The console shows "This module is off" with the way back, and hides the module's nav.
  - **Jobs.** Only the jobs of modules that are on run; a job that protects data keeps running. A built-in module may also name what to drop the moment it is switched off (`onOff`): the Assistant cancels the changes it holds back.
  - **Dependencies.** Turning a module off is refused while a module that needs it is on, and the answer names that module. Turning one on is refused while a module it needs is off.
  - **Work in flight.** Turning Hardware off is refused while a machine is in use or an agent waits for one; Vault, while a share upload is unpublished. The preview lists it.
  - **Designs off.** Needs you shows a design question as an ordinary question row, so it never links to design screens that answer "module off".
  - **Settings (sub-features).** A module can declare yes/no settings; one that is off switches off what it names: tools (gone from the list, answer `module_disabled`), routes (404 `module_disabled`), console nav and screens, and the lines agents get. Blueprint: meeting notes (Meetings route and view), papers and claims (paper and claim items refused), list analysis (dimension filters, gaps and count tables), status reports (`bp_report`). Vault: sync (connector sync routes, Readers), contribute (write tools and routes; off = read-only). Stored in `hub_modules.settings`, changed with `PUT /api/modules/:id/settings` behind the password and code after `POST /api/modules/:id/settings/preview` (the console's settings sheet is switch rows with a live summary and one Save; the preview runs as the switches move, and the password and code are asked in the same sheet), audited as `module.configure`, and the agents that used a tool that left are told.
  - **Agent instructions.** Each module and each setting that is on adds its lines; what is off is named once, with its tool names (`ModuleRegistry.instructionText()`), except a module that is off until switched on (the Assistant), which agents were never offered. `Teams.playbook()` puts those lines after the stored role playbook, so the text agents read follows the switches without editing anyone's playbook.
  - **Instruction details.** A line can be for some roles only (a coordinator's report line does not go to a worker). A module a team has turned off (per-team override) is named "off for your team" in that agent's lines. Contribute off is read-only throughout: write tools, file writes, conflict resolve, links and the mirror import. List analysis off also refuses saved views that keep a dimension filter, gap or count table. The agent instruction file written at onboarding bakes in the lines of that moment and does not follow a later switch; `team_info` and the playbook an agent reads each turn do.
  - **Console.** Settings → Modules lists each module (on or off, tool count, "Data kept" while off, Details, Turn on/off). A switch previews first, names a blocker or open work as a refusal, then confirms with the password and code.
  - **Admin API.** `GET /api/modules`, `GET /api/modules/:id` (summary, tools with a line each, screens, record count, jobs, agents that used it in the last 7 days), `GET /api/modules/:id/preview?on=true|false` (the tools, screens and agents it affects, the jobs, what is in flight), `POST /api/modules/:id {on, password, totp?}` and `PUT /api/modules/:id/settings {settings, password, totp?}`. Both changes re-check the password and code as Database health does, are audited (`module.enable`, `module.disable`, `module.configure`), and notify the agents that used a module's tools (off) or every recent agent (on).
  - **Per team (M6).** A module the hub has on can be set, for one team, to inherit (the default) or off (`team_modules`, migration 0178; [teamModules.ts](../server/src/modules/teamModules.ts)). The members of a team that has it off lose its tools in their list, a call answers `module_disabled` ("off for your team"), and its instruction lines are left out (`registry.offForAgent`); other teams and the hub are unchanged and no data is touched. An agent in several live teams loses a module if any of them has it off, since a call does not say which team it is for. A module that is off on the hub is off for every team and cannot be set; a module another one needs cannot be turned off while that one is on for the team. Admin API: `GET /api/teams/:id/modules` and `PUT /api/teams/:id/modules/:module {mode: "inherit" | "off"}`, audited as `module.team_configure`; the members get a `module_changed` notice. The console has it under the team's Settings → Modules.

### The module interface (`moduleApi: 3`)

A module is built in (listed in [builtin.ts](../server/src/modules/builtin.ts)) or loaded from a folder at start. Both are the same manifest, `ModuleManifest` in [registry.ts](../server/src/modules/registry.ts), and both carry `moduleApi: 3`. The interface is the manifest and the [module API](../server/src/modules/api.ts), the only core file a module imports ([Modules](modules.md#the-module-api)). The version changes only when a change to the interface would break a module built for the old one. Version 2 made the module API the only way into core: a built module asks the hub for `modules/api.js` and nothing else. Version 3 moved collaborator invites into the Users module behind the agent-links hook ([Modules](modules.md#agent-links)).

A module id is a string. Core's own ids are a typed list (`CoreModuleId`), so a mistyped id in core code does not compile; an id read from a folder is cast at the loader.

#### Loading from a folder

- **Setting.** `CONCLAVE_MODULES_DIR`, an absolute path, read only from the hub's environment or service file. No console setting, route or tool reads or changes it. Empty means core and the built-ins only.
- **Layout.** Each sub-folder is one module, with an `index.mjs` (or `index.js`) whose default export is the manifest. A `node_modules` at the top holds packages the modules share; it is not a module. Files at the top of the folder are ignored, except that they are checked like the rest.
- **Who may write.** Loading code runs it with the hub's full rights, so the hub loads nothing unless only its own service user (or root) can write it:
  - everything in the modules folder, at any depth, is owned by the service user or root, has no group or world write bit, and is not a symbolic link (so a `node_modules` there may hold no links, which npm makes under `.bin`);
  - the path is given without symbolic links;
  - every folder above the modules folder is owned by the service user or root and is not group or world writable (the sticky bit does not make up for it, so a folder under `/tmp` is refused);
  - no folder above the modules folder holds a `node_modules`, so the modules folder cannot sit inside the hub's own folder;
  - one problem with any of these refuses **every** module, before any module's code runs: a module can import its neighbour's files, and Node looks for a package in the folders above the file that imports it.
  - Windows has no such permission bits, so a hub on Windows loads nothing from a folder and says why.
  - A developer's own hub can opt out of the owner and write checks with `CONCLAVE_MODULES_UNSAFE_DEV=1`, but only while it listens on loopback (`HOST` is `127.x.x.x`, `::1` or `localhost`); see [Modules](modules.md#a-developers-hub-on-windows). The link, data-folder and `node_modules` checks still apply. Any other hub ignores the setting and logs that it did.
- **Never from data.** The modules folder may not be inside, or contain, the data folder, the vault or the backup folder, so nothing an agent or an upload can write is ever run.
- **Refusals.** A module is refused, and the rest of the hub runs, when its import fails, its `moduleApi` is not 2, it asks for a core file other than the module API, its manifest is incomplete, its id is taken, a module it needs is missing, it declares `migrations` (module migrations arrive in a later step), it asks for something under "Limits until later steps" below, or one of its entries takes a name that core or another module already has.
- **What is shown.** The log has one line for each module loaded (id, version, `moduleApi`, hash) and each one refused (folder and reason). Settings → Modules shows the version, `moduleApi` and hash on each loaded module and lists the refused ones with their reason. The hash is a SHA-256 over the module's own file names and contents; it does not cover shared folders at the top. Without a modules folder the screen is unchanged.
- **State.** A loaded module starts on and is switched like a built-in one. A module that is no longer loaded keeps its stored state in `hub_modules` and `team_modules`, and the state is ignored.

#### A module's data without the module

A hub started without a module would serve the console as if that module's data did not exist, so a wrong `CONCLAVE_MODULES_DIR` or a refused folder stops the start instead.

- **When.** A module is missing (not loaded, or its services failed to start) and the database holds rows in a table that neither core nor a loaded module owns. Core names no module's tables: each start records what every loaded module says it owns (`modules.tables` in `system_settings`), so only a missing module whose own tables hold rows is named. A database with no record yet, such as one from 1.0, has the migration ledger to say which modules it had (for 1.0, the migrations core ran for Users, Hardware, Ideas and Skills then), and there every such module is named when a table nothing claims holds rows. Values a core migration [parked](modules.md#module-data-parked-by-core) for a module that is not loaded stop the start in the same way. Empty tables stop nothing, and nor does switching a loaded module off. The one exception is the [account provider](modules.md#account-provider): accounts besides the operator's (members, external people and other administrators) are in a core table and only it serves them, so while there is one, a start needs it loaded, on or off.
- **What it says.** One log line that starts "Conclave hub did not start", names the missing modules and some of the tables, says what `CONCLAVE_MODULES_DIR` is set to, and gives the reason for each folder the loader refused. The check before the migrations changes nothing in the database.
- **Starting anyway.** `--without <module>` on the hub's command line, once for each missing module. The data stays where it is, and the hub records `module.start_without` in the audit at every such start.

#### What the manifest holds

Besides the fields above (dependencies, settings, tools, routes, console, instructions, migrations, jobs), `contributes` adds the module's entries to lists that core keeps. Core's lists hold only core's own entries; **an entry of a module that is not loaded does not exist**. Switching a loaded module off does not remove its entries: it changes what answers, as above. The built-in Hardware and Ideas modules use these same points.

| `contributes` field | What it adds | Example |
|---|---|---|
| `roleTools(role)` | Tool rules a team member's role gets, on top of the team tools. Each names a tool or a prefix such as `tool:idea_*`, never `tool:*`. | Ideas: the coordinator writes, others read |
| `tools.default`, `tools.granted` | Tools every logged-in session may use unless a rule denies them, and tools that need a grant. | Module-contributed tools |
| `adminScopes` | The scope of each admin route the module mounts. It cannot change a core route's scope; an undeclared route is admin-only. | Hardware and Ideas routes |
| `needsYou` | Needs you row kinds (tier, main action, why line), the rows themselves and the For awareness rows, for the operator. | Ideas: a message that no coordinator has |
| `notices` | Notice kinds, and what the module does when a delivery order for one has a result. | Ideas: `idea_comment`, `idea_promoted` |
| `deliveryReasons` | Further reasons why a delivery did not happen. | none yet |
| `orderKinds` | PC order kinds: the oldest connector that takes one, how long a fetched one waits, how its result is checked and where it goes. | Hardware: `reach` |
| `checkIn` | The PC user's switches the module reads from the connector's check-in (`<word>_opt_in`, true, false or null), and what it does with them. Core keeps none of them and passes each check-in's values on, in the same transaction as its report ([connector.md](connector.md#the-connectors-report)). | Hardware: `hardware_opt_in` |
| `auditEvents` | The audit and task-history event names the module records. As a map, each audit action with its category, or `[category, "security"]` for one that counts as a security problem ([operations.md](operations.md#audit-categories)). Every audit action the module records must be in the map: under test, recording one that is not throws. A plain list still names task-history events. | Users: `{ "user.create": ["accounts", "security"], "team.deciders_set": "agents" }` |
| `taskOrigin` | Makes tasks from the module's own records: the task history line, the link back and what the task view shows. | Ideas: promote |

Limits until later steps:

- A notice from a folder module reaches the agent with its next tool call. It cannot start a turn on a PC (`wake`), because a connector refuses a delivery order with a notice name it does not know.
- A delivery reason a module adds reaches the module's own notices; a task's delivery state keeps core's reasons.
- A folder module cannot declare an order kind of its own yet: the `pc_actions` table takes core's kinds and `reach`, which the built-in Hardware module holds. A module that declares another kind is refused; the 2.0.0 core schema opens the table.

#### What a module's code gets

A folder module's tools come at the end of the tool list, whatever their stage, so a name core already has is refused to the module. `tools[].register` receives the tool kit (`reg`, the hub's services, `ToolError`, and `z`, the hub's own zod, so a folder module needs no dependency of its own); `routes.admin` and `routes.hub` receive the Fastify instance and the services; a `routes.hub` path under `/api` refuses the module's routes, since it would answer without the console's sign-in and [member checks](modules.md#member-access). Jobs and hooks receive the services. Anything else a module imports it brings in its own folder. A folder module's routes mount after every route of core's, each module's in a plugin of its own, so a path that is already taken, or any other error while they mount (also in a plugin the module registers), refuses that module's routes and the hub starts. Refused routes answer 404, also those the module had added before the error. A folder module's route answers only a request that went through the hub's hooks (sign-in, CSRF, role rule, module switch), because Fastify leaves the routes of a failed plugin without them. Fastify 5.12.8 also stops the process on a request to such a route, so the loader gives its route context the two missing defaults; a Fastify upgrade must keep the loader's tests passing. One limit: an error thrown synchronously inside a callback-style plugin, or inside an `after` callback, is one Fastify does not catch, so it stops the hub's start (a module returns a promise or passes the error to `done`).

An error in a folder module's code, thrown or from a promise it returned, is logged once and does not stop the hub. What the hub reads at once (role tools, Needs you and For awareness rows, counts of work in flight, what a task view adds) cannot be a promise: the hub goes on without it. A row or count that lacks a field the hub reads is left out and logged, and a row's other fields are dropped. A failure while the module makes a task fails that step.
