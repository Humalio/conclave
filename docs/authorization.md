# Authorization and key lifecycle

Use the [policy engine](../server/src/policy/engine.ts) for decisions, the [catalogue](../server/src/policy/catalogue.ts) for action names, and the [key service](../server/src/keys/keys.ts) for credential state. The console simulator and MCP should use the same policy semantics. The simulator explains a rule decision; a real call can also be refused by domain state, validation, lockdown, or quota.

A rule has an effect, an action list, and a typed resource such as `tool:file_read`, `path:/vault/Projects/**`, or `agent:<id>`. Path patterns match segments: `*` stays within a segment and `**` can span segments. Evaluate current session rules, including applicable links, team rules, and temporary grants. A deny wins; no matching allow means deny. When an app cap has rules, it must also allow the action. An empty cap adds no restriction. A role description is metadata; a team role is checked by the team workflow in addition to policy.

For example, allow `tool.invoke` on `tool:file_read` and `fs.read` on `path:/vault/Projects/**`, then deny `fs.read` on `path:/vault/Projects/Private/**`. A read under Private stays denied even if a template or temporary grant would otherwise allow it. Browsing and searching need their own actions; a reachable directory does not grant access to its children. For rename, check both paths. For secondary outputs such as backlinks, recheck each source.

**Saving a key's rules.** A key holds its own rules and the rules each of its teams keeps on it (marked with the team, noted `team <name>`). A save (`PUT /api/keys/:id/rules`, the console's key editor) replaces only the key's own rules: team rules sent with it are ignored, and an own rule that repeats one of the key's team rules, or an earlier own rule, is dropped. The console shows the team rules read-only and never sends them. A save names the version it was made from (`base_version`); if the rules changed since, it is refused with `conflict` and the editor reloads, so a second click or a stale tab cannot undo a newer change. Every `policy.update` audit event records its `source`: the route, plus the console action that sent it (`client`), or the hub path that wrote it (rollback, template_create, template_apply, onboarding, vault_sync, db_health.rule_copies).

Keys are issued once and stored as verifiers. The app key identifies an installation; the session key identifies and scopes an agent. A connector installation's app key is its identity on the hub: it binds the installation's session keys, pairs its file transfers, sends its heartbeat and fetches PC actions, and never acts as an agent. Disconnecting uses a separate credential that can only fetch that one order and report its result. PC actions are admin-only and audited. Session tokens expire after one hour of inactivity and are bound to the issuing app key. End logins to invalidate tokens; suspend or revoke a key to stop its use. Rotation replaces the secret and ends the old logins while preserving the principal's policy. Keep the production pepper stable across upgrades and backups.

Only an admin can move a task out of the backlog or back into it (accept, discard, demote; see the [task lifecycle](workflow-reference.md#task-lifecycle)) or change a project's task intake. These are admin routes with no MCP tool, so no policy rule can grant them to an agent, and the scope registry keeps them from members and deciders; a coordinator's `operator_request` only records that the operator asked, as relayed L1 work the operator can undo.

Agreeing a requirement is the operator's act ([blueprint](blueprint.md#4-who-may-edit-what)). The admin may hand it to one team's coordinator, for that team's own Blueprint part only, with the team setting **Coordinator agrees requirements** (`coordinator_decides_blueprint`, off by default). Each act is audited with the coordinator as actor, listed in a daily alert and can be undone from the item's History; lockdown and pause still refuse it.

**Lead team.** Only an admin names a project's lead team (`PATCH /api/projects/:id {lead_team_id}`, audited `blueprint.lead_team`; no MCP tool, so no policy rule grants it to an agent). It widens one thing: the lead team's coordinator writes the project-level Blueprint items as a project's only team does, and the other teams' project-level writes, shared decisions included, are proposals ([blueprint](blueprint.md#3-projects-and-team-parts)). It gives no operator authority, no read the team did not have, and nothing in another project; lockdown, pause and walls refuse its writes as any others. Stopping the team or moving it to another project clears the setting.

Only an admin, or a team's decider within that team's ceiling ([optional account provider](modules.md#account-provider)), can approve a temporary grant. A ceiling never overrides a deny and never covers a restricted folder. Approval can narrow actions, resource scope, and duration; it cannot override a deny. Expiration and revocation are evaluated on subsequent decisions. A transfer, queued item, or job created earlier must still pass the applicable current checks before delivery or commit. A share upload is checked again just before its version is published, after its files are staged, on every path ([transfers](transfers.md)).

**Asking from a turn.** An agent run by the connector asks with its turn token. The request records the turn (the PC and the run, and the `task_ref` when given), and the console shows it to the decider as "Asked from a connector turn on <PC>". Asking grants nothing: only an approval creates a grant. Any agent may have 5 pending requests at once and send 20 in a day; past either, `access_request` answers `rate_limited` with when to try again.

**Closing feedback.** A team gives its coordinator `tool.invoke` on `tool:feedback_resolve`, with the `task.complete` it already has, so no rule is added by hand to a coordinator key. The other feedback tools (find, file, read, add) are base tools for every session. A team built before this grant gets the rule when the hub starts, in place ([feedback](feedback.md#resolving-by-hand-feedback_resolve)).

**Asking for access.** `access_request` is a base tool: every session lists it, a worker, a reviewer or a coordinator, whatever its key grants, and a hub upgrade needs nothing to give it to running teams. It routes to the deciders of the agent's team. A yes from the decider writes the grant in the same step, so no one grants it by hand afterwards. `team_ask` is for decisions, not access: its description sends access questions to `access_request`.

When an administrator approves read-only access to one exact vault path, the hub checks it can open that path. If it cannot, the request stays pending so the administrator can check the name or sync the file and approve again.

**Only known actions.** An action is one the [catalogue](../server/src/policy/catalogue.ts) lists (`ALL_ACTIONS`), a namespace wildcard that covers at least one of them (`fs.*`), or `*`. Anything else is refused with `invalid_argument` and a message naming the nearest real actions, for example "fs.write is not an action; to change files ask for fs.update (and fs.create for new files)": by `access_request`, by an approval (the admin's or a decider's), by the key rules an admin saves, and by `access_check`, which never answers "allowed" for an action no tool checks. A request or grant stored before this rule that still names an unknown action has no effect for that action, and the console marks it so.

A connector installation's app key is its identity on the hub: it binds the installation's session keys, pairs its file transfers, sends its heartbeat and fetches PC actions, and never acts as an agent. Disconnecting uses a separate credential that can only fetch that one order and report its result. PC actions are admin-only and audited ([connector](connector.md#pc-actions-on-the-pinned-poll)). An app key never logs in as an agent and calls no agent tool; on the bridge routes it moves only the transfers of its own PC, to and from folders the operator approved.

Live logins: an app key allows 100 live logins by default; the admin sets another limit from 1 to 500 on the key's Overview (`PUT /api/keys/:id/live-limit`, audited as `key.live_limit`, applied at the next login, saved in one transaction with its audit row). The limit is read from the app key only; a session key stores 20 and keeps it through rotation, since the column default of 100 is for app keys. A login over the limit is refused as `rate_limited` ([onboarding](onboarding.md#the-app-key-and-its-onboarding-capability)).

PC binding (see [onboarding](onboarding.md#pc-binding-of-session-keys)): every session key has a PC binding switch on its Keys overview, "Use only from <PC>" or "Free (any permitted PC)", set by `PUT /api/keys/:id/binding {machine_id}` (`null` for free) and audited as `key.binding_set`. A bound key logs in, by `session_login` or header login, only through an app key of that PC; elsewhere the login fails as an invalid key, raises `bound_key_elsewhere` (warning) and is audited. A change applies at the next login; live logins go on until ended in Keys. Rotation keeps the binding. Keys created by hand are free. Onboarded keys default to bound.

Checkout ([checkout](checkout.md) §5): a restore issues successor keys that keep the agent, its rules and its memberships. At confirm the old key's logins are suspended and the old key stops logging in; `checkout_resume` is accepted only from a login of the successor key (`new_credential_id`) made after confirm, or, when a same-user move keeps keys, from a login made after render (render ends the earlier logins). The login must also come through an app key of the target PC. A login made before confirm, on another PC, the old key, or another key is refused with `resume_refused` and audited. `checkout_*` tools are granted to every team member through the team rules (`tool:checkout_*`), still require the `checkout.handout` action on the team, and pass the team pause; only `checkout_status` passes lockdown. A session that connected before a hub update added tools lists them only after it reconnects (the HTTP transport is stateless and cannot announce new tools), so the checkout notice says to reconnect when `checkout_handout` is missing.

Reserved folder ([vault](vault.md#the-hubs-folder-99-conclave)): `/<alias>/99 Conclave/` is written only by the hub; its name is matched without regard to case. For an agent every `fs.*` write under it is refused before the rules are read (source `reserved`, "99 Conclave is written by the hub; write your documents in your project folder."), so no allow rule, template, temporary grant or app cap can grant one. A read needs an allow rule whose path names the folder in its second segment with no `*` (`path:/<alias>/99 Conclave/**`); a wider pattern such as `/<alias>/**` does not reach it, while the app key cap may stay a wildcard. Search, backlinks and the knowledge graph skip the folder. For console members it is a restricted folder, seen only when granted by name.

See [MCP calling patterns](mcp.md#calling-patterns) and [security boundaries](threat-model.md).

## Credential boundaries

App and session keys can be revoked independently. Revoking an app key affects all its logins. Revoking a session key affects that key across apps. A session token binds both credentials, and the service checks their current state. Conversations that reuse the same session key share a principal even when their login cursors differ.

The public key ID supports lookup and masked display. A peppered HMAC verifies the generated high-entropy secret. Session tokens are stored by hash. Keep the pepper separate from the database backup. See [key verification](../server/src/keys/keys.ts) and [crypto helpers](../server/src/util/crypto.ts).

## Console sign-in

An installation has one operator. Its first sign-in identity is bound to the operator account in the database. An unavailable operator credential closes sign-in until the account is restored. A route must declare its scope to accept a request. Operator actions require an authenticated session and a CSRF token for changes.

## Chief of Staff

The operator names one agent as **Chief of Staff** in Settings (`PUT /api/settings/chief-of-staff {agent_id}`, `null` to clear; `GET` returns the agent, the number of coordinators linked to it, why it has none when it no longer qualifies, and the agents that may be chosen). Only the admin can, and no agent tool reaches it.

**The links.** The hub keeps a two-way message link, of kind `hub:chief_of_staff`, between that agent and the coordinator of every team that has not ended (draft, running or paused; not done or stopped), never one to itself. The links follow without any step: when the choice is saved, whenever a team's members change or it ends, at start, and on the hub's regular check (every 30 seconds), which catches an archived or newly owned agent. Changing the choice removes the hub's links and makes new ones; clearing it removes them. The audit has the choice (`settings.chief_of_staff`, with the old and new agent) and every link (`link.create`, `link.remove`). Each coordinator gets one notice, and the Chief of Staff one summary.

**The hub's links are the hub's.** Link kinds that start with `hub:` cannot be made by hand, and a link the hub made cannot be changed or removed with the link routes (the refusal points to Settings). Links made by hand are never touched.

**Direct messages only.** The link allows `message.send` and `message.receive` between the two, and the message tools and `agent_list` for them, so it also works where a team has messaging off. A deny rule still refuses. It gives no task, Blueprint, room or settings right in any team: it does not let either side hand the other a share or add it to a room, and a pause of a team keeps its rules. What the Chief of Staff writes reaches a coordinator as **L2** data, like any agent's message.

**Who can hold the role:** an agent of the operator's own. The hub refuses an archived agent, one a collaborator owns or has borrowed, and, while owner enforcement is on, one with no owner. If the chosen agent stops qualifying, its links go and Settings says why.

**A collaborator reads what the Chief of Staff writes to their coordinator.** When a collaborator owns a team's coordinator (or has it on loan), every message between that coordinator and the Chief of Staff, in both directions, is theirs to read, like any message of their agent. The Chief of Staff must write nothing to such a coordinator that the collaborator may not see.

**The one exception to the owner's ceiling.** A member owner's ceiling does not reach the person's other agents. The hub's link is the only thing that widens it, so that every coordinator can answer, and only this far:

- only for the coordinator the hub linked, and only towards the Chief of Staff. The owner's other agents gain nothing, and the link lets the coordinator reach no other agent;
- only for direct messages. It never lets that coordinator hand the Chief of Staff a share or add it to a room, or the reverse, even where another rule (a link made by hand, a key rule) would otherwise allow it;
- only while the link stands.

A coordinator whose owner is disabled, expired or unknown, or which has no owner while enforcement is on, keeps its empty ceiling and cannot answer. The Chief of Staff's own ceiling gets no exception.

## Terms

These words have one meaning in every document.

- **Admin:** a console user with the `admin` role. The admin sees the whole console and manages users, grants and deciders.
- **Operator:** whoever makes the hub's decisions: the admin, or for one team's questions, access requests and Blueprint part, that team's decider. Where a document says "the operator", either may act, unless it says "admin only". "Administrator" in agent-facing text means the same.
- **Decider:** a console member the admin named for a team. A decider acts as the operator for that team only, and for access requests only inside the team's ceiling ([optional account provider](modules.md#account-provider)). Deciders write to the Blueprint through the same operator route as the admin, limited to status moves in their team's part.
- **Owner:** the console user an agent belongs to ([agent owners](https://github.com/Humalio/conclave-modules/blob/main/users/docs/authorization.md#agent-owners)). Owning an agent gives the person no admin power and gives the agent no permission by itself.
- **Member:** always a console user with the `member` role, who reads the projects granted to them. A team's agents are not members: a non-coordinator agent of a team is a team agent (a worker or a reviewer), and the Blueprint rights call it `member` only inside the rights matrix.
- **Decision:** either an entry of the Blueprint (an ADR, kind `decision`) or a team question an agent asked with `team_ask` (a row of the `decisions` table, listed in the team's decision log). A question can become an ADR when its `decision` flag is set. [Decisions](decisions.md) is about team questions.

### Preparation and Delivery

Preparation keeps the existing execution boundary. Ready work opens through the operator. Work recorded as a team finding gets independent review, and opening a task grants no rights to push, deploy, delete data, manage access or change the specification.
