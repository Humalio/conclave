# Operations: database health

The hub keeps its state in one SQLite file. **Settings → Database** in the console (admin only) shows how healthy and how large that file is, runs the clean-up rules that keep it from only growing, and checks and compacts it. Every removal takes a backup first, is previewed with the same rows it will remove, and is recorded.

## Health at a glance

The Database page uses standalone cards in two columns on wide screens. It stacks them on narrower screens.

**Hub capacity** shows how much room is left on the data and backup disks and how much memory the container can still use. A shared disk appears once. Choose **Refresh** for a new reading. **Running low** means 15% or less remains, and **Critical** means 5% or less. A disk can also run low on file slots (inodes) while it still has bytes available. Container memory is marked unknown when the hub cannot determine its limit.

- **Integrity** shows when the hub last checked the database and whether the check passed. **Check integrity** runs a full check.
- **Storage** shows how much space the database, vault store and backups use. **Compact** reclaims disk space.
- **Records by area** shows the largest categories and any growth warning. **Show all** opens the remaining counts. Seven- and 30-day changes appear once the hub has enough history.
- **Cleanup rules** shows which rules run automatically. **Change** opens that rule's schedule, age limit and preview. Built-in rules can be expanded from their own row.
- **History** in the Integrity card opens a separate page with recent runs and backup details. It starts on **Changes and issues**. Choose **Checks** to see routine integrity runs or **All** for the full recent list.
- **Delete data** in the Danger zone opens the existing deletion preview and confirmation.

## Clean-up rules

Each rule has an on/off switch and an age in days, and a **Preview**. New rules are **off** until the operator switches them on; a rule that is on runs each night, after the nightly check. That includes the Audit trail rule: once it is on, each night it archives and removes the rows that have passed its age. Suspended keys is the exception: it has no switch and never runs by itself; only an operator runs it, from its preview.

| Rule | Removes | Never removes | Days (default, lowest) |
|---|---|---|---|
| Audit trail | audit rows older than N days, after archiving them (below) | the `audit.trimmed` records; anything younger than 365 days | 365, 365 |
| Activity log | sign-in events, tool calls, file access events, and alerts that are no longer open | open alerts | 180, 30 |
| Revoked keys | keys revoked more than N days ago, with their logins, read positions and key rules | a key with anything it wrote (a message, a team seat, a request, a grant), a pending handover or pickup, a checkout successor, or an open alert. A tombstone always stays (below) | 90, 30 |
| Suspended keys (by hand only) | nothing directly: the operator **revokes** the keys suspended longer than N days. The preview names each key, its agent and when it was suspended, and each revoke is recorded as that operator's own `key.revoke`. Revoked keys then follow the Revoked keys rule | a key moved by a checkout, with a pending handover, or with an open alert | 180, 30 |
| Finished items | onboarding requests decided (collected, denied, withdrawn or cancelled), ended checkouts with their handouts, used or expired enrolment codes, setup and pairing codes, and key pickups and collections | anything still open | 90, 30 |
| Stale PCs and agents | retired PCs with no keys, no agents and no open orders; archived agents in no team that never wrote anything | an agent with any record it wrote: messages, tasks, decisions, file revisions, feedback, blueprint events and the rest. Such an agent stays as a named record | 180, 90 |

The rules the hub always ran are shown as **built in**: closed shares (90 days), finished file transfer channels (90), acknowledged work items (30) and daily connector usage (400). Their days can be raised, never lowered below these values; so can the housekeeping the hub does on its own (dead logins after 30 days, except each agent's newest; notices after 90, except each agent's newest; history of finished tasks after 180). A lower value in a setting is read as the floor.

Never touched by any rule, in code and not only on the page: vault files and their history, projects, teams and their members, active keys, directives, the blueprint, tasks, and the record of the rules' own runs.

### Preview, then run

**Preview** lists how many records each table would lose, the date range, and what stays, and changes nothing. It follows the database's own foreign keys the way Reset does, so rows that depend on a removed row are counted too. A rule whose rows would pull in a table it may not touch is refused, not trimmed.

**Run now** asks for the admin's password, and the two-factor code when enrolled, like Reset. Then:

1. A backup: the database is copied with SQLite's online backup to the backups folder (`health-<date>-<time>.db`), and the page shows its name.
2. The rows are counted again inside the run's transaction; a difference from the preview is reported with the result.
3. The rows go in one transaction, with `PRAGMA foreign_key_check` at the end; any dangling reference rolls the whole run back.
4. The run is audited as `retention.run` (counts per table and the backup's name) and added to the run history.

A scheduled run does the same, with at most one backup a day. Runs are refused while any lockdown is active, and while another run, check or compact is in progress.

Each change to a rule (on, off, or its days) needs the same password check and is audited as `retention.rule_set`, with the values before and after.

### The audit trail

The audit trail is append-only: the database refuses to change any row and to delete any row younger than the **audit horizon**. The Audit trail rule is the only way to move the horizon, and only forward:

1. The rows older than the cut-off are written, oldest first, to `audit-<from>-<to>.jsonl.gz` in the backups folder. Each line carries the row and a hash chain: `hash = sha256(prev + row)`, where the first `prev` is the last hash of the previous archive (64 zeros for the first). Re-hashing the file proves it whole and in order, and that no archive is missing in between. The file is first written under a temporary name, flushed to disk, renamed, then read back and its sha256 checked. If any of that fails, the run stops: nothing is removed and the horizon stays where it was.
2. The hub records one `audit.trimmed` event with the date range, the count, the file's name and sha256, the chain's last hash and the new horizon.
3. Only then may the horizon move: the database accepts a new horizon only if it is later than the old one, at least 365 days ago, and named by an `audit.trimmed` event.
4. The rows older than the horizon are removed. `audit.trimmed` events are never removed.

So the last 365 days of security history are always in the hub, and everything older is in a file whose integrity can be checked.

### Keys: the tombstone

A revoked key that is used again is a sign it was stolen: it is refused as revoked and the attempt is audited, and it raises the `revoked_key_used` alert ([onboarding.md](onboarding.md#revoked-key-used-again)). When the Revoked keys rule removes a key, a tombstone stays: the key's public id and verifier, its agent or PC, and when and why it was revoked. A key presented again is checked against the tombstone and is refused as **revoked**, exactly as before, and audited; the leak guard still recognises it. Remove PC (below) leaves the same tombstone for every key it removes.

### Keys: repeated rules

An older console saved a team's rules back as the key's own rules on every save, so a key could hold the same rule several times, and copies of a team's rules stayed after the agent left the team (still granting what the team no longer does). **Repeated key rules** removes them, by hand only: `GET /api/db-health/rule-copies` previews, for each key, how many own rules it has, how many it keeps and how many were left by a team; `POST /api/db-health/rule-copies/run` (password and code, and `preview_total` from the preview) backs up first, then rewrites each affected key's own rules as the operator's own `policy.update` (source `db_health.rule_copies`, note "repeated rules removed"), each a new version the key's history can roll back. Run history: "Repeated key rules · N removed". Team rules and rules from templates are never touched; an own rule goes only when it repeats a team rule on the key or an earlier own rule, or it carries a team's note with no template. Run it on a copy of the live database first.

## Remove a PC

A PC that no longer exists can be taken off the hub entirely: **Remove PC** in the Danger zone of the PC's page (in ⋯ on a phone). It is the Stale PCs and agents rule run for that one PC, now, with the same preview, backup, foreign-key walk, refusal and run record; it does not wait for the rule's days. Admin only, with the same password and two-factor check as a rule run.

It is offered only for a PC that is already **suspended**, **disconnected** (a Disconnect that Re-enrol PC has not ended) or retired. An active PC is suspended or disconnected first.

### The PC's agents

An agent **of this PC** is one with a session key bound to it or a login through this PC's app keys, and no login through another PC's app key. Each is handled one way, and the preview names each with its teams:

- **Removed:** an agent of this PC that never wrote anything and is in no team, with its keys, logins, notices and read positions.
- **Archived, kept:** an agent of this PC with any record it wrote (messages, tasks, decisions, a team seat and the rest). It is archived and stays as a named record; its keys are revoked.
- **Detached:** an agent that also logged in from another PC. Only this PC's rows about it go (its context and positions on this PC, and a key bound to this PC); its other keys and its work on other PCs are untouched.

### Refused when

Nothing changes, and the preview says why, while:

- any lockdown is active, or another run, check or compact is in progress;
- the PC is **connected**: its connector checked in, its bridge was seen, or one of its logins was used, within the last 90 seconds. This is checked again inside the run's transaction, not only on the page;
- the PC, one of its keys or one of its agents has an **open security alert**: that is evidence, and closing the alert comes first;
- it has a **pending key handover, pickup or collection**, or a checkout to or from it that has not ended;
- one of its agents is the **only coordinator** of a team that is not done or stopped. The operator gives the team another coordinator, or archives that agent, first;
- the walk would reach a table the removal may not touch (as for any rule).

### What happens

1. **Preview.** The counts per table, the keys that will be revoked, each agent and what happens to it, and what stays. For a suspended PC, a warning first: when and by whom it was suspended, and that a suspension is often the answer to a possible leak.
2. The operator types the PC's name, the password and the code.
3. **A backup**, as for a rule run.
4. In one transaction: the connection is checked again; every key of the PC and of its agents that is not revoked yet is revoked, each as that operator's own `key.revoke`; the agents of this PC are archived (`agent.archive`); the PC is retired (`pc.retire`).
5. In the same transaction: the detached agents' and kept keys' links to the PC are cleared; the rows are counted again and removed, each removed key leaving a tombstone; `PRAGMA foreign_key_check` runs at the end. If anything in steps 4 and 5 refuses (the PC called the hub during the removal, or the walk would reach another table), all of it is undone and the run is recorded as failed, with the reason.
6. One `pc.remove` audit event: who, the PC's id and name, the backup's name, the counts per table, the agents archived, removed and detached, the preview's count and any difference. The run is added to the Database page's run history.

**What goes:** the PC, its app keys, its enrolment, setup and pairing codes, its bridge keys, its folders, connector reports and usage (with each agent's context history), its orders, its finished pickups, collections and checkouts, its onboarding requests and invites, and the agents that are removed.

**What stays:** the audit trail, untouched (its rows keep the PC's id and name as text); every agent that wrote anything; teams, projects, tasks and vault content; and the record of the run. A PC's name may be used again later; its id never is, and the audit trail refers to the id.

If the PC's connector ever calls again, its app key is refused as revoked and the attempt is audited, as for any removed key (see [connector.md](connector.md)). It also raises the `revoked_key_used` alert, and **a connector still running on a retired PC keeps raising it**: stop it on the PC (or close the alert) before you remove the PC, because Remove PC refuses while an open alert names that PC's keys. Nothing is deleted on the PC itself.

## Backups

Before every run the hub writes a backup. It keeps one of its own backups (`health-…`), the newest: no daily or weekly copies. A new backup is written, set to a single self-contained file and checked with SQLite's quick check first, and only then is the older one deleted. If the new backup cannot be written or fails the check, it is removed, the older one stays, and the run stops with nothing removed. A scheduled run reuses a backup already written that day. Backups written by a deploy, by Reset or by hand are never touched by the hub.

Reset writes a folder `reset-<date>-<time>` before it deletes anything: SQLite's online backup of the database (`agent-hub.db`), the stored files (`blobs/`), a copy of the vault folder (`vault/`) and `config.env` with the settings the hub runs with (including `KEY_PEPPER`; the folder and file are readable only by the hub's account), and `SHA256SUMS` with the checksum of each file. It is written under a temporary name and renamed when complete. If any part fails, the folder is removed and the reset does not run: nothing is deleted, no `system.reset` event is written, and the console shows the reason. The confirmation names the folder it will write, and the answer and the audit event name the one it did.

A connector release uploaded to the hub is recoverable from the database and blob store together. On the isolated restored hub, download the manifest, signature, bundle, installer, and checksums from the versioned release endpoint and verify them with the connector’s trusted signing key. If you serve files from a separately configured `CONNECTOR_RELEASE_DIR`, back up and restore that directory as well.

### Going back after an upgrade

A core migration can change tables so that an older release no longer reads them, for example when it [parks a module's columns](modules.md#module-data-parked-by-core). Such a database is refused by the older release ("This database was upgraded by a newer hub … Nothing was changed."). To go back, stop the hub and restore the backup taken before the upgrade (database, vault, blobs and configuration together); anything done since that backup is lost. A deploy writes that backup before it starts the new release.
### Restore with connector work in flight

Before starting the restored hub or allowing connectors to reconnect, run the following against the restored SQLite file. The runtime image includes this script.

```sh
node scripts/recover-orders.mjs /data/agent-hub.db hold
node scripts/recover-orders.mjs /data/agent-hub.db list
```

`hold` marks every outstanding ordinary connector order as needing attention, including work shown as queued at snapshot time. An updated connector can replay a saved outcome on its next check-in. The hub validates it against the original order and machine before processing it. Orders missing reliable receipts stay held across restarts. Open the PC details in the console to see each held order ID, its operation, agent and creation time. Inspect the machine and any external outputs. After reconciling one order, use `node scripts/recover-orders.mjs /data/agent-hub.db retire <order-id>` to retire it. If work is still needed, issue it through its normal controls after independently verifying that repeating it is safe.

If a PC has a checkout restore in progress, upgrade its connector to 1.0.29 or later before letting it reconnect to the restored hub. Earlier connectors can resume a checkout from their local journal even while the hub holds its order. Version 1.0.29 checks that the hub still has an open order for that PC before advancing the checkout.

The connector keeps a private, bounded history of up to 500 outcomes and 8 MiB per hub. Larger or evicted outcomes, lost connector state, and older connectors can require operator reconciliation. Orders created after the snapshot are absent from that hub. Disconnect cleanup uses its separate receipt credential and must be checked separately. Compare the PC’s actual grants and active sessions with restored policy before resuming automation. A hub restore cannot undo an external effect or attest to activity that neither side retained.


To check an upgrade that moved columns out of core on a copy first, keep the copy from before and compare: `node deploy/moved-columns-compare.mjs <before.db> <after.db>` opens both read-only and prints, for each moved column, how many values were adopted by their module, are still parked, went with their row, or changed or went missing. It prints counts only, never a value, and exits with 1 when a value changed or went missing.

### Removed data

Removed data still exists in the backups until the next run replaces the hub's own backup (and in a deploy's backup until the next deploy), and in the audit archives, which are never rotated: keep that in mind for a privacy request. The backups folder is created readable only by the hub's account. The page shows the backups' count and total size.

### The secrets folder

`secrets/` in the hub's data folder holds keys the hub makes and uses itself, never one an agent or a person sends. Today that is one file: the signing key a module uses to grant [short-lived task logins](connector.md#short-lived-task-logins), made the first time a login is set up, and only when the hub's administrator has turned short logins on.

- **Owner-only.** The folder is created readable by the hub's account only (0700) and the key file likewise (0600). The hub refuses to use the key when the file is a link, larger than a key, readable by group or others (Linux and macOS), or when `secrets/` lies inside the vault folder, where it would be synced, indexed or copied.
- **Left out of backups.** None of the hub's own backups holds it: a `health-…` backup is the database alone, and a Reset backup holds the database, `blobs/`, the vault and `config.env`. Leave `secrets/` out of any backup you make yourself as well: a deploy's backup, a host snapshot or a copy off the host. Whoever holds a copy of the key can sign logins that every machine trusting it accepts, without any of the hub's checks, for as long as the copy exists; a backup lives longer and in more places than the hub does.
- **Nothing is lost by leaving it out.** A hub restored without `secrets/` makes a new key the next time it needs one. It signs no login for a machine until that machine's administrator has installed the new public line and the operator has confirmed it, so logins on each machine pause until then.
- **Replace and stop.** The operator can replace the key (the old public line is kept for reference, and every machine needs the new one) or stop all signing at once. Reset of agents or devices deletes the key and every record of the logins it signed.
- **If a copy may have leaked,** replace the key and remove the old public line from every machine that trusted it. A certificate already signed stays valid until it ends, at most 30 minutes.

### A single-host install

- On a host that runs only the hub, with no scheduled backup job, the only backups are the local ones in the hub's backups folder: the one taken before each deploy and the hub's own `health-…` backups. Nothing is copied off the host: schedule a copy somewhere else if you need one.
- After a move to a new host, keep the old hub stopped but intact for a hold period (for example 14 days). Until it ends, every copy of the data is on the new host's own disk.
- A rollback stops the new hub and restarts the old one on its data as of the move. Writes made on the new host since then are lost.

## Maintenance

- **Check integrity.** Each night the hub runs `PRAGMA quick_check`. **Check integrity** runs `PRAGMA integrity_check` on request. Both appear in the run history, and a failed check is shown in the Integrity card.
- **Compact.** `VACUUM` gives back space freed by clean-up runs. The confirmation sheet also offers to replace context readings older than 48 hours with hourly summaries, keeping the sample count, average and range of context fill, compaction counter range, and last reading for each agent, PC, model, and window size. Individual readings within those older hours are no longer available. This leaves usage and token accounting intact. Compact needs free space of about the database size plus 10% and 64 MB, blocks writes while it runs, asks for the password, and runs only on demand. The run history shows rows removed and space reclaimed.

## Kept by Reset

The run history and the audit horizon are configuration and survive Reset, like the audit trail. The daily counts are part of **Activity logs**, and the key tombstones part of **Agents, keys and permissions**. A record that only links to a removed row (the schema clears the link) stays with the link cleared, and the preview says so under **Links cleared** with counts, for example "2 leases lose their agent and task".

## API

All admin only (`403 admin_only` for members).

- `GET /api/db-health`: health, rules, backups, last check, and the run history.
- `GET /api/db-health/rules/:key/preview`: what a run of that rule would remove. Changes nothing.
- `PUT /api/db-health/rules/:key {enabled?, days?, password, totp?}`: change a rule (audited `retention.rule_set`).
- `POST /api/db-health/rules/:key/run {password, totp?}`: back up, then run the rule (audited `retention.run`).
- `POST /api/db-health/check {full?}`: run the quick or the full integrity check.
- `POST /api/db-health/compact {password, totp?, summarize_context?}`: compact the database. Pass `summarize_context: true` to summarize older context readings first.
- `GET /api/pcs/:id/remove`: the preview of Remove PC, with any reasons it is refused. Changes nothing.
- `POST /api/pcs/:id/remove {confirm, password, totp?, preview_total?}`: back up, then remove the PC (`confirm` is the PC's name; audited `pc.remove`).

### Audit browsing

Audit, Calls and Files offer cursor paging and hourly summaries. **CSV** downloads the filtered records directly from the console. The export endpoints support JSON and CSV. Keep the query stable when passing its next cursor.

- **Export.** The hub walks the list's cursor and streams up to 50,000 records a part, newest first. Each part ends with a trailer: JSON ends `"capped": true|false, "next": <cursor or null>`, CSV ends with a last line `# capped: yes|no; next: <cursor>`. Pass `next` as `cursor` for the next part. `audit.export` records the log, the format, the window (`from`, `to`), the filters, the rows sent and whether the part was capped or dropped. The old `GET /api/audit/export` (without `paged=1`) also stops at 50,000 rows; it now says so with `capped` in JSON, an `X-Audit-Capped` header, and a last `# capped` line in CSV.
- **Calls export.** Downloads from the console and `GET /api/invocations/export` use call metadata by default. The Calls view keeps its authorized detail. An administrator can pass `include=content` to export argument summaries and denied paths when needed. The export audit records whether content was included and whether a text search was used. The recorded search flag omits the search words.
- **Access logs.** Routine hub request logging records the registered route template and the HTTP method. Response logs retain the status and duration. Route parameters and query values stay out of the request entry.
- **Counts.** The hub rebuilds hourly counts in bounded batches. Each stream keeps them as long as its records: audit events by the audit rule, tool calls and file access by the Activity log rule (Settings → Database), and at most 365 days. The list's footer says where older records went: audit events to the audit archive, the others deleted by the Activity log rule. Summaries use hour-level counts. A window of 7 days or more shows a bar per day in the viewer's time zone (the `tz` the console sends). Failures leave out denied calls that would be allowed today, as the list does; the hub re-checks at most 5,000 of them per summary and marks the rest estimated. A module's own audit filter is not in the counts, so with one the summary says counts are not kept.
- **Categories.** <a id="audit-categories"></a>Every audit action has one category, listed by hand: Keys, Permissions, Sign-in & accounts, Safety, Agents & teams, Devices & sharing, Work, Vault or System (`server/src/audit/categories.ts`, `AUDIT_CATEGORIES` and `CORE_AUDIT`; a module declares its own in `auditEvents`, see [architecture.md](architecture.md)). The Audit filter and `category=<one>|<other>` select by that map, and each audit row carries its `category` and `security`. The same map marks the actions that count as a security problem (the summary's problems and the problem filter): the set the old name rule picked, plus anything the Assistant did. A record from an older release whose action is no longer in the map keeps the old name rule for that mark and has no category; an older link that names action families (`category=agent|link|team`) still matches by name. Under test, recording an action with no category throws, so a new action without one fails the suite; a running hub records it anyway and logs the miss once.
- **Page cap.** The console lists at most 500 records a visit and says so; narrow the window or the filters to see older ones.
- **Old forms.** `GET /api/audit` and `GET /api/invocations` without a window, cursor or filter answer the newest 100 rows at most (`limit` above 100 is cut to 100), and `GET /api/audit/export` without `paged=1` answers one file of at most 50,000 rows. All three old forms are removed in release 2.2.0, not before 1 March 2027. Use the window and cursor forms above.

Search walks at most 50,000 records per request and yields between batches. Measured on .5 with 3 million calls over 30 days: the Calls summary and first 50 failures answer in under 80 ms and block the event loop for no longer, and the backfill moves 2,000 records per round, 55 ms at the slowest. The Files summary over 30 days grows with the records of the window: about 0.3 to 0.45 s at 400,000 file records.

## Signed container work

The Release Manager signs work catalogs with the connector release signing key. A catalog carries a sequence and expiry. Install approved catalogs for machines whose administrator has allowed the hubs, devices and internal networks they will use. Images are pinned by digest, use a numeric non-root user and have no network by default. An approved image includes /usr/bin/timeout so work exits at its deadline while the connector is down.
