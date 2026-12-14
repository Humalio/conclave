# Modules

## Add a module to your installation

1. Build or download a trusted module for your hub version. See [public modules](https://github.com/Humalio/conclave-modules) for accounts and meeting briefs.
2. Set `CONCLAVE_MODULES_DIR` to the module directories. Use absolute paths separated by the platform’s path separator (a colon on Linux). Keep them outside the vault, data and backups, on a filesystem the hub can verify. Only the hub user or root may write there.
3. Start the hub. In **Settings → Modules**, check that it loaded and is enabled.

### A developer's hub on Windows

Windows has no owner and write bits the hub can check, so a hub on Windows refuses every folder module and says why. To try module screens on your own machine, set both:

- `HOST=127.0.0.1` (or `::1`, or `localhost`), so only this machine can reach the hub;
- `CONCLAVE_MODULES_UNSAFE_DEV=1`.

The hub then loads the modules folder without the owner and write checks, and logs one warning line at start saying so. It still refuses a folder reached through a symbolic link, one inside or around the data folder, the vault or the backups, and one with a `node_modules` above it. Anyone who can write to that folder can run code as the hub, so use this on your own machine only.

A hub that listens on any other address, including the default `0.0.0.0`, ignores the setting, logs that it did, and keeps every check. The setting is read only from the environment; no console screen or tool changes it.

## Build a module

Modules run with the hub’s privileges. Back up the hub before changing a module’s storage or version. Disabling a module keeps its data. A hub with data from a missing module requires [an explicit override](architecture.md#a-modules-data-without-the-module) to start.

Each module ID must be unique. The hub checks each directory separately. Dependencies can span directories.

Each module is a subdirectory with an `index.mjs` or `index.js` entry. Export a [manifest](../server/src/modules/registry.ts) for `moduleApi: 3` as the default. A compiled entry can export `moduleApi` and a default async factory that receives `importCore(path)`; the hub gives it `modules/api.js` and `zod` and refuses any other path.

Publish named services from `setup`. Dependents list the provider in `dependsOn` and call `requireService(provider, name)` during setup. The hub starts providers first and refuses modules with missing requirements.

Blueprint publishes a read-only `projectExternalIds` service. A module that declares `blueprint` in `dependsOn` can call `requireService('blueprint', 'projectExternalIds')` in setup. Use `list(projectId, system?)` to read `{system, id}` pairs from Project settings → External IDs. Use `findProjects(system, id)` to map an incoming record to Conclave project IDs. Multiple projects can share an external ID, so a bridge should resolve ambiguous matches before writing to a project. Agree on a system key with the integration, such as `finance` or `gitlab`. IDs are strings, including when they look like numbers.

A module can hand an agent work through `work_next`. In `setup`, register the kind's payload with `teams.itemKinds.set(kind, (ref, who) => payload | null)`, then queue items with `teams.enqueue(agentId, kind, ref, priority, trust)`. The kind is the module's own lowercase name (letters, digits and `_`). The payload's `content` is the item's text. Return null once the work has ended or is not that agent's; the item is then dropped. `enqueue` refuses a kind with no registered payload. To start the agent's turn for it, deliver a notice the connector already handles whose turn calls `work_next`, such as `{notice: 'knowledge_jobs'}` (connector 1.0.8 or newer, while the module that declares it is on). `deliver` returns null when that cannot be sent; fall back to `{notice: 'message', from: 'operator'}`, whose turn reads messages and follows the playbook.

Use `scopedServices` when a service acts on behalf of its consumer. Each named factory receives the consuming module's ID from the hub, and returns a port for that caller. A provider can use this ID to attribute writes and check module switches at call time. Modules are trusted code running in the hub process.

List every owned table and each SQL filename in order in the manifest. Put SQL in `migrations/`, starting at `0001_name.sql`. The hub applies it in the module’s namespace before starting the module and checks the contents of migrations already recorded. Use an earlier-numbered migration only when repairing a pending upgrade before a published migration runs. Check whether that migration already ran and test both upgrade paths.

Declare screen and navigation IDs in the manifest. The hub serves optional `console.js` and `console.css` under `/modules/<id>/` for modules advertised in `/api/me`. The operator's console and a member's console both load every module that `/api/me` lists. For a member, it lists the account module and the modules placed on a project part they hold. Export a console installer that uses the scoped `window.conclave` interface for screens, navigation, [building blocks](#console-building-blocks), [slots](#console-slots) and API calls. Match `window.conclave.moduleApi`.

## The module API

A module's source imports core only through the [module API](../server/src/modules/api.ts): `import { defineModule, MODULE_API, tx, type Db } from '../modules/api.js'`. Its files sit at `server/src/<id>/` when they are built or tested, so the path is the same in every module. A module imports its own files and other modules' files by their own paths. Everything else in core can change without notice.

`moduleApi` versions the module API with the manifest. Removing or renaming an export, or changing what one takes or returns, raises it, and the hub refuses modules built for the old version. Adding an export does not. Services the hub hands a module, such as `Teams` or `Keys`, are exported as types only.

A module's tests import core only through the [module test API](../server/test/moduleTestApi.ts): `import { buildApp, testConfig, adminLogin } from './moduleTestApi.js'` (`../moduleTestApi.js` from a sub-folder of `test/`). It re-exports the module API and adds the test hub, its helpers, and the core classes and values tests construct, watch or compare with. Tests import module files as `../src/<id>/<file>.js`, and other files of any module's `test/` folder by their own paths. The module test API is not versioned: module tests run against the core checkout they are tested with.

`build.sh` and `test.sh` refuse a module that imports another core file and name each import. Run the same check alone with `node <core>/server/scripts/module-imports.mjs <module checkout>...`. The core test [module-imports](../server/test/module-imports.test.ts) runs it on every module of a module test run.

## Connector contributions

A module can serve the connector on each PC. Declare these under `contributes` in the manifest; the [types](../server/src/modules/contributions.ts) describe each field. They load and switch off with the module.

- **Connector routes** (`connectorRoutes`): a list of `{ method, url, handler }`. The URL must be `/connector/v1/<module id>` or a path under it; the loader refuses any other. The hub checks the PC's app key first, as on the check-in, and refuses a key that is missing, wrong or suspended with 401. The `handler(hub, call)` gets the PC's ID, the request's `params`, `query` and `body`, `agents()` (the agents bound to this PC) and `scrub(value)` (text from the PC through the leak guard). Its result is sent as JSON. To send bytes, headers or another status, use `call.reply` and return it. A zod error answers 400 `invalid_argument`.
  - While the module is off, the route answers 404 `module_disabled`. Add `whenOff(hub, call)` to answer instead, for a route that connectors already in use keep calling.
  - `lockdown: '<sentence>'` answers 423 `lockdown` with that sentence while the PC is locked down.
  - `receipt: false` answers a PC that Disconnect suspended with the plain 401, without its cleanup receipt.
- **Check-in fields** (`checkIn`): `{ field: (hub, pc) => value }` adds `field` to every check-in answer. `pc` holds the PC's ID, its agents and whether it is locked down. The field is asked whether the module is on or off, so a module that is off can tell the PC to undo what it installed. A measure-only PC gets no module fields. A field that throws is left out.
- **Check-in switches** (`checkInSwitches`): `{ fields: ['<word>_opt_in'], report(kit, machineId, values) }` takes the PC user's switches for the module from the check-in report, which core keeps none of ([connector.md](connector.md), "Check-in"). `report` runs in the check-in's transaction with `null` for a switch the report left out; an error is logged and never fails the check-in. A switch core or another module already declares refuses the module.
- **Channel targets** (`channelTargets`): `{ kind: { describe, refusal, commit, maxBytes, fileMax } }` takes files from an agent's PC through a data channel. The module's tool opens the channel with `openedWith: kind` and its record ID as the target. `refusal(hub, channel)` is checked before each chunk and again before the files are stored. `commit(hub, channel, files)` stores the scanned files and returns the channel's result. `describe(target)` names the destination in `channel_status`. While the module is off, an upload is refused with `module_disabled`.
- **Tool listing** (`listsTools(hub, agentId)`): return false to leave the module's tools out of that agent's tool list. Calls are checked as usual. An error lists them.
- **Notices**: declare every notice kind the module sends under `notices`. A notice that wakes an agent needs `minConnector`. Use `anyConnector: true` only for a notice that was core's before it moved into a module, so connectors already in use take it.

Core keeps its own check-in fields, channel kinds and notice kinds. The loader refuses a module that declares one of them.

## Testing installed modules

The module repositories' `build.sh` and `test.sh` use the core checkout's shared drivers (`server/scripts/build-folder-modules.mjs` and `test-folder-modules.mjs`). Set `CONCLAVE_CORE_DIR` when the core checkout lives outside its default sibling path. The test run serves a module's `console.js` and `console.css` exactly as the folder loader does.

Two settings name module folders, and both are native path lists, read the same way as the hub reads `CONCLAVE_MODULES_DIR`: one folder or several, separated by the platform's path separator.

| Setting | Names | Read by |
|---|---|---|
| `CONCLAVE_MODULES_DIR` | Folders of built modules. | The hub, `sync-docs.mjs` and the demo story. |
| `CONCLAVE_MODULE_SOURCE_DIRS` | Source checkouts to test together. | `test.sh`. |

## Documentation

A module's guide lives in its `docs/` folder, and `build.sh` copies it into the built module. `node server/scripts/sync-docs.mjs <vault-directory>` copies the core docs and the docs of every module in `CONCLAVE_MODULES_DIR` (all its folders) into the vault's `Conclave documentation` folder, under `Core` and `Modules/<id>`. A folder it cannot read is skipped, and when two folders hold the same module id the first one is copied.

## Data a module leaves behind

A module's tables stay when the module is switched off or is not loaded, and core keeps working around them. These are the conventions core relies on, so a module's data follows them:

- **Stored files.** A table that keeps a stored file names its hash in a column called `blob_hash`. Blob clean-up reads every table with that column, loaded module or not, so a file a module's rows still name is never deleted. A hash kept only inside JSON or text is not seen.
- **Reset.** A module that names a `resetPart` has its `tables` removed when that part is reset, and `afterReset(db, parts)` runs once afterwards. If the hook throws, the reset still finishes and the answer and the audit event list the module under `hook_failures`. Each start records what every loaded module owns and its reset part. When a module is not loaded but its data is kept (the hub started with `--without`), a reset of its part removes those tables too, including records no foreign key ties to a PC, such as public keys and use history, and the preview says how many records of which module go. A module recorded before its reset part was kept leaves its tables until it has been loaded once. A record that links to a removed row through `ON DELETE SET NULL` stays, and the database clears the link; the preview names those links with counts under **Links cleared**, for example "2 leases lose their agent and task" (the plan's `cleared`). A module names its tables for that line with `resetNames` (`{ table: [singular, plural] }`); without it the line uses the module's name when the module is not loaded, otherwise the table's own name.
- **Work on this machine.** `machineWork.rows(db, machine, since)` adds the module's rows to a PC page's Work on this machine card (docs/connector.md): its open work on that machine and what ended since `since`, as ids (`agent_id`, `team_id`, `task_id`) with `source` (`hold` or `lease`), `what`, `started_at`, `reported_at`, `ends_at` with `ends` (`about` for an estimate, `fixed` for an end the module enforces) and `ended_at`; core looks up the labels. `machineWork.resolve(db, name, team)` returns the machine id for a name core does not know, such as an SSH alias, for an agent of that team, and applies the module's own rule on which teams may. Both answer at once; a hook that throws or returns a promise is reported like any other and adds nothing.
- **Removing a PC.** `pcStorage.followsRemoval` lists the tables that follow a removed PC. Records of a module that is not loaded block the removal, because only that module may delete them, and the refusal names the module to load.

### Module data parked by core

Core tables hold only what core itself uses. When a core migration takes a column out of a core table because a module owns what it means, the values are not lost: the migration keeps each value that differs from the column's default in `module_parking`, by table, row key and column, under the module that will adopt it, and then drops the column. The owning module's next migration copies the parked values into its own tables and deletes its parked rows.

- **Core migration 0234** parks, for **Users**, an account's role, external flag, organisation and end date; an agent's owner; a checkout's delegate; whether a project's board is shared with members; which audit events a member did; and the owners of vault folders and vault readers. For **Ideas** it parks the idea a task came from. Users migration 0002 and Ideas migration 0003 adopt them.
- **Core migration 0235** parks, for **Hardware**, each PC's measuring switch from its connector report ([connector](connector.md)). Hardware migration 0008 adopts it.
- **Core migration 0238** parks, for **Users**, the owner a task came from (the person whose agent wrote its text). Users migration 0003 adopts it. Core asks for it through People (`taskOrigin`, `setTaskOrigin`); core alone records none, since every agent is the operator's. Users migration 0002 removes every value still parked for Users, so a hub must have run 0002 before it takes 0238, or it loses those owners (their count goes into the audit log).
- **Adopting.** A module adopts a value only while the row it belongs to, and the account it names where its table has a foreign key to accounts, still exists. It counts the rest in one `module.parked_dropped` audit event (`rows`), and removes all of its parked rows either way.
- **Starting.** After core migrates, a start is refused while a module that is not loaded has parked values, with the same message as for [a module's data without the module](architecture.md#a-modules-data-without-the-module). `--without <module>` starts the hub anyway: the values stay parked until the module is loaded. A module's switch from a connector report (a `connector_reports` column named `<word>_opt_in`, such as the measuring switch) never holds a start: a hub must not refuse to start over a preference. Those values stay parked too, and the server log gets one line for each module that is not loaded and has only such values. Core alone treats what was parked as not there: the operator owns every agent, no account is a member, no board is shared and no task names another owner.
- **Going back.** A hub that ran such a migration cannot be opened by an older release, which would look for the dropped columns. The way back is the backup taken before the upgrade ([operations](operations.md#going-back-after-an-upgrade)).

## Console placements

Declare the surfaces the installer uses in the manifest's `placements` object.

| Placement | Installer call | Callback result |
|---|---|---|
| `sidebar: true` | `registerNav(entry)` | A declared nav entry. Set `sidebar: false` for a module without a sidebar or bottom-nav entry. |
| `projectMenu: true` | `addProjectMenuItem(callback)` | Actions with `label`, `fn(anchor)`, and optional `icon`. On team pages, `group: 'briefings'` puts an action in the Meetings popup, under its Meetings group. Other project screens show it in More. |
| `projectOverview: true` | `addProjectOverviewLine(callback)` | One or more rows with `label`, optional `detail` and an optional console `href`. |
| `settings: true` | `addSettingsSection(callback)` | A `label` and `mount(element)` for a section under Settings → Modules. |

Project callbacks receive `{ project, summary }`. The settings callback receives `{ modules }`. Callbacks can return a promise or return nothing to leave the surface empty. The console shows only rows whose fields have the types above (text for `label`, `detail`, `href`, `icon` and `group`, a function for `fn` and `mount`, an array for `actions` and `notes`); a row that does not is left out and the module appears in Modules with the problem. The console uses contributions only while the module is on. Declare every placement the installer calls. Undeclared placements are refused and callback failures appear in Modules. An API-only module can leave its screens and nav empty.

Declare `placements.memberRunLocation` and register `addMemberRunLocation(callback)` to add an alternative runtime to a team member's **Run location** dialog. The admin callback receives `{ team, member, reload }`. Return `{ current, busy, actions, notes }` with an optional current location, a flag that prevents permanent moves while the member is using that runtime, and any actions or notes to display. Actions supply a unique `key`, a `label`, an optional `detail` and `icon`, and a `fn(button)`. Set `changesLocation: true` for a move that must wait for an open checkout. Call `reload()` after a runtime change.

A module with its own sidebar section can include an existing Settings tab ID in its section's tabs, then call `placeSettingsTab(tab, { home, customize })`. The tab and its detail screens keep their addresses and access checks. Only one section can claim a tab. Settings shows it again when the claiming module is off.

Set `home: true` to open that tab from the section's sidebar entry. Pass a `customize` callback when moving the tab, or call `customizeSettingsTab(tab, customize)` to extend it in Settings. The callback gets the existing view and `{ screen, arg }`. It can add actions, content and event wiring, or return nothing to keep the original view. Preserve the base handlers for controls you keep. For tabs supplied by another module, declare that module as a dependency so its tab exists when you claim it.

Use `registerPcCard({ load, card, surface })` for a machine card. Without a surface it appears on the PC details page. A module that provides another machine view can call `pcCards(pcId, surface)` to render cards registered for that view. Cards are loaded for the operator while their modules are on.

For an interactive card on a PC tab, use `registerCard({ surface, load, card, mount })`. Core offers `pc.overview` for This PC, `pc.detail` for Access and `pc.compute` for Compute. `pc.tiles` adds tiles to the row under This PC's header card, after the Connector tile: return one or more `pcTile(…)` per card, with `go` set to the PC tab the tile opens, such as `'compute'`. The optional `mount(root, data, { reload })` callback runs after rendering. Bind controls inside `root` and call `reload()` after a change to refresh the current PC and keep its selected tab.

A screen can specify `projectRoute: 'section'` in `registerScreen`. It receives `projectId|recordId` and opens at `#project/<projectId>/section/<recordId>`. For member screens declare `placements.memberProject` with the project part. A member API route declares scope `project_part` and maps that method and pattern under `contributes.memberRoutes`. The hub checks the project grant before calling the module; see [Member access](#member-access).

## Console building blocks

The installer's `components` object holds the console's generic building blocks, listed below. Use them so a module screen looks and behaves like the rest of the console ([design guidelines](design-guidelines.md)). Anything that belongs to one module lives in that module's `console.js`. A module may use only the blocks in this list. The [components test](../server/test/console-components.test.ts) checks that the console hands out exactly this list, and each module repository checks its own `console.js` against it.

The list and the [slots](#console-slots) belong to console interface version 1 (`CONSOLE_API` in server/src/modules/registry.ts, sent to the console as `console_api`; separate from `MODULE_API`). Adding a building block or a slot keeps the version. Removing or changing one raises `CONSOLE_API`.

| Building block | What it does |
|---|---|
| `esc(text)` | Escapes text for HTML. |
| `ic(name, cls)` | An icon from the console's sprite. |
| `cap(text)` | The text with a capital first letter. |
| `plural(n, word, words)` | `1 task`, `2 tasks`. |
| `andList(words)` | `a, b and c`. |
| `MON` | Short month names, January first. |
| `day(time)` | The UTC date as `YYYY-MM-DD`. |
| `dt(time)` | Day, month and time, for a timestamp. |
| `planDate(time)` | Day and month, with the year when it is not this year. |
| `ago(time)` | How long ago, as `5m` or `3d`. |
| `left(time)` | How long until, as `5m` or `3d`. |
| `taSize(bytes)` | A file size as `B`, `KB` or `MB`. |
| `taB64(buffer)` | An `ArrayBuffer` as base64, for an upload. |
| `msgPre(markdown, n)` | A plain one-line preview of Markdown text, at most `n` characters, not escaped. |
| `mdClip(markdown)` | Markdown as safe HTML, as everywhere else in the console. A very long text shows its first part and Show the whole text. |
| `raw(html)` | Marks trusted markup for `row` and `txt`. |
| `txt(value)` | Escaped text, or the markup of a `raw` value. |
| `row({ lead, title, meta, trail, chev, href, attrs, cls, … })` | A list row. |
| `dz(icon, title, meta, button)` | A danger-zone row. |
| `kd(title, right)` | A card header with an optional action. |
| `overline(text, count, extra)` | A section overline with an optional count. |
| `pill(label, tone)` | A status pill. |
| `info(text)` | An info button with its tooltip. |
| `none(icon, label, ok, action)` | An empty state. |
| `noneQ(icon, label, inputId)` | The empty state of a search, with Clear search. |
| `vnote(html)` | A note line. |
| `vtools(html)` | A toolbar row. |
| `codeBox(text, big)` | Monospaced text with a Copy button. |
| `moreBtn()` | The header's More actions button. |
| `filterBtn(id, count, label)` | A Filters button with its count. |
| `deliveryLine(message)` | The delivery line under a message sent to an agent: sent, delivered, seen, working or answered. |
| `pcTile(label, value, tone, sub, go)` | A tile in This PC's tile row: a small label, a value (tone `ok`, `warn` or `bad` colours it), one line under it, and with `go` a button that opens that PC tab. |
| `selField(id, label, items, current)` | A labelled select. |
| `agentPicker({ id, agents, value, extra, label })`, `agentPickerSet(id, { agents, extra, value })` | A select of agents: each shows its app's logo (Claude Code, Codex, Hermes, or a plain one), its name and its model's short name as a chip (left out when unknown), under its team. `agents` is `[{ id, label, name, client, model, team_name }]`; `extra` holds the choices before them, `[{ value, label, note, icon }]`. The form reads the choice from the hidden input `#id`, whose change event fires on a choice. The list is a listbox: arrow keys, Enter, Esc and type-ahead. It opens under the button, or as a bottom sheet on a phone. `agentPickerSet` draws it again after its agents or value changed. |
| `fbArea(id, label, max, rows)` | A labelled text area. |
| `fbVal(sheet, id)` | A field's trimmed value. |
| `fieldErr(input, message)` | Shows a field's error until the person types. |
| `switchBtn(label, on, attrs)` | A switch. |
| `flipSwitch(button)` | Turns a switch over and returns its new state. |
| `arm(button, fn, label)` | A button that asks for a second press before `fn` runs. |
| `confirmOnce(sheet, id, label)` | The first press of a sheet's button only relabels it. Returns true on the second. |
| `onceArm(element, what)` | Asks before leaving a shown-once secret that was not copied. |
| `onSearch(input, fn, ms)` | Runs `fn` after a pause in typing. |
| `chipSearch(options)`, `csrchFit(form)`, `csrchMark(form)` | The search box with filter chips. |
| `tipIcons(root)` | Gives icon buttons their tooltip. |
| `openSheet({ title, html, anchor, onClose, guard, … })` | Opens a sheet or dialog. |
| `closeSheet(force)` | Closes it. |
| `fbSheet({ title, fields, label, anchor, onGo, … })` | A form sheet with a main button. `onGo` returns an error text to keep it open. |
| `dbhSheet({ title, body, go, goLabel, bad, … })` | A sheet that asks for the operator's password, and their code if they use two-factor, before `go`. |
| `toast(text, bad, action)` | A short message. |
| `undo(text, fn)` | A message with Undo. |
| `taFrame(button)` | Opens or closes the locked preview frame of a mockup. |
| `$(selector, root)`, `$$(selector, root)` | `querySelector` and `querySelectorAll` (as an array). |
| `post(path, body)` | POST to the hub's API. Use the installer's `api` for other methods. |
| `run(fn)` | Runs `fn` and shows a failure as a toast. |
| `usProjects()` | The projects, or an empty list. |
| `prjTakesTeam(project)` | Whether a project can take another team. |
| `routeOf(screen, arg)` | A screen's console address. |
| `go(screen, arg)`, `openD(screen, arg)` | Opens a screen. |
| `reopen()`, `refresh()` | Draws the current screen again, or reloads the console's data. |

## Console slots

A slot is a named place that core draws. One module fills it with `fillSlot(name, value)` in its installer. While that module is off, core draws nothing there. The console refuses an unknown slot name, and a slot that another module has filled.

| Slot | Value | Where core draws it |
|---|---|---|
| `project.people` | `{ mount(element, projectId), sheet(projectId), pickProject(), inviteAgent() }` | The People card on a project's Foundation and in its settings, Invite someone on the project menu, and Someone to a project under Add. `inviteAgent`, when given, opens the sheet behind Someone else's agent under Add. While it is filled, core also shows people elsewhere, such as agent owners and the person filter in Audit. |
| `vault.share` | `(path, anchor, done)` | Grant folder access on a vault folder, with the path relative to the vault. Call `done()` after a change. |
| `team.approvals` | `{ load(team), card(team, data, ui), bind(team, data, ui) }` | A card after the Team card in a team's Settings. `load` reads what the card needs; core hands it back as `data.appr`, or `null` if it failed. `ui` holds core's team settings pieces: `tsCard`, `tsTag`, `tmgBtn`, `actionName`, `initials` and `reopen()`. |
| `team.board` | `{ label, tip }` | A switch in a team's Workflow settings, while the team is in a project. It sets the team's `board_shared`. |
| `people.labels` | `{ auditCategory, actor(name), author(name), reviewer, acts, auditSentences, personKind }` | The words core uses for the module's people: an Audit category (`[value, label]`), an actor in Audit, a Blueprint author, the reviewer of a task with no reviewer agent, the vault revision author whose stored kind is `personKind`, and audit sentences by action. `acts` is `{ kind, query, label }`: a filter on one person's acts in Audit, its query string and its chip. |
| `agent.delegate` | `{ load(agentId), badge(state), row(state, ui), actions(agent, state, reopen, ui) }` | The agent page: a tag after the title, a row on the Status card, and items on the agent's menu. `load` returns the state core passes to the others, or `null`. `ui` holds `kv`, `clients()`, `permNames`, `pcs()` and `meId`. |
| `agent.owner` | `{ can(user), section(owners), grants(user, root) }` | The Works for section of a vault agent's onboarding request: the people `can` accepts, the picker (`#obVo`), and the picked person's folders. Without it, a vault agent request has no one to work for and is denied. |
| `member.home` | `{ load(), html(list), act(kind, id) }` | The top of a member's Home. `load` returns what waits for the member (a member with something there lands on Home rather than Vault), and `html` draws it as cards. A click on an element with `data-mu-home="<kind>"` and `data-id` calls `act(kind, id)`; call `redraw()` after a change. |

## Member access

The hub decides what a console member reaches before any module code runs.

- A route a module declares `project_part` answers a member only when their access to that project includes the part the route names. A member without the part, an external member without it and a member whose access was removed get `403 admin_only`, from the next call on. A disabled account's session ends.
- Every other route a module has under `/api/projects/` is the operator's: members get `403 admin_only`.
- A module is refused if it declares a project route `self`, or `project_part` without naming its part.
- A folder module's `routes.hub` may not use a path under `/api`. Only `routes.admin` routes carry the console's sign-in and member checks.
- For a member, `/api/me` names, and `/modules/<id>/` serves, only the account provider and the modules placed on a part the member holds in some project.

An external member's grant opens the same module routes as any member's. The [denial matrix](../server/test/module-member-denials.test.ts) runs these refusals on every module project route the hub has loaded. It needs the account provider, so it runs in a [module test run](#testing-installed-modules) that includes it.

Declare card slots in `cardSurfaces.offers` and contributions in `cardSurfaces.uses`. A contribution calls `registerCard({ surface, load, card })`. The surface owner calls `renderCards(surface, recordId)` with the ID of the record on its page. The folder loader refuses contributions to surfaces with no provider.

## Account provider

The optional `accounts` factory receives the database and audit service and returns a **People** service ([modules/people.ts](../server/src/modules/people.ts)). Core and other modules ask People, never the account tables, who a person is and what they reach:

- **Who.** `row`, `displayName` and `projectPeople` describe an account and the people of a project. Meetings, for example, names a chat sender through `displayName`.
- **What they reach.** `memberScope(id, external)` returns a `PersonScope`: the projects, parts, teams, agents, rooms and vault folders the person holds, and the checks built on them (`has`, `canSee`, `canWrite`, `mayExportFile`). The console's auth hook builds one on every call, so a revoked grant applies to the next one.
- **Which routes.** `readyRoutes` is the set of `filtered` and `routed` routes the provider opens to members. Any other route answers a member `403 admin_only`.

Core ships `OperatorPeople`, the single-operator implementation. It knows the operator's account only: every scope is empty (`NoScope`) and `readyRoutes` is empty, and every change that needs another person is refused with "This hub has only the operator's account. Install and switch on the Users module to add other people." It stores nothing about people: every account is an administrator, the operator owns every agent, and no checkout has a delegate. Core reads these facts only through People, as values (`facts`, `agentOwner`) or as SQL fragments (`sql`) for its own queries, so the provider keeps them in its own tables. The Users module extends it with members, external people, the people who approve for a team ([Team approvals](#team-approvals)), folder delegation, invitations and the shared task board, which it registers itself.

The hub enables the provider only if exactly one module declares it and the module is on. With no provider, console authentication uses the account bound to the installation's operator seat, and an agent gets no rights from a person other than the operator: not as that person's own or delegated agent, and not on a task that person or their agent handed to it or gave it to review.

While the hub has an account besides the operator's (a member, an external person or another administrator), the provider cannot be switched off, and the hub does not start unless it is loaded or the hub is told to go on with `--without users`. A database that already holds it switched off starts, and only the operator can sign in until it is on again.

### Team approvals

Some acts on a team can belong to a person other than the operator: answering a team's question, approving an access request, reviewing a task no agent can review, deciding a Blueprint proposal, starting a draft team, or asking for a report. Core does not decide who that is. It asks the **TeamApprovals** hook ([modules/people.ts](../server/src/modules/people.ts)), which the account provider makes once at the hub's start (`People.approvals(kit)`):

- **Who approves.** `approversFor`, `activeApprovers`, `isApprover` and `approverTeams` name the people who approve for a team, and the teams a person approves for.
- **Routing.** `routed` records where a new question went. `requestsFor`, `withinCeiling` and `mayApproveRequest` route access requests.
- **The actor.** `act(actor, member, teamId)` returns the actor a routed act is recorded with. Its `via` and `via_team` go into the audit details. A person who may see the item but not approve it gets `refusal(message)`, a 403 error with the provider's own code.
- **Words.** `noun` is what the provider calls such a person. Core builds every text that names one from it (`anA`, `capFirst`), so it names no role of its own.
- **The person's view.** `personView(userId)` adds the provider's fields to `GET /api/me`. The member console shows `role_label` as the person's role on Account, else "Member".

Routes that only such a person reaches are declared with scope `routed` ([scopes.ts](../server/src/admin/scopes.ts)). The provider opens them through `readyRoutes`.

The module API has what a provider needs for its answer: the hook's types, `approvalsOf`, `StatusError` for its refusal, `CEILING_ACTIONS` (the vault actions an access-request ceiling may hold) and the access-request helpers. `CollabRole` stays there as another name for `PersonRole`, the name interface 2 used.

With core alone, `OperatorPeople.approvals` returns `OPERATOR_APPROVALS`. Nobody approves for a team, so the operator decides everything. A routed act by anyone else is refused with `403 operator_only`, and `noun` is "approver". The Users module returns its deciders, with the stored and wire strings it has always used: `via: 'decider'`, `403 not_decider`, `decider_teams` and `deciding_now` in `/api/me`, and its `escalate` upkeep job. Two more provider fields keep stored names in the provider: `boardAudit`, the audit action for the shared task board switch (core's project field is `board_shared`), and `personKind`, the stored kind of a person other than the operator (vault revisions' `author_kind`, the details of their Blueprint writes).

### Agent links

A PC can join on a link the provider made for someone other than the operator, such as the Users module's invites. Core does not know about such links. It asks the **AgentLinks** hook ([onboarding/agentLinks.ts](../server/src/onboarding/agentLinks.ts)), which the account provider makes once at the hub's start (`People.agentLinks(kit)`):

- **Pairing.** `paired(pcId)` answers `POST /connector/v1/pair` for a PC whose code came from a link: its `code_kind` and what it names. `null` is a code from Add PC (`code_kind: 'pc'`).
- **Choices.** `choices(app)` answers `GET /onboard/choices` for a linked PC. `null` lists the projects and teams, as for a PC the operator added.
- **Requests.** `requestRefusal(app)` is the sentence that refuses a linked PC's own requests, or `null`. The join itself is the provider's onboarding request (`contributes.onboardingRequests`).
- **Checkouts.** `pcOwner(pcId)` names the person a linked PC joined for, so a checkout can move their agent.

The kit (`AgentLinksKit`) holds what a link needs from onboarding, so the link's records, rules, texts and audit events stay in the provider: the folder checks (`foldersIn`, `ceiling`, `ownerFolders`, `teamCheckedOut`), the PC record, its key and codes (`newPc`, `pcKey`, `newPcKey`, `revokeCodes`, `newCode`, `codePaired`), `requireCapability`, the request's `history`, `changed` and `statusView`, and `fileJoin`, which creates the agent, delegates its folders within the owner's grants and files the approved `add_agents` request with its one slot. A PC record a link made is held while its provider is off: pairing, onboarding requests and checkouts refuse it (`Onboarding.retainedLinkPc`).

With core alone, `OperatorPeople.agentLinks` returns `NO_AGENT_LINKS`. No code is a link, so Add PC and its one prompt are the only onboarding. The Users module answers with its invites, with the stored and wire strings it has always used: `code_kind: 'invite'`, `409 invite_refused`, the `onboarding.invite_*` audit events and the `onboarding_invites` table. Module interface 3 removed `People.invites`, `People.mayRedeem`, `InviteRow` and `InviteRecords`: the invite records and their routes are the Users module's own.

[core-names.test.ts](../server/test/core-names.test.ts) checks that core's own server code names no such role.
