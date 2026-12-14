# Getting started

Try the sample investigation on your computer, or deploy your own hub and connect a team.

To try the console as a new installation first, open the [fresh demo and setup tour](showcase.md#demo-mode).

## Try the Early Echo demo

Investigate a fictional case with a sample team and vault.

1. Install Node.js 26 or later and get this repository: `git clone https://github.com/humalio/Conclave.git`, or download it as a ZIP from https://github.com/humalio/Conclave. Open a terminal in the repository folder and run:

   ```text
   cd server
   npm ci
   ```

2. Enable the **Replay** controls and start a local demo hub. Leave this terminal running.

   **macOS and Linux**

   ```bash
   DEMO_MODE=1 npm run dev:hub
   ```

   **Windows PowerShell**

   ```powershell
   $env:DEMO_MODE = '1'
   npm run dev:hub
   ```

3. Open <http://127.0.0.1:8099/>. The terminal shows where to find the generated sign-in details in the checkout's `.dev/hub.env` file.
4. Open **Explore the case** and choose **Replay through Act 3** to investigate the first clues. To reach the team handoff, use **Replay** and let the story run through Act 5.

Replay replaces the demo’s copied vault and data. Use [container deployment](#container-deployment) to connect real PCs over HTTPS. See [replay options](showcase.md#demo-mode) or read the [case board](../eval/vault/Case%20Command/Case%20board.md).

## Container deployment

On Linux, WSL, macOS or Windows with Git Bash, start Docker and wait for it to be ready. Get the repository (`git clone https://github.com/humalio/Conclave.git`) and run from its root:

```bash
deploy/setup.sh
```

The script asks for your vault and network mode, starts the hub, and checks its advertised URL. The initial login is in `.env.first-login`. Open it locally, save the password in your password manager, and remove the file after signing in. The script removes the bootstrap password from `.env` after creating the account. Use `--yes` for the default empty vault and same-PC HTTPS. See [the first-run guide](first-run.md) to set up a connector and verify a task.

| Mode | Command | Console | MCP endpoint |
|---|---|---|---|
| This PC with a connector | `deploy/setup.sh --vault ~/Notes --mode local` | `https://localhost:8443` | `https://localhost:8443/mcp` |
| HTTP console and MCP only | `deploy/setup.sh --vault ~/Notes --mode http` | `http://localhost:8080` | `http://localhost:8080/mcp` |
| Your network | `deploy/setup.sh --vault ~/Notes --mode lan --host hub.example.internal` | `https://hub.example.internal:8443` | `https://hub.example.internal:8443/mcp` |
| Public domain | `deploy/setup.sh --vault /srv/notes --mode domain --host hub.example.com --email you@example.com` | `https://hub.example.com` | `https://hub.example.com/mcp` |

- **Vault.** Use any writable folder, including an Obsidian vault. Use `--demo` to copy the [sample vault](showcase.md) to `./vault`. Git Bash writes a Windows drive path and uses container UID/GID 1000. On Unix, the script uses your UID and GID.
- **Local.** This is the default. It binds Caddy to loopback, exports its CA, and configures the hub for pinned HTTPS. Trust the CA in your browser, sign in, and choose **New → Connect a PC**. Paste the generated prompt into the agent on the same PC. Keep `PUBLIC_URL` on localhost for this mode.
- **LAN.** Use a name or address the client PCs can reach. The setup exports and pins Caddy's CA. [Trust the CA](#trusting-the-lan-certificate) in each browser that opens the console. Plain HTTP on port 8080 supports legacy MCP and bridge clients and sends credentials and files unencrypted. Set `HTTPS_BIND` in `.env` to restrict the published Caddy ports to a specific IPv4 interface.
- **Domain.** Point DNS at the host and open ports 80 and 443. Caddy obtains and renews the certificate.
- **HTTP.** This is for the console and direct MCP on this PC. **Add PC** requires HTTPS. Older installations using `http://localhost:8080` can switch modes by backing up `.env`, keeping the existing `KEY_PEPPER` and data, and adding the same-PC HTTPS settings from [`.env.example`](../.env.example). Set `HTTPS_MODE=lan`, `HUB_HOST=localhost`, `HTTPS_BIND=127.0.0.1`, `HTTP_PORT=8080`, `HTTPS_PORT=8443`, and `PUBLIC_URL=https://localhost:8443`. Enable the Compose overlay and follow the manual CA export below.

After an interrupted setup, use `deploy/setup.sh --resume` to keep your data, configuration and keys. The script only allows `--force` before an admin login or database exists. For daily operation use `docker compose up -d --build`, `docker compose logs -f` and `docker compose down`. To configure by hand instead, copy [`.env.example`](../.env.example) to `.env`. HTTPS is enabled by its `COMPOSE_FILE` and `HTTPS_*` lines. Remove `ADMIN_PASSWORD` once you can sign in.

To clear hub data, open **Settings → Database → Danger zone → Delete hub data** (admins only). Review what will be removed, and under **Links cleared** the records that stay but lose a link to something removed, then confirm with `RESET`, your password and a two-factor code if enrolled. A full backup must succeed before reset. See [what reset keeps](operations.md#kept-by-reset).

Check `/health` and confirm that MCP rejects an unauthenticated request. Back up the database, blobs, vault and configuration together. Keep `KEY_PEPPER` with the backup. Changing it invalidates existing keys. The hub verifies applied migration checksums during startup. See [Backups](operations.md#backups) and [server settings](../server/src/config.ts).

The hub also writes read-only Markdown copies of its records (checkouts, teams, sessions, reviews, decisions) into the vault folder `99 Conclave/`, so you can read them in Obsidian. Agents cannot write there. Turn it off in **Settings → Vault → Hub folder**; see [vault](vault.md#the-hubs-folder-99-conclave).

To [connect a PC](onboarding.md#with-the-conclave-connector), set `PUBLIC_URL` to the hub’s HTTPS address and follow [Certificates](#certificates). Behind a proxy, set `TRUST_PROXY` to that proxy’s address or subnet. Without it, pairing can fail with HTTP 426.

### Modules from a folder

Mount a trusted module directory read-only, for example `/srv/conclave/modules:/modules:ro`, and set `CONCLAVE_MODULES_DIR=/modules`. Keep the mount outside `/app` and follow the [ownership and install rules](modules.md#add-a-module-to-your-installation).

### Upgrading the hub schema

The build and hub startup check the core SQL files against the checked-in migration manifest. When adding a core migration, run `npm run migrations:manifest` in `server/` and review the manifest diff alongside the new SQL.

A fresh hub starts at core schema 230. Modules manage their own tables and migration ledgers.

Keep a coordinated backup of the database, vault, blobs and configuration before upgrading. Restore with a version that supports the backup's schema. A release refuses a database that a newer release migrated and changes nothing; the way back is that backup ([operations](operations.md#going-back-after-an-upgrade)).

A database from release 2.0.0 (core schema 225) upgrades in place on the first start. Schema 230 is the same schema, so the hub converts only the migration ledger: it checks the database's integrity and foreign keys, the recorded 2.0.0 migrations 0212 to 0225 and their checksums, and every core table, index and trigger against `0230_core_baseline.sql`. When all of them match, it replaces the core ledger rows with one row for 0230 in a single transaction, then applies the later migrations as usual. A hub that reached 2.0.0 through the 1.0 releases has its `tasks` columns in another order; a table that differs only in that order is rebuilt in the same transaction with the baseline's definition, keeping every row, so its schema then equals a fresh hub's. Module tables and their ledger rows stay as they are. If anything differs, the hub refuses to start, lists what differs, and changes nothing. After the conversion, release 2.0.0 no longer opens the database, so a rollback means restoring the backup taken before the upgrade.

Databases older than release 2.0.0 must be opened with release 2.0.0 first.

### Lost two-factor device

If you lose the authenticator for the operator account, reset its two-factor sign-in from the host. The hub must be stopped:

```
docker compose stop agent-hub
docker compose run --rm agent-hub node dist/setup/resetTwoFactor.js
docker compose start agent-hub
```

The command clears the operator account's authenticator, signs that account out everywhere and records `user.totp_reset` in the audit trail. Your password stays the same. Sign in with it, and the console asks you to set up a new authenticator. The command changes no other account and does not upgrade the database. Outside Docker, run `node dist/setup/resetTwoFactor.js` in `server/` with `DATA_DIR` set to the hub's data folder. A person with another account who loses their device asks the operator, who resets it in the Users module.

### Trusting the LAN certificate

1. Setup saves the public root certificate as `data/hub-ca.pem` in local and LAN modes. For a manual setup or `--no-start`, start the Compose stack and export the certificate using one of these commands. Copy the file to the client machines that need it.

   PowerShell, Linux or macOS:

   ```sh
   docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./data/hub-ca.pem
   ```

   Git Bash on Windows:

   ```bash
   MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./data/hub-ca.pem
   ```

   For a manual setup, set `CA_CERT_FILE=/data/hub-ca.pem` and `PUBLIC_URL` to the HTTPS address in `.env`, then recreate the hub with `docker compose up -d --force-recreate agent-hub`.
2. Add it to the system store, for browsers and most tools:
   - Windows: `certutil -user -addstore Root data/hub-ca.pem`
   - macOS: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain data/hub-ca.pem`
   - Linux: `sudo cp data/hub-ca.pem /usr/local/share/ca-certificates/conclave-hub.crt && sudo update-ca-certificates`
3. Use `https://<host>:8443/mcp` for direct MCP. For Node.js clients, set `NODE_EXTRA_CA_CERTS` to the absolute path of the copied PEM if needed. The Conclave connector independently downloads and pins the CA when it pairs.

Plain HTTP is available for direct clients on a trusted network. The connector pairs and connects only over HTTPS; use HTTPS for any connection to a hub on another machine.

## Certificates

The connector verifies the hub certificate before sending its pairing code.

- **Public (automatic).** Give the hub a certificate from a public authority (for example Let's Encrypt, which the HTTPS compose profile with a real domain gets for you) and leave `CA_CERT_FILE` empty. The Add PC prompt has no `--ca`. The PC trusts only the public authorities it ships with. Nothing extra is installed on the PC, and the PC's own settings (`NODE_EXTRA_CA_CERTS`, the system store) are not used.
- **Private (pinned).** Set `CA_CERT_FILE` to your own CA's root certificate (one certificate, PEM). The prompt carries `--ca <fingerprint>` and the PC trusts only that CA, never the public authorities. Use this for a LAN hub or a company CA.

The mode is fixed when a PC is paired and is never guessed later: a PC paired with a pinned CA never falls back to the public authorities, and a PC paired in Public mode never accepts a private CA. To change a PC's mode, pair it again from a new prompt; the connector asks for confirmation and replaces the old record.

The hub checks its own certificate at start and every 6 hours. If the certificate is not trusted by the public authorities and no CA is set, Add PC makes no prompt and says why; the console's For awareness list warns when the certificate is not trusted or ends within 14 days. If the hub cannot reach itself to check (a network failure rather than a certificate error), Add PC still gives the Public prompt with a note, and the PC does the real check.

To limit who may issue certificates for your domain, add a CAA record at your DNS provider, for example `example.com. CAA 0 issue "letsencrypt.org"`. `conclave check` on a PC shows which mode its hub uses.

## Verification

In `server/`, run `npm run typecheck`, `npm run build`, and `npm test`. `npm test` (`scripts/test-full.mjs`) runs vitest and then the connector client's tests (`npm run test:helper`, `node --test` through `scripts/test-helper.mjs`, on Windows too). The helper tests run whatever vitest's result is, so a failure there is never hidden behind a known vitest failure. The run ends with one summary line for each, and fails when either failed. Arguments go to vitest (`npm test -- test/foo.test.ts`), and the helper tests still run in full; `npm run test:helper` runs them alone. The helper finds its tests itself: every `*.test.mjs` under `deploy/`, with no list to keep up to date. A `*.test.mjs` anywhere else outside `bridge/` (and `node_modules`) fails the run before any test starts, so a test file can never sit where no run picks it up. In `bridge/`, run `npm test`. Server tests exercise HTTP/MCP behavior and domain rules; bridge tests cover path confinement and transfers. Each test run (vitest and the helper tests) keeps its temp files in one folder, `conclave-test-<pid>-t<time>` in the system temp folder (the time in seconds, base 36, so the name stays under the 32 characters at which the connector's log redaction would hide it), that `TMPDIR`, `TEMP` and `TMP` point at for the run; the run deletes it when it ends, also after a failure, and a later run deletes the folder of a killed run once it is a day old and its process is gone (`scripts/test-tmp.mjs`). A test writes only under `os.tmpdir()`. For changes to a trust boundary, include a denied case and a revocation or stale-state case as applicable. For dashboard changes, check the relevant operator questions on both desktop and mobile.

## The Early Echo story: test suite and design-review data

The [showcase](showcase.md) story in `eval/` runs a whole investigation against a hub on 127.0.0.1: 29 agents on four simulated PCs, eight teams, an outside lab that joins through onboarding, and the Early Echo vault (`eval/vault/`). Every step asserts its result, and a coverage gate fails the run if any MCP tool, scriptable admin-API area or scriptable acceptance row is missed. `npm test` runs the whole story.

```bash
cd server
npm run story                                  # throwaway hub, Acts 0–5, coverage report in eval/out/
npm run story -- --until 3 --keep              # stop after Act 3 and keep the hub for the console
npm run story -- --from 3 --until 3 --pace 1x --act-pause 2   # replay Act 3 at watchable speed
```

`--pace` takes a factor (`0.5x`, `1x`, `2x`); each step holds its on-screen beat divided by the factor, and pacing never changes an outcome. `--scale` adds an optional act with volume (three more projects, 30 agents, 11 teams in every status, 115 directives, more feedback). The report (`coverage.json`, `coverage.md`, `outcomes.log`) goes to `eval/out/<run>/`. The runner is also a module: `runStory({ hub, from, until, pace, onProgress, signal })` in `eval/run.mjs`.

## Demo hub

A demonstrator hub can replay the story from its console. Add `DEMO_MODE=1` and `DEMO_ALLOW_PRODUCTION=1` (the Docker image runs as production, which otherwise refuses demo mode) to its `.env` (with `ADMIN_USERNAME` and `ADMIN_PASSWORD`, which the story signs in with) and an empty `VAULT_DIR` of its own: every replay replaces the hub's data and the files in it, so a replay refuses a folder that has files but no `.conclave-demo` marker (the first replay writes it). Don't enrol two-factor on that admin account: the story signs in without a code. Never point a demo hub at another hub's data or vault. A bar above every page then has **Replay** (speed, start and stop acts) and, while it runs, the act and step and **Stop**. Never set it on a hub with real data. See [Demo mode](showcase.md#demo-mode). Locally: `DEMO_MODE=1 npm run dev:hub`.

## Local design review hub

To review the console with sample data, run a local hub and populate it from the story. It listens only on `127.0.0.1` and keeps its data and copied vault under `.dev/`. The `--reset` flag clears that directory before starting. Run `npm ci` in `server/` first if you have a fresh checkout.

```bash
cd server
npm run dev:hub -- --reset   # start a fresh hub (leave it running)
npm run dev:seed             # in a second terminal: run the story against it (eval/run.mjs --hub)
```

Open <http://127.0.0.1:8099/>. To run a second hub next to it (for example from another worktree), set `HUB_PORT` for both commands: `HUB_PORT=8100 npm run dev:hub` in bash, `$env:HUB_PORT=8100; npm run dev:hub` in PowerShell; each checkout keeps its own `.dev/`. The admin sign-in (username and generated password) and the pepper are in `.dev/hub.env`. The seed never prints the collaborators' generated passwords: it writes them to `.dev/members.env` beside it (owner-only, one `username=password` line each) and prints only where. A script that signs in as a member reads that file (`readLogins` in `eval/run.mjs`), never the terminal. The story needs a fresh hub: on a seeded one it stops at step 0.2 and says so; restart with `npm run dev:hub -- --reset` and seed again. Against the dev hub the restart steps (4.13b–c) are skipped, because the runner does not control that process. Add `-- --scale` for volume, or `-- --until <act>` to review the console at an earlier act.

The hub limits its public routes (no key, session or cookie: the console pages, onboarding downloads, pairing, an unauthenticated `/mcp`) to 300 requests a minute per address and answers `429` with `Retry-After` beyond that; `/health` and requests with a credential are not counted, and the connector release downloads have a separate bucket 20 times larger (one update is about 85 files). The limit counts the real client address only from a proxy that `TRUST_PROXY` trusts (default: loopback; `false` trusts none); from any other connection, and with `TRUST_PROXY=false`, it counts the connection's own address, which behind a proxy is the proxy. Set `PUBLIC_REQUESTS_PER_MINUTE` to change the limit (`0` turns it off).
