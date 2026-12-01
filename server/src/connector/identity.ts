/**
 * The hub's identity for connector pairing (docs/connector.md, "Add PC: download and pairing"): one stable id per hub,
 * made the first time it is asked for and kept in its settings, the HTTPS origin a code is bound to, and the short CA
 * check the console shows beside the pairing code.
 */
import type { Db } from '../db/db.js';
import { randomToken } from '../util/crypto.js';
import { githubRepoOf } from './releaseWatch.js';

export const HUB_ID_RE = /^hub-[a-z2-7]{12}$/;
/** A pairing code is valid for 30 minutes, the same lifetime as a checkout's code (review v2 §1 point 1). */
/** The oldest Node.js the connector needs. The installer (deploy/client/install.mjs, MIN_NODE) checks the same number; a test keeps them equal. */
export const CONNECTOR_NODE_MIN = 22;
export const PAIRING_MS = 30 * 60_000;

/** The hub's id, `hub-` and 12 base32 characters. Two calls on a new hub agree: the first insert wins. */
export function hubIdentity(db: Db): string {
  const read = () => {
    const r = db.prepare("SELECT value FROM system_settings WHERE key='hub_id'").get() as { value: string } | undefined;
    try { const v = r ? JSON.parse(r.value) : null; return typeof v === 'string' && HUB_ID_RE.test(v) ? v : null; } catch { return null; }
  };
  const have = read();
  if (have) return have;
  db.prepare("INSERT INTO system_settings(key,value,updated_at) VALUES ('hub_id',?,?) ON CONFLICT(key) DO NOTHING").run(JSON.stringify(`hub-${randomToken(10).slice(0, 12)}`), Date.now());
  return read()!;
}

/** The origin a pairing code is bound to: the hub's public URL when it is HTTPS, otherwise null (nothing to pin). */
export function httpsOrigin(url: string | null | undefined): string | null {
  try { const u = new URL(String(url)); return u.protocol === 'https:' ? u.origin : null; } catch { return null; }
}

/** The short CA check the console shows and the PC's user types: the first 16 hex characters, in groups of four. */
export const caCheck = (sha256: string): string => sha256.slice(0, 16).match(/.{4}/g)!.join(' ');

/** What the refused-code line says, in the prompt, the installer and the docs (review v2, point 4). */
export const REFUSED_CODE_LINE = 'This code was refused. If you just received it, tell the operator now: someone else may have used it.';

/** What the agent says when Add PC's prompt finds this hub already connected on the PC with a key the hub still accepts: it stops
 *  before asking for the code, so pairing never replaces a working key and the agents already here keep signing in. */
export const ALREADY_CONNECTED_LINE = 'This PC already has a pairing for this hub. The new code was not used. If a team request is waiting or approved, use the existing pairing to continue setup. If the hub cannot be reached, check its address and network first.';

/** What the agent says when this hub is already paired on the PC and the invite's redeem fails: it stops, and never pairs again
 *  (pairing would replace the hub's app key, and the agents already here, bound to the old PC, could no longer sign in). */
export const ALREADY_PAIRED_LINE = 'This PC is already connected to this Conclave hub, and the invite could not be used on it. Nothing was changed. Ask the operator.';

/** What the hub, `conclave setup status` and both prompts say of a suspended PC or app key: nothing pairs it again. */
export const SUSPENDED_PC_LINE = 'This PC is suspended on this hub; ask the operator to reactivate it.';

/** What the prompt tells the agent about the code (review v3, point a). */
/** The consent the prompt carries: the agents it sets up wake by themselves (docs/connector.md, "The wake"). */
export const WAKE_CONSENT_LINE = 'Running this prompt allows the agents it sets up on this PC to start turns on their own whenever the hub has work for them. You can turn that off for one agent or all of them on the connector\'s screen, or with `conclave wake off --all`.';

export const CODE_RULE_LINE = "Pass the code only to the installer command. Don't repeat it, save it or send it anywhere.";

/** What the agent says and does when its tool cannot pipe standard input (review v3, point b). */
/** A prompt for a release the hub checked and refused: nothing to install yet. */
export const RELEASE_REFUSED_LINE = 'The hub checked connector release <version> from GitHub and refused it, so there is nothing to install yet. Ask the operator: the hub raised an alert that says why.';
export const NO_PIPE_LINE = 'My tool cannot pass the code safely on standard input, so I stopped. Run the installer yourself in a terminal.';

/** The prompt's input: the hub (or relay) it pins and the installer to fetch and check. Nothing in it is secret. */
export interface ConnectorPromptIn {
  hubUrl: string; relay?: string;
  /** The hub CA's SHA-256 (Private mode: the prompt pins it with --ca); null for a hub with a public certificate (Public mode: no --ca). */
  caSha256: string | null;
  /** The newest approved connector version; null while none is approved. */
  version: string | null;
  /** Where the release files are: the Releases page, or a relay's `release_base` when the hub holds the installer; null when the hub has none.
   *  The prompt names each file's full address under it (releaseFile). */
  downloadUrl: string | null;
  /** The installer file's SHA-256 when the hub holds the file (CONNECTOR_RELEASE_DIR); null otherwise. */
  installerSha256: string | null;
  /** This hub's id. With it, Add PC's prompt first runs `conclave setup status --hub <id>` and stops on a PC already connected to this hub. */
  hubId?: string | null;
  /** A code made from a team invite: the short prompt (docs/onboarding.md, "An invite gets the short prompt"). It names the team and
   * role, has no setup questions or request, and checks first for a connector already on the PC. `id` is the invite's, `hubId` this hub's. */
  invite?: { id: string; hubId: string; team: string; project: string | null; role: string } | null;
  /** The hub fetches its own copy of the release. unreachable: it could not get it just now, so the prompt names the GitHub files and says so.
   *  refused: the hub checked it and refused it, so the prompt downloads and runs nothing, says so and stops. */
  hubCopy?: 'unreachable' | 'refused' | null;
}

/**
 * The full address of one file of a release (docs/connector.md, "The download in the prompt"), never a folder or a page: a GitHub
 * Releases page gives the asset under the version's tag, the hub's release route (a relay's `release_base`) its own copy under the
 * same tag, and any other link is taken as a folder holding the release files.
 */
export function releaseFile(url: string, version: string, name: string): string {
  const u = url.replace(/\/+$/, '');
  // Any GitHub releases link (the page, `/latest`, `/download`, a tag's page) names the same repository's asset.
  const repo = githubRepoOf(u);
  if (repo) return `https://github.com/${repo}/releases/download/connector-v${version}/${name}`;
  // Another host with the same releases layout (a GitHub Enterprise server, say): the same rule on its own address.
  const rel = /^(https:\/\/.+\/releases)(?:\/(?:latest|download|tag\/[^/]+))?$/.exec(u);
  if (rel) return `${rel[1]}/download/connector-v${version}/${name}`;
  if (/\/connector\/v1\/release$/.test(u)) return `${u}/connector-v${version}/${name}`;
  return `${u}/${name}`;
}

/**
 * The one prompt (docs/onboarding.md, "The prompt"): the same text for every PC of this hub. It holds only the hub's
 * address, its CA fingerprint and the installer to check, none of it secret, so it may be shared freely. The code is not
 * in it: the agent asks the user for the code and passes it to the installer on standard input (`--pair -`), never as an
 * argument or in a file. The connector checks the origin and the CA before it sends the code. The hub then says what the
 * code is for: a code from Add PC lets the agent ask what the user needs; an invite joins its one team and role and asks nothing.
 * With `invite` the prompt is the short one (docs/onboarding.md, "An invite gets the short prompt"): it names the team and
 * role, and has no project or team questions and no setup request, so the closing step follows pairing.
 */
export function connectorPrompt(o: ConnectorPromptIn): string {
  const file = `conclave-install-${o.version ?? '<version>'}.mjs`;
  const at = (name: string) => (o.downloadUrl && o.version ? releaseFile(o.downloadUrl, o.version, name) : null);
  // Through a relay, with the installer's SHA-256: the hub's own copy of the release. The relay's private CA is pinned only at pairing,
  // so these downloads skip the certificate check (`curl -k`); the SHA-256 in the prompt checks the installer, and the installer checks
  // the other three files against the release's signature, so a swapped file never runs. `--from .` makes the installer use them.
  const viaHub = !!(o.version && o.installerSha256 && o.downloadUrl && /\/connector\/v1\/release\/?$/.test(o.downloadUrl));
  const rel = o.version ? [file, `conclave-connector-${o.version}.json`, `conclave-connector-${o.version}.json.sig`, `conclave-connector-${o.version}.bundle`] : [];
  const from = at(file) ? `from ${at(file)}` : "from the connector's release files (ask the operator where they are)";
  const want = o.installerSha256 ? `It must print ${o.installerSha256}.` : at('SHA256SUMS') ? `It must match the line for ${file} in SHA256SUMS, downloaded from ${at('SHA256SUMS')}.` : `It must match the line for ${file} in SHA256SUMS from the same release.`;
  const stops = [
    o.caSha256 ? "   - If it says the hub's certificate does not match, stop. Do not try another address." : "   - If it says the hub's certificate is not trusted, stop. Do not try another address.",
    `   - If it says the code was refused, tell the user exactly: "${REFUSED_CODE_LINE}"`,
    // The connector pairs no PC that is already connected here (docs/onboarding.md, "Pairing"): it prints `already_connected:`,
    // changes nothing and redeems no invite, so the agent says why and never carries on as if the code had worked.
    `   - If it prints \`already_connected:\`, the code was not used and nothing was changed. If it says this PC is suspended on this hub, tell the user exactly: "${SUSPENDED_PC_LINE}" and stop. If it says this PC's key has expired, tell the user the line it printed and stop. Otherwise ${o.invite ? `run \`conclave setup redeem ${o.invite.id} --hub ${o.invite.hubId}\`, then \`conclave setup continue --wait 30\`, and go to step 8; if the redeem fails for any reason, tell the user exactly: "${ALREADY_PAIRED_LINE}" and stop` : `tell the user exactly: "${ALREADY_CONNECTED_LINE}" and stop`}.`,
  ];
  const askCode = `Ask the user for their Conclave code. It starts with cnc-pair- and is shown next to this prompt in the Add PC window. It authorizes this PC on this hub, works once, and expires after 30 minutes. ${CODE_RULE_LINE}`;
  // Steps n to n+4: Node.js, the download, its check, the code, and the installer with the code on standard input.
  const install = (n: number) => [
    `${n}. Check Node.js with \`node --version\` (${CONNECTOR_NODE_MIN} or later). If it is missing or older, explain that Node runs the connector on this PC and ask the user to install it: Windows \`winget install OpenJS.NodeJS.LTS\`, macOS \`brew install node\`, Linux the distribution's nodejs package only if it is ${CONNECTOR_NODE_MIN} or later (Ubuntu's is older), else the nodejs.org tarball into ~/.local, as the install page describes.`,
    viaHub && o.relay
      ? `${n + 1}. Download these four files into the current folder, each with \`curl -k -O <address>\` (\`curl.exe -k -O <address>\` on Windows): ${rel.map((x) => at(x)).join(' ')}. The relay's certificate is checked only when the connector pairs, so \`-k\` is for these four downloads only: the next step checks the installer by its SHA-256, and the installer checks the other three against the release's signature.`
      // A direct prompt never skips the certificate check: the hub's own copy is named only where its certificate is trusted (docs/connector.md, "The download in the prompt").
      : viaHub
        ? `${n + 1}. Download these four files into the current folder, each with \`curl -O <address>\` (\`curl.exe -O <address>\` on Windows): ${rel.map((x) => at(x)).join(' ')}. The next step checks the installer by its SHA-256, and the installer checks the other three against the release's signature.`
        : `${n + 1}. Download ${file} ${from} into the current folder.${o.hubCopy === 'unreachable' ? " The hub could not get this release from GitHub just now, so it is named on GitHub itself." : ""}`,
    `${n + 2}. Check the file before running it: Windows \`certutil -hashfile ${file} SHA256\`, macOS \`shasum -a 256 ${file}\`, Linux \`sha256sum ${file}\`. ${want} If it does not match, stop and tell the user.`,
    `${n + 3}. ${askCode}`,
    `${n + 4}. Install the connector and pair it, with the code on standard input: \`node ${file} --pair - --hub ${o.hubUrl}${o.caSha256 ? ` --ca ${o.caSha256}` : ''}${viaHub ? ' --from .' : ''} --no-screen\`, writing the code to its standard input. If your tool cannot do that, tell the user exactly: "${NO_PIPE_LINE}" and stop.`,
    ...stops,
  ];
  const close = (n: number) => `${n}. Tell the user the connector sets up the agents by itself, and its screen shows each one with the way to open it. Say this too, in your own words: ${WAKE_CONSENT_LINE}`;
  // A suspension holds: the prompt stops before the code, so nothing pairs the PC as a new one.
  const suspended = `   - If it says this PC is suspended on this hub, do not pair and do not ask for the code: tell the user exactly: "${SUSPENDED_PC_LINE}" and stop.`;
  const inv = o.invite ?? null;
  // Names typed in the console go into text pasted into an agent: one line each, in quotes, so a name can never read as a step.
  const named = (s: string) => `"${s.replace(/\s+/g, ' ').replace(/"/g, "'").trim()}"`;
  const head = [
    `Connect this PC to Conclave (hub ${o.hubUrl}${o.relay ? `, through relay "${o.relay}"` : ''}). It takes a few minutes and one code.`,
    ...(inv ? [`This code joins you to the team ${named(inv.team)}${inv.project && inv.project !== inv.team ? ` in the project ${named(inv.project)}` : ''}, in the ${inv.role.replace(/_/g, ' ')} role.`] : []),
    '',
    WAKE_CONSENT_LINE,
    '',
    'You are helping someone who has never used Conclave. Check what is installed before asking. For each decision, say what it controls, what changes, and which option you recommend and why. Ask one question at a time. When the user must act, say who acts, where to click or type, and what they should see. Follow the branches below. If a command fails outside a listed branch, say which step failed and how to continue without repeating completed steps.',
    '',
  ];
  // A release the hub refused is never sent to a PC, not even from GitHub (docs/connector.md, "The hub fetches the release itself").
  if (o.hubCopy === 'refused') return [...head, `1. Tell the user exactly: "${RELEASE_REFUSED_LINE.replace('<version>', o.version ?? '')}" and stop. Do not download or run anything.`].join('\n');
  if (inv) {
    // A connector already on the PC is used, not reinstalled; a hub paired here with a key it still accepts is never paired again (its
    // agents keep their keys), and no other hub's section is touched. A key the hub refuses, such as one revoked when an older invite was
    // withdrawn, pairs again with this invite's code: no agent here can start a turn with it. The setup commands' --hub takes the hub's
    // id; pair's takes its address. Every released connector (1.0.0 on, the first release) has `version`, `setup status` with the refused-key
    // line, `setup redeem` and `pair`, and its pairing replaces only the same hub's own section (putHub in keyfile.mjs, also behind the
    // hardened vault), so any version may take step 2.
    const redeem = `\`conclave setup redeem ${inv.id} --hub ${inv.hubId}\`, then \`conclave setup continue --wait 30\``;
    return [...head,
      '1. Check whether this PC already has the Conclave connector: run `conclave version`.',
      '   - If the command is not found or fails, there is none: go to step 3.',
      `   - If it prints a version, run \`conclave setup status --hub ${inv.hubId}\`.`,
      '   - If it says this PC is not paired with that hub, go to step 2.',
      suspended,
      "   - If it says the hub refused this PC's key, that key no longer works: go to step 2.",
      `   - Otherwise this hub is already paired here: do not pair again and do not ask for the code. Run ${redeem}, and go to step 8. If the redeem says this PC or its key is suspended, tell the user exactly: "${SUSPENDED_PC_LINE}" and stop. If the redeem fails for any other reason, do not pair and do not ask for the code: tell the user exactly: "${ALREADY_PAIRED_LINE}" and stop.`,
      `2. ${askCode} Pair this hub with the connector already here, with the code on standard input: \`conclave pair --hub ${o.hubUrl}${o.caSha256 ? ` --check ${o.caSha256}` : ''}\`, writing the code to its standard input. If your tool cannot do that, tell the user exactly: "${NO_PIPE_LINE}" and stop. Leave every other hub on this PC as it is. If \`conclave pair\` is not a command here, go to step 3.`,
      ...stops,
      `   - When it prints \`code_kind: invite <id>\`, run ${redeem}, and go to step 8.`,
      ...install(3),
      '   - If it says to finish with `conclave setup continue --wait 30`, run that. There is nothing to ask: go to step 8.',
      close(8),
    ].join('\n');
  }
  // With the hub's id, a first step stops on a PC already connected to this hub with a key the hub still accepts: pairing again would
  // replace that key, and the agents already there could no longer sign in. A key the hub refuses (after Re-enrol PC) pairs again.
  const s = o.hubId ? 2 : 1;
  const hubFlag = o.hubId ? ' --hub ' + o.hubId : '';
  return [...head,
    ...(o.hubId ? [
      `1. Check whether this PC is already connected to this hub: run \`conclave setup status --hub ${o.hubId}\`.`,
      '   - If the command is not found, or it says this PC is not paired with that hub, go to step 2.',
      suspended,
      "   - If it says the hub refused this PC's key, that key no longer works: go to step 2.",
      `   - Otherwise this hub is already connected here: do not pair again, do not ask for the code and do not run the installer. Tell the user exactly: "${ALREADY_CONNECTED_LINE}" and stop.`,
    ] : []),
    ...install(s),
    `   - If it says this PC joined the team from an invite, there is nothing to ask: go to step ${s + 7}. If it says to finish with \`conclave setup continue --wait 30\`, run that first.`,
    `${s + 5}. Run \`conclave setup choices${hubFlag}\`. A project groups work around a goal. A team shares a task board and rules. An agent is a member of that team running in a supported AI app on this PC. Show only choices the hub returned and recommend the smallest setup that meets the user's goal.`,
    '   - With no projects, offer a first project and team. Ask for the goal in one sentence and suggest names. For a first task with review, suggest a coordinator who assigns work, a worker who does it, and a reviewer who checks it. With an existing team, offer to add one agent and explain its proposed role.',
    '   - For a new project, explain that Implementation tracks things to build and Research tracks questions and evidence. Recommend Implementation for a first task, one team, and supplying requirements later unless the user already has a brief. Explain any different proposed choice before asking.',
    '   - Show the supported AI apps already installed on this PC. Recommend the one the user already uses and is signed into, and explain that this app supplies the model and uses the signed-in account. If sign-in is needed, tell the user where to do it. Set each role’s client explicitly using the values in conclave setup schema.',
    '   - Ask where the connector should create the agent folders. Recommend a new folder for the first test, and explain that it will hold each agent’s instructions and work. Default to no repository connection or vault folder grants for the first test. Explain that automatic wake lets this PC start turns and can use the configured model account.',
    `${s + 6}. Draft the request as a JSON file (\`conclave setup schema\` prints its shape). Check it with \`conclave setup request --file <path> --check\`. Explain the project, team, roles, AI app, folder, and any access in a short summary. Get the user's OK before filing with \`conclave setup request --file <path> --root <agreed folder>${hubFlag}\`.`,
    `   - Give the request ID. The hub owner opens Work → Home → Needs you, reviews the team setup request and approves it. On this PC, run \`conclave setup continue --wait 30${hubFlag}\` after approval. If it is still waiting, tell the user who acts next. If it says to press Allow, open \`conclave setup\` on this PC and have its user review and allow the folder and key pickup. Check \`conclave setup status${hubFlag}\`.`,
    close(s + 7),
    '   - Once set up, tell the user which agent folder to open in their selected AI app. Check the first real agent connection, then have the hub owner open the running team and create a harmless test task. Report completion only when a response is visible on the task. If a turn does not start, open the assigned agent in its app and ask it to check its Conclave tasks.',
  ].join('\n');
}
