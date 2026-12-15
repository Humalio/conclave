# Conclave connector

The connector runs on the computer where your agents work. It connects their coding clients to the hub, transfers files from approved folders, and starts a background turn for an agent when the hub has work for it (on by default for every agent on the PC; you can turn it off).

- [Install and pair the connector](onboarding.md#with-the-conclave-connector). You need Node.js 22 or later on the PC, and the prompt and code from the console's **New → Connect a PC** (ask the hub's admin for them). The installer is on the [Releases page](https://github.com/humalio/Conclave/releases) ([where to get it](onboarding.md#the-installer)).
- [Check a connection](#when-something-is-wrong)
- [Understand agent wake](#the-wake)
- [Move an existing installation](#moving-an-old-pc-conclave-migrate)
- [Disconnect or uninstall](#uninstall-and-disconnect)

For everyday use, see [Use the Conclave connector](connector-guide.md).

## Hub API reference

These routes exchange status, setup progress, and action requests between the hub and the connector. The console displays the reported state.

**One rule for every value.** A value the connector has not reported reads **Unknown** (`null` in the API), never a
guess. The hub never runs anything on a PC by itself: a PC action is stored as an order, and the connector fetches it on
its pinned poll.

**Text from the PC is untrusted.** Everything the connector sends is agent-side text (L2): a check's `detail`, a failed
order's `reason`, a disconnect's `left` sentences and any other `result`. The hub runs the leak guard on it before
storing it: a Conclave key shape is refused (`contains_key`) and raises a `connector_key_in_report` alert; other secrets
are redacted, as for reviews. The console shows it as plain text only, never as Markdown or a link.

### Who calls what

| Caller | Authenticates with | Routes |
|---|---|---|
| The console (admin) | console session with CSRF, scope `admin` in `scopes.ts` | PCs: `/api/pcs/:id/setup-timeline`, `/api/pcs/:id/actions`, `/api/pcs/:id/work`, `/api/pcs/:id/disconnect`, `/api/pcs/:id/suspend` and `/reactivate`, `/api/pcs/:id/usage`, and `/api/connector/versions…`. Agents on a PC: `/api/agents/:id/message-states`, `/api/agents/:id/context`, `/api/agents/:id/reset`, `/api/agents/:id/usage`; per team, `/api/teams/:id/context` and `/api/teams/:id/usage`. None is open to a member. |
| The connector | the PC's app key (`Authorization: Bearer ah_app_…`) | every other `/connector/v1/…` route: `check-in`, `orders` (with `/:id/result` and `/:id/progress`), `stream`, `versions/approved`, `update-result`, `setup`, `messages/unread`, `messages/shown`, `usage`, `agent-model`, `agent-role`, `short-login` ([Short-lived task logins](#short-lived-task-logins)), and `hardware` (compute machines only) |
| The connector, before it has an app key | the pairing code, once | `GET /connector/v1/hub`, `POST /connector/v1/pair` (served; see "Pairing") |
| The connector, during the transition | the PC's bridge key (`ah_brg_…`) | `POST /connector/v1/check-in` only, besides the bridge's own transfer routes. Never orders, versions, messages, usage or the disconnect receipt. |
| The connector, disconnect only | the disconnect order's receipt credential (`Authorization: Bearer ah_dsc_…`) | `/connector/v1/disconnect`, `/connector/v1/disconnect/result` |

The app key is the installation's identity: it reports, polls and fetches orders, and never acts as an agent. A suspended
PC's key is refused on every `/connector/v1/` route with 401. The one exception is the PC's own app key while its
disconnect order is open (below).

**The bridge key ends.** It is accepted for check-in only until the pairing route is in force; the hub release that turns
on `POST /connector/v1/pair` (with connector 1.0.0) refuses it on `/connector/v1/`. Disconnect and Re-enrol PC revoke it
with the app key.

## The connector's report

`POST /connector/v1/check-in` (app key, or bridge key during the transition), about once a minute, and at once after a
start, an update or a check:
```
{ "version": "1.4.0", "platform": "win32-x64",
  "node": "22.11.0" | null, "git": "2.47.1" | null,
  "clients": [{ "client": "claude_code" | "claude_desktop" | "codex", "version": "2.0.31" | null }],
  "auto_update": true | false | null,       // the PC user's local switch
  "remote_cleanup": true | false | null,    // the PC user's local switch: false means Disconnect only revokes access
  "remove_connector_with_last_hub": true | false | null,
  "usage_opt_in": true | false | null,     // the PC user's local switch for usage reports; the connector sends true unless they ran `usage off`
  "hardware_opt_in": true | false | null,  // on a compute machine: the user's switch for measuring (conclave hardware on|off); a module's switch, see below
  "agents": [{ "agent_id": "agent-…", "state": "open" | "repair_connection" | "chat_in_use",
               "profile"?: "work", "profile_hidden"?: true }],  // a run on an account profile: its name, or only that it is hidden
  "destinations": [{ "id": "dst_…", "label": "Projects on D:" }],  // restore destinations the PC's user approved there
  "legacy_leftover_kinds": ["unfinished_move" | "ca_setting" | "old_keys" | "bridge_pieces"],  // which pieces (fixed words, never a path)
  "legacy_leftovers": true | false,  // the old setup's pieces are still on the PC (see "Old setup left on the PC")
  "context": [{ "agent_id": "agent-…", "source": "connector" | "chat", "client": "claude_code" | "codex", "model": "claude-sonnet-4-5-…",
    "context_tokens": 62000, "window": 200000 | null, "percent": 31 | null, "turn_tokens": 120000,
    "compacted_at": 1763… | null, "compacts": 0, "at": 1763… | null }] }   // only while usage_opt_in is true; see Context size
```
Answer: `{ "ok": true, "orders": n, "handovers": n, "ignored_agents": n, "measure_only"?: true }` (`measure_only` only for a PC with a
compute role, see [Measure-only mode](#measure-only-mode)), where `orders` is the number of orders waiting (fetched with
`GET /connector/v1/orders`) and `handovers` the number of [key handovers](#receiving-a-rotated-key-or-a-recruit) open for this app key.
When a module grants [short-lived task logins](#short-lived-task-logins), the answer also carries `short_logins`, the holds this PC should keep a login for.

Every field is checked: a version is `^\d+\.\d+\.\d+(-[a-z0-9.]+)?$` and at most 40 characters; an unknown key, client
or state is refused with `invalid_argument`. The one exception is a **module's switch**: a field named `<word>_opt_in` whose
value is `true`, `false` or `null` (at most 20 of them). Core keeps none of these. It passes each to the loaded module that
declares it (the manifest's `contributes.checkInSwitches`), in the same transaction as the report, with `null` for a switch the
check-in left out; a switch no loaded module declares is dropped, and the check-in still answers ok. The PC reports only what it sees for its own agents: an `agent_id` whose
session key is not bound to this PC is dropped and counted in `ignored_agents`. Waiting for approval and Ready to open are
the hub's states and cannot be reported. The hub stores the latest report per PC and the time of the first and the
latest check-in.

**Restore destinations.** `destinations` lists the places on the PC where its user approved restores, at most 20, each
an id (`dst_` and 6 to 32 lowercase letters or digits, unique) and a plain label of at most 80 characters. It never
holds a path: the connector keeps each destination's folder, identity and agent config in its own record, and the
label is display text that passes the leak guard. A check-in without `destinations` makes them Unknown again (`null`).

**Which old pieces.** `legacy_leftover_kinds` says which kind of the old setup is left, so the console can say what to clean: `unfinished_move` (rollback copies kept, or an interrupted move), `ca_setting` (the old CA environment setting), `old_keys` (the old setup's key file) and `bridge_pieces` (the old bridge and helper files in the connector folder). Fixed words only, at most four, never a path; `legacy_leftovers` is `true` exactly when the list is not empty. The PC page names them next to "Left on this PC".

**The transfer loop reports the connector's version.** The file transfers run inside the connector and poll the hub's `/bridge` relay with the connector's own version; the PC page therefore shows no "bridge" version for a PC that has a connector (the Connector card has it), and "bridge x.y.z" only for a PC that has no connector yet.

**Old setup left on the PC.** `legacy_leftovers` is one yes or no: `true` while the PC still holds pieces of the old setup that `conclave migrate --finish --remove-legacy-ca` clears, `false` when it holds none, absent (Unknown, `null`) from a connector that does not report it. It is `true` while a move to the connector is not finished (the rollback copies are kept until `--finish`, or an interrupted move waits) and while the user's `NODE_EXTRA_CA_CERTS` still names this connector home's `hub-ca.pem` and that file is the CA the move pinned (a variable that `--remove-legacy-ca` would leave is not reported, so the flag never repeats with nothing to clear). The console does not say which; the PC's `conclave check` does. The flag never carries a path, a folder or a name (a path or a list is refused with 400); the connector reads it at most once a minute. `conclave check` says the same in words, as a `tip` line after the checks that passed, and offers the command: it never runs it and the check still passes. The console lists the PCs with leftovers (the PCs page filter **Old setup left**, a flag on the row, and the **Old setup** row of the PC's Connector card).

**Online** means a check-in within the last 90 seconds; otherwise the PC is **Offline since** its latest check-in, or
**Never connected** when there is none. This is the PC's state only: agents have no Online or Offline.

## PC status (console)

`GET /api/pcs` gives each PC a `connector` object:
```
{ "online": bool, "status": "online" | "offline" | "never" | "suspended" | "disconnected",
  "first_check_in_at", "last_check_in_at",
  "version", "platform", "node", "git", "clients": [...],
  "auto_update", "remote_cleanup", "remove_connector_with_last_hub", "usage_opt_in",
  "destinations": [{ id, label }] | null,
  "legacy_leftovers": bool | null,
  "version_status": "approved" | "pending" | "refused" | null,     // of the version it runs
  "update_available": "1.5.0" | null }                            // the newest approved version above it
```
Each field is `null` until reported. `status` is `disconnected` while the PC has a disconnect that Re-enrol PC has not
ended, `suspended` when the PC is suspended otherwise (**Suspend access**), and only then online, offline or never. The
console never shows "Offline since" for a suspended or disconnected PC.

**The PC page.** **This PC** opens with a header card: the PC's name with Rename, its status, what it is (its system when reported) and when it was added, and Remove PC where that applies. A description that only repeats the name is left out. Under it, one row of tiles answers "is it usable?" and each tile opens its tab: **Connector** says Not paired (until the first check-in), Online, Offline with when it was last seen, Access suspended or Disconnected; a module adds its own tiles to the row (the `pc.tiles` slot in [modules](modules.md)). A PC with no agents shows one dashed card, **Add the first agent to this PC**, with New session key. **Connector**, while the PC was never seen, is **Set up the connector**: three steps (PC added, Connector installed once the setup prompt's code was used, First check-in), "Step N of 3", and **Copy setup prompt**, which makes a new code (an unused one stops working, so it asks once more). After the first check-in the tab shows the connector's card; **Open connector console** shows only while the connector is online. Below, three action tiles: **Check this PC** (its button reads "Needs the connector" until the connector has checked in once), **Suspend access** (or **Resume access**) and **Re-enrol PC**. The page draws nothing for what never happened: no "never seen", "Not set" or empty card.

## Agents on the PC and the setup timeline

`GET /api/pcs/:id/setup-timeline` returns the PC's steps and, per agent, one state:
```
{ "steps": [{ "step": "added" | "paired" | "request_filed" | "approved" | "keys_collected" | "agents_connected",
              "state": "done" | "waiting" | "failed" | "not_yet", "at": ms | null,
              "reason": "plain sentence" | null,
              "next": { "action": "plain sentence", "who": "you" | "pc_user" | "agent" } | null }],
  "agents": [{ "agent_id" | null, "label", "team_id", "state": "waiting_for_approval" | "ready_to_open" | "connected" | "key_refused",
               "next": { "action", "who" } | null,
               "connected_at": ms | null, "last_active_at": ms | null,
               "pc_reported": "open" | "repair_connection" | "chat_in_use" | null }] }
```
The agent states (review v2 §3, and Key refused):
- **Waiting for approval:** the agent is in a team request the operator has not approved (it has no agent id yet).
- **Ready to open:** approved, and it has made no call of its own yet. While its keys are not collected on the PC, its
  next action is "Continue setup on the PC" (the PC's user); once they are, "Open the agent on the PC".
- **Connected:** its first authenticated call from its own client (`agents.connected_at`). A setup login or a check-in does
  not count. **Last active** is its latest call.
- **Key refused:** its keys were collected, and the hub accepts none of its session keys any more (revoked or suspended).
  It is never shown as Connected, the `agents_connected` step fails with "The hub no longer accepts the key of …", and the
  next action is yours: give the agent a new key. The connector's screen and `conclave setup status` say **Key refused by
  the hub**; when the hub refuses the PC's own app key, `setup status` says so and shows no agent as Connected.

Each step that waits or failed has one next action and names who takes it. For example: "Enter the pairing code on the
PC" (the PC's user), "Approve the team request" (you), "Open the agent on the PC" (the PC's user).

**Only current agents count.** An agent that is archived, or whose keys the PC confirmed for a team and that is no longer a
member of any live team (removed, or its teams are done or stopped), is **retired** here. It is not in `agents`, it never
makes `keys_collected` or `agents_connected` wait or fail, and a refused key of a retired agent is no problem: nobody needs
it any more. A vault agent, which belongs to no team, stays current until it is archived. The answer lists them apart:
```
"retired": { "agents": [{ "agent_id", "label" }], "cleanup": { "id", "state": "queued" | "fetched" | "done" | "failed" | "expired",
             "finished_at": ms | null, "removed": n, "kept": n,
             "kept_agents": [{ "agent_id", "label", "reason" }] } | null, "can_clean_up": true | false }
```
`agents` holds the retired agents whose folder entries are still on the PC (none that a finished clean-up took out). For a week after a clean-up finishes, the Setup card says what it did: "The last clean-up removed 2 agents and kept 1.", with the kept agents and why behind **Show which were kept** (a kept agent keeps its folder, so it is no longer offered for clean-up). A clean-up that failed or expired says "The last clean-up did not finish on the PC."
The step reasons are counts, never a list of names: "1 agent can't sign in", "2 agents can't reach the hub",
"3 of 5 agents have not made their first call yet". The console shows the names, by label, behind **Show which**.

**Clean up retired agents.** `POST /api/pcs/:id/cleanup-retired` (admin) queues one `release` order (below, [PC actions](#pc-actions))
for every retired agent listed, with the key each one had on this PC, and returns `{ action, agents }`. It is the same
order a move away from a PC uses (docs/checkout.md §8), so the connector does the same, and no more: it stops the agent's
runs, takes the Conclave entries, the registration and the key out of each of its folders, and removes a folder only when
the connector made it, nothing else uses it, and it holds no work that is not on a remote. Any other folder stays, with
its reason. While one clean-up is open a second is refused (`409 invalid_state`); a PC that is retired, disconnected or
whose connector is too old for `release` (`can_clean_up: false`) gets none. The console asks first and says what goes and
what stays. The audit log records `pc.cleanup_retired` (by you) and `pc.action_create`, each with the agents.

## PC actions

The fixed list of what an administrator may ask a PC to do: `check`, `restore`, `update`, `disconnect`, and `reach`, which a module queues for reachability checks: `POST /api/pcs/:id/actions` refuses it and module-provided orders. The order `deliver`, is the hub's own ([Delivery orders](#delivery-orders)): `POST /api/pcs/:id/actions` refuses it, and Reset is the one console route that makes one. The order `release`, is the hub's own too: a moved team's old PC gets one when the move is restored, or for a transfer as each member resumes (entries added to the order while it is queued), `{checkout_id, entries: [{agent_id, credential_id, key_id}]}` (at most 200 entries, ids only; only a connector of 1.0.6 or later is handed one, older ones keep it queued), and `POST /api/pcs/:id/actions` refuses it. It does not expire by the clock, Remove PC closes it, and its result is `{removed: [agent_id], kept: [{agent_id, reason}]}` with `reason` one of `cleanup_off`, `not_created_here`, `unmerged_work`, `ignored_files`, `in_use`, `not_bound` ([checkout](checkout.md) §8). Two more kinds are the hub's own, for a transfer's Soul and data members ([checkout](checkout.md) §2.2), and `POST /api/pcs/:id/actions` refuses both; only a connector of 1.0.6 or later is handed one:
- **`transfer_key`** `{checkout_id, action}` goes to the target PC. With `action: make` the connector makes one X25519 key pair for the transfer, keeps the private half in its home (`transfer-keys/<hub>-<checkout>.json`, owner-only, never in a project folder) and answers `{public_key}` (base64url); a second `make` answers the same key. With `action: drop` (cancel, expiry, or the transfer restored) it deletes the file. A key older than 72 hours is deleted by the connector on its own (checked once an hour).
- **`pack`** `{checkout_id, agent_id, key_id, recipient, approve, full, clone_folder, target_name}` goes to the member's PC. `clone_folder` is the team's clone beside the member's folder (empty for none), where a Claude Code member's git work is; `target_name` is the target PC's name for the approval card. `recipient` is the target's public key in base64url, never plain base64 (`/` and `+` are characters the order check refuses); `approve` is `yes` when another person owns the target PC, and the pack then waits for the PC user's **Allow** on the connector screen's Needs you card, a card of its own ("Send Rowan's work from this PC to <PC>, another person's PC", with what goes and the memory files by name, and, when the git work comes from the team's clone, that other members' work in that clone goes too; Deny stops the pack); `full` is `yes` when the bundle must hold the whole history (the transfer clones no repo). The connector refuses the pack (`not_bound`) unless the agent's folder still holds the key `key_id` names, stops the agent's run, packs and seals it (`connector/pack.mjs`), uploads the sealed chunks with `PUT /connector/v1/packs/:checkout/:agent/:idx` (raw bytes, at most 4 MiB and 16 bytes each, only while that order is open) and answers `{size, sha256, chunks, ephemeral, salt, branch, memory_files, branches, files, wip, shared, no_git, memory_names, left, left_count}`: `shared` when the git work came from the team's clone, `no_git` when no clone was found and no git work was sent, `left` the credential files, the files holding a key, the role-file edits and the other worktrees with uncommitted work ("worktree <name> (uncommitted work)") it left behind. A `.git`, `.claude` or `.codex` folder is never sent, at any depth of the notes. At restore, an arrived branch the clone has at an older commit is fast-forwarded, the default branch a fresh clone checked out included, and one with other commits there, or checked out with edits in any worktree of the clone, arrives as `transfer/<checkout>/<agent>-<commit>` (10 characters of the commit). A branch checked out in a worktree moves only through that worktree, when it is clean. A pack from the team's clone for a member now on Codex stops the restore with nothing unpacked (the hub refuses that move with `data_to_codex`). The hub keeps only these typed fields and screens the names. Its failures are fixed words: `not_bound`, `no_folder`, `too_big` (with the size), `denied` (the PC user denied it), `git_failed`, `upload_failed`; the hub adds `bad_pack` when the staged chunks don't match the reported size or SHA-256 (it then deletes them). Like `restore`, a pack is carried on at each check-in until it is done, so a restart neither packs twice nor loses one.

The target reads a staged pack with `GET /connector/v1/packs/:checkout/:agent/:idx` (its own app key; only the checkout's target PC, only while the pack is staged). Each administrator action is admin-only,
audited (`pc.action_create`, `pc.action_report`, and `pc.action_close`, `pc.action_replace`, `pc.action_cancel` below), and carries typed data only: never a path or a command.
An installed update waits for the PC to check in before the hub marks it done. A check-in reporting the target version or newer closes the order (`pc.action_close`). An open order can also be replaced by an order for a newer version (`pc.action_replace`), cancelled from the PC page (`pc.action_cancel`), fail, or expire. The hub refuses a second order for the same or an older version and refuses remote updates while the PC reports that auto-update is off.

| Route (console) | Does |
|---|---|
| `GET /api/pcs/:id/actions` | The PC's orders, newest first |
| `POST /api/pcs/:id/actions` `{kind: "check"}` | Check this PC |
| `POST /api/pcs/:id/actions` `{kind: "open_console"}` | Ask this PC to open its connector console in its own desktop browser |
| `POST /api/pcs/:id/actions` `{kind: "restore", checkout_id, destination_id}` | Restore, only while that checkout is `rendered` and targets this PC, and only to a destination its user approved there (the latest check-in's `destinations`); anything else is refused with `invalid_state`. The order carries the two ids, never a path. |
| `POST /api/pcs/:id/actions` `{kind: "update", version}` | Update to an approved version above the one the PC runs; a lower or equal version is refused with `invalid_argument` (no downgrades) |
| `POST /api/pcs/:id/disconnect` | Disconnect this hub from this PC (below) |
| `POST /api/agents/:id/reset` | Reset an agent's context: a `deliver` order with `reason: "reset"` to the PC that runs it ([Reset](#reset)) |
| `POST /api/pcs/:id/suspend`, `/reactivate` | **Suspend access** and its undo (existing routes, renamed in the console). Reactivate is refused with `invalid_state` while the PC has a disconnect that Re-enrol PC has not ended |

For a rejected reply on an open action, **PCs → Actions** shows the last reason and what to check before trying again.
Audit keeps a reason code and the matching action, leaving the request and its contents out. When the PC sends a valid
reply, the action updates normally. Hub logs distinguish an unreadable reply, a rejected result and a late reply.
Turn renewal stopped by a team pause is recorded separately as an expected stop.

An order: `{ id, kind, state, payload, created_at, created_by, fetched_at, finished_at, result }`. Its `state` is
`queued`, then `fetched` once the connector took it, then `done` or `failed`. One open order per kind and PC: a second is
refused with `conflict`. An order not fetched in 24 hours becomes `expired`, and so does an order the connector fetched but
did not report within 24 hours of `fetched_at` (its `result.reason` says so), so a lost order never blocks its kind for good.
A `reach` order is short: it expires 60 seconds after it was made if not fetched, and 60 seconds later if fetched with no
result. One open `reach` per PC: a second is refused with `conflict` ("A check is already running").

**What the connector does with them** (its side, for the contract):
- **Check this PC** runs the same bounded, read-only status as the local Check connection, and reports it as the rows
  above: keys are named by their id, never their value (a row that holds a key is refused, `contains_key`).
- **Open connector console** sends a one-minute request to an online connector running 1.0.10 or later in standard mode.
  The connector opens the same loopback screen as `conclave setup` in the desktop browser on that PC. The hub receives
  only the result of the browser request. Approvals still require a click on the PC.
- **Restore** runs checkout's §6 from the validated handouts into the approved destination: the config scan, the host
  and ref checks and the no-push rule stay, and it asks the PC's user again before trusting a folder whose identity or
  agent config changed since they approved it.
- **Notifications on the PC** (a setup step to take, an action the PC's user must confirm) are in fixed words built
  by the connector from hub ids and counts, never text from the hub, an agent or a message.

| Route (connector, app key only) | Does |
|---|---|
| `GET /connector/v1/orders` | The PC's queued orders; each moves to `fetched`. With `?wait=N` (at most 25) the hub holds the answer until an order is queued: the [long poll](#the-push-stream) |
| `GET /connector/v1/stream?installation=…` | The [push stream](#the-push-stream): Server-Sent Events that only say "orders waiting" |
| `POST /connector/v1/orders/:id/result` `{state: "done" \| "failed", result}` | Reports the outcome, once. Only for an order of this PC in state `fetched`: another PC's order, or one already reported, answers `not_found` (the connector then drops the result from its outbox). The order is looked up by id and PC, however many newer orders the PC has. For `check`, `result` is `{checks: [{name, ok, detail}]}`, at most 40 rows of 200 characters; for `reach`, `{results: [{machine_id, state, ports, ping, rtt_ms}]}`, one row per machine of the order, `state` one of `reachable`, `no_answer`, `not_local`, `jump_host`, `not_found`, `ports` a subset of 22, 3389 and 445, `rtt_ms` a whole number or null; for a failure, `{reason}` (and for `reach`, `code: "checks_off"` when the PC user turned checks off). Both pass the leak guard. A delivery's `result` (`deliver`) is `{reason, code}` when it failed, the reason a sentence of at most 1,000 characters. |

### Disconnect this hub from this PC

**Disconnect this hub from this PC** (admin) stops that hub's access for the installation at once. The installation then fetches one expiring disconnect order with a credential that can do nothing else. It stops that hub's work, removes that hub's keys and entries, keeps a journal so an interrupted cleanup resumes, and reports back; the console shows **Access revoked**, **Cleanup pending**, **Removed** or **Needs attention**. The connector itself is removed only when no hub remains and the PC's user chose that. The PC's user can turn remote disk cleanup off, and then the order only revokes access.

**Remove PC** (admin, [operations.md](operations.md#remove-a-pc)) comes after a Disconnect or a suspension, for a PC that no longer exists: it takes the PC off the hub. It is refused while the PC is connected (a check-in, a bridge poll or a login in the last 90 seconds). Afterwards the PC's own connector, if it ever calls again, sees its app key refused as **revoked**, not unknown: the hub keeps a tombstone of each removed key (app, session and bridge keys), and each attempt is audited. Remove PC sends nothing to the PC and deletes nothing there; to clean the PC itself, Disconnect it first and let the order finish.

Uninstall removes what the connector created or changed, and nothing else. A shared setting is restored only while it still holds the value the connector installed. An edited file, a conflict or an entry of unclear ownership is kept and listed. Repositories, worktrees, chat history and the user's own settings are always kept.

`POST /api/pcs/:id/disconnect` `{}`. At once, on the hub: the PC is suspended (its app keys, its bridge key and its
agents' session keys bound to it stop working) and the hub stores one disconnect order. The PC keeps the existing status
`suspended`; the disconnect itself lives only on the order. The response lists what the order removes and keeps:
```
{ "disconnect": { "state": "access_revoked", "created_at", "expires_at",
  "removes": ["This hub's worker and transfers, stopped first", "This hub's keys on the PC",
              "This hub's folder registrations", "The connector's files for this hub"],
  "keeps": ["Repositories and worktrees", "Chat history", "The PC user's own settings", "Other hubs on the PC"],
  "remote_cleanup": true | false | null } }
```
States, in the console's words:
- **Access revoked** (`access_revoked`): the hub refuses the PC; the order waits for the connector.
- **Cleanup pending** (`cleanup_pending`): the connector fetched the order and is cleaning up.
- **Removed** (`removed`): the connector reported the cleanup done.
- **Needs attention** (`needs_attention`): the connector reported a failure, or nothing was fetched before `expires_at`
  (7 days). The detail says what is left.

When the PC's user turned remote cleanup off, the connector still fetches the order and reports `cleanup_off`; the order
then stays at **Access revoked**, and the console says "Cleanup turned off on the PC" instead of waiting 7 days.

**After a disconnect only Re-enrol PC brings the PC back.** Reactivate is refused (above). Re-enrol PC ends the
disconnect: it retires the receipt, revokes the old keys and the bridge key, makes the PC active again and issues a new
code, as Re-enrol PC does today. It makes the PC active even if it was already suspended before the disconnect: Re-enrol
is a deliberate act, so suspend the PC again afterwards if it should stay off.

**The receipt credential** (`ah_dsc_…`) is a key, under the same rules as the others in authorization.md:
- It is stored as a verifier only (an HMAC with the hub's pepper), never in clear.
- It is handed out only as the answer to the PC's own app key while the order is open: that key gets 401
  `{error: "disconnected", receipt, disconnect_url}` and nothing else. Each hand-out replaces the last, so a lost answer is
  recovered by calling again. Never in a console answer, the `disconnect` object, the audit or a log.
- Once a result is reported or the order expired, no new receipt is handed out: the app key gets a plain 401.
- It is retired after the result, at `expires_at` and on Re-enrol PC.
- The leak guard knows the `ah_dsc_` shape, like `ah_app_`, `ah_ses_`, `ah_set_`, `ah_brg_` and `ah_tok_`.

| Route (receipt credential) | Does |
|---|---|
| `GET /connector/v1/disconnect` | The order; the state moves to `cleanup_pending` |
| `POST /connector/v1/disconnect/result` `{state: "removed" \| "needs_attention" \| "cleanup_off", left?: [plain sentences, at most 20]}` | Reports the outcome, once; the `left` sentences pass the leak guard |

`GET /api/pcs` carries `disconnect` for each PC (the latest order without its receipt, or `null`).

## Connector versions

An admin (the operator) approves each connector version once. A version is known to the hub when a PC reports it or when it is added by
hand.

| Route | Does |
|---|---|
| `GET /api/connector/versions` | `{versions: [{version, status: "pending" \| "approved" \| "refused", first_seen_at, first_seen_pc, decided_at, decided_by, pcs}]}`, newest first; `pcs` counts the PCs that run it |
| `POST /api/connector/versions` `{version}` | Adds a version by hand (pending) |
| `POST /api/connector/versions/:version/approve`, `/refuse` | Decides it; audited `connector.version_approve`, `…_refuse` |
| `GET /connector/v1/versions/approved` (app key) | The approved versions, for the connector's update check |
| `PUT /api/connector/versions/:version/files/:name` (raw bytes) | The release script uploads one file of a signed release; see [Releases on the hub](#releases-on-the-hub) |
| `POST /connector/v1/update-result` (app key) `{version, ok, reason?, source?}` | The connector reports how its last update went; see [Releases on the hub](#releases-on-the-hub) |

Only the newest approved version is supported. Approving a version retires every older approved one (status `retired`, audited as one `connector.version_retire` event naming them); the hub also retires them once when it upgrades. The row stays for the record. An update order is accepted only for an approved version, never a retired one, and `/versions/approved` lists only the newest. A PC that still runs a retired version keeps working: its status has `update_needed: true`, its row says **Update needed**, and Needs you shows "PC X runs an old connector". The Connector versions card lists the supported version, versions waiting for approval and retired versions a PC still runs ("Old · on N PCs · update"); the rest are under History.

### New signed releases are found by the hub

The hub watches its Releases page itself (`server/src/connector/releaseWatch.ts`): at start, then at least every hour, it makes **one** listing call to the GitHub API for the repository the Releases link names (`CONNECTOR_RELEASE_URL`, else the `release_base` in `release-keys.json`), with `If-None-Match` so an unchanged list costs no allowance; a rate limit is waited out. It makes no request at all when that link is not on github.com. For each `connector-v<version>` release it does not know yet it downloads the manifest and its signature (never the bundle) and checks them with the connector's own check (`deploy/client/connector/release.mjs`) against the keys in `release-keys.json`; the version comes from the signed manifest, and 1.0.0 sorts above every 0.10.x. A release that checks out is approved by itself (audited `connector.release_found`, then the usual `connector.version_approve`, which retires the older versions) when **Auto-approve** is on (the switch in the Connector versions card header, next to History: "New signed releases are approved for every PC without asking you."), which it is by default (`PUT /api/connector/auto-approve {on}`; `GET /api/connector/versions` returns `auto_approve` and each version's `signed`). With the setting off it waits as **to approve** with Approve and Refuse, marked "Signed release". A release with a missing or bad signature, an unknown key or a malformed manifest is ignored and raises one `connector_release_unverified` alert (warning) naming the version and the reason; it is not alerted again while its files stay the same. A signed release whose bundle is not uploaded yet waits for the next check. A version already decided (approved, refused or retired) or already found is never touched again; one a PC reported first, still pending, is checked like any other, so Refuse sticks, and a version not above the newest approved one is recorded as retired.

A reported version becomes pending only when it is well formed, above the newest approved version, and fewer than 5
versions are pending; otherwise the report is stored and no entry is made. A pending version raises one
`connector_version_pending` alert (info) until it is decided.

### Releases on the hub

A release can go live with no GitHub release: the release script uploads the five signed files to the hub, and the hub
serves them to PCs and installers itself (`server/src/connector/hubReleases.ts`).

**Upload.** `node deploy/release/connector-release.mjs upload --dir <folder sign wrote> --hub <address>` checks the folder
as a PC would, logs in with the admin account (`ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_TOTP`, or `--env <file>`; never
printed), and sends each file as raw bytes to `PUT /api/connector/versions/:version/files/:name`: admin session and CSRF
token, as every console route, never open to the Assistant. The names are the release's own (`conclave-connector-<v>.json`,
`.json.sig`, `.bundle`, `conclave-install-<v>.mjs`, `SHA256SUMS`), each with a size limit (the bundle 25 MB, the installer
1 MB, the manifest 64 KB, the signature and `SHA256SUMS` 4 KB). Each file goes into the hub's content-addressed blob store
and is audited `connector.release_upload`. When the five are there the hub checks them with the connector's own check
(`deploy/client/connector/release.mjs`) against the keys in `release-keys.json`: the signature, the version, the bundle's
and the installer's size and SHA-256 against the signed manifest (which must sign the installer), and `SHA256SUMS` listing
exactly the four files with their hashes. A release that checks out is recorded as checked (audited
`connector.release_checked`) and handled like a release the hub found on GitHub: a new version is added and, with
**Auto-approve** on, approved. A release that does not check out is refused, all of its
uploaded files are dropped, and the upload answers `409 release_refused` with the reason (audited
`connector.release_upload_refused`). A checked release never changes: uploading other bytes under its name is refused, the
same bytes are accepted again. Last, the script reads every file back from the public route and compares it with the
folder byte for byte. Old releases stay on the hub.

**Serving.** `GET /connector/v1/release/connector-v<version>/<name>` (no key, rate limited like every public route) serves
a checked uploaded release first, byte for byte as uploaded, for any version the hub holds; then the release folder
(`CONNECTOR_RELEASE_DIR`), then the hub's own copy of the approved GitHub release. A prompt for a version whose installer
the hub holds names the hub's copy and its SHA-256.

**PCs fetch from the hub first.** The connector's update ([Self-update](#self-update)) asks its hub's release route for
each file, over its pinned connection, and asks the Releases page only for a file the hub does not give (not there, the hub
unreachable, an error). A file the hub gives is checked like any other and is never replaced from GitHub: a changed file
is refused. The installer does the same when it is given `--hub`. After each update the connector reports
`POST /connector/v1/update-result {version, ok, reason, source}` (`source`: `hub`, `github` or `hub+github`; an older hub
answers 404 and nothing changes). The PC page shows it as **Last update** (Updated or Refused, from this hub or GitHub,
and the reason). A release refused because it could not be trusted (unsigned, an unknown key, a bad signature, a changed
file) raises one `connector_update_refused` alert (warning) naming the PC, the version, where the files came from and the
reason; it clears when the PC next updates. The Connector versions card marks an uploaded release "Signature checked · on
this hub" with its release date, the PCs that run it, and any PC that refused it with the reason.

**GitHub later.** `node deploy/release/connector-release.mjs fetch --hub <address> --out <empty folder>` writes the hub's
set into a folder and verifies it, so the same files, byte for byte, can be published with
`gh release create connector-v<version> <folder>/*`; see [connector releases](connector-release.md#upload-to-the-hub).

## Messages: delivery states

For the messages an agent receives, the console shows one state per message:
- **Not delivered yet:** no session of the agent has fetched it (`message_delivery_cursors.delivered_seq` below it);
- **Delivered:** a session fetched it;
- **Shown to the session:** the PC reported that the reminder line showed it to the agent's session. The console says
  "reported by the PC";
- **Read:** the agent confirmed it (`acked_seq`); `message_read` confirms what it returns. A `since` that jumps over
  messages the login has not had is only a look: it moves no position, so the next read starts where the login was.

`POST /connector/v1/messages/shown` (app key) `{agent_id, room_id, seq}`: the highest message the reminder line showed,
for an agent whose session key is bound to this PC and who is in that conversation; any other is `not_found`.
`POST /connector/v1/messages/unread` (app key) `{agent_id}` gives the counts the reminder line is built from ([below](#the-one-reminder-line)).
`GET /api/agents/:id/message-states?room_id=` returns
`{states: [{room_id, last_seq, delivered_seq, shown_seq, shown_reported_at, acked_seq}]}`.

`GET /api/conversations/:roomId/delivery` (admin only) returns `{last_seq, members: [{agent_id, label, delivered_seq, shown_seq, shown_reported_at, acked_seq}]}`:
the positions of each agent in the conversation. The room works out each message from them: a message is **Read** when
`acked_seq` has reached it, else **Shown to the session (reported by the PC)** when `shown_seq` has, else **Delivered**
when `delivered_seq` has, else **Not delivered yet**. `shown_seq` is `null` (Unknown) until a PC reports, and an Unknown
is never counted as shown. The sender and hub notices are left out.

**The shown report is the PC's word.** A PC can say a message was shown and the session never saw it, so the console says
"reported by the PC" and the hub never treats Shown as Read: only the agent's own acknowledgement (`acked_seq`) is Read.
The report carries a position only, never message text, and only for an agent whose key is bound to that PC.

### The operator posts in a team room

The console's team-room screen (Chats) has a composer for the operator: one text field and Send (Enter sends, Shift+Enter makes a line), on desktop and phone. Under it the console says whom the post wakes (`POST /api/conversations/:roomId/wake-preview {body, reply_to?}` answers `{wakes: [{agent_id, label}], all, members}`), because each wake is a paid agent turn.

- **Route.** `POST /api/conversations/:roomId/messages {body, client_msg_id, reply_to?}`: a signed-in human admin only, with CSRF, as other admin writes; a member and every agent are refused. Team rooms only: a direct room is two agents' own conversation and is refused (to reach one agent, mention its `@label` in the team room). Up to 8,000 characters, 10 posts a minute for each admin (`429 rate_limited`). `client_msg_id` (8 to 100 letters, digits or `. : _ -`) makes a retry or double tap store one message (`duplicate: true`). An agent that has "Head of Operations" in its label and acts for the operator keeps posting as itself with `message_send`: no agent tool or route sets the operator sender.
- **Storage.** The `system` kind with `sender_agent_id` NULL and `messages.sender_user_id` set (migration 0180, added with `ALTER TABLE`). A hub system message leaves it NULL. One helper, `senderOf(m)` (with `fromOf` and `trustOf`), tells an agent, the operator and the hub apart, and every reader uses it: `message_read` and work items (`from: operator`), the console view (`from: operator` with the admin's name, shown as "Operator (name)"), the connector's unread summary and the wake.
- **Trust.** An operator post is **L0**, like the operator's answers to `team_ask`; it is a message, never an instruction that overrides a directive. Agent messages and hub messages stay L2.
- **Who it wakes.** In a team room, a message (the operator's or an agent's) wakes only the members it concerns: those it names (an `@label` mention, the same match agents' mentions use), the one whose message it replies to, and the assignee and reviewer of every task of that team whose id it names. A message that concerns no one wakes only the team's coordinator. The others read it unread at their next turn. The team setting **Wake everyone on every room message** (off by default; `PATCH /api/teams/:id {wake_all}`) wakes every member instead. Hub system messages still wake every member. An agent is woken by operator posts at most once a minute in a room; the later posts wait for it as unread messages.
- **Audit.** `message.operator_post` records the room, the message id, the length and the admin, never the text. The console shows the text escaped, as for other messages.

## Measure-only mode

A PC with a compute role runs the connector only to measure itself. The check-in
answer says `measure_only: true`, and then:

- **Orders.** The hub refuses every PC action but `update` for it with `invalid_state` ("its connector only measures it"), and never picks it to check other machines (`reach`);
  Disconnect works as for any PC. The connector also refuses `check` and `restore` from that hub with a fixed reason.
- **Opt-in.** `conclave hardware on|off` (also `conclave settings hardware on|off`) sets `hardware_opt_in` in
  `preferences.json`; `conclave hardware` shows it. The check-in passes it on to the module that measures, which keeps it; core keeps nothing of it. When a hub upgrades (core migration 0235), each PC's last reported value, on or off, is parked for that module until the module's own migration takes it over; while values are parked, a hub without that module starts only with `--without hardware`. A hub where no PC reported the switch parks nothing. The upgrade is forward-only: the way back is the backup taken before it. Never set reads as **on** (a compute machine works with no step after setup, and the check-in reports `hardware_opt_in: true`); `conclave hardware off` is kept and nothing is measured then. This default is the operator's rule of 22 November, set by the coordinator: "Wakes should be on by default. By default a full workflow as you are testing should work without configuration. Not enable things here and there." A hardware report carries only numbers, no content, and an explicit off is never turned on.
- **Samples.** While opted in, the worker samples the whole machine every 15 seconds (CPU % from the CPU times since the
  last sample, memory from the OS, GPUs from `nvidia-smi` when present, asked once and not again when missing) and
  sends each measure-only hub its samples after each check-in: `POST /connector/v1/hardware` with the app key,
  `{samples: [...]}`, numbers only. Samples a hub could not take because it was unreachable are kept for the next
  check-in, the newest 120. Turning measuring off drops the waiting samples.

## Usage and cost (admin only)

`POST /connector/v1/usage` (app key) `{day: "2026-11-19", rows: [{agent_id, client, model, input_tokens, output_tokens,
cache_read_tokens, cache_write_tokens, sessions, turns?}]}`: aggregate numbers only, from the connector's registered worker
sessions, and unless the PC's user turned usage reports off (`usage_opt_in` in the latest check-in; otherwise refused with
`invalid_state`). Agents need a session key bound to this PC, or a historical key bound there during the reported UTC day.
A partially valid report returns `{ok:true, accepted, rejected:[{index,reason}]}`, using a zero-based row index and
`invalid_row` or `agent_not_bound`. Only the accepted measurements replace their previous rows. A complete report replaces
current seats' rows for the day and keeps previously reported history from moved seats. Rows for the same agent, client and
model in one report are summed. An entirely invalid or oversized report leaves stored measurements intact, and the connector
continues sending other days. A report can contain up to 500 rows. `turns` is optional and its absence or explicit null is
stored as Unknown (null); any total that includes such a row reads Unknown.
**Woken turns.** When a turn the wake started ends, the connector reads the token numbers its run output carries (Claude Code's result line, Codex's turn.completed, and a usage object on Hermes' result line) and records them for that agent under its own client, with the session registered for the report. Numbers and the model name only, while usage reports are on; a turn whose output carries none (a Hermes build that prints none) adds nothing, and the agent shows as not reported rather than as 0. Codex names no model in that output, so its tokens count but its cost reads Unknown. Usage > Agents counts a task its assignee finished (done or approved) under Tasks done, and the Agents list and the agent page name the agent's own client (Claude Code, Codex, Hermes Agent), not the app key it logged in through.

Turning the switch off stops new reports; how long the hub keeps what was
already sent is a separate retention rule: 400 days by the day the row describes (`retention.usage_days` in settings, or
`RETENTION_USAGE_DAYS`), the same whether the PC's user later turns reports off or not (review v2 §14).

`GET /api/pcs/:id/usage?days=30` (admin only, never for a member): `{opted_in: bool | null, reported: bool, days: [...], total:
{input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, turns, cost_usd}, priced_at: "API list prices"}`. The cost is computed by the hub from a list-price
table in its config (`connectorPrices`, per million tokens), labelled "at API list prices" wherever it shows; a model with no
list price has `cost_usd: null`, and so does the total. `reported: false` marks an unmeasured window, even while sharing is on. The PC card shows total tokens and their four components. Cached reads and writes count toward token volume and use their own prices. Older entries with an unknown model and all four counts at zero are excluded from measured usage. The PC endpoint provides `unmeasured_entries` when it excludes any. The record count is the number of measured usage entries, which can include individual model messages or complete turns depending on the reporting source.

`GET /api/agents/:id/usage?days=30` and `GET /api/teams/:id/usage?days=30` (admin only, never for a member):
`{reported: bool, total: {…as above}, by: [...], priced_at: "API list prices"}`. An agent's usage is summed over every
PC that reported it, with one line per PC in `by` (`pc_id`, `pc_name` and the totals). A team's is summed over its
current members, with one line per agent (`agent_id` and the totals), whatever team the work was for: the connector
reports per agent, not per team. `reported` is false while no PC sent anything for them in the window; the console
then reads Unknown, not zero. `days` is 1 to 90. Usage uses UTC calendar days, including today. The Usage overview counts measured tokens across reporting PCs for each included agent. A team filter selects the team's agents and includes their usage from any team. Hub reply estimates come from recorded reply sizes and display separately from model usage.

## Work on this machine (admin only)

The PC page's **Work on this machine** card, beside **Usage · 30 days**, says what agents report doing on that PC or server
right now, when each piece started, and when it ends (approximately) or ended. It answers "who is deploying on this box, and
until when" for work that holds no lease, such as an SSH deploy.

- **Reporting.** The task's assignee adds `machine` to the `task_progress` it already sends: the machine's name on the hub
  (any letter case), or a name a module resolves, such as a compute machine's SSH alias. The `note` is what the work is (one
  line, at most 120 characters on the card, shown as plain text). `machine_until` is the agent's own estimate of when that work
  ends (epoch ms, at most 14 days ahead); it is never taken from `until`, the check-in time that covers everything the agent
  holds. Without an estimate the card says **check in by** and the task's check-in time. `machine_done: true` ends the work
  (with no `machine`: on every machine of the task). A later report on the same task and machine updates the same row.
- **Who.** Only the task's assignee, while the task is in progress, puts work on a machine. A contributor's note, a coordinator's
  note on submitted work, or a name the hub does not know saves the note on the task as before and says why nothing was shown.
- **Which machines.** Core matches the names in its own `machines` table, for any team: a server registered by name only
  (Add machine, no connector) counts. A module may resolve other names through `machineWork.resolve` and applies its own rule
  on which teams may: Hardware resolves a compute machine's SSH alias (its `access`) only for a team the machine serves, the
  same rule as joining its line. Core never reads a module's tables.
- **Holds and leases.** Modules add their own rows through `machineWork.rows`: Hardware's machine holds (with the estimate the
  holder gave; work done under a hold shows as that hold), and GPU leases once started (with the lease's fixed end). Each
  row carries its source.
- **The card.** Open work first, the one due soonest on top, then work that ended in the last 24 hours, newest first; at most 8
  rows. Each row: team · agent and the work; the task (a row opens it) and when it last reported; on the right **ends about**,
  **ends** (a lease) or **check in by**, or **ended**, with when it started and how long it ran; and a pill: **Running**,
  **No report** or **Ended**.
- **Stale rows.** An open report whose expected time (the estimate, else the check-in time, else the team's default check-in
  after the last report) has passed says **No report** and **was due**. It closes by itself when its task leaves in progress
  (submitted, withdrawn, done, cancelled), or 24 hours after its last report; a row closed that way says **last heard** and the
  time of its last report, never an invented end. A lease never says No report: it ends at its fixed time.
- **Keeping.** Rows (`machine_work`) follow the PC when it is removed and are deleted with the daily usage beside them
  (`retention.usage_days`).

`GET /api/pcs/:id/work` (admin only): `{work: [{source: report | hold | lease, agent, team, task, what, started_at, reported_at,
end: {at, kind: about | fixed | check_in} | null, ended_at, state: running | no_report | ended, due_at, last_heard}], open, ended}`.

## Add PC: download and pairing

`POST /api/pcs/add` answers the PC, its key and the code, and:
```
{ "download_url": "https://github.com/…/releases/latest" | null,
  "connector_version": "0.9.5" | null,
  "pairing": { "code", "code_expires_at": ms, "ca_check": "ab12 cd34 ef56 7890", "hub_origin" } | null,
  "connector_prompt": "…" | null,
  "connector_unavailable": "no_origin" | "untrusted" | null }
```
`connector_prompt` is the hub's one prompt ([onboarding.md](onboarding.md#the-prompt)): the same text for every PC, with no code and no PC name in it (an invite's code gets the short prompt, which names its team and role, leaves out the setup questions, and first checks for a connector on the PC with `conclave version` and `conclave setup status --hub <hub id>`: a hub already paired redeems on its key, a connector of any released version pairs this hub with `conclave pair`, and with no connector the installer runs); the console shows the code apart from it. There is no other prompt. When it is
`null`, `connector_unavailable` says why (no CA certificate, or no HTTPS public address) and the console says so too. The console sends `require_prompt: true`: then a hub that cannot make a prompt creates no PC and answers 409 with the cause and how to fix it (`CA_CERT_FILE`, `PUBLIC_URL`). The console lowercases the PC name as it is typed (lowercase letters, digits and dashes, up to 63). `GET /health` carries a `boot` id; an open console page that sees it change, or the hub come back after an outage, reconnects, reads the shell again and redraws the screen.
The download link comes from the GitHub Releases page set in the hub's config (`CONNECTOR_RELEASE_URL`, https only); `download_url` is
`null` when it is not set. The prompt names the files themselves, the release assets under the approved version's tag:
`https://github.com/<owner>/<repo>/releases/download/connector-v<version>/conclave-install-<version>.mjs`, and, when the prompt has no SHA-256 for the
installer, `SHA256SUMS` beside it to check it against. Any GitHub releases link gives the same address: the Releases page, `/releases/latest`,
`/releases/download` or a tag's page; another host with the same `/releases` layout gets the same rule on its own address. Any other link is
taken as a folder holding the release files, and the prompt names `<link>/<file>`. The prompt never names the hub's own release route
(`/connector/v1/release`) unless the hub holds that version's installer and three signed files, even when `CONNECTOR_RELEASE_URL` points
there: without them the route answers 404. With no usable link, the prompt names the GitHub release in the connector's `release-keys.json`
(`release_base`), and only when that is missing too does it tell the agent to ask the operator. Through a relay, the hub's own
copy is named first ("The installer through the hub", under Relays). `connector_version` is the newest version the operator approved (Connector versions), so the console
names the installer to run, `node conclave-install-<version>.mjs`; it is `null` while none is approved, and the console
then says `conclave-install-<version>.mjs`. The code is in this answer once and is never written to the audit or a log; **New code**
(`POST /api/pcs/:id/prompt`, before the PC has paired) voids the old one, and Re-enrol PC (`POST /api/pcs/:id/re-enrol`) makes a new app key and code.

**Trust modes.** A hub without `CA_CERT_FILE` is **Public**: Add PC answers `pairing: {ca_check: null, trust: 'public', trust_note}` and a prompt with no `--ca`; the installer's `--ca` is optional (present but empty is refused), and `conclave pair --hub <url> [--check <hex>]` has no `--check` for Public. The PC trusts only Node's built-in public roots (`tls.rootCertificates`) through one shared TLS helper used by pairing, REST, the live link, sync and the key service; `NODE_EXTRA_CA_CERTS` and the OS store are not read and `rejectUnauthorized` is never false. The PC's `POST /connector/v1/pair` sends `hub_ca_sha256: "public"`, which a hub without a CA requires and a hub with one refuses (`wrong_hub`). The key file records the mode as `ca_sha256: "public"` with no `ca_pem`; a Public and a Private section never match, and a re-pair in the other mode needs the user's confirmation (`ca_changed`) and replaces the old section. The hub checks its own certificate (`HubCertificate`: at start, every 6 hours and before it makes a prompt; one HEAD request to its own address, host name checked, no redirect followed). A certificate error (`untrusted`) blocks Add PC (409, `connector_unavailable: "untrusted"`); a network failure (`unverified`) does not. See [getting-started.md](getting-started.md#certificates).

**Pairing.** The agent on the PC asks its user for the code and passes it to the installer on standard input (`--pair -`), never as an argument or in a file ([onboarding.md](onboarding.md#the-code)). Add PC, New code and Re-enrol PC answer `pairing: {code, code_expires_at, ca_check, hub_origin}` next to `code`. `POST /connector/v1/pair` answers `code_kind`: `pc` for a code from Add PC, `invite` for a [collaborator invite](https://github.com/Humalio/conclave-modules/blob/main/users/docs/onboarding.md#an-invite-for-a-collaborator), with `invite: {id, project, team, role}`. After pairing, `GET /onboard/choices` (app key) lists the projects, their teams and roles for a code from Add PC, and only the invite for an invite. The code is the same single code: `/onboard/enrol` (`setup.mjs`) keeps today's rules, and `/connector/v1/pair` adds the 30 minutes and the binding below. `pairing` is `null` when the hub has no HTTPS public origin (`connector_unavailable`: `no_origin`) or its certificate is a certificate error for the public roots with no CA set (`untrusted`). Otherwise a hub with no CA is Public and a hub with one is Private (see Trust modes).

**The hub's identity.** Each hub has one stable id, `hub-` and 12 base32 characters, made the first time it is asked for and kept in its settings. `GET /connector/v1/hub` (no key) answers `{hub_id, origin}`, so the connector learns the identity over the CA-checked connection before it sends a code. The key file's section for the hub is `<hub id>@<CA sha256>`.

**The connector checks the hub first.** The console shows the code together with the short form of the hub's CA
fingerprint (`pairing.ca_check`: the first 16 hex characters of the SHA-256 of the CA the hub serves at
`/onboard/ca.crt`, in groups of four), and the PC's user enters both. Before it sends anything, the connector opens TLS to
the hub, takes the CA the server presented, and compares its fingerprint with the one entered. Only on a match does it
send the code. On a mismatch it says so on its local screen ("This is not the hub you were given: its certificate does not
match") and sends nothing, so someone in the middle ending TLS with their own CA never sees the code. The hub's own
comparison below stays as a second check.

**Exactly one certificate is pinned.** The text the hub serves at `/onboard/ca.crt` must hold one PEM block. A second
certificate after the first would be trusted too, behind the first one's fingerprint, so pairing refuses it (`ca_bundle`:
"The hub serves more than one certificate where it should serve exactly one") and sends nothing. The key file stores the
parsed certificate's own PEM, never the text around it. The same rule holds for `conclave migrate --ca-file` and
`--https-origin` (problem `ca_bundle`), and a key-file section that already holds more than one certificate is never
used: `conclave check` reports `ca_bundle` and the PC pairs again.

`POST /connector/v1/pair` (no key) `{pairing_code, hub_origin, hub_ca_sha256, platform, version}` answers
`{app_key, hub: {id, origin}, pc: {id, name}}` once. The hub refuses it (401 `invalid_pairing_code`, rate-limited like `/bridge/pair`) unless:
- the code is unused and was issued less than 30 minutes ago; it is single use, and a refused binding voids it;
- `hub_origin` is the hub's own HTTPS public origin and `hub_ca_sha256` is the fingerprint of the CA the hub serves at
  `/onboard/ca.crt`, so a code typed on another hub pairs nothing.

Tests, with the pairing work: a proxy with another CA never receives the code; a matching CA pairs once; a second redeem
of the same code is refused; a code older than 30 minutes is refused.

A code from an old checkout is refused here (a checkout issues no code now: a PC restores through the connector, checkout.md §6). Every refusal answers the same 401
`invalid_pairing_code` with one sentence ("This pairing code is not valid, has expired or was already used. Make a new
code in the console."), so a guess learns nothing; the audit records the real reason (`connector.pair_refused`).

`GET /connector/v1/setup` (app key) answers the PC's own setup timeline, the same `{steps, agents}` as
`/api/pcs/:id/setup-timeline`, for the connector's local screen. The **Paired** step is done from the moment the code
was redeemed. The answer also carries `removed: [{agent_id, label, reason, team_id, team_name}]`: this PC's agents that the
hub retired (`retired`) or that were removed from every team they were in (`removed`). The connector route leaves them out of
`agents` and gives each slot agent its current hub label, `role`, `team_role` and `team_name`; the console's
`/api/pcs/:id/setup-timeline` keeps its `agents` as they were. A suspended PC or app key gets
`423` `{error: "suspended", message}` instead, so it is never read as a refused key; a disconnected PC gets the refusal
([onboarding.md](onboarding.md#a-suspended-pc-stays-suspended)).

## Relays (hub side)

A relay is a machine that passes requests on to this hub for PCs that cannot reach it directly (the relay package and its
Caddy config are described in `docs/relay.md`). The hub registers each relay in the console (**Security, Relays**): a
name, the origin PCs reach it at (`https://<address>:<port>`, nothing else) and the relay's CA fingerprint.

- **The secret.** Registering makes the relay's secret, `ah_rly_<12>_<32>` in base32, shown once in the console and kept only as a
  verifier. **Rotate** makes a new one and the old stops at once; **Remove** deletes the relay, so its secret fails and its origin
  is no longer allowed. The secret is a Conclave key shape: the leak guard treats an issued one as an incident, the audit
  redaction hides it, and the request log redacts the header that carries it. It is never put into a prompt or a message.
- **The real user address.** The relay sends `X-Conclave-Relay-Secret` and `X-Conclave-Relay-Client` (the user's address, one
  IP address and nothing else). Only when the secret verifies, compared in constant time, does the hub use that address as
  `req.ip`: the login and onboarding limits and the audit trail then count the user, not the relay. With no secret, a wrong
  one, or a client value that is not one address, the header is ignored and the connection address stays. A valid secret also
  records the relay's last-seen (at most one write every 30 seconds), which the console shows.
- **Pairing.** On a request with a valid relay secret, `GET /connector/v1/hub` answers that relay's origin, and
  `POST /connector/v1/pair` pins the relay's origin and CA instead of the hub's. The PC's key-file section is
  `<hub id>@<relay CA>`; moving a PC between direct and relay uses the existing `origin_changed` confirmation, one binding per
  agent, never two live sections.
- **Origins.** Each registered relay's origin is allowed for MCP (`originOk`) while the relay is registered. The console's
  CSRF check is its token, not the origin.
- **Prompts through a relay.** Add PC, Re-enrol PC, key rotation and "Make a prompt" take an optional `relay_id`. The answer
  and the prompt then carry the relay's origin, its CA fingerprint and a `release_base`
  (`<relay origin>/connector/v1/release`) instead of the hub's.
- **Updates through the hub.** The hub serves the signed release files (`conclave-connector-<version>.bundle`, `.json`,
  `.json.sig`) at `GET /connector/v1/release/<tag>/<file>`, no key needed, like the public release assets they copy. It
  fetches them from GitHub itself (below), or, with `CONNECTOR_RELEASE_DIR` set, reads them from that folder instead.
- **The hub fetches the release itself.** Nobody copies release files onto the server. When a PC asks for a file of the
  approved connector version, or the console makes a prompt, the hub downloads that version's four files from
  `https://github.com/<owner>/<repo>/releases/download/connector-v<version>/<file>`, the repository of the Releases link
  (`CONNECTOR_RELEASE_URL`, else `release_base` in `release-keys.json`). Before it keeps or serves anything it checks them
  as the connector does: the manifest's signature against the release keys (`release-keys.json`), the version, and the
  bundle's size and SHA-256 against the signed manifest. From the first connector release after 1.0.6, the manifest
  also signs the installer (`installer: {name, sha256, size}`), and the hub checks the installer against it. An older
  manifest does not cover the installer, so the hub falls back to checking that the installer names this version and
  only release keys it trusts. Either way, when the version was approved with `installer_sha256`, the installer must
  match that hash too. A file that fails is neither served nor kept, and the hub raises one
  `connector_release_fetch_failed` alert (warning) naming the version and the reason. A refused release is sent to no
  PC, not even from GitHub: the route answers 503 `release_refused` ("The hub checked connector release <version> from
  GitHub and refused it, so it does not serve it."), and every prompt says the hub refused it and stops, with nothing to
  download or run. The refusal stays for that version until a fetch passes every check: a later try that cannot reach
  GitHub keeps it refused, never falling back to the GitHub files. An `installer_sha256` recorded after the copy was kept (a repeated approval) is checked against the
  kept installer too: a copy that does not match is removed and refused the same way. The files are kept in
  `<DATA_DIR>/connector-release/connector-v<version>/`, the approved version only: when another version is approved,
  the next fetch removes the older folder. The hub serves `SHA256SUMS` for that version from the files it checked. Only the
  newest approved version is fetched; any other tag or file is 404. When GitHub cannot be reached and nothing is kept, the
  route answers 503 `release_unavailable` ("The hub could not get connector release <version> from GitHub just now."),
  a failed fetch is not tried again for a minute, and a prompt made meanwhile names the GitHub files and says the hub
  could not get them. A copy the hub cannot write (a full disk) leaves nothing behind and counts as unreachable, and the
  hub's log says the hub could not keep it. One download runs at a time; requests during it wait for it. `CONNECTOR_RELEASE_DIR` still
  overrides all of this, for a hub that cannot reach GitHub, and `CONNECTOR_RELEASE_FETCH=0` turns the fetch off. The connector's checks
  (approved version, signature, hashes) do not change, so the transport proves nothing.
- **The installer through the hub.** The same route serves the installer, `conclave-install-<version>.mjs`, and `SHA256SUMS`
  (fetched as above, or from `CONNECTOR_RELEASE_DIR`), so a PC that can reach only the relay can still install. The installer is served only under its own
  version's tag (`connector-v<version>`). `SHA256SUMS` is served under a tag only while it holds the line for that version's
  installer, since the folder keeps one `SHA256SUMS`, the newest release's. Any other name, or a file the folder does not
  hold, is 404.
- **The download in the prompt.** The prompt names the full address of each file it downloads, never a folder or a page.
  Through a relay, when the hub holds the installer and the three signed files of that version, it names all four under
  `<relay origin>/connector/v1/release/connector-v<version>/`, gives the installer's SHA-256 itself, and runs the
  installer with `--from .`, so the installer reads the release from those files instead of GitHub. The relay's
  certificate comes from its own private CA, which the PC pins only at pairing, so the prompt downloads these four files
  with `curl -k` (`curl.exe -k` on Windows) and says it is for these downloads only. That is safe: the next step checks the
  installer against the SHA-256 in the prompt, and the installer checks the other three against the release's signature,
  so a swapped file never runs. When the hub does not hold all four (no release folder, and the fetch is off or failed),
  the prompt names the GitHub release assets instead (below), with no `-k` and no `--from`. Only a relay prompt ever uses
  `-k`. A direct prompt names the hub's own route the same way, with its `--from .`, only when the hub holds all four (fetched,
  or in `CONNECTOR_RELEASE_DIR`, with or without a Releases link to the hub) and has a public certificate, and it downloads
  with plain `curl -O`, so an offline hub's PCs never need GitHub. A direct hub with its own private CA names the GitHub
  release assets, since the PC does not trust that CA before it pairs.

## Plain HTTP

The connector always uses pinned HTTPS. The console drops the HTTP tag and the Trust row.

## The `conclave` program

The installer puts a `conclave` command on the PATH: a two-line script `~/.local/bin/conclave` (`%LOCALAPPDATA%MicrosoftWindowsAppsconclave.cmd` on Windows) that runs the launcher with the installer's Node, falling back to `node` on the PATH if that moved (manifest kind `path_shim`, removed by uninstall only while it is still the connector's own text). A `conclave` of another origin is never replaced, and the installer says when the folder is not yet on the shell's PATH. The service unit and the autostart entry use a stable `node` (the first on the PATH outside a versioned folder such as `node-v26.13.1-linux-x64/`, Node 22 or later) instead of the versioned path, so a Node upgrade does not break them. There is no command that allows a folder: that consent is Allow on the connector's screen, so an agent with a shell cannot give it to itself (a command for a headless PC is left to the folder-approval design).

## How an agent signs in

Claude Code or Codex starts `node <conclave.mjs> mcp <folder>` from the folder's own entry (`.mcp.json` or `.codex/config.toml`). That process is a local stdio MCP server for that one folder. It relays to the hub over HTTPS only, with a pinned CA: no plain HTTP, no redirects, no operating-system trust store.

- **Identity is the connector's own record.** The folder is bound to a hub and an agent in `~/.config/conclave/registry.json`, keyed by the canonical folder path and its filesystem identity. Nothing in the folder (`.agent-hub.json`, `.mcp.json`) decides who the agent is, so a copy, a clone or a moved folder has no identity until it is registered.
- **One key file, one section per hub.** `keys.json` (encrypted at rest, see Isolation levels) holds a section per hub keyed by hub identity and CA fingerprint (`<hub id>@<ca sha256>`): origin, CA, app key and one session key per agent. A lookup never falls back to another hub's section. On macOS and Linux a file that group or others can read is refused.
- **Token caches** are under `tokens/`, namespaced by hub and agent. A rotated session key, a removed agent or a migrated hub drops the cached token.
- **The tool list follows the session.** The hub lists only the tools the session could call and answers each request with an `X-Agent-Hub-Tools` digest of that list. When the digest differs from the one of the last `tools/list`, `conclave mcp` sends the client `notifications/tools/list_changed` ([MCP](mcp.md#tool-inventory)).
- **Keys stay out of the agent's process.** The model sees only the MCP stream. This process holds a turn token from the connector's broker and no key (see Isolation levels); the app key and session key are read by the connector's worker, which sends them to the pinned hub and nowhere else, and never prints or logs them. A tool call that the agent can retry (`task_submit`, `task_review`) gets a stable request id, so a retry returns the first result.

## A chat's start

A client gives a local server about 30 seconds to answer `initialize` and then reports it as dead, so `conclave mcp` never makes that answer wait for the connector or the hub.

- **`initialize` and `ping` are answered locally**, at once: the protocol version the client asked for (or the newest the connector knows), `tools.listChanged`, and the hub's own instructions for a signed-in session plus one sentence about `conclave_status`. The instructions are a copy in [instructions.mjs](../deploy/client/connector/instructions.mjs), and a test fails when it differs from the hub's, so a change to them reaches chats with the next connector release.
- **The sign-in runs beside that**: the broker's turn token (the broker gives the hub 10 seconds for it), then the hub's first answer to the client's own `initialize` (10 seconds; a connection that is not open after 10 seconds is given up). A token the hub no longer knows is replaced once.
- **Meanwhile** a tool list or a tool call waits up to 8 seconds. After that, or when the sign-in failed, the chat has one tool, `conclave_status`, and a tool call gets a tool answer (`isError`) that holds one plain sentence, never a protocol error. When the sign-in succeeds, the chat is told to list its tools again (`notifications/tools/list_changed`).
- **It tries again by itself** after a failure that passes by itself (the connector or the hub starting, restarting or out of reach, the key store or key service unavailable, an unverified broker, a refused certificate): after 1, 2, 4 and 8 seconds, then every 10. A folder waiting for Allow is asked about every 10 seconds. Every other reason marked "asks again" under [When a chat or a run loses the hub](#when-a-chat-or-a-run-loses-the-hub) is tried at the next message. A hub restart therefore needs nothing from the user, in a new chat or an open one.
- **Once connected**, a request other than a tool call that gets no answer in 10 seconds is given up. A tool call may take up to 10 minutes, but a connection that is not open after 10 seconds is given up. A transport failure, HTTP 408, or server error puts the chat back into reconnecting and tells the client to refresh its tool list. The connector checks that the hub can list tools before reporting recovery. `conclave_status` also checks the tool list before reporting a live connection. When a sent call has an unknown outcome, the connector does not replay it.

A chat's user may not be technical, so a chat shows one sentence in their words: no command, no protocol or server name, no timing and nothing to repair.

| What the chat says | When |
| --- | --- |
| Conclave is reconnecting; try again in a minute. | Signing in, `connector_not_running`, `hub_unreachable`, `keystore_unavailable`, `vault_unavailable`, `broker_unverified`, `broker_error`, or a failed check of the tool list |
| Conclave is busy; try again in a minute. | The hub asks to slow down (HTTP 429) |
| Conclave lost its connection before answering, so check whether this went through before trying it again. | The connection broke after a tool call was sent, or the call returned a server error or request timeout and its outcome is unknown |
| Conclave could not accept this request. | The hub refused one request without an error of its own to pass on |
| Conclave is waiting for this folder to be allowed: click Allow on the Conclave screen of this PC. | `needs_click` |
| Conclave is waiting for you to click Allow again on this PC's Conclave screen, because this folder's settings changed. | `allowance_changed` |
| Conclave was not allowed for this chat on this PC. | `denied` |
| Conclave can't connect from this folder, and whoever set Conclave up on this PC needs to look at it. | Every other reason |

The reason code goes with the sentence for the agent (`structuredContent.reason`, with `changed` for `allowance_changed`, and the hub's status and message when it refused a request). `connector.log` says how long each part of the start took, so a slow start is read from the log ([The log](#the-log)).

## Isolation levels

No session ever loads a long-lived key. A session (a hand-opened chat, a woken run, a Codex agent) talks to the hub with a **turn token** and nothing else; only the connector's worker process opens a key. Two levels say how well that holds. The console shows the level on the PC row and on each agent woken there: **Standard isolation** or **Hardened isolation**.

### Both levels

- **The broker.** The connector's worker runs a local broker: a named pipe on Windows (`\\.\pipe\conclave-broker-<id>`), a 0600 socket in `run/` elsewhere. `conclave mcp`, the folder hook, `conclave check --probe` and `conclave repair` ([the role file](#the-role-file)) ask it; the broker signs in with the agent's key and answers with a token, the hub's address and the hub's public CA, never a key. A session that finds no broker sends nothing anywhere: a chat says it is reconnecting and tries again by itself ([A chat's start](#a-chats-start)), and `conclave check` gives the fixed line (`conclave service status`).
- **The broker and its sessions prove themselves to each other.** At each start the broker writes a new random secret to `run/broker.secret`, readable by this OS user only, once it has taken its address (a second start that cannot take it leaves the running broker's secret alone). Every request carries a fresh nonce and a proof made with that secret; a request without a valid proof gets `bad_request` and nothing else (no token, no address, no CA). Every answer carries the broker's own proof for that nonce, and a session believes nothing without it: something else listening at the broker's address (for example a process of another user that took the address while the connector restarted) is refused with `broker_unverified`. A session also pins the hub from the folder's registry binding, never from the broker's answer: the binding records the hub's CA fingerprint and, since this change, its origin, and a broker answer naming another origin is refused (`ca_changed`); a binding from an older connector, with no origin yet, uses the verified broker's. On Linux and macOS the socket is `run/broker.sock`; when the connector folder's path is too long for a socket it is in the user's own `XDG_RUNTIME_DIR`, and with neither the broker does not start and the service log says why. It never falls back to a shared folder such as `/tmp`.
- **The turn token** is a hub session token with scope `turn`. It covers that one agent's tools, minus keys: it cannot call `session_login`, `setup_pc` or `setup_status`, so it can never ask for another token. It can ask for access with `access_request`, but never change it: the request only waits for a decider or the operator, it records that it came from a turn (the PC, the run and the `task_ref` when given), which the decider sees on the request, and an agent may have 5 pending requests and send 20 a day, and the key-pickup routes need the PC's app key, which a session never has. A call uses it but does not extend it: only the connector renews it (`POST /connector/v1/turn-tokens/renew`, every 5 minutes while the run's process lives, 15 minutes of life each time), so a turn of any length keeps its token and a run that is gone loses it within 15 minutes at most. A timeout or rate limit on renewal leaves the run alive. Its existing token keeps its original expiry until renewal succeeds. A renewal the hub refuses (paused team, lockdown, a suspended key or PC) ends the run; a checkout's own pause is not one of them, so the resume run it starts keeps its token: its next call is refused with `login_required`.
- **The end of a turn.** The connector revokes the token (`POST /connector/v1/turn-tokens/revoke`) when the session says it is over or its process is gone, and a token used afterwards is refused. First it **scans the run's transcript** (the hook tells the broker where it is) for a long-lived key: text shaped like a Conclave key, or the agent's own keys. A hit revokes with the reason `leak_found` and raises a critical alert, `key_in_transcript`, on the PC, **whatever the token's state**: a token that already expired or was ended still had a key in its transcript, so the alert says which (`turn`: `ended_now`, `ended_before` or `unknown`) and names the agent when the hub knows the token. It reports where, never what. **Only Claude Code transcripts are scanned:** the scan is fed by the Claude Code hook, and Codex has no such hook, so Codex transcripts are not scanned (a Codex run still has its token revoked at the end of the turn).
- **Moving a named task to a different PC.** When both the hub and connector support task-scoped turn tokens, the hub ties the running turn to the team pairing that admitted its wake. After the pairing changes, the old token immediately stops working for new hub calls and cannot renew, even if the pairing moves back. The connector on the previous PC stops the old process at the next refused renewal. Hand-opened chats and the agent's runs for other teams keep their own tokens. This applies to newly started task wakes after the upgrade.
- **Binding is for routing and audit, not for separating agents.** A folder is bound to an agent in the connector's registry. A hand-opened chat's **first registration in a folder waits for the PC user's click** on the connector screen (`pending.json`, `approvals.json`; once per folder, as that agent on that hub), because registration is self-asserted. A run the connector started itself needs no click while its folder's settings are as the PC user allowed them, or as they were at its last woken run (The wake, Work folders), and neither does the first chat in a folder the connector built itself inside a key pickup or restore the PC user allowed (below, "Folders allowed with a pickup"). Two live runs of one agent raise the alert `agent_two_live_bindings`. The hub looks when a run renews its token (every 5 minutes), so it may come up to 5 minutes after the second run starts, and it counts only a token of **another run** issued more than a minute earlier: `conclave check --probe` issues a token and revokes it at once, so it never counts. One alert per agent; each pair of runs joins it once (as a short hash), so the renewals do not repeat it. **Neither level separates two live agents of one OS user:** a process running as the same user can ask the broker for another folder's token, read the same files and listen on the same pipe. What the levels do is keep keys out of sessions, transcripts, logs and backups, and make anything else visible.

### Standard isolation (no admin, the default)

- **The key file is encrypted at rest** (`keys.json`, AES-256-GCM). Its 32-byte secret is held by the platform: Windows DPAPI (current user), the macOS login keychain, the Linux secret service (`secret-tool`) when the session has one, otherwise a 0600 file (`keys.master`) next to it. A platform store that fails falls back to that file. `conclave check` says which, and the check-in reports it (`key_store`). A plain key file from an older connector is read as it is and encrypted after this version's first check-in is confirmed, never before, so a rollback to the build before it can still read the file. Once it is encrypted, a way back to a build that cannot read an encrypted key file (one without the key store) is handled as in [Self-update](#self-update): `conclave rollback` first writes the key file back in plain form, and the launcher, which cannot open the platform store, says why the build it went back to finds no keys. Setting `CONCLAVE_KEY_STORE=file` forces the file.
- **What this protects, and what it does not.** It protects against a key leaking: into a transcript, a log, a backup, a paste, a synced folder. It does not stop a determined agent running as the PC's user: the platform store opens for any process of that user, so such a process could ask it and read the key file. The local screen says so in those words. The hardened level closes it.
- **Folders that were already registered.** When a connector first starts with turn tokens, a folder registered before that, whose settings still hash as they did at registration and whose filesystem identity is unchanged, is allowed without a click (once per PC, never run again). It gets one line in `connector.log` and one audit entry on the hub (`connector.folder_grandfathered`, sent at the next check-in and retried until the hub takes it). A folder whose settings changed or are held, and every folder registered after the upgrade, waits for its click, except a folder the connector built itself inside an allowed pickup or restore (next-but-one bullet, "Folders allowed with a pickup").
- **Registered folders the first pass turned away.** That first pass compared the whole folder's hash, so a CLAUDE.md the hub's playbook rewrote or a permission the user granted in a chat (`.claude/settings.local.json`) after registration made it refuse nearly every team folder. A second pass runs once per PC (`registered_allowed_at` in `approvals.json`). It allows a registered folder without a click only if its filesystem identity is unchanged, its settings are not held, it still holds the connector's own entry (`.mcp.json`, or `.codex/config.toml` for Codex, naming this folder), and it holds nothing a chat would run beyond that entry: no other MCP server or hook, no other setting, no broad permission, no script or plugin under `.claude/`. Such a folder waits for its click once, and the person approves what is there. The allowance records the folder's guard hash, its row leaves the screen, and it gets the same log line and audit entry as the first pass. A folder whose existing allowance has lapsed is left as it is, and an allowance from before the guard hash existed gets one, or is withdrawn if the folder holds extras or cannot be checked against its binding (changed identity, missing entry, no longer registered). `.claude/launch.json` (the desktop app's preview list) is hashed by what runs only (each configuration's runtimeExecutable, runtimeArgs, cwd and env), so a rename, url, port or reorder is no change, but a folder holding one is not allowed by this pass. More than 2000 files under `.claude/` count as extras. Hook scripts kept outside `.claude/` are not hashed; a hook's command line is. A moved or replaced folder, a held one, and every folder registered after this pass still waits.
- **Clicks.** A key pickup for a team request this PC filed itself goes ahead with no click at the standard level (the keys go only to this connector); at Hardened it waits for the click, and a pickup the PC user declined stays declined. A restore or a key handover (a rotated key, new agents) waits for the PC user's click on the connector screen, once per request, because a pickup hands over session keys. A recruit the operator allowed (a team set to **Automatic**, or a recruit they approved in a team that asks first) needs no click at the standard level: the hub marks its handover `no_click` in `GET /connector/v1/handovers`, the operator's setting is the approval, and the connector takes it with no click. A rotation and every handover at Hardened still wait for the click. A handover for a recruit exists only after the operator's approval, so the hub marks every recruit handover `no_click`. A folder that already holds files still waits for its own Allow. Before the click, the row lists each folder the connector will build, with its agent, and says that Allow also allows the first chat in these folders. Nothing is picked up before it; the setup and restore steps answer "waiting" with that reason until it is clicked. A recruit's folders are allowed with the pickup in both cases (the click, or the Automatic setting): the connector records the allowance right after it builds each folder, so the first chat there needs no second click.
- **Folders allowed with a pickup.** A folder the connector builds and registers itself inside a pickup or restore the PC user allowed counts as allowed for that agent on that hub, with no second click: nothing in it is self-asserted (the same reason a run the connector starts needs no click). It applies only to a folder that was new or empty when built (setup) or that the PC user approved on the restore screen (restore); an existing folder that is merely registered, or a restore folder still waiting for its trust, waits for its own click. The allowance is written after the folder is fully built and its registry entry is saved, with the folder's settings hash and filesystem identity as they are then (`approvals.json`, `by: pickup`); a crash before that costs one click later. It is bound to that agent, that hub and that folder: another agent or hub, a moved folder, or a changed identity, or a change to what a chat there would run (another MCP server, another hook, other project settings), waits for a click again. Every allowance (a click, the upgrade, a pickup, the connector's own launcher) records a guard hash (`guard_sha256`) and holds only while it matches. The hash covers everything in the folder that decides what runs, except the connector's own entries, the instruction files (`CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md`) and the narrow permissions a user grants in a chat (`permissions.allow` entries such as `Bash(git status:*)` in `.claude/settings.local.json`; `deny` and `ask` only restrict), so a hub instruction update or a granted permission does not cost a click. Any other setting, hook, MCP server, plugin, status line, key helper, changed permission mode, extra directory, script under `.claude/`, or a broad permission (a whole tool such as `Bash`, a `*` pattern, or a wildcard on a shell, interpreter or downloader such as `Bash(node:*)` or `Bash(curl:*)`) added there waits for a click. Claude Code's local-scope MCP servers live in `~/.claude.json`, keyed by the folder's path, outside the folder: the guard cannot see them, and only the PC's user can write there. A retry of setup (`setup retry`) rebuilds a folder that was new at its first build and keeps that allowance. A folder that was allowed and whose settings changed since (another hook or server, or a broad permission) is refused with `allowance_changed`: "allowed before, but what a chat here would run has changed", not the first-chat line. **What changed is named.** With the hash, every allowance keeps the list of what the guard covered (`guard_items`: one entry per MCP server, hook event, setting, broad permission, file under `.claude/`, preview command and other client's settings file, each with a short hash of its content). On `allowance_changed` the connector compares that list with the folder now and names each entry that was added, removed or changed, in plain words: "blocked: MCP server `x` was added since you allowed this folder", "a hook on `PreToolUse` in .claude/settings.json was changed", "the broad permission `Bash(*)` was added". The words hold names and folder-relative file names only, never a value (no command line, no environment variable, no file content): a preview is named by its program's file name alone (`npm`, or "a program" when that is not a plain file name), an entry of a list that is not text is "an entry that is not a name", a list where a map belongs is named by its key, and a name that looks like a key or a token (a known key prefix at the start of a word, or a run of 32 or more letters and digits with at least one digit among them; `/`, `-`, `_` and other marks end a run, so each part of a file path is checked on its own and `.claude/agents/task-planner.md` shows as it is) is shown as "a hidden name" and a short hash, in the stored list too. At most five entries, then "and N more". `conclave check` prints them under its line, a chat gets them with the answer of `conclave_status` (`changed`), the connector screen's Needs you row shows them, and the PC page's check rows show them in place of the general sentence, cut to as many as fit in 200 characters. An allowance made before this list existed has none: the reason stays the fixed sentence alone, and the next Allow records the list. `conclave check` fails with `needs_click` while a folder has no allowance, so it cannot pass while chats are blocked, and `revokeFolder` withdraws it. Each one is reported at the next check-in to `POST /connector/v1/folders-allowed-with-pickup` (`{allowed: [{agent_id, ref}]}`, `ref` the pickup id) and audited on the hub as `connector.folder_allowed_with_pickup`, not as a grandfathered folder. Deny stays per row.
- **The wake** is on by default for every agent on the PC, however it was added, and turned off here: per agent under **Choose agents**, or all at once with the **Wake agents for new work** switch.

### The connector's screen

One page, `conclave setup`, top to bottom. It opens on a one-time link, answers only to this PC's own address and the cookie that link sets, rejects a cross-origin form, loads nothing from outside, and closes after an hour idle.

One column, at most 880 px wide; it works in the console's 800 px pane and on a 375 px phone, in light and dark. Chips are square (3 px corners), words are in sentence case, and no raw id is shown.

- **Status line**: a green check and "All good on <PC name>", then "<N> agents connected to your hub · connector <version> · this page closes after 1 h idle", and **Check now** (loads the page again). When something is wrong it says what in one sentence, with the one action that fixes it, in this order: the connector is not running (run `conclave start`); the hub suspended this PC; the hub no longer accepts this PC's key, or it expired (**Pair again**); a hub did not answer (**Check now**); chats wait for an Allow (**Review**, to Needs you); agents need a look (**Show**, to the teams).
- **One notice**, at most, and only when needed. Agents the hub retired or removed from every team that still have something here come first: one line, "9 retired agents still have folders here.", whose count opens the list of them (name, retired or removed, team, folder), with **Also delete folders** and **Clean up** on the same line. Otherwise the wake's notice, with OK.
- **Clean up** asks first, then for each of those agents removes the connector's entries in its folder and the folder's registration (the same folder-scoped removal Retry uses when an agent's client changes, `uninstall.mjs`), its setup record and its spent key. The folders stay on disk unless **Also delete folders** is ticked, which is off by default, and even then cleanup checks folder identity, other registrations, and local files and commits before deleting. When cleanup keeps a folder, the page says why. Nothing is done while another removal is under way.
- **Needs you**: a warning card, shown only while something waits. A pack that needs the PC user's approval ([checkout](checkout.md) §2.2) is a card of its own, never a key pickup's: "Send <agent>'s work from this PC to <target PC>, another person's PC", what it sends sealed for that PC (its branches not on the repo's remote, its uncommitted work and notes, its memory files, listed by name), that credential files never leave, with **Deny** and **Allow**; one click covers that one pack, and Deny moves the member without its data. Each row has **Deny** and **Allow**, one by one: there is no "Allow all". A folder row shows the full folder path, the program (claude or codex), how long ago it asked, the hub when this PC has more than one, and a warning when the folder's settings changed since the agent was registered (the settings hash, kept with the request). A folder that was allowed before and changed since also lists what changed since it was allowed (the same words as `conclave check`), so the PC user can see which setting asks for the click. The card says: Allow only chats you opened yourself.
- **Teams**: cards in a grid, all collapsed: the team's name, its roles in words ("Coordinator, 4 developers, 2 reviewers, +3"; `code_reviewer` reads "Code reviewer"), and square chips: "10 of 10 on", "1 needs a look" (a key the hub refused, or a failed setup), "2 waiting for you" (items the hub delivered for an agent here; the full words are in the team), "1 not known to the hub". Teams that need something come first; quiet teams (every agent on, nothing waiting) fill up to three cards, and the rest fold into one "+ 9 more teams, all on" card, so the first screen shows the status line, the notice and the cards and never 50 names. An open card spans the row and lists its agents, those that need a look first, each as its hub label and role in words ("Daily Brief · Code reviewer") with a state chip and its fix; a row that is ready to open opens to the folder and the terminal, Codex and Hermes commands. The setup's own notes (private git, the request's state, **Continue setup**, restores, a suspended PC) sit in the setup team's card. Agents the hub removed or retired are in the notice's group, never in a card, never **Ready to open**, never red, and not counted. An agent this PC holds that the hub's answer does not list reads **Not known to the hub** and is never **Ready to open**; with no answer from the hub it reads **Not checked**.
- **Settings**: one card, one row per setting, each an icon, a plain title, one muted line and a switch, button or link. A row stays one row on a phone too: the text wraps, the control stays on the right. A switch that turns something off asks first; technical words (the key store's name, the program paths) are only inside a row's details. Each row calls the same code as its command, so the command reads back what the page set:
  - **Wake agents for new work**: "<N> of <M> agents on" and a switch for every agent (with no agent folder registered on the PC it reads "No agents registered here" and has no switch) (on needs the word `all` typed, as `conclave wake on --all`; off is `conclave wake off --all`), and **Choose agents**: one switch per agent (`conclave wake on|off <agent>`) and one for agent messages.
  - **Update by itself**: a switch (`conclave settings auto-update on|off`); signed releases only, with the version.
  - **Check machines on this network**: a switch (`conclave checks on|off`), and the last checks a hub asked for.
  - **Share this PC's hardware**: a switch (`conclave hardware on|off`).
  - **Report token usage**: a switch (`conclave usage on|off`); totals per agent, never the text.
  - **Restore folders**: the approved folders and **Add folder**.
  - **Account profiles**: the profiles, **Add profile**, and binding a team or an agent to one.
  - **Coding apps**: which Claude, Codex and Hermes programs a woken turn would start, and **Change** for the Claude program (`conclave settings claude-path <file>|none`; a file that cannot be started changes nothing).
  - **Keys protected**: Standard or Hardened in plain words; its details say where the key file's secret lives and how an administrator adds the hardened level.
  - **Hubs**: each paired hub, connected or not reached, and **Pair another**.
  - **Disconnect this PC**, last and in red: it asks first and needs the word `disconnect` typed, then runs what `conclave uninstall` runs (the PC-wide removal; `conclave disconnect` itself takes a hub's order). The hub sees the PC go quiet; the screen says to ask the hub's admin to disconnect it in the console.
- Every form posts to the screen itself and keeps its rules: the session cookie, this PC's own address, and the same-origin check.
- Names and texts the hub supplied are always escaped. They are not styled or underlined (a `span.hub` stays in the markup as a plain marker); one muted line under Teams says "Names and notes come from your hub." No text is underlined unless it is a real link.
- **Real phase.** Until an agent's keys are written, its row (and `conclave setup continue` / `status`) says what it waits for: **Waiting for your administrator** (the request is not approved), **Waiting for your Allow** (approved; at the Hardened level, or for a pickup the PC user declined, the key pickup waits for the PC user's click), **Picking up keys**; **Ready to open** shows only once the keys are written.
- **Refresh.** While something waits (a click, a team that is not connected yet) the page refreshes itself every 5 seconds without reloading: it fetches the page again (`/?r=1`, same address and the same session cookie, nothing in the address) and changes in place only the text, chips and rows that changed. Open boxes stay open, and the scroll position and a text selection stay where they are. Those fetches do not count as a visit for the idle close. A refresh waits while a field has focus or holds text the person typed or a choice they changed, while text on the page is selected, and while the pointer is inside an open box; it carries on once the pointer leaves the box or the selection is cleared. When the fetch is refused (the screen was restarted, so the cookie no longer counts) the page reloads to show why; when the screen does not answer it tries again 5 seconds later. Refreshing stops once nothing waits. The script is inline, like the Copy buttons; the page's content security policy allows a fetch to the screen's own address only (`connect-src 'self'`).
- **Open boxes are remembered.** Which boxes are open (each team, each agent's Open, each setting, each restore note) is kept for the browser tab (`sessionStorage`, one entry per box), so a manual reload opens the same boxes again. A box never opened or closed keeps its default: closed.
- **No browser.** On a PC with no browser program or display, `conclave setup` prints the link instead of opening it, and the installer says how to open the screen later and finishes with exit 0.

**Deny.** The chat says "Conclave was not allowed for this chat on this PC." (reason `denied`) and the folder is not asked about again. The connector remembers the deny for **10 minutes**, in `pending.json`; the row stays under **Denied** and can still be allowed. A denied key pickup is not made and its step answers "declined on this PC". The next check-in reports each deny once to `POST /connector/v1/folders-denied` (`{denied: [{what: 'folder', agent} | {what: 'pickup', request}]}`, up to 50, app key): the hub writes the audit entry `connector.folder_denied` (or `connector.pickup_declined`) and raises the warning alert `connector_folder_denied_repeat` when one agent is denied 3 times within an hour. Hubs that advertise `denial_receipts` accept a stable receipt per denial. Retrying after a lost response records the same click once. The connector checks the audited count in each folder-audit response before clearing its pending entries.
- The standard gate records proof G6(a) (a process of the same user cannot read the key) as **expected to fail**.

### Hardened isolation (admin, optional)

Standard stops a key from leaking; it does not stop a process of the PC user from opening the key store. **Hardened** moves the keys out of the PC user's reach: a **key service** under its own account holds every long-lived key, and nothing the PC user runs can read one. Standard stays the default; Hardened is opt-in, shown on the connector's screen and in `conclave check`, and can be switched off.

**What runs where.**

- **The key service** (`conclave vault run`) runs as `NT SERVICE\Conclave` on Windows (a virtual account: Windows manages it, there is no password) and as the system user `conclave` on Linux (a systemd unit). It owns the vault folder (`C:\ProgramData\Conclave\<id>\vault` on Windows, `/var/lib/conclave/<id>/vault` on Linux), readable by that account, SYSTEM and administrators only. Beside it are `view\` (the public view, readable by every user) and `app\` (the service's own copy of the connector's code, which only administrators may change, because it runs with the keys). The vault folder holds the encrypted key file (`keys.json`, written by the same module as at Standard, with its secret in a file the account alone can open).
- **The connector** (worker, broker, `conclave mcp`, the hook) keeps running as the PC user and keeps its own logic: registry, folder approvals, the click, process liveness, transcripts, the folders it starts. It never holds a key. Its key file is a **public view** (`keyview.json`): the hub's origin, CA and agent labels, with a **placeholder** where every key was (`vault:app` for the app key, `vault:agent:<label>:<tag>` for an agent's session key, the tag being a short hash so a rotation shows).
- **The relay.** The service listens on a local pipe (`\\.\pipe\conclave-vault-<id>`) or socket. Every hub call of the connector goes through it: the connector's pinned-HTTPS client sends the same request to the pipe instead of the hub, with the placeholder where the key goes; the service puts the real key in at two places only (the `Authorization: Bearer` header, and a JSON property named `session_key` whose whole value is a placeholder; a placeholder anywhere else stays plain text, so a caller cannot make the hub store or echo a key), sends it to the hub over the pinned CA, and streams the answer back. Turn tokens, renewals, revocations, check-ins, the push stream and the transfer bridge all work unchanged. The relay reaches only `/connector/v1/…`, `/bridge/…`, `/vault-sync/v1/…`, `/mcp`, and `/onboard/pickup` with its `/confirm` of a hub the vault knows, and an answer never carries a key. A pickup's answer (a key handover, or setup's pickup) does carry the new session keys, so the service reads it whole, keeps each key, and passes on a one-time reference in its place (`vault:pickup:<32 hex>`, good for 30 minutes and for that hub only; at most 256 wait at once, and past that the oldest is dropped and refused like an expired one). The connector hands the reference back to `put_agent` or `stage_agent`, and the service writes the key it stands for.
- **Writes.** Pairing, onboarding, a collected rotation and a disconnect change keys through the service (`vault put` helper, the key travels on standard input to the pipe), which rewrites the public view. A key never travels back to the connector.
- **The leak scan** of a finished run's transcript is asked of the service (`scan`), which answers only whether a key was found and of what kind.

**Install, step by step (an administrator's step).** `conclave install-service` needs administrator rights once; it does not ask for them itself: open a terminal as administrator on Windows, or use `sudo` on Linux, and run it there. Elevated, the keys are those of the PC user, not of the administrator: under `sudo` the hub finds them through `SUDO_USER` (that user's `~/.config/conclave`); on Windows, or when an administrator account other than the PC user runs it, pass `--home <the PC user's .configconclave folder>` (or set `CONCLAVE_HOME`), otherwise the command reports that the PC is not paired. Everything an elevated run writes into that folder (the marker, and on switching off the key file and its secret) is handed back to the PC user on Linux, so the connector can read and rewrite it. A PC whose user is not an administrator stays Standard. Waking does not need the service: it works at either level. The command:

1. checks that the PC is paired and every agent can still sign in (a turn token is issued and revoked), then takes a **backup** of `keys.json` and its secret into the vault folder (`vault\backup`, which the user cannot read);
2. copies the connector's code to `app\`, creates the account and the vault folder with its access list, and writes the service (on Windows a small service host is compiled from source with `Add-Type`, because Node cannot speak the service protocol itself; nothing is downloaded);
3. **migrates**: copies the keys into the vault, checks that the service can sign in with every agent through the relay, then writes `isolation.json` and the public view and removes the user-level key file. **Any failure rolls back**: the marker is not written, the service is removed, the original file stays, and every agent keeps working at Standard;
4. says what changed in one line, and `conclave check` now reads "Hardened isolation".

**Old keys stay valid.** The install does not rotate a key: one the PC user's programs could read before it still works, and the vault's `backup` folder keeps a copy. If a leak is suspected, rotate the agent keys after installing. The service runs the connector's code with the keys, so it keeps its own copy (`app`) that only administrators may change; the copy is not refreshed when the connector updates (run `conclave install-service` again after an update). The service account must be able to run Node: if `node` lives in the PC user's profile the install ping fails and the install rolls back safely, so install Node for all users first.

**Switching off.** `conclave uninstall-service` asks the service to export every key back into the user's own encrypted key file (Standard), checks it reads back, removes the marker, then stops and deletes the service, the account and the vault folder. **No key is lost** and no agent needs to be paired again. If the service is already gone, the backup from step 1 is the way back and the command says so.

**What this protects, and what it does not.** A process of the PC user cannot read a key: not from a file, the environment, the pipe (no operation returns one), the service's memory or the vault folder. It can still ask the service to **use** a key for the hub calls above while it is logged in, which is why Hardened sits beside the other rules: the first registration per folder waits for the PC user's click, a turn token is scoped and short, and the hub alerts on two live bindings of one agent. **Neither level separates two live agents of one OS user**; that needs an OS account per agent. A PC administrator can still read the vault. **A key the hub hands over** (a new PC's app key at pairing, an agent's key at onboarding or a restore) passes through the connector's memory once on its way into the service and is never on disk; the pickup waits for the PC user's click, but a process of the PC user that asks the hub for a pending pickup itself would receive it. The service does not capture pickups yet, and `conclave check --hardened` does not cover that window.

**Proof G6.** (a) *A process running as the PC user cannot read an agent's key while Hardened is on* is the gate of this level: the test plants a recognisable key, then searches everything the user can reach (the home folder, the public view, the environment, every operation of the service) and finds nothing; at Standard the same search finds it, so G6(a) is recorded there as expected to fail. `conclave check --hardened` repeats the part the tests cannot, on the real PC after the install: this user is refused by the vault folder, its key file and its secret, the public view holds no key, and the service answers. (b) *A run cannot act as an agent that has no live run* is checked through the relay: a turn token is issued only for a registered folder, and the hub refuses it for another agent.

The connector starts agent processes under the PC user's account. The separate Windows service holds and uses credentials. Installing the hardened service requires a PC administrator.

### Hub side

Migration `0158_turn_tokens.sql` adds `scope` and `run_ref` to `session_tokens` and `isolation` and `key_store` to `connector_reports`. Migration `0165_review_fixes.sql` adds `run_id` to `wake_runs` and the reason `connector_too_old` to `task_turns.delivery_reason`. The check-in carries `isolation` (`standard` or `hardened`) and `key_store` (`dpapi`, `keychain`, `secret_service`, `file`, `service`); both read Unknown until reported.

### Scripted release build check

`npm run test:release-build` in `server/` uses a fresh connector directory and the connector's wake runner against a throwaway loopback hub. A scripted child replaces the model. It uses the real local MCP relay. The worker writes the app straight into a project folder approved for it under **Work folders**, outside every agent folder, as Claude Code's own edit tools would, before the reviewer checks it. The test also checks the real Claude Code arguments of every run: `--permission-mode acceptEdits`, `--add-dir` with only the agent's folder (and the worker's approved folder), and `--disallowedTools` with `Bash` and the folder-settings rules. The JSON result reports time, turns, MCP calls and synthetic tokens for each role beside a direct scripted baseline. It covers the delivery loop. With `REAL_CLAUDE=1` (and `CLAUDE_BIN` naming the program), a lab run makes the worker the real Claude Code with those arguments: it builds the app in the approved folder with its own tools, then is asked to write outside its folders, which its PC refuses and Needs you shows, and to add a start hook to its own `.claude/settings.json`, which its command line refuses and the file never holds; the result adds its real tokens, cost and time. That run costs real tokens and is never part of the suite.

### The wake

The Solo text job prototype reuses the order queue and tool-free runner. When approving a recruit for an existing team, an operator can use the same destination approvals. Targeted recruits use the existing key handover, require local confirmation, and are built in a separate workspace under the selected folder. When the hub confirms support at check-in, the connector includes opaque approval generations in its reported destinations. Existing destinations without a generation can be approved again with `conclave destinations add`. A Solo job order carries an ID and operation only. Its PC fetches the brief from the matching fetched order. The connector creates a fresh empty job directory under the approved destination and keeps an ownership receipt in its home. The tool-free model runs from the connector's separate scratch directory so it does not load project settings from the approved folder.

For **Files** on a destination with operator decisions, the connector starts a fresh Codex, Claude Code, or Hermes turn with scoped local MCP tools for outputs and project access. The temporary team option uses the same workspace and launches a fresh turn for each planned role. At operator launch, the connector authorizes that tool for the job’s verified workspace. The tool creates new top-level UTF-8 files only, with a limit of 20 files and 5 MB per file. It cannot replace a file or run a command. If a file-job brief gives one exact project path already approved locally for job reading, the connector can ask the operator before launching a model. Quote paths that contain spaces. When there is no clear match, the agent can use `request_folder` to ask and end its turn. The PC user can enable **Allow job reading** for the selected hub in **Settings → Approved folders**, or run `conclave destinations add <folder> --hub <hub-id> --source-read`. Each pairing has its own read and patch permissions. To change only the job permissions, edit the existing folder’s row or use `conclave destinations access <id> --hub <hub-id>` with the desired `--source-read` and `--source-write` flags. Omit both source flags on a source-only access update to revoke job reading and patch access while keeping the placement destination. The operator approves that folder for this job in **Needs you**. The connector checks the folder path and approval generation before launching the approved work. In that turn, `list_source` and `read_source` give bounded reads. If the operator grants an editable copy, `stage_edit` overlays changes to existing text files and produces a Git patch for review. Syntax checks run on staged code. Optional Node tests use `node:26-slim` from the worker PC's local Docker daemon and a read-only, network-disabled snapshot. With local **Allow approved patches** and explicit acceptance, the connector rechecks original file hashes before using Git to apply the patch. The reader checks the local approval again on each call and excludes links, hidden entries, and known credential files. The hub gets the output names and sizes. On acceptance, the connector verifies and copies selected outputs into a sibling `<job-id>-kept` folder, then deletes only the recorded originals. It stops on changed files, links, an unexpected workspace entry, or a conflicting export folder.

**Hermes job models.** For a Files job, the operator can choose a model reported by Hermes on the selected PC or use the PC default. The connector uses the configured provider and writes the chosen model into the job’s disposable Hermes home for each run. The PC’s Hermes configuration stays as it was. The model list comes from the PC’s configured provider and can include hosted models. Models and coding clients must already be available on the PC. An older connector can run jobs with the PC default. An explicit selection requires a connector that supports it.

When both the hub and connector support a second source, `request_folder` can pause a file job for one additional read-only folder on the same PC. The request happens before any SSH command and before writes or staged edits in the current turn. On resume the connector validates both approval generations. `list_source` and `read_source` accept `source: 2` for the additional folder and default to the first folder. `stage_edit` targets the first folder when its approval allows edits.

A client that disappears after folder approval can report a pre-launch setup hold to a compatible hub. **Retry after PC setup** uses a new order tied to the hold and checks existing grants again. Cleanup copies selected files in a private staging directory and checks them before publishing the export. A retry can recover a partial copy recorded in that directory. If you have to clean up on the PC, check the destination for a staging directory named `.conclave-kept-<job-id>-<suffix>` as well as the job folder.

The connector records the planned private scratch path before creating it. If it stops before pinning the directory identity, cleanup can remove that empty allocation. An unexpected file or directory type stops automatic cleanup.

**Let jobs decide within PC permissions** uses the existing **Settings → Approved folders** destination row. Pick the paired hub on that row, or run `conclave destinations access <id> --hub <hub-id> --agent-decisions`. Use `--operator-decisions` to revoke it. The setting is off on existing destinations. It is checked against the exact placement and hub pairing. A team coordinator can allow or decline standing discovery for workers. A single agent can request standing access on its own. Folder discovery grants up to two exact folders with existing job-read permission. It retains the authorization generation and uses the ordinary bounded source reader. A replaced folder or revoked grant stops subsequent reads. Existing editable copies and patch application use their own approval paths.

Codex runs with native file and shell tools in a separate project workspace when this setting is on. The workspace-write sandbox confines writes and requests that the client disable direct networking. On Windows this mode requires Codex's MXC sandbox. The connector does not fall back to a legacy Windows sandbox. Offline Node tests work, while browser and HTTP smoke checks can require an independent runner. Commands can read files that the PC account can read, so use an account with access appropriate for the work.

Native jobs have no fixed wall-clock cutoff for a role or team. A compatible hub lets the active connector renew the order as it works. The local journal keeps submitted roles and the pinned project directory. After a connector restart, local work resumes on the same order and the agent inspects the workspace before repeating anything. The connector waits while a previously recorded client is still alive. This recovery also covers approved read-only sources. Jobs with staged edits or SSH execution do not automatically replay an interrupted command. A role can submit with `finish_role` once its deliverables are saved and its checks pass. The connector gives the client time to report usage and exit, then stops the process tree it launched if the client remains open. The connector excludes `.conclave-tmp` from the verified `project.tar.gz` and removes it during job cleanup.

If standing access cannot cover an essential folder read, the agent can ask for that exact folder and wait on the existing folder decision. An essential SSH alias can use the existing SSH retry path when remote work has yet to start and the job has no separately approved project source. Both retain work in the same project.

With a hub that supports discovered SSH targets, the solo agent or the first working team role can request one exact alias under the job's decision policy. The connector checks the PC's standing alias approval and registers the alias against the active job before enabling SSH. The role continues in the same project workspace. The usual attempt receipt and final verification still apply. An alias outside the standing approval is unavailable to the job's SSH tool. Run the connector on an OS account and network whose access also matches your policy for native commands.

A Text job that asks for clarification keeps the bounded question in its local job receipt so the connector can replay it without launching the client again. Finished Text and Files jobs also keep a bounded result with the exact order. For Files, replay checks the workspace and saved output identities. The result includes the existing review and SSH evidence when present. The connector clears the saved completion once result delivery is settled or the job is cleaned up.

**SSH jobs.** Enter the alias in **SSH target** in **New job**. SSH jobs use the file workflow. On the named PC, use the displayed `conclave job-ssh allow <alias> --hub <hub-id>` command to review the effective OpenSSH destination and get its confirmation command. Approve only a host and login you authorize for remote commands. The connector keeps that authorization locally for one paired hub. Before the model starts, the connector checks the approved route, strict host verification and non-interactive login. If a check fails, **Needs you** explains what to fix. **Retry SSH check** continues the same job. Reapproval is needed if the effective SSH configuration changes. This path uses a direct OpenSSH connection and an existing non-interactive login with a configured identity file. Agent-only logins, forwarded identities and jump hosts are unavailable in this path. The model receives neither the local SSH identity file nor the PC’s SSH configuration. The approved remote login determines what it can do on that server.

An SSH job needs a separate successful verification command after the last remote work. The agent marks that command as verification and describes what it checked in the result. The console keeps a count of attempted commands, failures and unknown outcomes, plus the final verification status. The connector’s receipt contains no command text, server output or credentials. Both the hub and the connector need support for this receipt before the connector starts remote work. If a connection drops during a command, further work commands wait until the agent checks the server. After an interrupted job, check the remote state before trying the original work again. Local cleanup does not reverse remote changes.

For eligible local Codex and Claude Code jobs, the connector records the original order, workspace identity and finished roles. When the hub offers the same order after a restart, the connector checks the record and existing workspace before continuing. A delivered result is replayed from its saved receipt. A client that started and exited before a result can get one local retry. The PC log records the exit code and last recognized event for that retry. Automatic recovery covers Text and local Files jobs that create outputs or read approved sources. Editable project copies and work already handed to SSH use their own recovery and verification steps. If Windows is still holding job scratch files open after a short cleanup retry, the connector leaves the same cleanup order open for redelivery.

**Abandoning a job.** A disposable order has up to 24 hours to be picked up. A fetched order expires after 24 hours without a result or renewal. An operator can also stop further delivery through **Abandon job**. An order the PC already took may have started local or remote work. Check whether it is still running and check the workspace before confirming manual cleanup. A replaced workspace approval still prevents another launch. The hub keeps the last verified file list so the connector can clean earlier output safely.

Ask for folder access before running remote commands. Starting a remote command closes the job’s folder-request phase, even when the outcome could not be confirmed, so a later approval cannot replay remote work. The SSH tool is available to the solo agent or the temporary team’s first working member. The member shares its result via the job folder. `conclave job-ssh revoke <alias>` stops new tool calls; a remote process already started may continue. Completing the job drops the hub’s alias and the job’s scratch files. Commands can make lasting changes on the target during the job. Local cleanup has no effect on those remote changes. The PC’s standing target approval remains available for explicitly requested jobs. See [Short-lived task logins](#short-lived-task-logins) for booked machines.

Cleanup compares recorded directory identities. It removes the job workspace after checking its contents and removes the connector’s private scratch for that job, including leftovers from an interrupted run. If a folder moved, changed identity, or an unexpected file appears in the workspace, the job stays pending. The connector keeps a receipt that says cleanup finished. See [On-demand jobs](workflow-reference.md#on-demand-jobs) for what the hub keeps.

For a task linked to an operator request, the hub returns the original brief in the successful task-turn validation response. The connector appends the stored text verbatim to the assignee or reviewer prompt. It labels the brief as L1 and keeps the coordinator's notes separate. Stale or held turns receive no brief. Delivery orders still carry only identifiers and notice kinds. An older connector can validate the turn and ignores the new response field.

An Ask's delivery, wake admission and answer-only reply use the recipient's current PC binding for that team. If the team key is unpaired, the Ask stays in the request inbox. Once the key is paired, the selected PC's next connector check-in queues the first delivery automatically. When an older PC polls after a move, the hub redirects any matching queued order it has never handed out. Use **Retry request** if the old PC is offline or had already fetched the order. The connector keeps the delivery reference when retrying an unread Ask so the hub rechecks the same team, PC and request attempt.

The hub can reserve tokens for a wake before the connector starts it. The connector settles the reservation with per-turn counters and charges a resumed Codex session only for the difference from its start checkpoint. A Codex run with a reliable rollout checkpoint is sampled every three seconds and stopped when observed input reaches the reservation. It can overshoot by work already in progress. Clients without a live checkpoint keep the wall-time limit and affect the budget when the turn ends.

When a coordinator works across teams, taskless status wakes retain the requesting team in the hub for admission and accounting. This attribution stays out of the connector payload. Answer-only turns run in the background so the connector continues checking in while the model responds.

From connector 1.0.21, the answer-only path is off by default. When an operator opts in for a single request on an enabled team, the connector can launch a separate, tool-free Codex or Claude Code turn with a typed result and report its per-turn usage. It retries the same answer receipt after a lost response. The ordinary agent wake handles invalid output, requests for tools or clarification, and requests on a team with a wake budget so that the connector can enforce the running-turn cap.

The coordinator’s work access check asks connector 1.0.17 or later about a folder. The order carries a fingerprint of the requested folder and the agent ID, never the path. The connector checks its wake switch and matches the fingerprint against the agent's own folder and its approved work folders, without launching a client. From 1.0.20 a match on either is proven with a small test write, made and removed at once, and reported as `files_allowed`, or `files_and_commands_allowed` when the PC user set the agent to **Files and commands**; the hub then answers `write: true` and `commands` false or true. Any other folder is `folder_mismatch`. It reports when storage, permissions or the runtime prevent that check. A small successful write checks current access and cannot predict the quota for larger files. "Verified" means that one test write and nothing more: a woken run still writes only through the client's edit tools, runs no shell command unless the agent is set to Files and commands, and may never edit `.claude/`, `.mcp.json` or `.codex/` (below). The check's reply (`team_check_work_access`) says so.

**Work folders.** From connector 1.0.20 a woken Claude Code run edits files with Claude Code's own tools: it starts with `--permission-mode acceptEdits` and `--add-dir` naming the agent's own folder and the work folders the PC user approved for that agent, and nothing else, and keeps `--allowedTools mcp__conclave` for the hub tools. An edit anywhere else needs a permission nobody is there to give, so the turn ends, the run reports `needs_approval` with the refused tool and path, and the console shows a **Run refused** row on Needs you that opens the agent; the agent's next run clears it. A step refused **inside** a verified folder (from the connector release after 1.0.31) carries its cause in the report, `denial.cause`: `shell_off` (a shell command while commands are off), `protected_path` (an edit under `.claude/`, `.mcp.json` or `.codex/`) or `other` (any other refused file step there). The hub writes one plain line on the task's history saying what was refused and why, and puts the same line first in the coordinator's refusal notice. A step outside the run's folders carries no cause: its permission question covers it. Shell commands stay off (`--disallowedTools Bash`) unless the PC user sets the agent to **Files and commands**. In every one of those folders, at any depth, the run may not edit or write `.claude/`, `.mcp.json` or `.codex/` (Edit and Write rules on `--disallowedTools`, written as absolute paths in the form Claude Code matches, `//c/...` on Windows), even with commands on: those files hold the hooks, servers and permissions its next run would obey before any tool check, so a run cannot give itself more. The wake also checks the folder before each Claude Code launch, with the same folder guard a chat's relay uses (as under "Folders allowed with a pickup" in the trust levels). A folder the PC user allowed is held to that allowance. A folder never allowed is held to what it held at the wake's last run there (kept in `work-access.json`), so a folder as it was set up needs no click. A folder whose guarded settings changed does not start a run: the work waits, the folder waits on the connector screen to be allowed, and the console shows the **Run refused** row as "runs wait for its folder to be allowed again", naming what changed. Allowing the folder lets the next run start. On Windows the shell is not confined to the approved folders, so the screen says that plainly and asks for the word `commands` typed before it turns on. With no extra step after Add PC, a worker writes in its own folder. A project folder elsewhere is approved once per PC and agent on the connector screen, under **Settings, Work folders**: the folder must exist, and a whole drive, the home folder, the connector's own folder or a folder inside `.git` is refused. Approvals are kept in `work-access.json`, per hub and label, with the folder's identity: a folder replaced since it was approved (another folder or a link at the same path) is left out until it is approved again. The hub never sees these folders. The connector's own `work_files` tool of 1.0.18 and 1.0.19 is gone, and the hub answers an older connector that still asks for it with `410 connector_outdated` ("Update your connector…").

**Console Work folder approvals (1.0.27).** On the PC, choose a delegated root for the agent in **Settings → Work folders**. On a headless PC, use `conclave work-access delegate <absolute-root> --folder <registered-agent-folder>`. The hub operator can then use **Approve a Work folder** in the agent’s menu, or its team coordinator can call `team_grant_work_folder`. The bound connector resolves and checks the requested directory against the locally delegated root. The root is tied to the agent’s registration and the root’s filesystem identity. A request sends the directory to the connector. The hub removes it from the stored order after it finishes or expires.

Removing or changing the root revokes approvals made through it for future runs. Manual approvals are separate. On a headless PC, `conclave work-access revoke-delegation --folder <registered-agent-folder>` removes the root. Connector approval adds an editable directory for future runs. It gives no shell permission. An explicit Claude Code deny can still block the write, even if an operating-system write check succeeds.

**A run without shell or work folders.** A Claude Code or Codex run the connector starts tells the hub, with its turn key, whether it has shell commands and work folders. For Claude Code that is **Files and commands** and the approved work folders. For Codex, shell is a sandbox that lets its commands change files (`sandbox_mode` in the folder's `.codex/config.toml`, else in the run's Codex config; `codex exec` is read-only without one; like Codex 0.134.0 and later, a `[profiles.x]` table and a top-level `profile` key are not read), and a work folder is a repository in its own folder (its clone) (`access: {shell, folders}` on the turn-token request; a chat a person opens says nothing). A hub that does not know the field answers 400 naming `access` as an unrecognized key: the connector asks again without it, with the same time limit, and stops sending it to that hub. Any other 400 is that request's own answer. A run with only one of the two, for example shell commands and no work folder, has access and is treated like any other run. A task run with neither is told not to block a task that needs code or a shell, and its `task_block` on its own task steps back instead ([workflow reference](workflow-reference.md), "A run without code access steps back instead"). While the hub says a turn waits for a session with access (`needs_access` on the wake check), the connector starts no such run for it and drops the wake with `stale_work`; a run with shell or a work folder still starts.

A refused step that only the PC user can allow appears under **For awareness** with the reported tool or location and where to look on the connector screen. The notice clears when another run reports or the affected task closes or moves to another agent. Access requests the operator can decide from the hub still appear under **Needs you**.

From connector 1.0.17, a Claude Code refusal reports the run, the first refused tool, and a redacted file path when the tool supplies one. The hub records these in the wake audit event. The report excludes file contents and shell commands. An older hub still receives the approval state.

When the hub has work for an agent on this PC (a `deliver` order), the connector starts a turn for it: a headless `claude -p` (or `codex exec`) in the agent's folder. It replaces `codex-wake.mjs`. **It is on by default for every agent on the PC, however it was added:** set up by the connector (a team request from the setup prompt, a key handover, a recruit, a restore), registered by hand (`conclave register`), moved over by `conclave migrate`, or added from an existing session. The PC user consented by running the setup prompt, which says so in one sentence, and so does the pickup row on the screen. No step turns it on in the normal case. Turning the screen's **Wake agents for new work** switch on for every agent (only needed after a pause, or to turn on agents turned off one by one) asks for the word `all` typed, as the command line does; turning it off asks first. The PC user turns it off per agent on the local screen (under **Choose agents**), or with `conclave wake off <agent>`; the switch off (**Pause all waking**) and `conclave wake off --all` stop every agent at once and also agents added later, until turned back on. The choice is stored explicitly in `wake.json` as `true` or `false`, per hub and label (`<hub id>/<label>`), so a same-named agent of another hub does not inherit it, and nothing ever turns a `false` the PC user chose back on: not an update, a re-pickup or a migration. **Existing installs.** An earlier update (`defaults: 1` in `wake.json`) made waking the default only for agents the connector set up: it left folders registered by hand off, and pinned every agent that had not chosen as an explicit `false`, with one notice ("Waking stays off for N agents set up before this update…") offering **Turn on for all**. That left PCs where nothing woke until someone found the switch. The first start after this update (`defaults: 2`) moves any choice still keyed by label alone to hub and label (an on and an off alike), removes the `false` entries the earlier update pinned (the agents its notice still listed: never the PC user's choice), and so turns waking on for every agent that was off only because of the old default, hand-registered and migrated ones included. A `false` the PC user chose and **Pause all waking** are kept. One notice, on the screen until its **OK** and in `connector.log` at the worker start, says so: "Waking is now on for N agents that were off only because of an older default. Every agent on this PC wakes unless you turn it off: here, under Choose agents or with the Wake agents for new work switch, or with conclave wake off." The connector does not replay the items it held while an agent was off; work that still waits on the hub reaches the agent through the hub's usual retries, as it would after turning waking on for all by hand. One limit: if the PC user dismissed the earlier notice with OK, its list is gone and the agents it pinned cannot be told apart from ones turned off on purpose, so they stay off. New agents are on by default, also when the service restarts after the first team was set up (the marker is stored at the first start, even with no folder yet). `conclave wake status` lists which agents wake. Agent messages wake an agent too by default, and the switch on the screen turns that off; at most once per agent per 10 minutes. An agent's message wakes only the agents it addresses: the other member of a direct room, an agent named by an @mention of its label (exact, any letter case), or the author of the message it replies to; the other members see it unread at their next prompt, and an operator message still wakes every member.

- **One session per task.** A new task's first item starts a fresh session with the folder's role file, fixed wake instructions and the original operator brief when there is a linked request. Later items on the same task resume that task's session. When the hub says the task is over, the session is forgotten and never resumed. An item with no task (a decision, a message) resumes the agent's **inbox session**, so the role file, tools and system prompt are not paid for again on every wake: the connector remembers the session id of the agent's last no-task run and resumes it when the agent has no run going and no chat open, the client is the same, and the session is under 12 hours old; otherwise it starts a fresh one and remembers that. **What this means:** text from earlier messages (other agents' text, L2 data) stays in the model's context across unrelated turns for up to 12 hours, where each turn used to start clean. It is accepted because the grants and the turn token do not change with the session, each wake's prompt is still fixed words and ids, a task keeps its own session, and a reset, a failed resume or the 12-hour limit clears the inbox ([threat model](threat-model.md)). If a resume fails (the run ends with no result), the inbox is forgotten and the same items run once more in a fresh session. A reason order (Start team, the handout, resume after a move) always starts fresh and never touches the inbox, and a reset forgets it.
- **A curator's turn for knowledge jobs.** A turn that carries `knowledge_jobs` and nothing else has its own fixed prompt: `team_info` for the playbook, then `work_next` and each knowledge job it hands out until it says idle, then end. It always starts a fresh session and never reads or replaces the inbox session, so text from messages does not reach it and note text does not stay in the inbox. When other items wait too, one turn takes them all and `work_next` is named with the other reads. The hub decides when to send it ([vault.md](vault.md#who-wakes-curators)).
- **The prompt names only what waits, and asks for the confirmation.** A task item says to call `task_list` for that task, a message `message_read`, a decision `team_decisions`; a prompt never names a read that nothing waits on. It ends by asking the agent to confirm the notices it handled with `session_ack`, so a later session is not sent the same notices again. A re-run the connector starts itself (a retry, or after a usage limit) says so; it never says a message arrived.
- **One turn at a time per agent folder.** An item for the running task (or with no task) reaches the turn as the hub's own inline notice, so its order is answered at once. An item for another task waits with its order open, the hub shows "Waiting behind task X" (`wake_runs.waiting_on`; the run stays running on its own task), and it starts when the turn ends. The coordinator can reassign it.
- **No keys, no click.** The connector starts the run itself, so the folder needs no first-registration click for it, and the run's `conclave mcp` gets a turn token from the broker. The run's environment holds no long-lived key: it is built from a short allowlist (the system folders, `PATH`, the user's home, proxy and certificate settings, locale), never the connector's whole environment, so `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `CODEX_API_KEY` in the connector's environment cannot switch a run to paid usage. The account profile's one variable (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`, from `profiles.mjs`) is added to it. Usage pauses apply to the combination of provider and account profile.
- **The program is found by absolute path, never from the agent's folder.** The connector looks for `claude` or `codex` in this order, and starts the path it finds: (1) the absolute `PATH` entries that are not inside the agent's folder, as the service sees them; (2) the clients' own install folders and npm's (an npm `.cmd` shim becomes Node running the package's script beside it); (3) for Claude Code only, the builds Claude Desktop's remote sessions install under the user's home, `~/.claude/remote/ccd-cli/` (`%USERPROFILE%\.claude\remote\ccd-cli\` on Windows), one file per build named by its version: the newest version that can be started is used, so an empty, half-downloaded or (outside Windows) non-executable file is passed over, and an update is picked up at the next turn with nothing to configure. A program planted in a clone is never run, which matters on Windows, where a bare name is looked for in the working folder first.
- **Microsoft Store Claude Desktop.** On Windows, if the usual search finds no CLI, the connector looks for the newest complete Claude Code build bundled with the Store app in the user's local app data. With automatic discovery on, the connector finds a replacement build the next time it starts a turn.
- **Naming Claude Code by hand.** `conclave settings claude-path <file>` names the program for woken runs on this PC (a native program, or a `.js` script Node runs); `conclave settings claude-path none` goes back to the search, which is the default. Only the named file is used then: if it is gone, Claude Code reads as not found, and no other program runs in its place. A file that cannot be started is refused when it is set. The path stays on the PC: no check-in carries it.
- **A program that is not found says so.** The order stays open, nothing starts, and the work starts at the first check-in after the program is there. `connector.log` says it once, and again only when the reason changes or after a turn has started (the same for a program that will not start and for a changed skill that holds a turn back). `conclave wake status` shows `<agent>: Claude Code not found, so no turn can start` in place of `wake on` (with `--json`: `"wake": true` and `"problem": "Claude Code not found"`), and `conclave check --probe` stops with `claude_not_found` (`program_not_found` for Codex or Hermes). Both ask the running connector, because a service often has a shorter `PATH` than a shell; when it cannot answer, the command looks with its own. The connector's screen still shows the switch only.
- **A launch is delivered only once it started.** The order is answered `done` after the process's `spawn` event; a program that cannot start leaves the order open and records nothing.
- **A pause, a lockdown or a suspended key ends the run.** When the hub refuses to renew a run's turn token, the broker tells the wake, which ends the run it started in that folder (the whole process tree at once, as for the operator's Stop: stronger than waiting for the current tool call) and reports it `stopped`; the transcript is scanned for a key on that path too. A chat opened by hand is not the wake's to end: its token just stops working.
- **The hub tools are allowed on the command line, nothing else is.** `claude -p` cannot ask, so a tool no rule allows is refused; the folder's settings only let the connector's server load (`enabledMcpjsonServers`), so every `mcp__conclave__` call of a woken run used to be refused. The wake now ends the Claude command line with `--allowedTools mcp__conclave` (this connector's server only: no shell, no file tool, no other server, no permission mode). Nothing is written into the folder, so the guard hash does not change. `connector-wake-allow.test.mjs` checks the command line and the rule with a stand-in program. **Manual check against the real program** (once per Claude Code release): in an agent's folder run `claude -p "Call mcp__conclave__session_whoami and say who you are" --output-format json --allowedTools mcp__conclave` and confirm `permission_denials` is empty; run it again without `--allowedTools` and confirm the tool is listed as denied.
- **The wake has a command line for a PC with no screen.** `conclave wake status [--json]` lists each agent's switch (or the program that is missing, above); `--hub <hub id>` limits it to one hub's agents (turning ON a label that two hubs share needs it, so one hub's choice is never made for the other; `off --all --hub` is not the PC-wide pause); `conclave wake off <agent> | --all` turns it off and never asks; `conclave wake on <agent> | --all` turns it on (for an agent turned off, or after a pause) and asks for the agent's label typed back (or `--yes` to confirm without a terminal; with neither it changes nothing and exits 3). **`--yes` is the PC user's word, not an agent's:** an agent with a shell on the PC could run `conclave wake on --all --yes` for itself, and the log line records only the OS user, not whether a person typed it. Keep the Claude permission rules in agent folders from allowing `conclave` shell calls (the wake's own allowance is `mcp__conclave` only, no shell). It runs as the PC user, the same consent as the screen, changes the same `wake.json` (the screen shows it on its next draw), and writes one line per change to `connector.log`. The installer's last step prints the command.
- **Permissions are the folder's own.** At standard isolation a tool that needs approval is refused; the run's result lists it, the turn ends, and the console shows "Needs approval: open the session". Nothing is started again until a person acts.
- **After a connector restart**, a chat with a surviving relay keeps its agent. The connector revokes the old turn token at shutdown and checks the relay process before routing a wake. Inbox-capable relays sign in again when their broker returns. Work for a chat without an inbox waits for its next prompt. When several live chats share the agent, the connector holds the notice for the next prompt.
- **A connected chat keeps the turn, and is asked to take it.** If the chat has a running Conclave relay for that agent, no second session starts. The connector asks that relay to post one fixed line into its own chat (see [Into the open chat](#into-the-open-chat)); when the chat starts a turn, the order answers `done` with `code: open_session` and the console says **Sent to your open session**. Otherwise the order answers `chat_in_use`, the item shows at the next prompt, and the console says **Shows at your next message**. The order still fails with that reason, but the connector keeps the item for 30 minutes and offers it again as a turn of its own at the first check-in after nothing runs for the agent; the hub learns of the start from the run's `running` report, which ends the task's "not delivered" reason. For a manually managed chat without a running Conclave relay, turn off automatic waking for that agent on the PC. A Hermes run ends its auto-started gateway (and the relay under it) when it finishes, so a finished run is never what keeps the next notice out.
- If two chats are connected as the same agent, the connector holds the notice for the next prompt. Orders identify the agent and cannot select a particular conversation. Turning off automatic waking for one agent still allows its connected chat to receive work. Pause all holds delivery.
- **Into the open chat.** <a id="into-the-open-chat"></a>Claude Code gives each session a local inbox (a named pipe on Windows, a socket elsewhere) and passes its address and a per-session token to the processes it starts, the chat's own `conclave mcp` relay included ([cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md)). A message from the session's own child, proven by that token, starts a turn when the chat is idle and is not held in a session that bypasses permission prompts. So the relay, not the connector, posts: the address and token stay inside the chat's own process tree, never reach the connector's service, a file, a log or the hub.
  - **How.** A signed-in relay keeps one question open with the broker (`op: listen`, answered within 25 s, then asked again). For a `deliver` order while that chat is open, the relay writes the auth line and a short reminder. It names only the tools needed when the order identifies the work. For a known task it uses `task_list {task_id}`, for messages `message_read`, and for operator requests `request_list`. In a mixed order each tool appears once in that order. Incomplete orders keep the broad checks, and any known operator request still names `request_list`. The reminder carries fixed words, counts and a validated task id when applicable. It carries no item text. The broker accepts `listen` and `nudged` from the process id of a running relay. A program running as the same PC user that names the relay's id can get that reminder and report whether the order started.
  - **Checked, not assumed.** A wrong format is dropped by Claude Code without an error. The relay counts the post as a started turn only when the chat calls one of its Conclave tools within 20 seconds; then the order is `done` (`open_session`). With no such call, a refused post, no inbox address in the relay's environment (an older Claude Code, or another client), or a relay that does not answer within 30 seconds, the order falls back to `chat_in_use` as before. Nothing else changes for the person in the chat: the line also shows at their next prompt. Only an idle chat counts: one that called a Conclave tool in the 30 seconds before the post is busy, and would call its tools anyway, so its post answers `chat_in_use` too and the item keeps its reminder for the next prompt. A chat busy with other tools only reads as idle; there, as everywhere, "Sent" says the line reached the chat, not that it was read, which only **Seen** says.
  - **An undocumented format.** Claude Code documents the inbox, its auth line and that its own child's message is trusted, but not the message line itself. The connector uses the one in Claude Code's own help text (`{"type":"user","message":{"role":"user","content":…}}`, written with the auth line in one write). It may change with any Claude Code update; the 20-second check turns such a change into the fallback, and `connector-open-chat.test.mjs` pins the exact bytes so a change to them is a reviewed decision.
  - **Off per PC.** `conclave wake open-chat off` (and `on`) turns this off for every agent on the PC; `wake.json` keeps it as `open_chat: false`, and `conclave wake status` says which it is. Off means the fallback above, always. Each nudge is one line in `connector.log` (agent label and outcome, never the address or token), and the hub keeps each order's result.
- **Nothing arrives and is forgotten.** An item for the task (or inbox) a turn is running is handed to it inline, as before, and remembered with the run. When the run ends the completion check also answers `pending`, the work the agent was sent and has not confirmed; if the run had such an item and `pending` is above zero, one more turn carries those items (once per run, so a turn that never confirms cannot loop).
- **Keys are read when used.** The worker reads the key file again at every order and key handover, so a pairing, team setup or handover made from the command line while it runs is used by the next delivery; no restart.
- **Completion is the hub's word.** `delivered_at` records delivery. Reading and starting a task are separate milestones with a pickup deadline. When a run ends, `POST /connector/v1/wake/check` returns the tasks it still holds, unconfirmed work and the count of operator requests still waiting for pickup. The connector checks the request inbox in one follow-up turn when a delivered request is still unread. Resume includes unread requests from the team, including requests that arrived shortly before the pause.
- **Records.** The run's state, task, session ID and last activity time go to the hub through `POST /connector/v1/wake/report`. Transcripts stay on the PC. A heartbeat keeps the run's original start time and can only move its activity forward. A queued item changes `waiting_on` and leaves the run's pause deadline and problem intact. For reports with a run ID, the hub remembers the last 64 superseded attempts per agent and PC and ignores late reports for those IDs. Older reports without IDs can still match by task and session. After its agent binding is revoked, an authenticated connector can still close the exact run recorded on that PC by sending its run ID and the final state. The hub retains the task and session from the existing record.
- **Run problems.** A report may carry one `problem` in fixed words. From Hermes runs: `model_credentials` (a 401: "Model credentials missing or invalid"), `model_unavailable` (a 400: "Last run failed: the model isn't served (400)") or `rate_limited` (a 429: "Rate limited, paused 10 min", sent with the `paused_usage` state and its `resumes_at`). From Claude Code runs: `claude_signed_out` ("Claude Code not signed in", below). The hub keeps it in `wake_runs.problem` until the next report without one. The agent page's Status card, the PC page's agent rows and the Start team lines show it; the PC page's Connector card lists the Hermes version from the check-in. A failed turn also leaves one line in the connector's log with the exit code and the reason the program gave, shortened and with anything shaped like a key taken out.
- **Claude Code must be signed in for woken turns.** A woken turn has only the sign-in that Claude Code itself keeps for the user the connector runs as. A session opened from Claude Desktop, a remote session included, gets its sign-in from the desktop app; a woken turn does not. So a PC that uses the Desktop remote builds (`~/.claude/remote/ccd-cli/`) needs its own Claude Code sign-in, once. On that PC, as that user, run the program the connector starts with `auth login` and follow its prompts. The connector's log gives the exact command, for example `'/home/you/.claude/remote/ccd-cli/<version>' auth login`, or `claude auth login` where Claude Code is installed. For an [account profile](#account-profiles) the command sets `CLAUDE_CONFIG_DIR` to that profile's folder. The connector never signs in and never reads a login. The same holds for the CLI bundled with the Microsoft Store Claude Desktop: started outside the app, it is signed out until it is signed in once on its own. This is seen on Windows PCs whose agents work in Claude Desktop: every woken turn ends within seconds while the agents' own Desktop sessions run normally.
- **A signed-out turn is the PC's problem.** The connector knows it from the run's own events (`authentication_failed`, or a failed result that says "Not logged in"). It logs the reason and the sign-in command, reports `claude_signed_out`, and keeps the work at the head of that agent's queue: no retry, and nothing is counted against the task. One new try is made when new work arrives for the agent, and one after the connector restarts. A turn that works on the same account profile releases the other agents held on it. If the task ended or the team is paused, nothing waits; after a restart, an agent with nothing left to try is reported without the problem, and its next run reports it again if it still applies. The hub raises one `claude_signed_out` alert per PC, naming the agents; the PC page's Connector card says that Claude Code is not signed in and what to run. The alert closes once a run on that PC ends and no agent there reports the problem. A hub that does not know the word gets the report without it.
- **The connector checks sign-in in the background** (1.0.11, `connector/signin.mjs`). At start and every 3 minutes, the connector asks the program each woken agent would run whether it is signed in: `claude auth status` (or `codex login status` for Codex agents), with the run's own environment and account profile. This makes no model call, and each program and profile is asked once. If Claude Code is signed out, its agents are held as after a signed-out turn and reported `claude_signed_out`, so the console reports the sign-in problem. Slow probes run alongside wake processing. Once it is signed in, the next check clears the hold and the hub's warning and starts the held work, with no restart. An answer it cannot read (an older CLI, a timeout) changes nothing. The connector's screen shows each problem in one line with the command to copy. `conclave setup continue` ends with the same line, and `conclave setup status` repeats it: "Claude isn't signed in on this PC: run `<command>` as <user>, then wakes work." The line names which Claude Code wakes use: the CLI on PATH, the copy bundled with Claude Desktop, or the one named in `conclave settings claude-path`. Each has its own sign-in. Codex sign-in is shown on this PC only; the hub has no word for it.
- **"Logged in" never stands alone while wakes fail.** An agent's "Logged in" is its hub login, which a Claude Desktop session keeps while woken turns fail, so the console also says where the agent's wakes stop. The state is the outcome of the agent's last woken run: while that run reported `claude_signed_out` (the hub's `wake_block`, with the PC and the time, on the admin agent list and on a task's turn not yet seen by its holder), the console shows it in four places. The agent page shows a **Last wake failed** pill beside the name and a **Wakes** row on the Status card with the time (and the day, when it was not today) and the PC, then a note: "The last wake of this agent, at hh:mm, failed on <PC>: the Claude Code the connector starts there is signed out, even while Claude Desktop is signed in", followed by the step and a **Wake again** button for admins. The team's member rows show the same pill, and the status dot's tooltip reads "Logged in · last wake failed". The task's delivery line reads "Last wake hh:mm failed: Claude Code signed out on <PC>" in place of "Delivered" or "Not delivered yet", with the same note under it. The assign and reassign sheet marks such an agent in the list and shows the note when it is chosen. The step: on that PC, as the user the connector runs as, run `claude auth login`. The hub never receives the PC's paths, so when the connector starts another copy of Claude Code (the one bundled with Claude Desktop, say), its log line "Claude Code is not signed in on this PC" gives the longer command for that copy, and the note says to run that one instead. Then **Wake again**. It all clears with the next woken run that reports without the problem, which is the first report after the wake: a running run clears it.
- **Wake again** sends one delivery for eligible work the agent already holds. Admins can call `POST /api/agents/:id/wake/again` with `task_id` for one held task or `team_id` for accepted requests awaiting pickup before a task exists. Without a filter it uses the held task, with priority for the task that ended at a permission refusal, or a request still awaiting pickup. With neither, it sends the newest access or recruit decision the agent has not confirmed with `session_ack`, so an agent that missed its decision can still be woken for it. That wake goes to the PC of the team the request was made in, where the first wake went (the notice names the request), unless `team_id` names another. When a background process ends at a refusal, its status shows the approval hold and Wake again is available once the issue on the PC is resolved. Stop requires a live run. The hub audits the retry as `connector.wake_again` and returns the blocker when the PC or work is ineligible.
- **Unanswered folder approval requests expire after 24 hours.** A new chat or wake that still needs the folder shows the request again in the connector's **Needs you** section. The PC user reviews the current settings and clicks **Allow** there.
- **Queued task turns.** Connector 1.0.19 checks current task ownership and the specific task turn with a matching hub before launching a queued assignment or review. An outdated delivery fails with `stale_work` and cannot confirm the newer assignment. A Stop sent to a 1.0.19 connector applies to the reported attempt even if another run starts while the order is in transit. An older hub does not offer the launch validation route and earlier connectors keep their original Stop behavior.
- **Nothing is capped by length.** A run's turn token is renewed while it lives. A pause, lockdown or key suspension refuses renewal and ends the run as described above. After 30 minutes with no activity the console shows "No activity for 30 min"; nothing stops by itself. The agent page's Status card shows each running PC, task and last activity. When several PCs run the agent, **Stop run on [PC]** in the agent page's ⋯ lets the operator choose which one to stop. After confirmation, the hub uses the PC and run ID from the status response (`GET /api/agents/:id/wake`) to send one stop order from `POST /api/agents/:id/wake/stop`. The hub audits the request and a repeated click for the same attempt reuses the order. The stop keeps the session, so work can resume there on the next turn. If Codex had yet to name its session, the next turn starts a new one.
- **Usage limits** are read from the run's structured events, never from the agent's words: a rejected rate-limit event with its reset time (Claude Code, and Codex when it emits one), or, for `codex exec`, the run's own error event for a usage limit, with its reset time or "try again in" delay, or one hour when it gives none. A reset is never taken as later than 8 days from now. Every run on that account profile pauses ("Usage limit, resumes at hh:mm"), resumes are spread over a few minutes after the reset, and paid extra usage is never turned on.
- **Restarts.** Each run writes its output to a file under the connector's state, and the record keeps its process id and start time. After a restart a run is taken up again only if the same process (id and start time) still runs, so a reused id is never adopted. A start time read from the system must match exactly. One the launch could not read is recorded as a guess (the launch clock) and matches within a minute. A live process whose start time cannot be read now counts as the same run, so a running turn is never taken for ended and a second one started beside it. A PC that is offline shows "PC offline since hh:mm"; nothing fails.
- **A reset** (`reset.mjs`) waits for the turn to end: the session is then dropped and the next item starts fresh.

### Codex folders

A Codex agent restored by the connector works in its own clone of the team repo: its folder is the clone itself, with no worktree, because Codex's `workspace-write` sandbox keeps `.git` read-only. A Codex agent set up from scratch (`conclave setup`, an onboarding request whose client is Codex) gets the same layout in its new folder: the same binding, role file, exclude lines and `commit` tool. It no longer gets an `AGENTS.md` of its own, and an `AGENTS.md` already there is left as it is. Either way its binding in `registry.json` records `provider: codex`, and setup records the folder's settings after writing them, so `conclave check` finds nothing changed. Claude Code folders are unchanged: `CLAUDE.md`, no override, no `provider`, no commit tool, and a shared clone's exclude list keeps `.claude/` visible.

- **Role file.** `AGENTS.override.md`, first line `<!-- conclave:role-file v1. … -->`, then a header telling the agent to read the folder's `AGENTS.md` as well and to commit with the `commit` tool, then the hub playbook. It, `.codex/` and the connector's own files there (`.claude/`, which holds the approval and hook registration writes, and `.mcp.json`) are in the folder's `.git/info/exclude`, so `git status` in a Codex clone stays clean; a file the repo tracks stays tracked, and a tracked `AGENTS.md` is never changed. A folder set up from scratch also lists `*` in that file (as every connector-built folder does), so a hand-run `git status` there shows nothing but the tracked files; the `commit` tool therefore adds the files it names with `--force`, after every refusal above has run (`.git`, `.codex`, the role file, the connector's files, and any path outside the clone). This was chosen over narrowing the exclude list to the connector's own files because it changes one flag, keeps `git status` clean and leaves the exclude list of a restored clone and a built one the same. A file that the repo's `.gitignore`, any other line of the clone's `.git/info/exclude` or the PC's global excludes ignores is refused, so a `.env` or a key file is never committed by this route. Setup records the folder's settings (the manifest hash) after its last write, `CLAUDE.md` included, so `conclave check` is clean right after setup. Setup stops for one agent, before writing anything, when its folder already holds an override the connector did not write (the reason is shown, and Retry works once it is moved away). The manifest records the text (kind `codex_role`), so `conclave repair` writes back a missing or edited one, and uninstall removes it only while it is unchanged. `conclave check` stops with `role_file_missing`, `role_file_edited` or `role_file_unmarked`. An unmarked override is never overwritten: one from the old `codex.mjs` setup is replaced by `conclave migrate` (its playbook kept), any other must be moved away by the PC's user.
- **No prompt after setup.** The connector writes, for the folder only, `[projects."<folder>"] trust_level = "trusted"` into the user's own Codex config (`$CODEX_HOME/config.toml`, else `~/.codex/config.toml`; a `trust_level` the user already set for that folder wins) and `default_tools_approval_mode = "approve"` in the folder's `[mcp_servers.conclave]` table (also added to a table built before). So Codex asks neither "Trust this folder?" nor to run a conclave tool. Nothing else in the user's config is written; the user's own servers are not approved. If the user config cannot be written, setup still finishes and Codex asks once. Uninstall does not undo the trust entry: it is not in the manifest, so the folder stays trusted in the user's Codex config until the user removes it.
- **A Codex that cannot run tools.** In a Codex folder `conclave check` also looks at the Codex program the connector would start for a woken run (the same search as the wake: the absolute PATH entries outside the folder, then the install folders). It asks that program `codex features list`, which is local and changes nothing. When the `code_mode_host` feature is on and `codex-code-mode-host` is missing (a native program: not beside it; an npm install: in none of its `vendor` folders, which are the package's own and those of its platform packages, nested in the package or beside it), every tool call of that Codex fails before it runs, its own shell included, so the check stops with `codex_tools_broken`: one fixed line that says Codex on this PC cannot run any tool and to reinstall it. This is a Codex install fault, not a version limit: the connector checks no Codex version. A Codex the connector does not find, one that does not answer, or an npm install with no `vendor` folder where one is looked for, is listed as a step and never fails the check (a chat opened from the Codex app runs its own copy).
- **`commit`.** The folder's `conclave mcp` lists one local tool beside the hub's, `commit {paths, message, branch?}`, and answers it itself; the call never reaches the hub. The connector runs git outside the sandbox, in the folder only:
  - only the files named (up to 200; files, not folders; a deleted tracked file counts), with `GIT_LITERAL_PATHSPECS` and `commit --only`, so nothing else staged goes in;
  - refused before git runs: anything in `.git` or `.codex` (also as `GIT~1`, with trailing dots or spaces, in any case), the role file, the connector's own files, `..`, absolute, drive and UNC paths, `:` and patterns, and any link or junction whose target is outside the clone or in `.git`;
  - only on a branch of the agent's own: the current one or `branch` (created from the current commit when new), never one a remote has and never one with an upstream; a worktree or a folder that is not the top of its repo is refused;
  - author and committer are the agent's label from the hub's sign-in (the agent's own label, never its key's, such as "(onboarded)"), with `<agent id>@agents.conclave.invalid`;
  - hooks off (`core.hooksPath` set to an empty folder of the connector's, `--no-verify`), no fsmonitor, no signing, and no inherited `GIT_*` variables;
  - **never pushes**. The answer names the commit, the branch and the files, and says nothing was pushed. Each call is one line in `connector.log`.

### Hermes folders

**Brought up to date by the connector.** At every start of the worker (so at the first start after an update) and on `conclave repair`, the connector brings a Codex or Hermes folder of an older build up to date with no manual repair: Codex gets `default_tools_approval_mode = "approve"` in its own table, and a Hermes agent home gets its `.env` filtered to the model's credentials, the provider entry copied, the gateway switched off, and a stale `gateway_state.json` (one with no live process behind it, which still names a chat platform) removed. These are the connector's own edits, so a folder that was allowed stays allowed: the connector signs the allowance again for the folder as it is after its own edit, but only when the folder was allowed and unchanged before it. A folder someone else changed, or one that was never allowed, still waits for its click. The reasons `hermes_env_linked`, `hermes_env_chat_bindings`, `hermes_entry_changed`, `hermes_not_set_up`, `hermes_credentials_missing`, `hermes_credentials_drift` and `hermes_config_unreadable` each have their own text. The PC user's own "Always allow" for a conclave tool in `.codex/config.toml` (`[mcp_servers.conclave.tools.<name>]` holding only `approval_mode = "approve"`) is not counted as a change to what the folder runs. 
**A Hermes wake never runs inside a gateway it did not start.** Hermes starts a background gateway in an agent home on its first chat, and later chats and wakes reuse it; one started before the home's last `config.yaml` or `.env` change still holds the old provider list and fails with `Unknown provider`. The connector starts no gateway, so before every woken turn it ends a live gateway of that agent home, old or young, and the turn runs directly. On `conclave repair` it ends only one that started before the last change. The process ids come from files in the agent home, which the agent can write, so before ending a process the connector checks it: only a Hermes process (by its command line), and never one that runs with another `HERMES_HOME`. Where the system lets a process's environment be read (Linux), that is how it knows the home. Elsewhere (Windows, macOS) a gateway counts as this home's when its command line names the home; one that does not is ended only by the older rules (it started before the last change, or the turn that just ran has ended), not for being live before a wake.

**An allowance that lapsed by the connector's own change.** At every start of the worker the connector signs again the allowance of a folder that lapsed while the folder is still the bound one, holds the connector's own entry and holds nothing a chat could run beyond it (no other server, hook, setting, broad permission or script). A folder that holds anything beyond the connector's own, one whose settings are held, and one denied in the last ten minutes keep waiting for the click.

**A failed wake.** A woken turn that ends with an error leaves one log line: the exit code and the failure's own words (the failed result's text, the error event, an error line, else the last line the program wrote), one line, with anything that looks like a key taken out. A Hermes turn that failed is run once more in a new session, never a third time; not when the model's provider, its credentials or the model are the cause (a person fixes those, and no further turn is started for items that arrived during the run either), when the task has ended, or when the hub does not answer. A turn held because the agent looks "in use" keeps what it used up: holding it never earns it another retry, and the 30 minutes it is offered again count from when it was first held. After a Hermes turn the connector ends its gateway and waits up to 10 seconds for the relay under it to exit before it starts what waits; a check-in or an order that falls in that wait neither starts the work nor holds it, so the ended run is not taken for an open chat. A provider Hermes cannot resolve is reported to the hub like refused credentials.

**The `conclave` command in a woken turn.** Its folder is added to the end of the turn's `PATH`, and the worker puts the command back at start when it is gone, so an agent's `conclave ...` lines work.

**Minimum version: v0.23.3**, the one the connector is tested with. `conclave check` refuses an older Hermes by name and only warns on a newer one; the PC page lists the Hermes version from the check-in. Permissions inside a Hermes chat are Hermes' own approvals: Conclave writes nothing to its `command_allowlist` and never turns approvals off. Hermes' gateway, cron and messaging stay outside the hub. `.hermes.md` and `HERMES.md` are refused by transfers and by the `commit` tool like the other role files.

A Hermes Agent (Nous Research, v0.23) folder is set up by `clients/hermes.mjs`. Hermes runs one background gateway per HERMES_HOME with ONE shared MCP child, so a global entry cannot tell two agents apart. Each Hermes folder therefore gets its own agent home.

- **Agent home.** `<connector home>/hermes/<16 hex of the folder path hash>/`, manifest kind `hermes_home`. Its `config.yaml` holds the `conclave` entry (`command`, `args` with the folder, `cwd:` the folder; never `--from-cwd`) and a copy of the `model:` section of the user's own config, written once, with every line naming a key, token, secret or password dropped (a name such as `api_key_env` goes too: the safe default). A woken run gets `HERMES_HOME` set to it.
- **The agent's model.** A Hermes agent's model is chosen where its other settings are, when the agent is delegated or moved (the Model field, with Hermes as the provider). Type a name its gateway lists, for example `mygateway/qwen3-27b`; the name may hold letters, digits and `. _ : / @ + -` (no brackets). Restore sets `default:` in the agent home's `model:` section and leaves its `provider` and `base_url` as the PC's own Hermes config has them, so the chosen model is served by the endpoint that PC already uses and no second endpoint is chosen. The choice is remembered in `conclave-model` in the agent home, so `conclave repair` copies the user's model section again and puts the chosen model back, and `conclave check` does not call it a difference. With no model chosen nothing changes: the agent home keeps the model section copied from the PC's Hermes config. A model can also be chosen, changed or cleared at any time on the agent's page (see "The agent's model" under The wake); choosing the PC default removes `conclave-model` and puts the user's own model section back.
- **Hermes models (the list in the console).** Where Hermes is installed, the connector reports the model names that PC's Hermes setup can reach, once an hour with the client versions (`hermes_models` in the check-in, at most 200 names). Read only: it asks the endpoint the user's own Hermes config names (the model section's `base_url`, or the `base_url` of the provider entry the model uses; http or https only; the address loses any login, query and fragment) for `GET <base_url>/models`, the OpenAI-compatible list, with a 4-second timeout and no redirects. If that endpoint needs a key, the one Hermes would use (a variable the provider entry names, else `<PROVIDER>_API_KEY`, from the environment or the user's `.env`) is read in memory and sent only to that same endpoint; it is never logged, stored or reported. Only names that pass the model-name rule are kept; no address, key or config text reaches the hub. A missing config, no endpoint, an error or a timeout reports an empty list. The hub keeps the names with the PC's report (`connector.hermes_models` on the PC), a check-in without the field leaves them as they are, and an empty list clears them. In the delegation sheet, with Hermes as the provider, the Model field offers the names the chosen PC reported as suggestions; typing any other name stays possible.
- **Credentials.** `auth.json` in the agent home is a symbolic link (a hard link where Windows refuses one) to the user's own, never copied. The agent home's `.env` is the one place the connector reads and copies a credential: **model credentials only, derived again from the user's own `.env` before every Hermes start (a rotated key is never stale, a removed one disappears), never a chat or gateway variable.** It is an allow-list: a variable is kept only when the provider's entry names it or it is a `*_API_KEY`, `*_API_BASE`, `*_BASE_URL`, `*_API_URL`, `*_ENDPOINT` or `*_API_VERSION` variable of the provider the model section names (another provider's key stays in the user's file; with no provider named, a known model provider's), so any other name (NTFY, Telegram, Discord, Slack, SMTP, webhook, an unknown one) never reaches the agent home. The file is owner-only (mode 600; on Windows an ACL that grants the current user alone), is removed with the agent home and is never logged. A link cannot filter, so this is a copy; it is the change from "never reads or copies a credential", chosen so a Hermes agent works with no step after the one prompt. The agent home's `config.yaml` also says `gateway: enabled: false`, so the agent cannot start a gateway even if a variable leaked in (the check reports a config that does not, and repair puts it back; whether the real Hermes honours that key is verified on a real Hermes after release). The agent home's `config.yaml` also gets the one `providers:` entry the model names (secret lines dropped) and the `_config_version` line, so the model resolves without `hermes model`. `conclave check` reports a model section or provider entry that is missing or changed, an `.env` that is a link (`hermes_env_linked`, `repair` replaces it with the filtered copy) or holds chat variables (`hermes_env_chat_bindings`).
- **Writing config.yaml.** A top-level-section edit that keeps the user's other servers and settings: it re-reads and compares, writes a temp file and renames, keeps the file mode, and refuses a file that uses tabs, anchors or lines it cannot parse. The old file is kept as `config.yaml.conclave-backup` (mode 600, never logged). Nothing is written to Hermes' `command_allowlist`.
- **Role file.** `.hermes.md` in the folder (manifest kind `hermes_role`), marked like the others, ignored by git, never overwritten when it is not ours.
- **Guard hash.** A Hermes folder adds one part: the hashes of `approvals`, `command_allowlist`, `hooks`, `plugins`, `skills`, `terminal` and the MCP servers other than `conclave`. No secret and not the model. Any other folder adds nothing, so its hash does not change.
- **The wake.** `hermes chat --oneshot --format stream-json -c conclave-<agent>-<8 hex> --create-if-missing -q <prompt>` (a new title for each new session, because Hermes resumes the session that already has a title), or `-r <session id>` for a known session; the session id is the one in the run's result line (never a guess at the newest). A turn stopped before that line has no id, so its session is kept by its title and the next turn on the task passes the same title again. **A session is resumed only under the settings it ran with.** Hermes stores a session with the settings it was created with and keeps using them, so a session begun before the provider was copied into the agent home answers `Unknown provider` however correct the config is now, while a chat, which is a new session, works. The connector keeps a hash of the agent home's model, provider, MCP server, auxiliary and safety sections with each session; when it differs (also for a session recorded by an older connector), the turn starts a new session and the log says so. Exit 1 carries the reason in the result text: 429 is "rate limited" (the same session resumes after ten minutes), 401 is "model credentials missing or invalid", an unknown or missing provider is "Hermes cannot use the model's provider".
- **Restore.** A Hermes agent is restored like the others (its repo clone is the shared clone folder): restore writes the agent home entry and `.hermes.md`, and refuses a folder where the repo tracks a `.hermes.md` or holds one Conclave did not write. The config scan lists `.hermes.md` and `HERMES.md` as role files. The hub's permission mode has no Hermes setting: Hermes keeps the approvals setting the PC's user chose, and the guard hash covers it. The restore line sets `HERMES_HOME` for the shell.
- **Repair.** `conclave repair` rewrites the agent home's entry when Node or the connector moved, copies the model section and provider entry again when the user's own changed, rewrites the filtered `.env` and makes a missing `auth.json` link again; an `auth.json` that is a copy is reported, never replaced. `conclave migrate` has nothing to do for Hermes (there was no older setup).
- **Uninstall.** Removes the agent home (the links first, never the user's files) and `.hermes.md` while it is the text setup wrote.

## When something is wrong

If the folder cannot sign in (its hub or key is refused, or the connector or the hub cannot be reached), the chat says so in one plain sentence ([A chat's start](#a-chats-start)): it has one read-only tool, `conclave_status`, whose answer is that sentence with the reason code, and `connector.log` records the reason. The sentences are fixed (no path, no hub text, no key). What to run is not shown in the chat: `conclave check`, the connector screen and Needs you give the full line for the reason ([When a chat or a run loses the hub](#when-a-chat-or-a-run-loses-the-hub)).

**A chat opened before its folder was allowed.** While the reason is `needs_click` or `allowance_changed`, the session asks the broker again every 10 seconds and at each message. Once the PC user has allowed the folder, it relays to the hub and sends `notifications/tools/list_changed`, so a client that reloads its tool list gets the `conclave` tools without a restart. A call of `conclave_status` after that is answered with "Conclave is connected." A client that ignores `list_changed` keeps showing only `conclave_status` until the chat is started again.

```
conclave check [--folder <f>] [--probe] [--json]
```

`check` is local and read-only. It looks in a fixed order and stops at the first problem, so it names one reason. `--probe` asks the hub once whether the agent can sign in, and caches nothing. Exit 0 when set up, 1 on a problem.

```
conclave repair [--folder <f>] [--grant-trust] [--accept-folder-changes]
```

`repair` rewrites an entry whose Node or connector moved and restores a trust entry that disappeared. It never turns trust back on after the user turned it off, and never trusts a folder whose settings changed, unless the user says so with the flag. Exit 3 means the user must decide.

### The role file

The instruction file of an agent folder carries the agent's **brief**: the one text the hub builds per agent from its team role, roles, directives, guides and tools ([agent library](agent-library.md), the contract). From connector 1.0.27 the connector writes it; nobody edits it by hand.

- **Which file.** Claude Code `CLAUDE.md`, or `CLAUDE.local.md` where the folder's repo tracks its own `CLAUDE.md` (a restored clone; the tracked file is never touched, and `CLAUDE.local.md` goes into `.git/info/exclude`). Codex `AGENTS.override.md` and Hermes `.hermes.md`, with their marker and header lines before the same brief text. Claude Code also gets one `.claude/agents/conclave-<name>.md` per subagent in the brief (manifest kind `claude_subagent`); Codex and Hermes get none in v1.
- **When.** At every check-in the hub sends `briefs: {<agent id>: <version>}` for the agents of this PC. The worker compares each with the version on disk and, when they differ or a written file no longer holds what was written, fetches `GET /connector/v1/brief/:agent` (app key, only for an agent of that PC) and writes it. A wake does the same just before its run starts, a restore before it makes the start lines, and `conclave repair` always. When the hub cannot be asked, a run starts with what is on disk.
- **Checked first.** The answer is `{version, text, files: [{kind, name, content, sha256}]}`. The connector writes nothing unless the text's first line names that version, each file matches its `sha256`, and the version is the first 12 hex characters of SHA-256 over the text after its first line followed by `\n<kind>/<name>/<sha256>` for each file in order. Text over 64 KiB, a file over 64 KiB or more than 32 files is refused. A file kind it does not know counts in the version and is not written.
- **Only its own files.** Only a folder this PC registered for that agent is written; a work folder never is. A file the connector wrote (its manifest record, or the marker for Codex and Hermes) is always rewritten, hand edits included; `conclave check` reports a hand edit until then. A role file from an older connector is replaced on the first refresh. A subagent the hub no longer lists is deleted at the next refresh, edited or not, since the connector owns `conclave-*.md` there (uninstall, by contrast, keeps an edited one). The one git call it makes in the folder, to see whether the repo tracks a `CLAUDE.md`, runs with the folder's fsmonitor and hooks off, so nothing the folder's own git config names runs as the connector. A `CLAUDE.md` (or override, `.hermes.md`, `conclave-*.md` subagent) the connector did not write is left alone, said once in the log and shown by `conclave check`. Writing keeps a folder as registered and an allowed folder allowed, as `repair` does: the instruction files are outside the guard hash, and a subagent file is left out of it while it holds the hash the hub approved (the same exemption installed skills have); any other change under `.claude/` still waits for the PC user.
- **What the run reports.** A woken run's `running` report carries `brief_version`, the version on disk when it started; the hub counts that as the agent having received every item in it. A hub that refuses the field gets the report again without it. With a brief on disk, the Start team prompt, the restore start lines and the setup open lines leave out the `directives_read` step.
- **A hub without briefs.** It sends no `briefs` and has no brief route: the connector keeps the role file it has. There, `conclave repair` asks for the role text instead (`POST /connector/v1/agent-role {agent_id}`, answer `{instructions}`, `null` when the agent is in no live team), writes it only over a role file it wrote that is unchanged (a missing one is written again) and prints `done: role_file_refreshed`; a changed `CLAUDE.md` stays, with a line that says so. With the connector stopped or the hub out of reach, `repair` says the file was not brought up to date; the rest of the repair stands.

### When a chat or a run loses the hub

Every way a chat or a woken run can lose the hub has one fixed sentence (what happened and the one thing to do), one way it recovers, and a fault test (`deploy/client/connector-faults.test.mjs`) that fails if a reason has no entry here. The sentences are the ones `conclave check`, the connector screen (a check order's rows) and Needs you show; a chat shows the plain sentence for the same reason instead ([A chat's start](#a-chats-start)). None holds a key, a path or hub text. The one addition is `allowance_changed`'s list of what changed, after the sentence: names taken from the folder's own settings and folder-relative file names, never a value. **No reason needs a restart of the connector or of the PC.** A chat that started in a state marked "asks again" tries the connector again at its next message, at most once every 10 seconds (and, for the causes [A chat's start](#a-chats-start) lists, on its own), and is told to list its tools again when it works (`notifications/tools/list_changed`). The one exception is `entry_stale`: a chat started from the old entry has to be started again, because the entry is what the client ran.

**A chat or a run that cannot sign in** (`reasons.mjs`):

| Code | What `conclave check` and the console say | How it recovers |
| --- | --- | --- |
| `keyfile_unreadable` | This PC's Conclave key file cannot be read. Run: conclave check (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `keystore_unavailable` | This PC's key store did not open the Conclave key file (its secret is gone or the platform store is locked). Run: conclave check (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `broker_unverified` | Something answered at the connector's local address but could not prove it is this PC's connector, so this session did not trust it. Run: conclave service status (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `connector_not_running` | The Conclave connector is not running on this PC, so this session cannot get its turn token. Run: conclave service status (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `needs_click` | This is the first Conclave chat in this folder: the PC's user has to allow it once on the connector's screen. Run: conclave setup (in this folder) | When the PC user allows the folder on the connector screen. The chat gets its tools without a restart. A chat that started in this state asks again by itself. |
| `allowance_changed` | This folder was allowed before, but what a chat here would run has changed since (another setting, hook or server, or a broad permission such as a whole tool or a wildcard). The PC's user has to allow it again on the connector's screen. | When the PC user allows the folder on the connector screen. The chat gets its tools without a restart. A chat that started in this state asks again by itself. |
| `denied` | This chat was not allowed on this PC. If you opened it, ask the PC user to allow it on the connector screen. | When the PC user allows the folder on the connector screen. The chat gets its tools without a restart. A chat that started in this state asks again by itself. |
| `vault_unavailable` | The Conclave key service of this PC (hardened isolation) is not running or cannot be reached. Run: conclave check (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `keyfile_unsafe` | This PC's Conclave key file can be read by other users. Run: conclave check (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `not_registered` | This folder isn't registered with Conclave on this PC (it may be a copy or a clone). Run: conclave check (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. A chat that started in this state asks again by itself. |
| `identity_changed` | This folder was replaced or copied since it was registered, so it gets no identity. Run: conclave check (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. A chat that started in this state asks again by itself. |
| `no_hub_key` | This folder belongs to a hub that this PC has no key for. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. A chat that started in this state asks again by itself. |
| `ca_changed` | The hub's certificate authority is not the one this PC paired with. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. |
| `ca_bundle` | This PC's pinned hub certificate holds more than one certificate, so the connector will not use it. Pair with the hub again. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. |
| `key_missing` | This PC's key file has no key for this agent. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. A chat that started in this state asks again by itself. |
| `not_https` | This hub's address is not a pinned https address, so the connector will not use it. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. |
| `tls_refused` | The hub's certificate is not the one this PC trusts: its pinned CA, or the public certificate authorities for a hub paired in Public mode. Run: conclave check (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `hub_disconnected` | This PC was disconnected from this hub. | Pair this PC again. The open chat retries after pairing. |
| `hub_unreachable` | The hub could not be reached. Run: conclave check --probe (in this folder) | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `login_refused` | The hub refused this agent's key (revoked, rotated, or issued by another hub). Run: conclave check --probe (in this folder) | Not by itself: set it up again as the sentence says. A chat that started in this state asks again by itself. |
| `paused_team` | This agent's team is paused by the operator, so no turn starts until the team is resumed. Nothing on this PC needs fixing. Run: conclave check --probe (in this folder) | By itself, when the team is resumed: the chat's next message works, with no step by anyone ([A paused team](#a-paused-team)). A chat that started in this state asks again by itself. |
| `lockdown` | A lockdown on the hub holds this agent or this PC. The operator lifts it on the hub. Run: conclave check --probe (in this folder) | When the operator lifts the lockdown. A chat that started in this state asks again by itself. |
| `key_suspended` | The hub suspended this agent's key or this PC. The operator turns it back on on the hub. Run: conclave check --probe (in this folder) | When the operator reactivates the key or the PC. A chat that started in this state asks again by itself. |
| `agent_removed` | This agent was removed from the hub, so its key no longer works. Set the agent up again if it is still needed. Run: conclave check --probe (in this folder) | Not by itself: set it up again as the sentence says. |
| `claude_not_found` | Claude Code not found on this PC, so no woken turn can start for this agent. Install it, or name its file with conclave settings claude-path. Run: conclave check --probe (in this folder) | Once Claude Code is installed or named: the waiting work starts at the next check-in, with no connector restart. Reported by `conclave check --probe` and `wake status` only; a chat opened by hand is not affected. |
| `program_not_found` | The program that runs this agent's woken turns was not found on this PC, so none can start. Install it, then check again. Run: conclave check --probe (in this folder) | The same, for Codex and Hermes. |
| `entry_stale` | This folder's Conclave entry points to a Node or connector file that has moved. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. The chat was started from the old entry, so only a new chat start picks up the repaired one. |
| `trust_withdrawn` | Folder trust for this agent was turned off. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `old_layout` | This folder still uses the old Conclave setup (the headers helper or the Codex bridge); `conclave migrate` moves it to the connector. Run: conclave migrate (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `folder_changed` | This folder gained or changed agent settings since it was registered. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `role_file_missing` | This Codex folder's role file (AGENTS.override.md) is missing, so the agent does not get the hub's playbook. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `hermes_env_linked` | This Hermes agent's .env is still a link to your own Hermes .env, so the agent could read every key in it (chat and gateway tokens included). The connector replaces it with a private file that holds the model's credentials only. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `hermes_env_chat_bindings` | This Hermes agent's .env holds more than the model's credentials (a chat or gateway variable). The connector rewrites it with the model's credentials only. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `hermes_entry_changed` | This Hermes agent home no longer has the connector's conclave entry for this folder. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `hermes_not_set_up` | Hermes has not been set up on this PC: run hermes model once as the PC's user, then check again. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. |
| `hermes_credentials_missing` | This Hermes agent home is missing its link to your Hermes login (auth.json). Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `hermes_credentials_drift` | This Hermes agent home holds a copy of the login that is no longer your own Hermes login, so the connector will not touch it. Remove the copy, then repair. Run: conclave repair (in this folder) | Not by itself: set it up again as the sentence says. |
| `hermes_config_unreadable` | This Hermes agent home's config.yaml could not be read or written. Run: conclave check (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `codex_tools_broken` | Codex on this PC cannot run any tool: its code-mode host program is missing, so every tool call fails. Reinstall Codex, then check again. Run: conclave check (in this folder) | Not by itself: set it up again as the sentence says. |
| `role_file_edited` | This Codex folder's role file (AGENTS.override.md) was changed since the connector wrote it. Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |
| `role_file_unmarked` | This Codex folder's AGENTS.override.md was not written by the connector, so the agent reads it instead of the hub's playbook. Move it away first (for an old one from codex.mjs, run conclave migrate). Run: conclave repair (in this folder) | After the one command in the sentence. The next chat or wake works; no connector restart. |

**A delivered item or a woken run that was refused or cut off** (`orders.mjs`), shown on the item and on Needs you:

| Code | What the person reads | How it recovers |
| --- | --- | --- |
| `invalid_order` | The order was refused: it is not one of the fixed PC actions with its typed fields. | Nothing to recover: the answer is final for that item. |
| `unknown_kind` | The order was refused: this kind of PC action is not on the fixed list. | Nothing to recover: the answer is final for that item. |
| `path_or_command` | The order was refused: it carries a path or a command, which no PC action may. | Nothing to recover: the answer is final for that item. |
| `auto_update_off` | Updates are turned off on this PC by its user. | Not by itself: set it up again as the sentence says. |
| `measure_only` | The order was refused: this compute machine only measures itself, so it takes Update and Disconnect and nothing else. | Nothing to recover: the answer is final for that item. |
| `agent_unknown` | Not delivered: this PC has no folder registered for that agent. Set the agent up on this PC again, or run conclave register in its folder. | After the one command in the sentence. The next chat or wake works; no connector restart. A chat that started in this state asks again by itself. |
| `agent_key_refused` | Not delivered: the hub no longer accepts the key this PC holds for that agent (it was replaced or revoked). Hand the agent its new key on this PC, or set it up here again. | Not by itself: set it up again as the sentence says. |
| `chat_in_use` | Not delivered: the agent chat is in use. | By itself: nothing to do. The next try works once the cause is gone. A chat that started in this state asks again by itself. |
| `wake_held` | Not delivered: waking is off for this agent on this PC (its user turned it off, or paused all waking). Its user turns it on on the connector screen or with conclave wake on; until then the item shows there and at the next prompt. | Not by itself: set it up again as the sentence says. |
| `no_run` | Nothing to stop: no run of this agent is going. | Nothing to recover: the answer is final for that item. |
| `team_paused` | Not started: the team was paused, so the work that waited for this agent was dropped. | Nothing to recover: the answer is final for that item. |
| `disconnect_elsewhere` | A disconnect is fetched with its receipt credential, not on this poll. | Nothing to recover: the answer is final for that item. |
| `checks_off` | Not checked: this PC's user turned off checking machines from this PC. | Nothing to recover: the answer is final for that item. |

Keys the connector holds are read again at each delivery and each sign-in, so a pairing, a team setup or a key handover made from the command line while the service runs is picked up at once; a worker never needs a restart for it. A push stream that drops is opened again with backoff, and an item refused as `chat_in_use` is offered again when the chat closes (for 30 minutes at most).

A chat that cannot sign in asks the connector again at its next message, at most every 10 seconds, for every code marked as retrying above (by itself too for the causes that pass by themselves), and reads the folder registry again when the folder was not registered at start. When it works the chat switches to the full tool set and tells the client to list its tools again, so none of these needs a restart. The hub holds an empty wake poll for 25 seconds before answering; that gap is normal and ends by itself.

### The one reminder line

An agent that makes no hub calls would never see what waits for it, so the connector tells it in one line. The line
combines the agent's unread messages and unread directives, in fixed words, for example:
"Conclave: 3 unread messages (1 from the operator, 2 from Developer 2); 1 unread directive. Read with `message_read` and `directives_read`."

- **Shown when it changes, not on every prompt.** The connector remembers the counts it last showed an agent (in its own state, never on the hub). The same unread state is not shown again at the next prompt (it compares the counts, each room's `top_seq` and the directive count, not the line's text, so new messages from the same sender still show); the line appears again when the messages or directives count changes, and a count that drops to nothing clears the memory.
- **Built on the PC from the hub's counts, never from text.** `POST /connector/v1/messages/unread` (app key) `{agent_id}`
  returns `{total, senders: [{from: "operator" | "agent", label, count}], rooms: [{room_id, top_seq}], directives}` for an agent
  whose session key is bound to that PC (any other is `not_found`). It counts messages past the highest position any
  login of the agent acknowledged, leaves out the agent's own and removed messages, and changes no position. A message with no
  sending agent is "the operator". No message text, title or id goes into the line.
- **The sender is named only by a plain label.** The operator is "the operator". An agent shows by its label only when it
  is plain letters and digits with spaces, `.`, `_`, `·` or `-`, at most 40 characters and five words
  (`LABEL_RE` in `connector/reminder.mjs`, the one place that says); anything else, such as a label that carries
  instructions, shows as "an agent". Messages stay L2: the line says who and how many, never what.
- **Where it appears.** In Claude Code, through the folder hook below. In Codex, at the start of each woken turn: a woken
  turn is a new `conclave mcp` process, so the first tool result of that process ends with the line (`conclave reminder
  --folder <folder>` prints the same line, for a script). A Claude Code session needs no more: the hook covers it.
- **Shown.** When the line shows messages, the PC reports the top message of each room with `/messages/shown` (above). The
  console labels it as the PC's report, and it is never Read.

### The folder hook

Claude Code runs `conclave hook --folder <agent folder>` when a prompt is submitted and when a session starts, and the
hook adds the line as context (`hookSpecificOutput.additionalContext`).

- **Context only, never a block.** It prints no `decision`, `continue` or `stopReason`, so it cannot stop a prompt or keep
  a turn open. For every other event it prints nothing, and it does not ask the hub. **No printing hook runs at Stop.** Testing
  showed that context printed at Stop makes Claude Code continue the turn, which looped eight times. So the line reaches an
  agent when a prompt is submitted or a session starts, not "when a turn ends". A build test fails if any connector source
  registers the prompt hook for Stop or any event beyond the two.
- **The context hook.** `conclave context-hook --folder <agent folder>` is registered at Stop and PostToolUse only. It
  reads a hand-opened chat's context numbers (see [Context size](#context-size)), asks no hub, and exits
  0 at once, so it cannot keep a turn open. Gate G1 (`hasStrayHook`) allows it at those two events and still refuses the
  prompt hook there, or the context hook anywhere else; a test runs the command with every kind of input and checks that
  nothing comes out.
- **Short and silent.** It waits at most 3.5 s (the entry's own timeout is 5 s). A hub that is down, slow or refuses, an
  unregistered folder, a missing key or unreadable input all end in no output and exit code 0.
- **Only in agent folders.** Setup and `conclave register` write the entries (the prompt hook's two and the context hook's two) into that folder's own
  `.claude/settings.json`, one entry at a time: other hooks and settings stay, an earlier entry of ours is replaced in place,
  and the `hook` manifest entry records the value before and after. It is never put in the user's own settings or in any
  other folder, and it runs only where the connector's registry knows the folder. The command names Node and the connector
  by absolute path, with forward slashes in double quotes; a path that cannot be carried (a quote, `$`, a backtick, `%` or a
  line break) leaves the folder registered without the hook. `conclave repair` puts it back when it is gone or names a moved
  Node or connector.

## Folders

A PC with only the connector (no `setup_pc`) still needs approved folders to receive file transfers. At each check-in the connector sends the folders of its bound agents to `POST /connector/v1/folders` (app key; body `{folders: [{agent, agent_id?, path}]}`, at most 200). `agent` is the connector's name for the agent and `agent_id` is the hub id the connector holds for it. The hub goes by the id when one is sent (an id that is not an agent of this PC refuses the folder). Without an id it knows the agent by exact label, then by the slug of the label against the slug of the name when only one agent of the PC has it (so "Acme-cad_flex" finds "Acme · cad_flex"); a folder naming none of them is refused as `unknown_agent`. The hub keeps which agent each folder is for (`machine_folders.agent_id`; a row proposed at bridge setup learns it the first time the connector sends that path, and keeps its decision), so a share upload from outside the calling agent's own folders is refused at once (transfers.md). **Folders from an older `conclave migrate`** were bound by the old bridge's name with no agent id, which is not always the label ("Orbit-Developers-coordinator" for "Dev · Coordinator"), and the hub refused them all at every start. The connector now learns the id from the folder's own key (one sign-in answers with it), writes it into the registry once and sends it from then on; a folder that cannot sign in is tried again after ten minutes and is left as it is meanwhile. `conclave migrate` records the id when it checks each key. It sends again only when the list changes, and retries at the next check-in after an error.

The hub stores each new path as a `proposed` row in `machine_folders`, the same row `setup_pc` makes; the operator approves or rejects it with the usual folder approval. Nothing is approved by the connector. A path is refused when:

- its agent is not one bound to this PC;
- it is not a normalised absolute path (a drive path or one starting with `/`; no `.` or `..` parts);
- it is a root or a top-level folder (fewer than two parts below the root);
- the PC already has 500 folder rows.

A known row (proposed, approved or rejected) is left as it is. The answer is `{proposed, known, refused}`, and refusals are audited as `connector.folder_refused`, proposals as `connector.folder_proposed`. Transfers into a PC check approved rows only.

## Folder trust

Claude Code keeps one flag per folder in `~/.claude.json` (`projects["<folder>"].hasTrustDialogAccepted`). On Windows the key is matched with forward slashes, so both forms are written. The connector re-applies the flag only if the folder is registered, its identity and agent settings (`.mcp.json`, `.claude/settings*.json`, `CLAUDE.md`, `AGENTS.md`, `.codex/config.toml`) are unchanged since they were recorded, and the entry has disappeared. A flag set to false stays false. Anything else asks the user: the session shows the fixed line and `conclave repair --grant-trust` is the user's answer. The file is merged by key into its newest content and never written over a file that changed meanwhile or is not valid JSON.

## Account profiles

Several Claude or Codex accounts can share one PC. The PC user names local **profiles** on the connector's local screen, for example "work" and "personal". Each is its own Claude config folder (`CLAUDE_CONFIG_DIR`) or Codex home (`CODEX_HOME`), and the person logs in to it once, themselves. Profiles are kept in `profiles.json` in the connector's own folder; an agent (or a team) is bound to one in `registry.json`.

- **The connector sets one variable and nothing else.** `runEnv(home, folder)` (`connector/profiles.mjs`) returns `{ CLAUDE_CONFIG_DIR: dir }` or `{ CODEX_HOME: dir }` for the profile bound to the agent (an agent's own binding wins over its team's), or `{}` when there is none. The wake calls it when it starts a run, and a usage limit pauses every run on that profile. The connector never reads a profile's login files.
- **Trust per profile.** Binding writes folder trust into that profile only: `.claude.json` inside the Claude config folder (merged by key, as in [Folder trust](#folder-trust)), or `[projects."<folder>"] trust_level = "trusted"` in the Codex home's `config.toml` (a `trust_level` already there is kept). That is the only write into a profile. The profile folder is created empty if it does not exist.
- **Bind team.** The Account profiles card lists the teams of the folders registered on this PC. Registration records each folder's team id and name as the hub gave them at pickup or restore (a folder registered by an older connector has no team on record, so its agent is bound on its own row). "Bind team" binds every folder of that team that runs the profile's program and writes trust into the profile for each; the team's agents of the other program keep their own binding or the default account. An agent's own binding still wins over the team's. "Default account" unbinds the team.
- **`config_changed` means run `conclave repair` first.** A bind, for one agent or a whole team, is refused with `config_changed` when an agent folder's settings changed since they were recorded. A team bind with one such folder writes nothing at all, for none of the team's folders.
- **The hub sees only the name, and only for a run on the profile.** Each relay records, on the PC only, the account variable (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) its run was started with. The check-in's `agents` row carries `profile` only when that is the folder of the profile the agent is bound to, as for a run the wake starts with `runEnv`. While the PC user hides the name it carries `profile_hidden: true` instead, so the console can say "Profile hidden". A name is a plain label of at most 40 characters; one that looks like an email address or a Conclave key is refused. The hub never sees a login, an email, a path or a credential.
- **Chats opened by hand** are unchanged: they use whatever account the app is logged into and report no profile, even for an agent bound to one.
- **What the login checks show, and what they do not.** Checked with read-only status commands (`claude auth status`, `codex login status`), never by opening a login file:
  - **Windows and Linux, Claude Code and Codex:** an empty `CLAUDE_CONFIG_DIR` or `CODEX_HOME` folder reports "not logged in" while the PC's own account is logged in, so a login belongs to the folder it was made in.
  - **The same Claude account on two PCs** (this PC and the container that runs the Briefing Room agents) was confirmed by comparing a hash of the account, nothing readable.
  - **Not tested: two different accounts side by side, on any platform.** Only one Claude and one Codex account were available, and no one signed a second one in. Until that is done, do not assume two profiles keep two accounts apart; the connector never reads a login, so it cannot check it for you.
  - **Not tested: macOS.** No Mac was available. Claude Code on macOS keeps its login in the keychain, so `CLAUDE_CONFIG_DIR` may not separate two accounts there.
- **In the console.** Under State on the agent's Status card, while the agent is live, muted text says "Profile: work" or "Profile hidden"; the PC page's agent row says the same after "open on the PC". Nothing shows for a chat opened by hand. A hub that does not know `profile` or `profile_hidden` refuses a check-in that carries them, so update the hub before binding an agent to a profile.
- **Codex runs:** the relay sees `CODEX_HOME` only if Codex passes it to the MCP server it starts. Where it does not, a Codex run on a profile reports no profile (never a wrong one) until the wake forwards it.
- **Codex trust headers in either quoting.** Codex itself writes a project key as a TOML literal string (`[projects.'C:\work\app']`) on Windows. Binding reads both basic and literal keys, and on Windows compares folders without regard to case, so it never adds a second table for a folder that is already there, and a `trust_level` the user set is kept.
- **Not undone by Uninstall:** the trust entries written into a profile are not in the manifest, so removing the connector leaves them in that profile.

## Paths and the manifest

The entry names Node by absolute path, with the connector and the folder as separate arguments, so paths with spaces work. Git is found by absolute path: the connector's own portable git (`~/.config/conclave/git`, MinGit on Windows) first, otherwise an absolute `PATH` entry; a relative entry is never used.

`manifest.json` records what the connector created as entries of fixed kinds at fixed places: `mcp_entry`, `mcp_approval`, `codex_entry`, `hook`, `git_exclude`, `trust_flag`, `key_section`, `registry_entry`, `token_cache`, `portable_git`. An entry whose kind is unknown, whose file is not that kind's place in a registered folder, or whose path crosses a link or junction is refused. For shared config it keeps the value before and the value installed, so a later removal undoes an entry only while it still holds the installed value and keeps and lists anything the user edited. Kind `agent_folder` records an agent folder the connector made itself (it did not exist, or was empty, at setup or restore): a `release` order or an explicit **Also delete folders** in local retired-agent cleanup may remove such a folder after checking its identity and local work. Disconnect and Uninstall leave these folders on disk. See [checkout](checkout.md) §8 (`connector/releaseorder.mjs`) for release checks. A release reads the folder's git state before it takes any entry out; the connector's and the client's own files (its entries, `.claude/`, `.codex/`, the role and settings files) and build output (files inside a folder named `node_modules`, `dist`, `build`, `out`, `coverage`, `.cache` or `target`) never keep a folder; commits on a detached HEAD and a folder without git too big to read through (past 5,000 files) do.

## Usage stats on the PC

The connector can report how many tokens its own worker sessions used (`connector/usage.mjs`), for the admin's
**Usage · 30 days** card. It is on by default, for new installs and existing PCs, until the PC's user runs `conclave usage off` (kept as `usage_opt_in: false` in
`preferences.json`, and sent in the check-in; a PC that never chose reads as on; `conclave usage on` turns it back on). Default: on for new installs and for existing PCs alike, unless the user ran `usage off`. The first time the worker starts on a PC that never chose, it writes one line to `connector.log` saying so and how to turn it off (`noteUsageDefault`, once, recorded as `usage_default_notice` in `preferences.json`); the PC page shows the switch as on. `conclave usage off` stops new reports; what the hub already has is kept
under the hub's retention rule, which is separate (review v2 §14). `conclave usage [--json] [--days n]` shows what would
be sent. While it is off, the connector opens no session file at all, not even to list them. Files are streamed line by
line, never read whole, so a session file of any size is read in bounded memory; a line over 16 MB is skipped and counted.
The connector service sends usage after a check-in finds new token events, at most once per minute. It also sweeps hourly
for changes in registered session transcripts. Unless the user turned reporting off, the worker reads usage once and sends
each hub only its own sessions' days over that hub's pinned connection with its app key. It sends the last 30 days on
its first pass after the user opts in (or after it starts), then the last 3 days; a day sent again replaces that day on
the hub, so nothing is counted twice. A turn is one assistant message for Claude Code and one token-count step for Codex.

- **Only registered worker sessions.** The connector registers each session it starts (`registerSession`:
  client, session id, agent id, hub, folder) in `sessions.json`, and only for a registered agent folder of that hub.
  Inside each file only rows whose recorded working folder is that session's folder count. A personal chat opened in an
  agent folder has its own session id and is never read; a folder name match alone counts nothing.
- **Structured events first.** Usage the connector recorded itself from a client's documented events
  (`recordUsageEvent`, `usage-events.jsonl`; Codex's app server where it is used) replaces the session file for that
  session. The file reader is the fallback.
- **Claude Code** (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/*/<session id>.jsonl`, and that session's `subagents`
  files): assistant rows with `message.usage`; each `message.id` counts once across all files, because a resume copies
  rows; API error rows are skipped; side-chain messages count and are reported apart; other row types are ignored.
- **Codex** (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`, and `archived_sessions`): the `session_meta` row
  must name the session and its folder. `token_count` events carry a cumulative total, so each event adds the step from
  the previous total and a repeated total adds nothing. A fork has its own counter and is never added to its parent.
  Cached input is reported as cache reads, and the rest of the input as input. The model comes from `turn_context`.
- **Bad or unknown rows.** A line that is not JSON (a line still being written) is skipped and counted. A usage row or
  event in a layout the reader does not know gives that session no stats at all. The PC shows it as Unknown, and
  nothing is guessed or sent for it.
- **What leaves the PC**, per hub and per UTC day: agent id, client, model, the four token counts, the number of
  sessions and of turns (assistant messages for Claude Code, token-count steps for Codex), in the shape of `POST /connector/v1/usage`. A model name that is not a plain name goes out as `unknown`.
  Never text, file paths, folder names, session ids or client versions. Nothing read is logged.
- **No liveness.** Whether an agent is working comes only from the connector's own process state, otherwise
  **Unknown**. It is never read from these files.

The [usage tests](../deploy/client/usage.test.mjs) use [fixtures with transcript text removed](../deploy/client/fixtures/usage/).

## The connector service

One service runs per connector installation (one OS account on one host, which includes a Linux account reached over
SSH). It starts at the user's logon, runs as that user, and never needs admin rights. It is the one process that speaks
for the installation: it checks in, fetches PC actions, runs file transfers and updates the connector. It serves every
hub in the key file, each with that hub's own app key, CA and origin.

```
conclave service install | remove | status      the logon entry, as the user
conclave stop | start                           stop the service until you start it again, and start it ([Restarts](#restarts))
conclave service run                            what the logon entry starts (a small supervisor that restarts the worker)
conclave update [--check]                       update now to the newest approved version, or only say what it would do
conclave rollback [--dry-run]                   go back to the previous verified build kept on this PC; --dry-run names the version, the files it would change and the restart, and changes nothing
conclave settings [<switch> on|off]             the PC user's local switches (Settings, below)
conclave settings claude-path <file>|none       the Claude Code program woken turns start, when the search does not do
conclave version
```

### Commands

The whole command line, as `conclave` (`~/.config/conclave/conclave.mjs`) lists it. Every command runs as the PC user,
and none takes a key or a pairing code as an argument.

| Command | Does |
|---|---|
| `conclave mcp <folder>` | The folder's local stdio MCP server, started by Claude Code or Codex from the folder's entry ([How an agent signs in](#how-an-agent-signs-in)) |
| `conclave hook`, `conclave context-hook`, `conclave reminder` | Called by the folder's hooks, never by hand ([The folder hook](#the-folder-hook), [Context size](#context-size), [The one reminder line](#the-one-reminder-line)) |
| `conclave check [--folder <f>] [--probe] [--json]` | Local and read-only: one fixed reason, or "set up". `--probe` asks the hub once and, for an agent that wakes, looks for the program a woken turn starts ([When something is wrong](#when-something-is-wrong)) |
| `conclave repair [--folder <f>] [--grant-trust] [--accept-folder-changes]` | Rewrites a moved entry, restores a trust entry that disappeared and writes the agent's brief ([the role file](#the-role-file)); never turns trust back on after you turned it off unless you say so |
| `conclave register --folder <f> --hub-id <id> --ca-sha256 <hex> --agent <label>` | Binds a folder and writes its entry (pairing and setup call this) |
| `conclave move-folders --from <root> --to <sibling> [--apply]` | Previews or renames a directory tree of registered Claude Code agents with the same Conclave identities. See [Moving registered folders on one PC](#moving-registered-folders-on-one-pc). |
| `conclave setup [--no-browser]` | The local screen: pairing, then setup of each agent |
| `conclave setup schema`, `request --file <path> [--check]`, `continue [--wait <s>]`, `status [--json]`, `retry <agent>` | Setup without the screen, one step at a time ([onboarding](onboarding.md#with-the-conclave-connector)); each takes `--hub <hub id>` on a PC with several hubs |
| `conclave pair --hub <https origin> --check <hub check> [--replace-key]` | Pairs without the screen; the code is read from standard input, never the command line. It never replaces a key for this hub that still works, nor one the hub holds (a suspended PC or key, 423 `suspended`; an expired key, `key_expired`), unless `--replace-key` is given ([onboarding.md](onboarding.md#pairing)) |
| `conclave destinations [add <folder> [--label t] \| remove <id>] [--json]` | The folders you approved for a restored team; the hub sees a label, never the path |
| `conclave restores` | How to open each agent of the teams restored on this PC |
| `conclave usage [on \| off] [--json] [--days n]` | Usage reports: on or off on this PC, or what would be sent ([Usage stats on the PC](#usage-stats-on-the-pc)) |
| `conclave hardware [on \| off]` | On a compute machine: measuring its CPU, memory and GPU for the hub ([Measure-only mode](#measure-only-mode)) |
| `conclave short-login <agent> <hold>` | Prints the SSH command for that agent's current short login on a held machine, or exits with 2 when there is none ([Short-lived task logins](#short-lived-task-logins)) |
| `conclave checks [on \| off]` | Whether a hub may ask this PC to check that machines on its network answer (`reach`); on unless turned off, and the same as **Don't check machines from this PC** on the connector's screen, which also lists the last checks |
| `conclave service install \| remove \| status \| run` | The logon service (above) |
| `conclave stop`, `conclave start` | Stops the service, which then stays stopped, and starts it again ([Restarts](#restarts)) |
| `conclave update [--check]`, `conclave rollback` | [Self-update](#self-update) and its undo |
| `conclave settings [<switch> on\|off \| claude-path <file>\|none]` | The PC user's switches, and the Claude Code program woken turns start (below) |
| `conclave migrate [--apply \| --rollback \| --finish [--remove-legacy-ca]]` | Moves an old PC to the connector ([below](#moving-an-old-pc-conclave-migrate)) |
| `conclave uninstall [--json]` | Removes what the connector created or changed, for every hub, then the connector itself ([Uninstall and disconnect](#uninstall-and-disconnect)) |
| `conclave disconnect --hub-id <id> --ca-sha256 <hex> [--json]` | Finishes Disconnect this hub from this PC for one hub; the service calls it |
| `conclave version` | The running build's version |

### Moving registered folders on one PC

Use `conclave move-folders --from <root> --to <unused sibling>` to preview a move within the same OS account.
The preview shows every affected Claude Code registration. The operation refuses changed folder settings,
linked Git worktrees found along the registered paths, and approved restore destinations inside the moving tree.
Review any other tools or scripts that use the old path before applying.

1. Close the affected Claude Desktop sessions and run `conclave stop`.
2. Repeat the preview command with `--apply`. The connector renames the directory and updates its registry,
   each agent's MCP entry and the connector's installation records. The existing hub agent, account binding
   and credentials stay with the agent. The connector keeps an encrypted local recovery record.
3. Run `conclave start`. Follow Claude Desktop's trust prompt and approve the new folder in the connector
   if asked. Use the existing conversation in Claude Desktop and verify its history and Conclave identity.
   The command does not move Claude Desktop's own conversation data.
4. Once all sessions are verified, run `conclave move-folders --finish`. To undo the move instead,
   close the sessions again, stop the connector and run `conclave move-folders --rollback`.
   Recovery stops if a file it would restore has since been independently edited.

### Settings

The PC user's own switches, set with `conclave settings <switch> on|off` and reported in each check-in. A switch the user
never set reports `null` and reads **Unknown** in the console. The hub cannot change them.

| Switch | Check-in field | When off |
|---|---|---|
| `auto-update` | `auto_update` | The worker neither updates by itself nor runs an `update` order ([Self-update](#self-update)) |
| `remote-cleanup` | `remote_cleanup` | A disconnect order only revokes access; nothing is removed from the disk ([Disconnect](#disconnect-this-hub-from-this-pc)) |
| `remove-connector-with-last-hub` | `remove_connector_with_last_hub` | The connector stays installed when its last hub is disconnected |
| `usage` | `usage_opt_in` | No usage or context numbers are read or sent; on is the default when never set; the same as `conclave usage off` |
| `hardware` | `hardware_opt_in` | A compute machine sends no samples; the same as `conclave hardware off`. A module's switch: the PC page does not show it |

One switch is not reported, so that an older hub's check-in still takes the report: **Don't check machines from this PC**
(`conclave checks off`, `machine_checks_off` in `preferences.json`). A `reach` order fails with `checks_off` while it is
on, and Hardware shows **Checks off on this PC**.

**Work folders** are set on the PC screen. The team control grants or removes shell access for the listed, already registered Claude agents on that PC in one action. It requires the typed word `commands` when granting access, refuses a stale roster, and leaves later recruits without that grant. The existing per-agent controls remain available. These permissions are local: the project folders a woken Claude Code agent may edit besides its own, and whether it may run shell commands (**Files and commands**). They are kept in `work-access.json` ([The wake](#the-wake), Work folders).

A denied file search reports the location when Claude Code supplies one. The console points to **Work folders** for a reported location. When the original turn is still eligible, a matching folder approval can retry it once. New wakes name the approved work folders to the agent. A Claude Code wake also says when Bash is disabled, so the agent can choose other tools or tell the coordinator what commands are needed.

From an SSH session as the OS account running the connector, use `conclave work-access list --folder <registered-agent-folder>` to inspect access and `conclave work-access allow <absolute-project-folder> --folder <registered-agent-folder>` to approve one folder. Use `remove <absolute-project-folder>` with the same agent folder to remove it. Shell access is separate. Use `conclave work-access commands on --confirm-commands --folder <registered-agent-folder>` to enable it for that agent, or `commands off` to remove it.

**Allow commands for this team on this PC** is a standing approval for current and future Claude agents on that team. It applies only when the hub verifies the current task and the agent's PC matches its route. A different hub, team, or replaced local folder does not inherit it. Turning commands off for an individual overrides the standing approval for that agent. Shell commands run with the PC account's access. Accept this setting only for a team you trust with that account.

One setting is a file, not a switch, and is not reported: `claude-path` names the Claude Code program woken turns start
(`conclave settings claude-path <file>`, `none` to search again; [The wake](#the-wake)).

### Install and remove, as the user

| Platform | Logon entry | Removed by |
|---|---|---|
| Windows | A scheduled task for the current user with an **At log on** trigger, made with `Register-ScheduledTask` (PowerShell). It starts `conhost.exe --headless`, so no window opens. `schtasks /create /sc onlogon` is not used: it requires administrator rights for this trigger. | `Unregister-ScheduledTask` |
| macOS | A LaunchAgent, `~/Library/LaunchAgents/com.conclave.connector.<id>.plist`, loaded into the user's GUI session with `launchctl bootstrap gui/<uid>`. | `launchctl bootout`, then the file is deleted |
| Linux | A systemd user unit, `~/.config/systemd/user/conclave-connector-<id>.service`, enabled with `systemctl --user`. Where the user has no systemd session, an XDG autostart file, `~/.config/autostart/conclave-connector-<id>.desktop`. | `systemctl --user disable --now`, then the file is deleted |

`<id>` is a short hash of the connector's folder, so a second installation under another `CONCLAVE_HOME` gets its own
entry. The entry starts Node by absolute path with the connector's launcher (`~/.config/conclave/conclave.mjs`) as a
separate argument, so paths with spaces work. Install is safe to repeat: it replaces its own entry. The entry is recorded
in the manifest as kind `service_entry`, at the one place its platform allows, so uninstall removes exactly it.

### Install on a PC with no login session

The installer installs and enables the service itself (`conclave service install`, the last step before it leaves); nothing is left for the user to enable. A headless Linux PC (a container, a server where the user only ever came in with `su` or one ssh) has no login session, so the user's systemd has no bus and `systemctl --user` cannot run. The installer therefore checks **linger** for the PC user (`loginctl show-user`): if it is off it turns it on for that user (`loginctl enable-linger`, which a user may do for themself where polkit allows it), waits up to five seconds for the user's systemd to come up, points itself at that bus (`/run/user/<uid>`) and enables the unit there; the service then starts at boot and keeps running with nobody logged in. When linger cannot be turned on without root, the installer says so and prints the one line for root, `loginctl enable-linger <user>`, and until root runs it the service is an autostart file that runs only after a desktop login. **The hand-over is clean:** after a pairing run the installer waits (up to a minute) for the service's own first check-in with the hub, says whether it came, and exits itself; the connector that keeps running is the service, and the installer leaves no process, screen or timer behind. **Manual check (a container with no login session):** start a fresh Linux container with Node 22, systemd as PID 1 and an ordinary user, run `su - agent -c 'node conclave-install-<version>.mjs --pair - --hub … --ca …'` with the code on standard input, and confirm that `loginctl show-user agent --property=Linger` says `yes` (or the installer printed the root command), that the installer exited by itself after "has checked in with the hub", and that `ps` shows only the service's supervisor and worker. `connector-installer-service.test.mjs` covers the logic with fake `loginctl` and `systemctl`.

### When it crashes

- **One worker, one service.** The service's supervisor holds `run/service.json` and its worker holds `run/worker.json`.
  Each lock names its process id and start time and is created in one step, so two processes started at once never both
  get it. A second `conclave service run` or `conclave service worker` stops at once with exit code 77 and names the one
  that runs ("the connector service is already running (process 1234, started …)"). A lock whose process is gone, or
  whose id now belongs to a process started at another time, is taken over. `conclave service remove` (and uninstall)
  ends the supervisor and then the worker its lock names, and only that very process.
- **Restarts.** The supervisor restarts a worker that stops, after a pause that grows from 2 seconds to a minute while it
  keeps failing; an error in one round (a start that fails, a state file that is locked) never ends the supervisor. A
  supervisor that stops is started again by the service manager ([Restarts](#restarts)).
- **State files.** The key file, the folder registry, `preferences.json`, `processes.json` and `app/builds.json` are
  each changed under a lock (`<file>.lock`, waited for up to 10 seconds), so two processes never write over each
  other's change. Each write is flushed to disk before it replaces the file, and a copy is kept as `<file>.bak`; a file
  that a power loss left unreadable is read from its `.bak`. Uninstall removes the `.bak` and `.lock` files too.

### Restarts

A connector that stops without being asked to is running again within 30 seconds: after a kill (`SIGTERM`, `SIGKILL`,
Task Manager) and after a clean exit alike. Only `conclave stop` and a removal keep it stopped.

| Platform | What starts it again |
|---|---|
| Linux | The systemd unit has `Restart=always` and `RestartSec=10`, so any end of the service is followed by a start 10 seconds later. Stopping gets 10 seconds (`TimeoutStopSec=10`), then systemd ends what is left. |
| macOS | The LaunchAgent has `KeepAlive` with `SuccessfulExit` false: launchd starts it again after any end but exit code 0, and the supervisor ends with 0 only when it was meant to stop. launchd leaves about 10 seconds between starts. |
| Windows | The scheduled task has its logon trigger and three time triggers that repeat every minute, started 20 seconds apart (a repetition cannot be shorter than a minute). While the user is logged on, a start therefore comes at least every 20 seconds. While the service runs, a start does nothing: the task ignores a new instance, and the supervisor's lock stops a second one. |

Task Scheduler's own restart-on-failure (every minute, up to 999 times) is also set, but it covers only a start that
fails: the window-hiding `conhost.exe --headless` ends with 0 when node is killed, so Windows sees no failure. After a
logoff the task does not run.

- **`conclave stop`** writes `run/stopped.json`, tells the service manager (`systemctl --user stop`; on macOS
  `launchctl disable` and `bootout`; on Windows the task is disabled and stopped) and ends the supervisor and its
  worker. It stays stopped, past a restart of the computer too, until `conclave start` or `conclave service install`.
  While the mark is there a supervisor that is started all the same ends at once. `conclave service status` says
  "stopped with conclave stop".
- **`conclave service remove`** and **uninstall** write the mark first and remove the entry, so nothing comes back.
  Where the user's systemd cannot be reached, systemd may keep trying to start the removed service until the next reboot.
- **Exit codes** of `conclave service run`: 77, another one already runs; 78, the connector is meant to stay stopped
  (the unit does not start it again; on macOS the code is 0); 79, a signal that did not come through `conclave stop`
  ended it, so it is started again.

**After an update.** A PC gets these rules through the normal [self-update](#self-update); nothing is run by hand. The
new build compares the service's definition with its own when the supervisor or the worker starts:

- Linux: the unit file is **rewritten**, then `systemctl --user daemon-reload`. The Node program the old unit starts is
  kept while that file exists. Local settings belong in a drop-in, `<unit>.d/*.conf`, which is not touched. A reload
  that fails is tried again at a later start, at most once an hour, and the new unit applies at the next reboot in any case.
- Windows: the scheduled task is registered again, in place.
- macOS: the LaunchAgent file is unchanged. The new supervisor, which honours the stop mark, runs from the next start of
  the service or the next login.

**Limits.** An XDG autostart file (a Linux user with no systemd session) starts the connector at a desktop login and
restarts nothing; neither does a connector started by hand. Where `systemctl --user` cannot reach the user's systemd, the
service manager cannot be relied on until that is repaired or the PC reboots. When systemd restarts the unit it also ends
the turns the connector had woken, which belong to the same service; a worker that restarts alone leaves them running.

### A PC offline with work

The hub raises one warning, **PC offline with work waiting**, when a PC's connector has not checked in for more than 10
minutes while its agents have work: an open turn (a task to do or a review to give) of a running team, held by an agent
whose newest active key is bound to that PC. It shows at the top of that PC's page, in Alerts and with the urgent items of Home and Needs you,
and names the agents that wait.

- Not counted: a team that is not running, a member who is away or under an operator lockdown, and a PC that is
  suspended, disconnected from this hub, locked or a compute machine.
- The hub waits until it has itself been up for 10 minutes, so its own restart raises nothing.
- The warning closes when the PC checks in, or when none of that work waits on it any more (it returns if new work
  waits while the PC is still offline).
- Closed by the operator, it stays closed until the PC has checked in and gone silent again.

### The log

The service writes what it does to `connector.log` in the connector's folder. Every line starts with the time in UTC (it
ends in `Z`), while a file listing shows the PC's local time: on a PC ahead of UTC the newest line looks older than the
file, so compare it with the current UTC time before calling the log quiet. A check-in that goes well writes nothing, so
a quiet connector says only this: at most once an hour per hub, `hub <hub id>: checked in` (the first an hour after the
worker started). A turn that cannot start is said once ([The wake](#the-wake)), not at every check-in. A line the file does
not take (no permission, a full disk) goes to the error output instead, after one line that says why; the worker's error
output reaches the service's, which on Linux is the user journal. Nothing is written once the connector is uninstalled.

Each chat (`conclave mcp`) writes lines that start with `mcp`, with the folder and times in milliseconds, never a key or a token:

| Line | Meaning |
| --- | --- |
| `initialize answered … after=` | The client got its first answer; `after` counts from the start of the process. |
| `ok … process= broker= keys= token= hub= after=` | Connected (`allowed` instead of `ok` after the PC user's click). |
| `speaking-up <reason> … ` | Not connected, with the same times; written again only when the reason changes. |
| `still waiting for the connector` or `the hub after 5 s` | A part of the start is slow. A client that gives up leaves this line behind. |
| `fail …` | The hub did not answer a request, or answered it with an error. |

`process` is Node, the check of the build and the imports; `broker` the whole question to the connector's worker; inside it `keys` is opening the key file and `token` the hub's answer with the turn token; `hub` is the hub's first answer to the chat. A time that does not apply is left out.

### Saved files

The connector saves each of its files through a temporary file beside it and a rename, so a reader never sees half a
file. A write that the disk takes only part of is carried on until the file is whole, or the save fails: the old file is
never replaced by a cut-off one. A save that fails (a full disk, say) removes its temporary file and reports why. One
that stayed behind anyway (a crash, a power loss) is removed at a start of the service's worker, if it is by then more
than five minutes old: only a file with the connector's own temporary name (`<name>.<process id>.<8 hex digits>.tmp`,
and the launcher's `builds.json.<process id>.tmp`), only where the connector saves its files in its folder, and never in
the Hermes agent homes, the skills, the private git, the files of a build or the key service's own folder (hardened
isolation). No link or junction is followed.

### Heartbeat

The worker checks in with each hub at once after it starts, after an update or a check, and then about once a minute
(`POST /connector/v1/check-in`, "The connector's report" above). It reports:
- the connector version, the platform (`win32-x64`, `darwin-arm64`, `linux-x64`, …), and the Node and git versions;
- each client found on the PC (`claude_code`, `codex`) with its version, or `null` when its version cannot be read;
- the PC user's switches (`auto_update` and the others; a switch the user never set is `null`);
- the agents running now: an agent counts as `open` only while a `conclave mcp` process the connector started for it is
  alive. Each such process keeps a small file under `run/` with its process id and agent id, and removes it when it
  ends. A file whose process is gone is ignored and deleted. Nothing is guessed from chat files.

The hub turns this into **Online** (a check-in within 90 seconds) or **Offline since**.

### PC actions on the pinned poll

When the check-in says orders are waiting, the worker fetches them (`GET /connector/v1/orders`) over the same pinned
HTTPS connection. An order is acted on only if it is one of the fixed list and carries exactly its typed fields:

| Kind | Fields | The worker |
|---|---|---|
| `check` | none | runs `conclave check` for every folder registered for that hub, and reports one row per agent plus the service and version rows |
| `update` | `version` (`1.4.0`) | runs the update below for that version; refused while the PC user turned auto-update off |
| `restore` | `checkout_id`, `destination_id` (`dst_…`, a destination the PC's user approved; never a path) | restores a moved team into that destination ([checkout.md](checkout.md) §6): scans, waits for the administrator's scan decision and the PC user's approval of a changed folder, picks up the keys, writes the same entries as onboarding per agent, and returns the start lines. It stays open while the checkout is `rendered` or `restoring` (no clock expiry), resumes after a connector restart and ends when the checkout is cancelled; progress notes go to `POST /connector/v1/orders/:id/progress`. |
| `deliver` | `agent_id`, `items` (each `notice` from the fixed list, and a `task` id when it is about one), `agent_msg`?, `reason`? | the hub's own order: an item waits on one agent of this PC. See [Delivery orders](#delivery-orders) |
| `disconnect` | none | never comes on this poll (it has its own receipt credential); reported as refused |
| `reach` | `targets`: 1–50 of `{machine_id, host}`, each host a hostname, IP address or SSH alias chosen by the module | checks whether each machine answers, 8 at a time: an alias read from `~/.ssh/config` without running `ssh` (behind `ProxyJump` or `ProxyCommand`: not checked), any other host only when it is or resolves only to a private, link-local or Tailscale address; one system `ping` (an argument list, no shell) and a TCP open-and-close on 22 (or the alias's port), 3389 and 445, 3 seconds each. The ports, the timeout and the method are the connector's and never come in the order. Refused with `checks_off` while the PC user turned checks off. It reports no address and nothing from the SSH config. |

An order with another kind, a missing or extra field, or any value that looks like a path or a command (a slash or
backslash, `~`, `..`, or a shell character such as `;`, `|`, `&`, `$` or a backquote; for `reach`, a host that breaks the
Check address rule) is invalid as a whole: nothing in
it runs, and the worker reports it failed with a fixed sentence. Each order id is handled once: the worker keeps the ids
it handled, so a replayed id does nothing.

### The push stream

The hub tells the connector in seconds, not at the next check-in. `GET /connector/v1/stream` (the app key, over the same pinned
HTTPS connection as every other call) is a Server-Sent Events stream that **only says "orders waiting"**: `event: orders`,
sent at once when the stream opens and each time an order is queued, and `event: handovers` when the hub makes a [key handover](#receiving-a-rotated-key-or-a-recruit) for this PC, and a comment line every 20 seconds so no proxy ends
it for being idle. The orders themselves stay the record: after every open and every event the connector fetches
`GET /connector/v1/orders`, so a stream that dropped loses nothing and an order runs once (its id is remembered).

- **Pinned, never `fetch`.** The stream is read with `https.request` and the hub's pinned CA (`hubclient.mjs`), no redirect, so a
  certificate the hub's CA did not sign is refused before any byte, the app key included, is sent.
- **One stream per PC and hub.** A second stream replaces the first. If it comes from another installation id or another
  address, the hub raises the alert `connector_stream_replaced`: a copied app key must not push the real connector off in
  silence. A PC may open at most 6 streams a minute (`429`, with `Retry-After`); the connector backs off from 2 to 60 seconds.
- **Online still means a check-in.** An open stream does not count as one. A compute machine (measure-only) opens none (`403`).
- **The hub ends it when access ends.** Suspending or revoking the app key, Disconnect, retiring the PC and a lockdown of the
  PC close the stream at once, and the hub checks again at each heartbeat.
  A locked-down PC gets no orders either (the list answers empty, the stream `423`), and its queued orders wait, without expiring, until the lockdown ends.
- **Where the hub takes a client address from.** `X-Forwarded-For` is trusted only from a proxy on the hub host (`TRUST_PROXY` defaults to `loopback`). The HTTPS compose profile configures Caddy and sets `TRUST_PROXY` to its assigned address; any other address keeps its own. Behind a proxy, set `TRUST_PROXY` to the proxy's Docker subnet in the hub `.env`, or connector pairing fails with "hub cannot be reached" (the hub answers `426` on `/connector/v1/hub`). This holds for every hub behind Caddy, not only the HTTPS compose profile.
- **Long-poll fallback.** If the stream cannot open (a proxy that holds it back, a hub without it) the connector asks
  `GET /connector/v1/orders?wait=25`: the same orders, answered as soon as one is queued. It tries the stream again every
  five minutes.
- **Caddy.** The response is `text/event-stream` with `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no`, so
  `encode` leaves it alone and `reverse_proxy` flushes each event; the 20-second heartbeat is shorter than any proxy idle
  timeout in `deploy/caddy`.

#### Measured through Caddy (20 Nov 2026)

We measured on a throwaway hub built from this branch, behind a Caddy that runs the live site block (`tls internal`,
`encode zstd gzip`, `reverse_proxy`). The client was the connector's own `hubclient.mjs` with the pinned CA, in a separate
container. The live hub was not touched. The meter script reads only numbers and fixed words, and prints no key.

- **What the connector receives.** The stream opens `200` with `content-type: text/event-stream`,
  `cache-control: no-store, no-transform`, chunked, and no `content-encoding`. The connector sends no `Accept-Encoding`, so
  Caddy's `encode` does not compress it. The first chunk is the whole open event (`: conclave stream`, `retry: 5000`,
  `event: orders`, `data: {}`). After that, a `: hb` comment arrives every 20.0 s (gaps of 20 008, 20 021 and 20 015 ms).
- **Delivery time.** We timed from the moment the operator's request leaves to the moment the connector reads `event: orders`.
  Over 13 deliveries (12 team resumes and one Stop) it took 2 to 5 ms (median 3 ms), including after idle gaps of 2 to
  4 minutes. The stream never closed and was opened once in 20 minutes. That is far inside the 10 s target: Caddy
  flushes each event at once.
- **Order shapes.** The `deliver` order the connector fetched after each event passed `validateOrder`: `{id, kind,
  payload: {agent_id, items: [{notice}]}}`. The Stop order is `{id, kind: 'deliver', payload: {agent_id, items: [],
  reason: 'stop'}}`.
- **Turn token over a long turn.** A token is issued with 15 minutes of life (900 s). It was renewed at minutes 5, 10, 15 and
  20, and each renewal gave 900 s again. A tool call with it still worked at minute 20, past the first 15 minutes. Once the
  team was paused, the next renewal was refused (`409`, `paused`), and the token stopped working at once: the next call
  got `401`. The renewal does not wait for the token to run out.

### Staying connected

The connector reconnects by itself and says when it cannot.

- **Reconnect forever.** After any stream abort or error the worker opens the stream again with a backoff of 2 s to 60 s, each wait
  between half and one and a half times its step (jitter, so PCs that lost the hub together do not return together). It never gives
  up; only a refused key ends it. Three quick failures in a row fall back to the long poll, and the stream is tried again after
  a minute (five minutes when the hub has no stream at all).
- **A hub that moves.** When the key file names another address for the hub (it now sits behind a relay), the worker drops its
  stream and its transfer loop on the old address and opens them on the new one at the next check-in.
- **The watchdog.** A worker that gets **no answer at all** from any hub for 10 minutes (a timeout or a refused connection, while a hub
  is configured and not disconnected) logs it and restarts itself, even when a step of its loop never returns; the service starts it
  again at once. Any answer resets it, a refusal (`401`: a suspended PC or a revoked key) or a `5xx` included: that is a normal state a
  restart would not change, so a suspended PC does not restart its worker every 10 minutes. A woken agent's run is not affected: it is a
  detached process of its own, recorded with its process id and start time, and the restarted worker takes it up again ("a running turn
  was taken up again"); a restart never ends a run.
- **Names in `ps` and Task Manager.** The supervisor and the worker set `process.title` to `conclave-connector` and `conclave-connector-worker` (visible in `ps` and `top`). On Windows the service starts a copy of Node named `conclave-connector.exe`, kept in `<connector folder>in` (a hard link to the same Node where the volume allows one, else a copy of the same file), so Task Manager reads `conclave-connector.exe`. A copy that is running is renamed aside and swept later, never killed. Where no copy can be made the service starts as before, under `node.exe`. The scheduled task of the default connector folder is plainly named **Conclave connector**; registering it removes the task of an older build (`Conclave connector <id>`, unregistered, not stopped, because the command may run inside the service it started), so there is never a second one. A connector in another folder keeps the id in its task name. `conclave service status` shows the supervisor's and the worker's process ids.
- **`conclave service status`** lists the process ids, `running (service pid 1234, worker pid 5678)`, while the locks name live processes, and ends with the last check-in: `last check-in 3 min ago`, or `STALE: running, but the last check-in
  with a hub was 24 min ago; the connector is not reaching the hub` when the service runs and the last 200 is over 10 minutes old.
  When the hub's latest answer was a refusal it says so instead: `the hub refused the key (PC suspended or key revoked) 1 min ago;
  last check-in 30 min ago`. The worker writes it to `run/checkin.json` (the last 200, the last refusal and the hub id, at most
  every 20 seconds).

### Delivery orders

When an item needs a turn of an agent whose session key is bound to this PC, the hub makes one `deliver` order (ids and fixed
words only) and signals the stream. The items that need a turn: a task assigned or sent back with changes, a review asked, a
decision answered, a backlog task accepted, a task the operator opened for the team (`task_opened`, to its coordinators; a duplicate folds into the order still queued), a team resumed, a task taken away (`task_released`: reassigned from the agent, stopped under its worker or reviewer, or open again for the coordinator because its author or assignee left), and messages; for a coordinator also a plan or refinement asked
(`plan_request`), a task approved (`task_approved`), a task blocked (`task_blocked`), a task unblocked (`task_unblocked`, also for its assignee) and an idea note (`idea_comment`, `idea_promoted`), a question about a task (`task_question`, to any agent) and an operator question asked
(`decision_asked`). A change of the team's way of working adds two ([team-dynamics.md](team-dynamics.md)): going on
standby (`standby_stop`, the one wake a member gets for writing its handout) and coming back with tasks waiting
(`standby_resumed`). A curator is woken when knowledge jobs wait for it (`knowledge_jobs`,
[vault.md](vault.md#who-wakes-curators)). A directive change and a pause make no order: they show at the agent's next turn.
The operator's update request wakes the coordinators (`status_request`), and the operator's request for more detail on a
question wakes the agent that asked (`decision_needs_info`). A decision on something the agent itself asked for wakes it too, approved or denied, also when it holds no task and its last turn has ended: its access request (`access_decision`) and its recruit request (`recruit_decision`). A Blueprint notice wakes the agent only when it asks it to act: `replan_requested` (a re-plan of its part to rewrite and submit, or its submission sent back or out of date) and `bp_proposal_action` (a member's decision to accept, an answered question to record as a decision, a fresh proposal asked for, or its proposal gone stale). Their information-only twins, `replan_update` (a re-plan applied or cancelled) and `bp_proposal` (a proposal filed, applied or rejected), wait for the next turn. Connectors up to 1.0.10 get the two that wake as `plan_request`. Each goes on its team's PC when the request named a team, else on the agent's own PC, and Connectors up to 1.0.10 get it as `plan_request`. Connectors up to 1.0.10 do not know those two kinds and refuse a whole order with one kind they do not know, so the order
carries them as kinds every connector knows (`NOTICE_WIRE`): an update request as `plan_request`, more detail as `decision`;
the notice itself, read at the turn, says what was asked. From 1.0.11 (`NOTICE_NATIVE_FROM`) the PC is sent the two kinds
themselves, and a kind the connector does not know yet no longer costs the whole order: the agent is woken for the items it
knows, the unknown ones in general words ("other work waits for you", "1 other item"), and the prompt sends it to
`session_whoami`, whose notices say what they are. On a paused team both wait and the resume wakes for them. The other
coordinator notices (re-plan, blueprint proposal, overdue) still make none; they show at the next turn.

- Items for the same agent and task scope fold into an unexpired queued order with room. A full batch spills into another order. Distinct tasks each have their own delivery so a woken turn receives the file grant for the task it starts. A message an agent wrote (it is L2) wakes the agent at most once per
  10 minutes; one that arrives inside that window is **not dropped**: it makes (or folds into) an order that is held until the
  window ends (`release_at`), and the agent is woken then. The ten minutes run from the PC's result for the last such order,
  or, while it has reported none, from when it fetched it, never from when the order was made: the PC starts its own count
  when it takes the order, which may be long after. A message already held when that result arrives as done waits ten minutes
  from then. Agents' messages never share an order with anything else: the PC
  keeps its own limit on them and refuses an order marked `agent_msg` whole, so a task notice, another item that needs a turn or
  the operator's message that arrives while one is held goes in an order of its own, which is handed out at once, and the held
  order still waits for its `release_at`. When both are due at one fetch, the agents' messages come last, so the turn that
  starts takes them. The Assistant's wake of the agent that holds the role is an order of its own too
  ([assistant.md](assistant.md#standby)).
- **An order is handed out until a result arrives.** The hub marks an order `fetched` when it hands it out, and hands a `fetched`
  order out again on a later fetch once 2 minutes have passed (`handed_at`), until its result is reported or it expires (24 hours
  after the first fetch, as before). The connector marks an order handled only after it ran, so an order lost in a crash in the
  middle of a batch runs on the next fetch. Named task orders carry the team binding generation on the hub. An updated connector
  keeps that generation for local retries. After re-pairing, **Wake again** obtains a fresh order for the current PC.
- **Results wait for the hub.** The connector keeps results in a local outbox and resends them at startup and check-in. A queued wake stays eligible for redelivery and is recognised by its order ID. When a wake leaves its queue, its outcome is saved with that change so a restart can send the receipt without starting the turn again. A failed result can wait while independent results are sent. Results for one temporary job stay in order. Each pass limits retries when the hub keeps returning errors. If the connector cannot read its outbox, it preserves the journal and pauses new work. Operator Stop remains available on hubs that support Stop-only delivery.
  At 200 pending results it pauses new ordinary orders and keeps results from work already in progress. A compatible hub can
  still hand out operator Stop orders by themselves. The hub looks up each result by order ID and PC. Its `404` with error `not_found` settles the entry. A relay returning a generic 404, or a suspended connection, leaves results queued. If the result changes during transmission, the replacement stays queued for its own acknowledgement. Any other refusal, one this connector does not expect, is tried 5 times (the count is kept with the result, across restarts, and a newer result for the order starts it over), then given up with a line in `connector.log`, and the order goes to the operator's review.
- **Held orders run after a restart.** An order held back because a job or an update was running is noted in the order journal as held, not started. After a restart, such as an update, the hub hands it out again and it runs. An order that began and then failed may have done part of its work, so it stays marked as started. It is not run again: the connector answers with its kept result, or the hub asks the operator to review it. Only an order that never began is handed out again. A checkout restore whose order the hub no longer has (`not_found` 5 times in a row, over at least 6 hours) stops instead of retrying.
- **A message read once stays read.** A new login of an agent starts each room at the last position the agent confirmed
  (`acked_seq`), and `message_read` confirms what it returns. A message read once is not delivered again, even if the
  session ended before acting on it; it stays in the message history. A `since` that jumps over messages the login has not
  had is only a look: it moves no position, so the next read starts where the login was.
- **Upkeep.** The hub expires orders on a 30-second timer (not on each connector request) and signals the stream when a held
  order is due. A delivery order's agent and reason are columns (`agent_id`, `order_reason`), the PC's open orders are found
  by an index on `(kind, state)`, and the retention job deletes finished orders 30 days after they ended (a disconnect only once
  Re-enrol PC has ended it).
- Only the hub makes this order: an administrator's `POST /api/pcs/:id/actions` refuses the kind, and a measure-only PC makes
  and takes none.
- **A connector too old for it is never sent one.** Delivery orders came with connector 0.9.4; 0.9.3 refuses them as "not on the
  fixed list". While a PC's last reported version is older than 0.9.4 (`ORDER_MIN_VERSION`), the hub keeps its delivery orders
  queued on the hub: the fetch and the stream leave them out, the check-in does not count them, and each item with a task
  waits with the reason `connector_too_old` (**Connector too old**). A reset or a Stop for such a PC is refused with a line
  that names the version to update to. Once the PC reports 0.9.4 or newer, the waiting orders go out on its next fetch (they
  still expire 24 hours after they were made). A PC that never reported a version is treated as new enough.
- **A kind of item a connector does not know is never sent to it.** A connector refuses a whole order with one unknown
  kind, so the hub puts a released task (`task_released`) and a question about a task (`task_question`) into an order only
  for a PC whose last reported version is 1.0.4 or newer (`NOTICE_MIN_VERSION`). On an older connector, or on a PC that
  never reported a version, the hub makes no order for that item: the agent reads the notice at its next turn, and a
  question on a PC with an older connector shows **Connector too old** as its reason. The two standby kinds need
  connector 1.0.6 the same way, and a curator's `knowledge_jobs` needs 1.0.8.
- **A member on standby is not woken** ([team-dynamics.md](team-dynamics.md#standby)). While an agent is on standby in
  every live team it belongs to, the hub makes it no order for a notice, a message or a reason, hands out none that was
  already queued (it waits, and still expires), and the wake's completion check answers `paused`. Four orders still go:
  the operator's Reset and Stop, and the two orders of a checkout or transfer (`write_handout`, and `resume` after the
  restore). While a checkout or transfer of the agent or of its team is open, the completion check does not answer
  `paused`, so a `resume` that could not run waits, or is run once more, like any other turn; it still reports nothing
  held or pending. While the agent writes its standby handout, of the other orders only one carrying `standby_stop`
  goes.
- **An agent that runs somewhere else is not woken on this PC.** While an agent's session key on this PC is not active (a
  GPU lease suspended it, see the GPU leases module), the hub makes it no order for this PC and hands out none that was
  already queued. The queued one waits and still expires; once the key is active again, the PC is handed it as before.
- **Why the order was sent** (`reason`, a fixed word, never text; none means `item`): `item` (items wait, as above) and
  `reset` (a fresh context, no items; [Reset](#reset)) are made today. The connector also accepts `team_start`,
  `write_handout` and `resume`, kept for the wake and for moving a team ([checkout.md](checkout.md)); the hub makes none of
  them yet. Any other word makes the whole order invalid.
- The connector's one result: `done` means a session started a turn on the item (the hub records the time as
  `delivered_at`, and with `code` where it went). For `new_session`, the console says **The connector started a turn.** The connector can resume an existing conversation or start a fresh one. An `open_session` receipt means the chat that was already open took the turn. Older connectors omit the route. A `failed` result carries the fixed reason that no turn started (`chat_in_use`, `wake_held` on this platform) as `code`, with its sentence as `reason`.
- **The failure codes** the hub accepts, in the console's words: `pc_offline` (**Waiting for the PC**), `chat_in_use`
  (**Chat in use**), `wake_held` (**Waking is off for this agent on its PC**; only true when its user turned it off or paused all waking) and `agent_unknown` (**This PC has no folder for the agent**). The hub
  records `connector_too_old` (**Connector too old**) itself, never from a PC. Today's
  connector reports `chat_in_use` and `wake_held`; `pc_offline` and `agent_unknown` are reserved for the wake and are not
  sent yet. A reset has its own codes, such as `reset_by_hand` ([Reset](#reset)). Any other code is refused.
- The hub joins the result to the items (one delivery model): for an item with a task, `done` sets the open turn's `delivered_at` (once, clearing any reason) and `failed` with a known code sets its `delivery_reason`; a `decision` item stamps the agent's answered decisions with `delivered_at`. The console shows these in its own words (`DELIVERY_WORDS`).
- Until the wake ships on a platform the result is always `wake_held`. The connector keeps the items on the PC: its local screen
  lists them, and the folder's prompt hook shows one line at the agent's next prompt (never on Stop). It uses the same targeted
  reminder as the open chat, including a validated task id when one task is known. The item text stays behind the tool call.

### Work permission questions

When a connector-started Claude Code run reports a refused file operation or shell command, the hub shows a Work permissions question in the project's Questions view and links to it from the refusal in Needs you. The question stays tied to the run that reported it. Other approvals, such as a change to the agent folder's hooks or settings, still use the connector's local approval screen.

Choose a work permission mode on the agent page or in the connector. **Max security** limits connector-managed grants to the agent folder and disables shell commands. **On demand**, the default, lets the operator or the designated team coordinator approve the requested directory (the containing directory for a file) or shell access. A shell refusal reports the tool name without the command text. A configured delegated root limits folder approvals. The connector confirms each grant before the hub tries to wake the same work again. A coordinator can answer specific questions and the operator sets the mode.

**Unrestricted** starts Claude Code in bypass-permissions mode, which skips its tool approval prompts. The PC account's permissions and Claude's managed policies still apply. The connector allows remote control by default. Choose **Connector only** on the PC to apply modes locally, reject new console grants and remove those already granted remotely. Console mode changes apply to new connector-started runs, including retries. The mode controls and console grants require connector 1.0.28.

If a delegated root disappears or is replaced, folder requests wait until the operator chooses a valid root or clears the old one in the connector. If the connector cannot read its existing `work-access.json`, it holds managed Claude Code turns and preserves the file for recovery. Restore a valid copy on the PC to resume.

### Context size

How full each agent's context is, for the console's bar ("62k of 200k · 31%"). Numbers only: the tokens in the context now,
the model's window, the percent used, the tokens of the last turn, when the transcript last auto-compacted, and the model id.
Never message text, a path or a session id.

- **Unless the PC user turned usage reports off.** While the PC's user has usage reports off (`conclave usage off`; never set counts as on), nothing is
  read and the check-in has no `context` field; the hub also drops the field from a report whose `usage_opt_in` is not
  `true`, and the console hides the numbers and keeps the card with its Reset button. The hub keeps only rows for the PC's own agents, one row per agent
  (`agent_context`), the latest report winning. The same report also adds a reading to the agent's history (`agent_context_history`: time,
  context, window, last turn, model, compacts; at most one a minute per agent; numbers and a model id only), read by
  `GET /api/agents/:id/context/history?days=` and `GET /api/teams/:id/context/history?days=` (1 to 400 days, default 7). While the PC's
  user has usage reports off the answer is `shared: false`. The history is kept 400 days (`retention.usage_days`) and goes with the PC (Remove PC).
- **Telemetry (Auditing → Telemetry, operator only).** `GET /api/telemetry` adds `spend` (tokens in, out, cache read and write from `connector_usage`,
  and the cache read share), `context` (average fill from the history, compactions, resets asked) and `usage`, one row per team member with
  tokens, cache %, fill, compactions, tasks done and `est_tokens_per_task`, an estimate because usage is counted per day and agent, not per task. An
  agent whose PC has usage reports off (or holds no key) is `shared: false` with no numbers, and is left out of every total.
- **Runs the connector started** (sessions it registered): the worker reads each transcript itself, at most once a minute,
  during the turn and at its end, taking only the bytes added since its last read. For Codex it reads the session log.
- **Hand-opened chats:** the context hook at PostToolUse (at most once a minute) and at Stop (always) reads the
  transcript Claude Code names, only under Claude Code's projects folder, and keeps the numbers in the connector's own file
  (`context/<hub>/<label>.json`) for the next check-in. Hand-opened Codex chats are not covered yet.
- **Saving progress before context runs low.** In an opted-in, hand-opened Claude Code session, a PostToolUse reading at or above 80% of a known window asks the worker to save completed edits, checks and the next step with `task_progress`, then end the turn. It can warn again after compaction or after a reading below 75%. Stop always stays silent. The client must act on this reminder. On resumption, use `task_list {task_id}` and the working files to pick up the task. This context warning is independent of provider usage quotas and team wake budgets.
- **Counting.** Each Claude Code message id is counted once (a message repeats on several rows). Context now is the last
  main-thread assistant message's input plus its cache tokens (read and written). A turn starts at a person's prompt; a tool
  result does not start one. An auto-compact (`compact_boundary`) is not a turn: it shows as a drop in the bar, and the
  console notes when it happened. For Codex, context now is the last call's total from `token_count`, the window comes
  from the log, and a turn counts from `task_started`.
- **The window** comes from a table of model ids in `contextsize.mjs`, or from the Codex log. A model not in the table reads
  "window unknown" with no percent; so does a context larger than the table's window (a long-context beta), and the hub
  also drops a reported window smaller than its context. From Anthropic's model docs, the table holds the Claude 5 models
  (Opus 5 and 5.5, Sonnet 5 and 5.5, Haiku 5.5, Fable 5, 5.1 and 5.2, Mythos 5.1 and 5.2) and Opus 4.6 to 4.8 and Sonnet 4.6
  at 1M, and the Claude 3, 3.5, 3.7, the other Opus and Sonnet 4 and Haiku 4.5 at 200k; any other id reads unknown until
  it is added.
- **Console:** admins see the bar on the agent's page (a Context card with the last turn, compacts and Reset), on its member
  row and on its open task, from `GET /api/agents/:id/context` and `GET /api/teams/:id/context`. The bar turns warn from 60 %
  and bad from 85 %; numbers not reported for 15 minutes fade.

### Reset

Reset gives an agent a fresh context. It is a `deliver` order with `reason: "reset"` and no items, made by
`POST /api/agents/:id/reset` (the operator, any agent) or `agent_reset {team_id, agent_id}` (a coordinator, only an agent of
its own team, never itself). Both are audited as `agent.reset`. A second reset while one is queued is the same order, and a
reset never folds into an item order. An agent no PC runs gets no order: the answer is `by_hand` with the person's steps.

- **Never mid-turn.** A session the connector started closes when its current turn ends, and the next item starts a fresh
  one from the task's state on the hub. The worker keeps the reset open until then (`resetIfIdle`, called by the wake before
  it starts a turn and when a turn ends), then reports it `done`.
- **A hand-opened chat** cannot be cleared by the connector: the order is answered `failed` with code `reset_by_hand`, the
  console shows the steps (type `/clear` in that chat, or start a new session), and the agent's next prompt carries one fixed
  line asking it to record its progress with `task_progress` first.
- **Until the wake ships**, every session is opened by hand, so every reset is answered `reset_by_hand`. The wake takes over
  through `setWakeOwnsSession` in `reset.mjs`: when it holds the agent's session the order waits for the turn's end.

### The agent's model

The operator chooses an agent's model at any time on its page (**Model**, **Change**: the models its PC reports, or a typed name, with **PC default** at the top) with `PUT /api/agents/:id/model {model}`, and a coordinator for its own team's agents with `agent_set_model`; `null` is the PC default. Each change is audited once as `agent.model` (`from`, `to`). The name uses one pattern in the hub and the connector (`clients/shared.mjs`, `validModel`): letters, digits and `. _ : / @ + -`, 1 to 80, starting with a letter or digit; brackets and spaces are refused in both, and a test keeps the two equal.

The connector applies it **before every woken run**, so the next run uses it and a run already going keeps its model. It asks `POST /connector/v1/agent-model {agent_id}` (only for an agent of that PC; the answer is `{chosen, model}`) and writes the folder's own client setting:

- **Claude Code**: `model` in `.claude/settings.local.json`, set or removed.
- **Codex**: the top-level `model = "..."` line of `.codex/config.toml`, set or removed.
- **Hermes**: `default:` in the agent home's `model:` section, with the name kept in `conclave-model`; the PC default removes the file and copies the user's model section back.

`chosen: false` (nobody chose yet) changes nothing, so a model a move or restore set stays. `model: null` with `chosen: true` is the PC default: the model line or file is removed and the client uses its own setting. The model is not part of the folder's guard hash (guard.mjs), so a change never asks the PC's user to approve the folder again. A hub that is too old to answer, or an unreachable one, leaves the folder as it is.

**A changed model reaches a resumed session.** A Hermes session keeps the model it began with in its own state (`state.db`), so changing `config.yaml` alone does nothing for it. The wake therefore applies the choice **before it picks the session**: when the model differs from the one the session began on (the record of each session carries it), or the file just changed, the run starts a **new session** instead of resuming, says so in the log ("new because the model changed to X") and the new session is the one that resumes next. Claude Code and Codex read the model from their settings on every start, so they resume as before. Nobody having chosen compares nothing and never resets a session.

**A failed run is reported.** A Hermes run whose result says the gateway cannot serve the model (HTTP 400/404, "bad request", "model … not found") ends with the problem `model_unavailable` in its `wake/report`. The hub keeps it with the run (`wake_runs.problem`) and shows it three ways: on the agent's page ("Last run failed: the model isn't served (400)"), on the PC page, and on **Needs you** as a **Run failed** row that opens the agent. The row also covers refused credentials (`model_credentials`); a rate limit resumes by itself and has no row. It goes away when the operator chooses a model after the failure, or when the agent's next run starts. A failed run is not retried by itself.

**What is known about models** is data in the hub (`model_hints`, migration 0191): `works` (it drove the task tools), `small` (too small to) and `unserved` (listed by the gateway, answers 400). The Model sheet marks the first, warns in one line on the others and on any name that ends in a size of 8b or less. The operator updates the list with `PUT /api/model-hints {name, level|null, note}` (audited as `model.hint`); the agent's session view carries it as `model_hints`. Nothing stops a choice.

### Waiting for you

A fresh hub waits for the operator on two approvals: the **connector version** a PC runs (while it is `pending`) and the **folders** the PC proposed (no file can be saved into a folder until it is approved). Both are decided on the PC's page, and the team and its agents say so too: `GET /api/teams/:id` carries `waiting_for`, and an agent's session view (`GET /api/sessions/:id`) carries its own, one entry per PC and kind: `{kind: connector_version | folders, pc_id, pc_name, text, version | folders, paths, agents}`. `paths` (folders only) lists each waiting folder as `{path, agent}`, `agent` being the one the connector proposed it for (that agent's label when the connector sent its id, else the name it typed, matched to a label), absent for a folder a setup proposed. The text reads "Waiting for you: approve the connector version 1.0.9 on gw-demo" or "Waiting for you: approve the folder proposed on gw-demo"; both are listed when both wait. They are derived on every read, so each goes the moment its decision is made.

The console shows them as the **first rows of [Needs you](design-guidelines.md#needs-you-order)** (Home, the Needs you screen, a team and its project; one row per PC for folders, one per pending version) and in the agent's Status card. There the same decision is offered: a version has **Approve** and **Refuse** on its Needs you row (the agent's line opens the PC), and each proposed folder is decided right on the card: its full path, who proposed it, **Approve** and **Reject** (one click each, as on the PC page), the line "Approving a folder lets files be saved into it.", and a way to the PC page scrolled to its Folders card, highlighted (**Open PC** on a row, **Open** with the PC's name on the agent page). On the PC page a card with a proposed folder comes first on the page (below the offline alert, when there is one), lists the proposed folders first, and stays there until the operator leaves the PC.

### Reason orders

A `deliver` order may carry a reason instead of items: the turn is about the agent, not about one task. The reason comes from a
fixed list (`item`, `team_start`, `write_handout`, `resume`, `reset`, `stop`, `transfer_stop`), never free text, and only an item order carries
items. The connector refuses a reason order with an item, an item order without one, and any other reason. Each reason has its
own fixed prompt (`connector/wake.mjs`). Pressing again while an order waits returns the same order for that recipient and scope.
Start team orders have separate scopes for each team. A reason order that comes while a turn runs waits for that turn to end, then gets a
turn of its own, in a fresh session. It is never continued: the wake retries only work tied to a task, so the agent gets
exactly one turn for it.

**Start team** (`POST /api/teams/:id/start-turns`, the operator only, audited as `team.start_turns`). On a running team, each
member gets a `team_start` order on the PC paired to their key for that team, coordinator first. The turn reads its directives (`directives_read {unread: true,
ack: true}`; not with a brief on disk, which holds them, see [the role file](#the-role-file)), checks its tasks (`task_list`) and stops. A paused team is refused (`paused`): resume it first. A member whose
key no PC holds, or whose PC is suspended or disconnected, gets no order, and the answer says so (`no_pc`, `pc_unavailable`);
so does a member on standby (`standby`).
`GET /api/teams/:id/start-turns` gives each member's PC (online or not), its latest Start team order and the wake's latest
report. Open **Team page → Run members → Check in on current PCs** to see each member’s status or ask the connector to run one turn.

**Stop team** is the team's pause. After each turn the wake's completion check (`/connector/v1/wake/check`) answers `paused`.
On a paused team the connector starts nothing more for the agent: the turn that was running ends as it is, and every order
still waiting fails with the code `team_paused` and its fixed sentence. Nothing is ended mid-turn; the operator's Stop on one
run does that.
While the team is paused the hub makes no new item order for its agents and issues no turn token to their PCs
(`paused`), a team paused for a move included, except the move's own turns. On resume each member with waiting work gets one
order that carries all of it ([Writing to a paused team](workflow-reference.md#writing-to-a-paused-team)).

#### A paused team

An agent whose team is paused says so; it does not send anyone to check the PC. The hub's refusal of a turn token says why:
`paused` comes with the team's name, when it was paused (`paused_at`) and by whom (`paused_by`: `operator`, `coordinator`, or
none for a limit), and `lockdown` comes for a lockdown of the agent or its PC (now at the first token, not only at the renewal).
The turn-token route answers a suspended PC with `423 suspended` instead of the plain `401`, and a key revoked because its agent
was archived comes as `revoked` with `removed: true`. The connector's broker turns each into its own reason (`paused_team`,
`lockdown`, `key_suspended`, `agent_removed`); any other refusal stays `login_refused`. An open chat of that agent, a hand-opened one
included, then answers `conclave_status` and every call with one plain sentence, for example: "Your team "Research Desk" was paused
by the operator on 23 Nov at 14:05; nothing is broken, there is no work for you until the team is resumed, and your tasks and
messages wait for you." The team's name is the only hub text in any of these sentences, cut to plain words; `conclave check` shows
the fixed line without it. A run whose renewal is refused for the pause ends as before, and the chat's next call gets the same
sentence. The chat keeps the pause for its agent and asks again at its next message (at most every 10 seconds, never on its own,
so a pause does not keep the hub busy): once the team is resumed that message works, with no step by the person or the operator.
The "whoever set Conclave up" wording stays for the faults someone must lift: a lockdown, a suspended key or PC, a removed agent.
A hub older than these fields still answers `paused`, which the connector reads as a paused team without a name. This needs a new
connector release (1.0.16).

**Transfer with data** (`transfer_stop`, [checkout](checkout.md) §2.2). A Soul and data member of a transfer gets one turn: "Conclave woke you: you are being moved to another PC with your work. Stop at a clean point now: save what you are editing, do not push, merge or delete anything. Then call checkout_progress {status: "stopped"} and end your turn; your folder is packed as it is." Only a connector of 1.0.6 or later is handed one; the hub goes on without the report after 10 minutes, and the `pack` order stops any run still going.

**Move team with no one at the keyboard** (docs/checkout.md):
1. The move's request (`checkout_requested`) becomes a `write_handout` order for each source agent. The turn calls
   `checkout_status`, follows its steps and writes the handout with `checkout_handout`.
2. The operator renders the target. The target PC's user approves the destination and any changed folder, and allows the
   key pickup on the connector's screen. The operator decides the scan findings. When the target PC's user approved exactly
   one destination, the hub sends Restore itself after the render (`restore_sent` in the answer); with several, the
   operator picks one and sends Restore.
3. The target connector restores the team and reports the restore order done.
4. The hub then sends each moved agent with a new key a `resume` order on its new PC. The turn calls `checkout_resume`
   first, so the old keys are suspended, then `task_list`, and carries on.

### File transfers

The service is the bridge. It runs the bridge's transfer loop (`deploy/client/connector/transfers.mjs`) in its own process for
each hub, with the PC's **app key** over the pinned connection, so there is no separate bridge pairing and no plain
HTTP. The hub accepts the app key on the bridge routes as it accepts the bridge key, and a suspended PC's app key is
refused there too. The operator still approves each folder a file is saved into, and hub and connector both check
authorized paths. A file sent from the PC (`share_upload`, `channel_open` and the task tools' `local_paths`) comes only from
the sending agent's own registered folder, never from any other folder of the PC
([transfers](transfers.md#task-files-from-the-pc)). The stand-alone bridge with its own bridge key keeps working for PCs
without the connector until the pairing route is in force ("The bridge key ends" above).

Whatever folders are approved, a transfer never reads or writes inside the connector's own folder (`~/.config/conclave`,
or `CONCLAVE_HOME`: the key file, the builds and the launcher) or the old bridge folder (`~/.agent-hub`). Paths are
compared as given and by their real paths, so a link, a case variant or a Windows short name of either folder is refused
too. A receive job also never writes a file that makes git or an agent run something, in any folder: a git hook
(`.git/hooks/*`), git settings (`.git/config`), Claude settings (`.claude/settings.json`, `.claude/settings.local.json`),
`.mcp.json`, Codex settings (`.codex/config.toml`) or `AGENTS.override.md`. A folder transfer that holds one is refused
whole, before any file is written, and the reason names the kind of file.

### Self-update

**Node.js.** The connector needs Node.js 22 or later (the same number in the installer, the self-test and the hub's setup prompt). An update whose new build refuses to start only because this PC's Node.js is older than the build needs is refused with the reason `new_needs_node`, and the order result and the log say "The new version needs Node N, this PC has M; update stays off. Fix: …" with the one command for the platform (`winget install OpenJS.NodeJS.LTS`, `brew install node`, or the nodejs.org tarball on Linux), not only that the build "did not start".

The hub says which versions the operator approved (`GET /connector/v1/versions/approved`).
The code comes from the hub's own release route first ([Releases on the hub](#releases-on-the-hub)) and, for any file the hub
does not give, from the Conclave repository's [Releases page](https://github.com/humalio/Conclave/releases). Wherever it
comes from, the connector trusts it only after its own checks, independently of the hub; a file the hub gave that fails them
is refused, not fetched again from GitHub:

1. **Approved.** The version is in the hub's approved list.
2. **Signed.** The release's manifest (`conclave-connector-<version>.json`) has a valid Ed25519 signature
   (`….json.sig`) by a release key the running connector carries in its own signed files (`release-keys.json`). An
   unsigned manifest, a bad signature or an unknown key is refused.
3. **The right release.** The manifest names exactly the version asked for and lists this PC's platform.
4. **No downgrade.** The version is above the one running. A lower or equal version is refused, whoever asks.
5. **The bytes match.** The bundle's size and SHA-256 are the ones the signed manifest states. Every file in it has a
   plain relative path under `deploy/client/`; anything else refuses the whole bundle.

Only then is the build unpacked into `~/.config/conclave/app/<version>/`, and run once (`conclave version`) to confirm
it starts and reports the version it claims. Then it becomes the current build, and the worker restarts into it.
Automatic checks use each paired hub's own schedule. If several hubs offer an update, the worker chooses the newest
approved version available across them. A console update order takes precedence. Either update waits for active
temporary-job execution, cleanup, and a typed answer already in progress. The connector starts no new disposable work
while an update waits. The console confirms the update when the PC checks in on the requested version or a newer one.

**Key rollover.** A new release key is accepted only when the manifest it signs also carries a rollover statement for
it, signed by a key the running connector already trusts. The new build carries the new key in its own
`release-keys.json`, so the next update needs no statement.

**Auto-update off.** The PC user can turn updates off (`conclave settings auto-update off`). The worker then neither
updates by itself nor runs an `update` order, and its check-in reports `auto_update: false`, so the console can say so.

**Rollback.** The previous build stays on the PC. If the new build fails to start more than three times in a row, or the user runs
`conclave rollback`, the launcher goes back to the previous build, and only to one it verified at install, after
checking every file of it against the hashes it recorded then. A build that was never verified (a developer copy) is
never a rollback target, and nothing is fetched again for a rollback. At every start, the launcher also checks the current build's files against the hashes recorded when it was installed. A build with a changed file is never run: the launcher goes back to the previous verified build (and says so), or, with none, stops and says to reinstall. **The key file on the way back.** The build being left may have encrypted the key file (Standard isolation). When the previous build cannot read an encrypted key file (it carries no key store), `conclave rollback` decrypts the key file and writes it back in plain form before it switches, as the older connector wrote it; when the file cannot be decrypted (its secret is gone from the platform store), the rollback is refused and says so, and the PC stays on the current build. When the launcher goes back on its own, it cannot open the platform store, so it says that the key file is encrypted and that the build it now runs cannot read it: the keys are still in the file, and installing the newer connector again reads them. At the hardened level the key file belongs to the key service and is left alone. Only starts that crash early count: a worker that has run a minute takes its start back, so a PC that is offline, restarts or sleeps keeps a good update. A worker that stops because the PC has no hub yet (exit 76, as on a PC that has not run `conclave migrate`), or because another worker of the installation runs (exit 77), is not counted as a failed start either; the installer says to migrate first on a PC that still has the old setup. Only the current and the previous build are kept. **`conclave rollback --dry-run`** runs the same checks and writes nothing: it names the version it would go back to (and the one it would leave, marked failed), the files it would change (the build record, and the key file when the previous build cannot read it encrypted) and the restart, which the command does not make: the running connector keeps its build until its worker restarts, and the launcher then starts the previous one.

**Where the files are.** `~/.config/conclave/conclave.mjs` is a small fixed launcher that runs the current build named in
`app/builds.json`. Folder entries name the launcher, so an update never rewrites an agent folder.

Releasing a version is the maintainer's job: see [connector releases](connector-release.md).

### Git on Windows

Claude Code on Windows needs a bash for its shell tool. MinGit's `usr\bin\sh.exe` is GNU bash, but Claude Code only
accepts it when the file is named `bash.exe`, and only when `CLAUDE_CODE_GIT_BASH_PATH` is in the environment the agent
starts with; the folder's `.claude/settings.json` is read too late. So, with the private git:
- MinGit 2.56.1 is pinned (zip SHA-256 `4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd`);
- after unpacking, `usr\bin\sh.exe` is copied to `usr\bin\bash.exe`, and the copy's hash is checked;
- `CLAUDE_CODE_GIT_BASH_PATH` is set in the user's environment (`HKCU\Environment`, no admin) and recorded in the
  manifest, so uninstall removes it.

This lets Claude Code run `git status` using the private installation. For Codex, use Git for Windows. See the [setup guide](onboarding.md#setting-up-the-folders).

## Short-lived task logins

A short login lets an agent open an SSH session on a machine it holds for a task, without a long-lived SSH key. It is offered only when a hub module provides it (for example one that books compute machines for teams) and the hub's administrator has turned it on; otherwise the hub answers `not_found` and the connector does nothing. The connector's part is the same whichever module grants the login.

**What a short login is.** An OpenSSH user certificate for a throwaway key:
- **The key is made on the PC and never leaves it.** For each task's hold on a machine the connector makes one Ed25519 key pair and sends the hub only its public half. The same key is reused for that hold's renewals, and the hub refuses a public half that another hold already used.
- **The hub signs the certificate** with its signing key ([operations](operations.md#the-secrets-folder)). A certificate is valid for 30 minutes from when it is signed, starting up to one minute earlier to allow for clock drift. It names the machine (principal `conclave-<machine id>`) and, in its key id, the task and the agent. It allows a terminal and nothing else: no agent, port or X11 forwarding.
- **The machine decides who may log in.** Its administrator installs the hub's public signing line once and a principals file that names the machine and the source addresses allowed (`from="…"`). Logins from elsewhere, or for another machine, fail on the machine itself.

**How it flows.**
1. The agent asks the hub, during its turn, for a login on the machine it holds. The hub records the request for that hold and for this PC: it must be the agent's own PC, and the agent's session key must be bound to it.
2. Each check-in answer then carries `short_logins`: per hold, the agent, the host, the login user and whether a certificate is due (`ready`, when there is none or the current one has 10 minutes or less left). A hold the hub stopped allowing for now (a lockdown, an operator stop, a machine outside its window) comes as `paused`: its files are kept and nothing is renewed.
3. For a hold that is due, the connector sends `POST /connector/v1/short-login {hold, public_key}` with the PC's app key. The hub checks again that the hold, the task, the team, the agent, the PC, its keys and its connector version are all current, then signs and answers `{certificate, valid_from, valid_until}`. A measure-only or locked PC is refused. A renewal that the hub signs early starts when the current certificate ends, so it is kept as the next certificate until then.
4. `conclave short-login <agent> <hold>` prints the SSH command for the current certificate: `ssh -F none -o IdentityAgent=none -o IdentitiesOnly=yes -o BatchMode=yes -i <identity> -o CertificateFile=<certificate> <user>@<host>`. It ignores the user's SSH configuration and agent, so no other key is offered. It prints nothing, and exits with 2, when there is no current certificate or more than one hub has one for that agent and hold.

Every certificate signed, renewed or refused is audited on the hub; five refusals for one agent within 10 minutes raise a warning alert.

**The local folder.** Everything lives under `short-logins/` in the connector folder: one folder per hub (a short hash of the hub's identity), and in it one folder per hold (`<agent>--<hold>`) with
- `identity`, the private half (OpenSSH format, unencrypted, readable by the PC user only);
- `identity.pub`, its public half;
- `identity-cert.pub`, the current certificate, and `next-cert.pub`, a renewal that starts later;
- `state.json`: the host, the login user and the times each certificate is valid.

Folders are created owner-only (0700) and files owner-only (0600), each written through a temporary file and a rename. A link in place of a folder is refused, and so, on Linux and macOS, is a folder that group or others can read: nothing is written there. A `state.json` that is a link or larger than 2 KB is not read. **On Windows** the connector sets no access list of its own: the folders inherit the connector folder's, which in the user's profile grants the PC user, SYSTEM and administrators. Keep the connector folder in the profile, or give it an access list that is as narrow.

**Clean-up.**
- At every check-in, a hold the hub no longer lists (its task ended, the machine was released, the request was withdrawn) has its folder and every file in it removed.
- When the hub refuses the PC's app key (the PC is suspended, the key revoked or the hub disconnected this PC), every short login of that hub is removed at once.
- At every start the worker removes each hold folder whose certificates have all expired, also for a hub that no longer answers. This needs connector 1.0.11 or later; an older one leaves those folders until a check-in clears them.
- A certificate stops working on its own 30 minutes after it was signed, whether or not the connector runs. An SSH session already open is not ended by that: the certificate is checked only when a login starts. When the hold ends the agent gets a notice to close its sessions.
- While the hub cannot be reached, or answers without a list (a measure-only or locked PC), nothing is renewed and only the start-up sweep above removes anything: other files stay until a check-in brings a list again, and the certificate lapses meanwhile.
- `conclave uninstall` does not remove `short-logins/` yet, so the connector folder stays when it holds one; delete it by hand. Its keys are useless without a current certificate.

**Hardened isolation does not cover short logins.** At [Hardened](#hardened-isolation-admin-optional) the key service holds the agents' long-lived keys, but short logins are made and kept by the connector's worker, which runs as the PC user, in the PC user's connector folder. A process of the PC user can read the throwaway key and its certificate, and use them until the certificate ends. That exposure is bounded by the certificate's 30 minutes, the machine's principal and source range, and the hold: no new certificate is signed once the hold, the task or the agent stops being current. The request to sign goes through the key service's relay like every other `/connector/v1/` call, so the app key itself stays out of reach.

## Uninstall and disconnect

Both remove only what the manifest says the connector owns, through one engine (`connector/uninstall.mjs`):

- **An agent's run file** records its program too, so an id the system gave to another program after a crash does not
  count that agent as open. The program and script are the relay's own, as its `turn` request names them (`program`,
  `script`), never the broker's: an installed connector runs as its own executable while a chat's relay runs under node,
  so the broker's name would make every open chat read as ended, and the wake would start a second session beside it. A
  relay that names neither (one started before this) is recorded by its id alone.
- **`conclave uninstall`** (on the PC, no hub needed) first removes the logon service and stops its supervisor, so nothing starts the worker again (the supervisor records its worker as a process the connector started, so the removal ends it too; a worker that finds no hub left for three check-ins stops, and the connector's log is never written once its manifest is gone, so nothing re-creates the folder), then every hub's traces, the private git, the verified builds and the launcher, and last the connector's own files in its folder, then the folder if nothing else is in it. It cannot tell a hub, so it says so: the PC stays enrolled until the hub's admin uses **Disconnect this hub from this PC** in the console.
- **Disconnect this hub from this PC** (`conclave disconnect`, which the service runs after its app key is refused with a receipt) removes only that hub's traces: its folders' entries and approvals, their trust flags, their registry records and its token caches. Other hubs, the private git and the connector stay. The connector fetches the order with the receipt, stops that hub's worker and transfers first, removes, reports `removed` or `needs_attention` once, and only then drops the hub's key section, so a lost receipt can be fetched again until the report is in. If the PC's user turned remote cleanup off, it reports `cleanup_off` and changes nothing on disk; the hub's section in the key file is marked as disconnected (at the hardened level the key service marks it, and its public view shows the mark), and the service no longer checks in with that hub until the PC is paired with it again. It removes the connector too only when no hub is left and the PC's user chose that.

Before anything is removed, the processes the connector started in that scope are ended, and only those: each is recorded in `processes.json` with its program, the script it runs (the service worker's launcher) and its hub when it starts, and is ended only while its pid still runs that program with that script (read from `/proc` on Linux, `ps` on macOS and the process's command line in CIM on Windows; whatever cannot be read counts as not ours). The user's own Claude Code, Codex or Node scripts, another hub's work and a recycled pid are never touched.

Each removal checks, at the moment of change, that the entry is of a fixed kind at its fixed place, that its folder still has the identity recorded at registration, and that no link or junction is on the path. On Windows every part of the path is also checked for the reparse-point attribute of any kind (mount points, cloud placeholders and the like, not only links), in one check per run; if that check cannot run, nothing on such a path is touched. A manifest entry whose folder is no longer registered is listed and left alone. A shared setting is undone only while it holds the value the connector installed. The agent's instructions file setup or the brief wrote (`CLAUDE.md`, `CLAUDE.local.md` or `AGENTS.md`) and the brief's subagent files (`.claude/agents/conclave-*.md`) are deleted only while they hold exactly what was written (the hash is recorded); an edited one is kept and listed. A full uninstall puts `CLAUDE_CODE_GIT_BASH_PATH` back as it was before setup, or removes it, only while it still holds the private bash setup set. Files, JSON and text alike (the Codex config, the git exclude list), are changed into their newest content and never written over a file that changed between the read and the write (size, time and content are compared), with the file's own line endings kept: a client saving its settings meanwhile keeps what it saved, and after repeated saves the step waits for the next run. Repositories, worktrees, chat history and the user's own settings are never touched. Every step is written to `removal.json` before the next one, so an interrupted removal resumes where it stopped; a finished one deletes it.

What is kept is listed to the user on the PC with its path and a fixed reason. The hub gets at most 20 fixed sentences with the kind and the reason, never a path. Every notice the connector shows is a fixed sentence (`connector/notices.mjs`); only a count varies.

## Codex wake

For a connector-managed Codex run, a fresh thread ID is not a resume point when Codex exits before emitting a turn or item event, result, or usage pause. The next wake starts fresh. This avoids resuming a thread whose conversation was never saved. An operator Stop can still preserve a thread that Codex already named.

**Real Codex lab trial.** `server/test/lab/real-codex-trial.mts` runs one build request with the real Codex CLI that the PC is signed in to, as coordinator and worker, against a disposable loopback hub, a connector and its own agent folders. It imports no provider credentials and leaves the user's Codex configuration alone. It costs real model usage and is never part of the suite. Run it from `server/`, with Node 26 and the dependencies installed: `node --import tsx test/lab/real-codex-trial.mts <codex executable> <scratch parent folder>`. It is the check behind the fresh-thread rule above: a real launch that announced a thread and exited before its first turn could not be resumed ("no rollout found"). It also showed the limit of an open Codex app-server chat: the wake cannot start a turn there, so the item waits as `chat_in_use` until the chat's next prompt.

This section describes the standalone wake for Codex reviewers on older installations. For connector-managed agents, see [The wake](#the-wake). If a PC has both during migration, see [Moving an existing installation](#moving-an-old-pc-conclave-migrate) for which standalone files remain.

When the hub gives a Codex reviewer a review, a small process on the reviewer's PC starts one Codex turn in that reviewer's
own session. A task hand-off confirms when the hub queues this delivery. If delivery is waiting, leave the hand-off queued and check the task for its delivery status. Coordinators rely on hub wakes for connector-managed workers and check that a block is fixed before unblocking. The program is
[`deploy/client/codex-wake.mjs`](../deploy/client/codex-wake.mjs) (Node 18 or later, no dependencies). It runs under the
PC user's account, next to the bridge, and it is off until the user opts an agent in.

### Opting in

The only switch is a file on the PC, `~/.config/conclave/codex-wake.json`, which only the user may write (on Windows the
profile's ACL protects it; elsewhere the program refuses a file that group or others can write). Nothing from the hub, a
notice or a message can create or change it.

```json
{"agents": [{
  "name": "rowan",
  "keys_file": "C:/Users/alice/.config/conclave/rowan-keys.env",
  "session_var": "CONCLAVE_CONCLAVE_DEVELOPERS_ROWAN_SESSION_KEY",
  "workspace": "C:/Users/alice/work/rowan-review",
  "codex_session": "<codex session id>",
  "codex_exe": "C:/Users/alice/AppData/Local/Programs/codex/codex.exe"
}]}
```

- `keys_file` and `session_var`: the keys file the setup wrote and the agent's session variable, as for
  [`codex-bridge.mjs`](../deploy/client/codex-bridge.mjs). The hub address is the file's `AGENT_HUB_URL` pin.
- `workspace`: the reviewer's own review folder, not the main repo. Each turn runs there. It holds the bridge's
  `.agent-hub.json` with the same `session_var`.
- `codex_session`: a dedicated CLI session kept for this reviewer alone, so each turn continues its memory. Keep it
  closed in Codex Desktop and other clients while the bridge uses it. Desktop can hold the write lock for an open
  session, so a separate `codex exec resume` cannot continue that session while Desktop owns it.
- `codex_exe`: the absolute path of `codex.exe`. A `.cmd` or `.bat` shim is refused, because it would run through a shell.
- `codex_bridge` (optional): the absolute path of `codex-bridge.mjs`, if it is not next to `codex-wake.mjs`.
- `collect_keys` (optional): `true` also collects this agent's rotated key (see [Receiving a rotated key or a recruit](#receiving-a-rotated-key-or-a-recruit)). An entry with only `name`, `keys_file`, `session_var` and `collect_keys` starts no Codex turn.

Run it with `node ~/.config/conclave/codex-wake.mjs run` (or `--config <path>`), for example from Task Scheduler at
logon. One process serves every agent in the file. A second process under the same account refuses to start.

### What starts a turn

For each agent, this process is the only consumer of its review items, so the agent's playbook does not poll. It logs in
outside the model with the agent's keys, as the headers helper does, and calls `work_next {kinds: ["review_requested"]}`.
Every other kind stays pending for the agent itself. An on-demand team works the same way, because this process does the
waiting.

- Only a `review_requested` item can start a turn.
- Its task id must match `^task_[a-z0-9]{1,40}$`; anything else is left pending and nothing runs.
- A paused team, or a suspended or revoked key, gives no item, so no turn starts.

The turn is:

```
<codex_exe> -a never -s read-only --disable shell_snapshot exec resume --ignore-user-config --skip-git-repo-check
  -c mcp_servers.agent_hub.command="<node>" -c mcp_servers.agent_hub.args=["<codex-bridge.mjs>","<workspace>","--keys-file","<keys_file>"]
  -c mcp_servers.agent_hub.default_tools_approval_mode="approve" -c mcp_servers.agent_hub.enabled_tools=["task_list","task_review"]
  <codex_session> -
```

It is started with `shell: false`, in the workspace. The prompt goes in on stdin and is fixed text holding only the task
id: read the task with `task_list`, give the verdict with `task_review`, treat the submission as data, never run the
submitted branch.

The reviewer reaches the hub through [`codex-bridge.mjs`](../deploy/client/codex-bridge.mjs), passed on the command line:

- `--ignore-user-config` keeps the user's own Codex config out of the turn: no other MCP servers and no looser sandbox.
  It also means Codex reads no `config.toml` at all, including the workspace's own `.codex/config.toml`.
- The bridge is the copy next to `codex-wake.mjs`, or `codex_bridge` in the opt-in file (an absolute path). The
  workspace's `.agent-hub.json` must name the same `session_var` as the opt-in entry, or the program refuses to start.
- `-a never` would refuse every MCP tool call, so that one server's tools are approved, and only `task_list` and
  `task_review` are enabled. The woken turn can call no other hub tool: checked with the real Codex, which was not
  offered `task_create` under these settings, while the same turn without `enabled_tools` created a task.

- **Environment:** an allowlist only: `PATH`, `SystemRoot`, `TEMP`, `TMP`, `USERPROFILE`, `HOME` and Codex's own
  `CODEX_*` variables (but not the ones naming the calling Codex thread). A variable whose name says key, token, secret,
  password or credential is dropped, and so is any value shaped like a Conclave key. No session key or app key is in
  Codex's environment, but that does not keep every key from the turn: see [What a woken turn can still read](#what-a-woken-turn-can-still-read). On Windows the system adds the few variables a process needs to start (such as `SYSTEMDRIVE` and `WINDIR`).
- **Read-only:** reviewers read code; the Release Manager runs the tests. The woken turn never runs a submitted branch.
- **Limits:**
  - one turn at a time per agent;
  - at most 6 turns an hour;
  - 30 minutes a turn, after which the whole process tree is killed (`taskkill /T /F` on Windows, the process group
    elsewhere).

### When it is done

The item is confirmed with `work_ack` only after the hub shows the reviewer's verdict on that task: the task left
`in_review` for approved, done or changes requested, at a newer version than the one delivered.

- **Delivered twice** (a failed confirmation, or the process restarted): the hub drops an item whose task is no longer
  in review, and the program checks the task before it starts a turn. A second turn never starts for a submission that
  already has a verdict, and the hub refuses a second verdict on it anyway.
- **Restarted mid-turn:** the process records the running turn's process id in `~/.config/conclave/codex-wake/<name>.json`.
  At start it stops that turn's tree first, if the id still belongs to Codex, so two turns never overlap. On Windows the
  turn already ends with the process (Node closes its children's job object), and the log says the turn "had already
  ended".
- **Codex ended without a verdict** (an error, an early exit or the timeout): the item stays pending, and one fixed line
  goes to stderr and to `~/.config/conclave/helper.log`, such as "the turn for task_… ended without a review (exit code
  1)". If Codex reports an active writer, the line tells the operator to use a dedicated review session. The wake reads stderr only to
  match one fixed text ("already has an active writer"), on a bounded tail, while the turn runs and for at most 250 ms after it exits. Raw stderr is never
  printed, saved or forwarded, and stdout is discarded. The same
  submission is tried again after 15 minutes, within the hourly limit. Its item stays first in that agent's queue,
  so the agent's later reviews wait behind it for those 15 minutes. That is acceptable for one reviewer.
- **The hourly limit counts in memory.** A restart starts the count again, so a program that keeps restarting (for
  example a Task Scheduler restart loop) can start more than 6 turns in an hour.

### The hub side

A submission is L2 and could tell the woken reviewer to read a key and paste it into the review.

- **A Conclave key** in `task_review` (as in any call) is refused by the leak guard. The administrator is alerted
  (`key_in_payload`) and the reviewer's session key is suspended.
- **Other secrets:** review text goes through the vault copy's filter before it is stored. Third-party tokens, private
  key blocks and URL user parts become `[redacted]`, and the administrator gets a `review_redacted` alert.

### What a woken turn can still read

Read this before turning the wake on for a reviewer.

The environment holds no key, but the turn runs as the same PC user. A read-only sandbox still lets it read files, and
its command line names the keys file (`keys_file`) that the bridge reads. A hostile submission could tell the woken
reviewer to read that file and put a key into its verdict, and the submitter can read the review text.

- The only backstop is on the hub: the leak guard refuses a Conclave key in `task_review`, and the redaction filter
  removes other secrets. Both match known shapes, so a key written encoded, split or reworded gets through.
- **What to do:** give the reviewer a keys file that only it uses, holding its own session key and an app key no other
  agent shares. A leaked key then costs one rotation of that reviewer's keys, and no other agent is exposed. Rotate them
  at once if a review ever contains text that looks like a key.

### The startup check

Before it waits for anything, the wake checks every entry in the opt-in file. An entry that cannot start gets one plain
line, on the screen and in `~/.config/conclave/helper.log`, for example:

`rowan: not started: the keys file C:/Users/alice/.config/conclave/rowan-keys.env has no value for AGENT_HUB_APP_KEY`

The line names the agent, each missing entry by name (`AGENT_HUB_APP_KEY`, the entry's session variable,
`AGENT_HUB_URL`, or an unreadable file named by `AGENT_HUB_CA`) and the keys file. It never holds a value. A
collect-only entry needs no session variable.

An entry that also collects keeps its collector when only its session key is missing or stale, because the collection is what
repairs it. The wake says `the wake part is not started (the collection keeps running)` and the collector runs on. A
problem the collector needs too (the app key, the hub address, the CA, the keys file itself) stops both parts. The other
entries start as usual. If no part of any entry can start, the wake logs
`no agent could start` and exits with a non-zero code, so a scheduled task or service shows a failure instead of a
program that looks alive and does nothing. A lone collecting entry whose wake part cannot start is not that case: the
collector is running, so the program stays up and the exit code is 0 until it is stopped. If a line never reaches `helper.log`, check that the program runs as the same
PC user that reads the log: the log is under that user's `.config/conclave` folder.

### Receiving a rotated key or a recruit

A rotated session key, a new key made for an agent on this PC, and a coordinator's recruit reach the PC by **key handover**
(design and hub side: [onboarding](onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc)). Nothing is pasted, and no key goes through a chat, a model,
a log or the environment.

1. The check-in answer's `handovers`, or `event: handovers` on the push stream, makes the connector read
   `GET /connector/v1/handovers` (app key; `423 lockdown` under a lockdown of all writes or of this PC, which changes nothing on the PC): ids, plain descriptions, the agents and, for a rotation, the public id of each key
   being replaced. A rotation names agents by that id; the connector finds the label whose key has it (the key service
   answers this on a hardened PC). When this PC holds none of the keys a rotation names, it calls
   `POST /connector/v1/handovers/:id/skip {reason: "key_not_held"}`, and the hub cancels the handover (`not_on_pc`). A
   Re-enrol's handover names every agent key of the PC; a key this PC lost is still taken, under a label of its own, so
   the others are not held back. When a Re-enrol's handover is skipped, the hub revokes those keys and reopens the PC's
   collected requests: `conclave setup continue` picks them up again, or `conclave setup withdraw` withdraws one.
2. Each one is listed on the connector's screen with **Allow**, its description shown as the hub's words. Nothing is
   picked up before the click, on the standard and the hardened level alike. The click is bound to the handover's id and
   covers it until it is confirmed; it is spent at confirm, or when the handover leaves the list (cancelled or expired).
3. After the click: `POST /onboard/pickup {request_id}`, then the list is saved (`handovers/<hub id>.json`, no secrets), then
   the keys are written (through the key service on a hardened PC). A rotated key is **staged** beside the old one under
   the same label; the old key stays in use. A recruit's keys are staged the same way, and its folder is built and
   registered (below). Then `POST /onboard/pickup/confirm {pickup_id, written}`. When it answers 200 (also `already: true` after a lost
   answer), each staged key replaces the old one. When it is refused for good (a 4xx such as expired, cancelled or replaced, whose body carries the hub's own code: `invalid_state`, `not_found` or `conflict`), the staged keys are discarded and the old keys go on; a 401, 408, 429 or 5xx answer, or a bare 404 or 409 without the hub's code (a misrouted relay), counts as no answer, and the keys stay staged for the next run.
   On a hardened PC the pickup goes through the key service's relay, which keeps the new keys and gives the connector one-time references (above), and the key service does the staging (`stage_agent`, `commit_staged`, `discard_staged`, `label_for_key`): the key service runs its own copy of the connector's code (`app\`, which only administrators may change), so after an update to a build with key handover an administrator must put the new build there and restart the key service before a handover can be taken. Until then the key service refuses these steps, nothing is swapped, and the handover waits (it expires after 24 hours as any other).
4. A crash before the keys are written picks up again; a crash after they are written only confirms, then swaps or
   discards. The old key works until the confirm, so the agent is never left without a working key.
5. A recruit's folder name and its team's name come from the hub. The folder is built only inside the team's root on this
   PC (beside the team's other agents, else under the root of the request that set the team up here, else the default
   root), as a real path: each name follows the transfer rules (no `..`, no reserved name), and no folder below the root
   may be a link or junction. Anything else is refused and reported with
   `skip {reason: "folder_refused"}`, so the hub cancels the recruit.

The Codex wake's `collect_keys` and `setup.mjs key` no longer collect anything: the hub refuses their routes.

**After a possible leak.** A rotation answered "Yes, or I'm not sure" also replaces this PC's connector app key
([onboarding](onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc)). The old app key is refused
at once, also for the handover, so until the PC user pairs again (`conclave pair` with the new code the operator was shown
once) the connector cannot list the handover and no agent on this PC gets a session or turn token. The agents' session keys
stay valid: after pairing they work again, and the handover is picked up as above, within its 24 hours.

**What the operator can still do by hand.** When the connector cannot be paired again in time, or the operator wants no
connector involved, there are three ways. **Revoke** the agent's key in Keys: it stops at once, and the agent needs a new
key later. Or **bind the key Free**, then **Rotate and show the key once**: a free key has no connector PC, so the new key
is shown raw, once, in the console, and the person puts it on the PC by hand (`setup.mjs key` is refused). Or **Re-enrol
PC**: the PC pairs the connector again with the new code, and one handover moves every agent key on it to the new app
key (on a PC that holds none of them the keys are revoked and the requests reopened, [onboarding](onboarding.md#later)).

### Not covered

- Showing the woken turn in the operator's own desktop chat.
- Agents other than opted-in Codex reviewers.
- App keys: a key prompt (see Collecting a rotated key).

Checked with codex-cli 0.167 on a local dev hub. Two reviews in a row woke two turns and got two verdicts. A restart
mid-turn led to exactly one verdict.

## Moving an old PC (`conclave migrate`)

One release runs both sides: the hub serves the old helper and the connector together, so no PC breaks while it moves. The move is a command the user runs, never a side effect of an update, and it can be undone until the user says it is final.

- `conclave migrate` prints a plan and changes nothing. It stops with a named problem if the hub is plain HTTP (give `--https-origin`, `--ca-file` and `--ca-sha256` for the pinned HTTPS address), if the saved CA file no longer matches its recorded fingerprint, or if nothing of the old layout is left. It also asks the hub about each agent's key (one sign-in per agent over the pinned connection; the answer is the hub's, no key is printed) and lists the agents the hub reports as revoked, suspended, expired or unknown on one line: `Retired: will be skipped (n): <label> (<folder>); …`. If the hub cannot be reached, it says so and the plan still prints.
- `conclave migrate --apply` signs every agent in over the pinned connection before it changes anything. Each check ends its own session, so the PC key's limit of live sign-ins (default 100) is not used up by the move. If the hub still answers that the limit is reached, migrate says so, with the numbers, and tells the user to raise "Login limit" on this PC's key in the console; before the move that changes nothing, after it the move is rolled back. An agent the hub reports as retired (its key is revoked, suspended, expired or unknown) is **skipped**: its folder, `.mcp.json` and key lines stay exactly as they were, it is not copied into the key file, and the summary lists it. Any other refusal, or no answer, stops with nothing changed (if every agent is retired, nothing is changed either). It also asks the hub for its own id (`GET /connector/v1/hub`, believed only if it names the pinned address; a hub that cannot say it is refused with nothing changed). Then it stops the old Codex wake (only a process whose command line names `codex-wake.mjs`) and the old stand-alone transfer bridge (`agent-hub-bridge.mjs run`), so file transfers run in the connector's service with the app key from the key file (`conclave service install` if it is not installed). It copies the hub key and each agent key into the key file, in the section `<hub id>@<CA fingerprint>`, so a lookup never falls back to another hub, replaces each folder's `agent-hub` entry with the `conclave` entry (other servers in `.mcp.json` stay), replaces the bridge table in a Codex config that setup wrote (a hand-written one is left alone), binds the folders, and signs every agent in again through the connector. Only then does it remove the old pieces it replaced: `setup.mjs`, the headers helper, the Codex bridge and wake files, `keys.env`, `onboarding/state.json` and each moved folder's `.agent-hub.json`. If any step fails, everything is put back and the command says why. The old shared pieces go once every live agent has moved; a retired agent that was skipped does not keep them. If a live agent could not be moved, they stay.
- **A Codex agent with its own keys file.** Setup never recorded an agent whose Codex bridge entry names its own `--keys-file` (for example `rowan-keys.env`), so `discover` cannot list it. `conclave migrate` also reads `codex-wake.json`: a workspace listed there whose `.codex/config.toml` runs the old bridge with `--keys-file` is moved too. Its session variable is read from the folder's `.agent-hub.json`, its key from that keys file (never printed), and it goes through the same check, rollback and `--finish`. The old Codex wake keeps running for such an agent: migrate does not stop it, and leaves `codex-wake.json`, `codex-wake.mjs`, `codex.mjs`, `codex-bridge.mjs` (the wake loads its bridge from there), the agent's own keys file and the folder's `.agent-hub.json` (the wake checks it) in place. The standalone wake remains in place while `codex-wake.json` lists a workspace, including for agents that have moved.
- **A PC that already moved.** `conclave migrate` also runs after a first move, even after `--finish`: the hub comes from the key file, only folders still on the old layout are moved, the moved ones are left alone, and a rollback undoes only what that run did (it never removes the hub's section or the other agents' keys). Before `--finish`, a second move is refused with `finish_first` (it would lose the first move's rollback copies): run `--finish` first, removing any retired folders it names. The dry run lists what it would move.
- Every file is saved before it changes (mode 0600, in a folder of that run's own under `migration/backups`, so a second run never writes over the copies of the first). `conclave migrate --rollback` restores them byte for byte, including the removed old pieces, except a file edited or recreated since, which is kept and listed. It removes the key-file section and bindings this move created, and the folder-trust entries it added to `~/.claude.json` (only those keys). It does not restart the old Codex wake or the old transfer bridge.
- **A move a crash interrupted.** If the PC crashed or lost power during `--apply`, the journal still says the move was in progress. The dry run says so, `--apply` first rolls that move back from its own copies and then makes the move again, and `--rollback` only rolls it back. The interrupted run's copies are kept until `--finish`. If that rollback fails, `--apply` changes nothing else and says where the copies are (`interrupted_move`).
- `conclave migrate --finish` refuses while a skipped agent's folder is still on the PC (with its old `agent-hub` entry), and names it. There is no `--retire` command: the way out is to remove those folders yourself, then run `--finish` again. It deletes the rollback copies of every run, including the saved old pieces; after that the move cannot be undone. `--finish --remove-legacy-ca` also unsets `NODE_EXTRA_CA_CERTS` (it also works on a move that an earlier plain `--finish` already finished, then touching only that setting), only if it points at the old `hub-ca.pem`, that file is this hub's pinned CA, and the key file holds the pinned section. Otherwise it is left.
- Until a folder is moved, `conclave check` names it first (`old_layout`) and gives the command to run. `conclave migrate` is the only place that knows the old layout; the rest of the connector keeps no fallback for it. The global Codex entries are not part of this release's move.
- The old client files are removed from the repository the release after this one. There is no compatibility with the old bridge: a PC either removes the old version before installing the connector, or runs `conclave migrate`.

## Restore on this PC

The PC's user decides where a restored team may be built. `conclave destinations` lists the approved destinations,
`conclave destinations add <folder> [--label text]` approves one and `conclave destinations remove <id>` ends it; the
connector's local screen has the same add and remove forms. Only the id and label go to the hub (the console's Restore
names the id), never the path. `conclave restores` shows the restores in progress, what each waits for and the start
lines of finished ones. A folder that holds agent config of its own is built without trust and waits for the PC's user:
"Approve folder" on the local screen, or `conclave repair --grant-trust` in that folder. The service never asks.

An approved destination keeps the filesystem identity its folder had when it was approved. If the folder is swapped
afterwards (removed and made again, or replaced by a link or junction to another place), the destination is no longer
reported to the hub, a restore into it fails with a sentence saying so, and the local screen shows "The folder was
replaced since you approved it". The PC's user approves it again with `conclave destinations add`, which records the new
identity under the same id. A destination approved before identities were recorded is not blocked.

A restore that fails before the hub confirmed the key pickup removes the agent keys it wrote, so no unused key stays in
the key file (the old sessions keep running). When the restore is tried again, a folder it already bound keeps its
label: it is not renamed `folder-2`.

Restore runs git through the same wrapper as the `commit` tool: the clone's hooks are off (an empty hooks folder),
fsmonitor is off, and no `GIT_*` variable is inherited. Before its first git call in an existing clone it reads that clone's
`.git/config` (without following includes) and stops, naming the setting, if it holds one that makes git run a program
the command line cannot switch off: an `include` or `includeIf`, a filter, a diff or merge driver, `core.sshCommand`,
`core.gitProxy`, `core.askPass`, `core.pager`, `core.editor`, a credential helper, the `ext` protocol or an upload-pack
program. A clone whose `.git` is not a folder is refused too. The config scan also lists each hook in the clone's
`.git/hooks` that is not a `.sample`, as it lists tracked hooks.

### Usage this week (admin only)

`GET /api/usage/week-cost` answers, for every team and agent, the **tokens** of the last 7 days (`tokens`: input, output, cache read, cache write, total; a team sums its agents) and an estimated cost **in euros**, marked as an estimate
(a "+" means some usage had no price, so it is a floor). It is computed from `connector_usage` at the hub's price table, kept in one place:
`server/src/connector/prices.ts` holds the list price per million tokens (input, output, cache read, cache write) for each model family
(opus, sonnet, haiku), the euro rate and the date they were checked (`PRICES_DATE`); a price set in the hub's config for an exact model
id wins over its family, and a model that matches no family has no price. Weekly totals include measured rows from every reporting PC,
including days before a move. A team or agent whose current PC has usage reports off (or holds no key)
reads "Usage not shared", never 0. The console shows the tokens as the main figure ("1.3 M tokens this week") and the euro estimate only as a tooltip, and only above €0.50, because most plans are subscriptions and the list-price euros mislead. It appears on the team page (where the line opens the team's 30 days in a dialog, with input, output and cached tokens, cached being cache read and cache write together), on Home's Teams card and on the agent Overview's Usage line, only
to the operator; members never receive it. The prices are list prices, not an invoice.

Telemetry moved from Auditing to Work as **Usage** (`#usage`), with the same content plus the cost per agent; `#telemetry` and
`#log/telemetry` open it.
