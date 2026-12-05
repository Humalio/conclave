# Connector releases

This is how a connector version gets from the repository to the PCs. It is the maintainer's job, done on the maintainer's own PC: the release
key never leaves it, and the hub never holds it. The connector checks every release against the public key it carries,
independently of the hub (see [the connector service](connector.md#self-update)).

## Create the release key

```
node deploy/release/connector-release.mjs keygen --out "../private-release-keys"
```

The command writes the private key to `conclave-release-key.pem` in the output folder and prints the public key entry and its ID. Keep the private file outside the repository and make an offline backup. A PC can accept a replacement key if the original key signs it. If you lose both the original and its backup, reinstall the connector on each PC with the new release key.

Put the printed entry into `deploy/client/connector/release-keys.json`, commit it, and publish its id on the Releases
page, so a PC user can compare it. Until this file holds a key, every connector refuses every update.

## Provide the installer

Before onboarding a new PC, make the approved signed release available through GitHub Releases or from a hub configured with [`CONNECTOR_RELEASE_DIR`](connector.md#relays-hub-side). A source push alone does not make these files available. The release has the version set in `deploy/client/connector/version.mjs`. Use the existing signing identity for a connector binary that already trusts it.

## Branches until a publish

The core and module repositories share one shape. `main` is the public line and moves only when the maintainer publishes: one signed commit on top of the remote's `main`, pushed without force. `dev` is the integration line, and deploys are built from it. Until the next publish `dev` carries at most two commits on top of `main`: each batch of reviewed changes is squashed into the open commit (a second one only when a release needs it), never added as separate or merge commits. A branch and its worktree are deleted in the same step as the batch that ships it, because git no longer sees a squashed branch as merged; keep one line per batch saying which branches it shipped. A batch ends with two checks: `dev` is at most two commits ahead of `main`, and the only branches left belong to open work (or are backups kept on purpose).

## Each release

1. Set the version in `deploy/client/connector/version.mjs` and ship it to `dev` in a batch. On the test server, run `npm run test:release-build` in `server/` on the release candidate with Node 26 or later. Require a passing [one-request build check](workflow-reference.md#one-request-build-check) before signing. Keep its JSON result with the release checks.
   The 1.0.19 wake checks require a matching hub for task-turn validation and attempt-specific Stop. Exercise an update from 1.0.18 while a delivery is queued and restart the 1.0.19 connector while a task has project file access. Verify that pending work survives and a stopped worker can receive a new file grant.
2. On your PC, in a clean checkout of that commit:
   ```
   node deploy/release/connector-release.mjs sign --key "../private-release-keys/conclave-release-key.pem" --out "../connector-release-output"
   ```
   It packs the connector's files into `conclave-connector-<version>.bundle` and writes the installer,
   `conclave-install-<version>.mjs`: the template `deploy/client/install.mjs` with this version, the Releases page and
   the public keys of `release-keys.json` filled in (with a rollover, the new key too). Then it writes the manifest
   `conclave-connector-<version>.json` (version, platforms, the bundle's and the installer's size and SHA-256, the
   pinned git) and its signature `conclave-connector-<version>.json.sig`, verifies them again with the public key in
   `release-keys.json`, and prints the bundle hash, the installer's SHA-256 and the key id. Because the manifest signs
   the installer, the hub that fetches the release and the installer itself check the installer against the signature.
3. To distribute through GitHub, make a release tagged `connector-v<version>` and upload the installer, bundle, manifest, signature and `SHA256SUMS`. Put the signing key ID on the release page so users can compare it with the one the installer prints. To distribute through a hub, place the files in the configured directory, [approve the version](connector.md#connector-versions) if necessary, and verify that the onboarding prompt offers them.
4. When distributing through GitHub, the hub looks at the Releases page when it starts and then every hour. A release it finds there is approved by itself once its manifest and signature check out against the release keys the connector carries (`release-keys.json`); PCs with auto-update on take it within a few hours, or use **Update** on a PC page to send it to one PC now. If the signature is missing or does not check out, the hub ignores the release and raises one **Connector release not trusted** alert naming it. The setting **Approve signed connector releases automatically** (Connector versions card, on by default) can be turned off: a release that checks out then waits there with **Approve** and **Refuse**.

   **Which folder the hub reads.** The client folder is `CLIENT_DIR` when it is set and holds `restore-prompt.md`. Otherwise the hub takes the first of its own `dist/client` and `deploy/client` that holds `restore-prompt.md` **and** `connector/release.mjs` with `connector/release-keys.json`, and no `CLIENT_DIR` line is needed in `hub.env`. The build (`npm run build`) copies those three files into `dist/client`, so a hub installed with Docker, whose image holds no `deploy/` folder, finds the public release keys with no extra step. A hub run from a built checkout reads that copy too, so a changed release key reaches it with the next build. With no folder complete the hub falls back to the first folder with `restore-prompt.md`. The start log names the folder and says whether the release keys were found there (a warning when not). The restore prompt comes from this same folder.

   Two things the check depends on. The hub reads `release.mjs` and `release-keys.json` from the client folder (`dist/client` after a build, else `deploy/client`), so the hub user must be able to enter every folder on the way to it and read the files: a deploy folder of mode 711 (enter, not list) and a client folder of 755 do that, while a deploy folder created under `umask 077` does not, and the hub then logs "client folder not found or not readable by the hub user" once at start and skips every check. And GitHub writes the owner and repository in the letter case they were created with (`Humalio/conclave`); the hub compares that part of a release link without case, and the tag and file names exactly.

## Upload to the hub

A release can go live from the hub alone, with no GitHub release. After `sign`:

```
ADMIN_USERNAME=… ADMIN_PASSWORD=… ADMIN_TOTP=… node deploy/release/connector-release.mjs upload --dir "../connector-release-output" --hub https://<hub>
```

(or `--env <file>` holding `ADMIN_USERNAME` and `ADMIN_PASSWORD`; `--version <v>` for another version than the checkout's;
a hub with its own CA needs `NODE_EXTRA_CA_CERTS=<its ca.pem>`). The script checks the folder as a PC would, uploads the five
files over the admin session, waits for the hub to check them against the release keys, and reads each one back from the
hub's public route to compare it byte for byte. The hub refuses an unsigned or changed release, and a different file under
the name of a release it already checked, and says why. Each upload is in the audit log. Then the Connector versions card
shows the version with "Signature checked · on this hub"; it is approved by itself when **Approve signed connector releases
automatically** is on. PCs fetch it from the hub first and from GitHub only for a file the hub does not give; see
[Releases on the hub](connector.md#releases-on-the-hub).

**Publishing the same files on GitHub later.** Upload the folder that was uploaded, unchanged, or take the hub's own set:

```
node deploy/release/connector-release.mjs fetch --hub https://<hub> --out "../connector-release-from-hub"
gh release create connector-v<version> ../connector-release-from-hub/*
```

`fetch` writes the five files the hub serves into an empty folder and verifies them, so GitHub gets the same bytes.

## Changing the release key

```
node deploy/release/connector-release.mjs rollover --old-key "../private-release-keys/conclave-release-key.pem" --new-key "../private-release-keys/next/conclave-release-key.pem"
```

It prints a rollover statement: the new key's entry signed by the old key. Add the new key to `release-keys.json`, and
sign the next release with the **new** key and `--rollover <the statement file>`. A connector that only knows the old key
accepts that release because the old key vouches for the new one; the build it installs carries the new key. Keep the old
key until every PC has updated past that release.

## What a PC refuses

An unsigned release, a signature by a key the PC does not carry (without a rollover from one it does), a manifest for
another version or platform, a version at or below the one it runs, a version the operator did not approve, and a bundle
whose size, hash or file paths differ from the signed manifest. The installer refuses the same, with no hub reachable,
and also a release for another version than its own, one older than the build already installed, and a manifest whose
signed installer hash differs from the installer file being run (an older manifest without that hash is accepted). Tests:
`deploy/client/connector-service.test.mjs` and `deploy/client/connector-onboarding.test.mjs`, with throwaway keys only.
