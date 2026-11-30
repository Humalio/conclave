# Modules

## Add a module to your installation

1. Build or download a trusted module for your hub version. See [public modules](https://github.com/Humalio/conclave-modules) for accounts and meeting briefs.
2. Set `CONCLAVE_MODULES_DIR` to the module directories. Use absolute paths separated by the platform’s path separator (a colon on Linux). Keep them outside the vault, data and backups, on a filesystem the hub can verify. Only the hub user or root may write there.
3. Start the hub. In **Settings → Modules**, check that it loaded and is enabled.

## Build a module

Modules run with the hub’s privileges. Back up the hub before changing a module’s storage or version. Disabling a module keeps its data. A hub with data from a missing module requires [an explicit override](architecture.md#a-modules-data-without-the-module) to start.

Each module ID must be unique. The hub checks each directory separately. Dependencies can span directories.

Each module is a subdirectory with an `index.mjs` or `index.js` entry. Export a [manifest](../server/src/modules/registry.ts) for `moduleApi: 1` as the default. A compiled entry can export `moduleApi` and a default async factory that receives `importCore(path)`.

Publish named services from `setup`. Dependents list the provider in `dependsOn` and call `requireService(provider, name)` during setup. The hub starts providers first and refuses modules with missing requirements.

Use `scopedServices` when a service acts on behalf of its consumer. Each named factory receives the consuming module's ID from the hub, and returns a port for that caller. A provider can use this ID to attribute writes and check module switches at call time. Modules are trusted code running in the hub process.

List every owned table and each SQL filename in order in the manifest. Put SQL in `migrations/`, starting at `0001_name.sql`. The hub applies it in the module’s namespace before starting the module.

Declare screen and navigation IDs in the manifest. The hub serves optional `console.js` and `console.css` under `/modules/<id>/` for modules advertised in `/api/me`. Export a console installer that uses the scoped `window.conclave` interface for screens, navigation, shared components and API calls. Match `window.conclave.moduleApi`.

## Testing installed modules

The module repositories' `build.sh` and `test.sh` use the core checkout's shared drivers. Set `CONCLAVE_CORE_DIR` when the core checkout lives outside its default sibling path.

## Console placements

Declare the surfaces the installer uses in the manifest's `placements` object.

| Placement | Installer call | Callback result |
|---|---|---|
| `sidebar: true` | `registerNav(entry)` | A declared nav entry. Set `sidebar: false` for a module without a sidebar or bottom-nav entry. |
| `projectMenu: true` | `addProjectMenuItem(callback)` | Actions with `label`, `fn(anchor)`, and optional `icon`. On team pages, `group: 'briefings'` puts an action under Meet, or under Read with `section: 'read'`. Other project screens show it in More. |
| `projectOverview: true` | `addProjectOverviewLine(callback)` | One or more rows with `label`, optional `detail` and an optional console `href`. |
| `settings: true` | `addSettingsSection(callback)` | A `label` and `mount(element)` for a section under Settings → Modules. |

Project callbacks receive `{ project, summary }`. The settings callback receives `{ modules }`. Callbacks can return a promise or return nothing to leave the surface empty. The console uses contributions only while the module is on. Declare every placement the installer calls. Undeclared placements are refused and callback failures appear in Modules. An API-only module can leave its screens and nav empty.

Declare `placements.memberRunLocation` and register `addMemberRunLocation(callback)` to add an alternative runtime to a team member's **Run location** dialog. The admin callback receives `{ team, member, reload }`. Return `{ current, busy, actions, notes }` with an optional current location, a flag that prevents permanent moves while the member is using that runtime, and any actions or notes to display. Actions supply a unique `key`, a `label`, an optional `detail` and `icon`, and a `fn(button)`. Set `changesLocation: true` for a move that must wait for an open checkout. Call `reload()` after a runtime change.

A module with its own sidebar section can include an existing Settings tab ID in its section's tabs, then call `placeSettingsTab(tab, { home, customize })`. The tab and its detail screens keep their addresses and access checks. Only one section can claim a tab. Settings shows it again when the claiming module is off.

Set `home: true` to open that tab from the section's sidebar entry. Pass a `customize` callback when moving the tab, or call `customizeSettingsTab(tab, customize)` to extend it in Settings. The callback gets the existing view and `{ screen, arg }`. It can add actions, content and event wiring, or return nothing to keep the original view. Preserve the base handlers for controls you keep. For tabs supplied by another module, declare that module as a dependency so its tab exists when you claim it.

Use `registerPcCard({ load, card, surface })` for a machine card. Without a surface it appears on the PC details page. A module that provides another machine view can call `pcCards(pcId, surface)` to render cards registered for that view. Cards are loaded for the operator while their modules are on.

For an interactive card on a PC tab, use `registerCard({ surface, load, card, mount })`. Core offers `pc.overview` for This PC, `pc.detail` for Access and `pc.compute` for Compute. The optional `mount(root, data, { reload })` callback runs after rendering. Bind controls inside `root` and call `reload()` after a change to refresh the current PC and keep its selected tab.

A screen can specify `projectRoute: 'section'` in `registerScreen`. It receives `projectId|recordId` and opens at `#project/<projectId>/section/<recordId>`. For member screens declare `placements.memberProject` with the project part. A member API route declares scope `project_part` and maps that method and pattern under `contributes.memberRoutes`. The hub checks the project grant before calling the module; see [Member access](#member-access).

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

The optional `accounts` factory receives the database and audit service. The hub enables the provider only if exactly one module declares it and the module is on. With no provider, console authentication uses the account bound to the installation's operator seat, and an agent gets no rights from a person other than the operator: not as that person's own or delegated agent, and not on a task that person or their agent handed to it or gave it to review.

While the hub has an account besides the operator's (a member, an external person or another administrator), the provider cannot be switched off, and the hub does not start unless it is loaded or the hub is told to go on with `--without users`. A database that already holds it switched off starts, and only the operator can sign in until it is on again.
