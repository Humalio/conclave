/**
 * Setup with the connector (docs/onboarding.md, "With the Conclave connector"): after pairing, `conclave setup` files the
 * team request, waits for the operator's one approval, picks up the agents' keys straight into the hub's section of
 * keys.json, builds and registers each agent's folder, confirms the pickup, and shows each agent as Waiting for approval,
 * Ready to open or Connected, with the way to open it. There is no transport question (always the connector's pinned
 * HTTPS) and nothing in the operating system's certificate store.
 *
 * Progress is kept per hub in onboarding/<hub id>.json, with no secret in it, so Continue setup resumes after the screen
 * or the PC was closed, and Retry rebuilds one agent without touching the others. Nothing here prints or returns a key.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { readJson, atomicWrite, canonicalFolder, folderIdentity, pathKey, WIN, oneLine } from './paths.mjs';
import { readKeyFile, putAgentKey, removeAgentKey, LABEL_RE } from './keyfile.mjs';
import { pickupApproved, requestPickup, spendPickup, pickupDenied, allowWithPickup, allowOwnPickup } from './approvals.mjs';
import { isHardened } from './isolation.mjs';
import { connect, request } from './hubclient.mjs';
import { registerFolder } from './register.mjs';
import { briefOnDisk } from './brief.mjs';
import { record, forget, KINDS, entries as manifestEntries } from './manifest.mjs';
import { runRemoval, readJournal } from './uninstall.mjs';
import { allBindings, rerecord, foldersOfHub, resolveFolder, unbindFolder } from './registry.mjs';
import { nodePath, connectorPath, gitPath } from './entries.mjs';
import { folderVerdict } from './releaseorder.mjs';
import { gitState } from './git.mjs';
import { clientByName } from './clients/index.mjs';
import { validateRequest, shellQuote, summary } from './request.mjs';

export const statePath = (home, hubId) => join(home, 'onboarding', `${hubId}.json`);
export const defaultRoot = () => join(homedir(), 'Conclave');
const safeSeg = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/^\.+$/, '-').trim() || '-';
const clientOf = (name) => clientByName(name);

/** What a person reads for each state of an agent. */
export const AGENT_STATES = {
  waiting_for_approval: 'Waiting for your administrator',
  waiting_for_allow: 'Waiting for your Allow',
  picking_up: 'Picking up keys',
  ready_to_open: 'Ready to open',
  connected: 'Connected',
  key_refused: 'Key refused by the hub',
  failed: 'Setup failed',
  removed: 'Removed from its team',
  retired: 'Retired on the hub',
  unknown: 'Not known to the hub',
  not_checked: 'Not checked: the hub did not answer',
};
/** States of an agent that left the hub: shown apart, never as an error, and cleaned up from this PC with one click. */
export const GONE_STATES = new Set(['removed', 'retired']);
/** A role name in words, as the hub console writes it: `code_reviewer` reads "Code reviewer". */
export const roleWords = (role) => { const s = String(role ?? '').replace(/[_-]+/g, ' ').trim(); return s ? s[0].toUpperCase() + s.slice(1) : ''; };
/** What `conclave setup status` and the screen say when the hub answers that this PC or its app key is suspended. */
export const SUSPENDED_LINE = 'This PC is suspended on this hub; ask the operator to reactivate it.';
export const DESKTOP_LINE = 'In Claude Desktop, start a new Code session in this folder; the chat shows under that folder.';

class SetupError extends Error { constructor(reason, message, extra = {}) { super(message); this.reason = reason; Object.assign(this, extra); } }

// ───────────── the hub ─────────────

function hubOf(home, hubKey) {
  const kf = readKeyFile(home);
  if (!kf.ok) throw new SetupError(kf.reason, 'The key file cannot be used.');
  const section = kf.data.hubs[hubKey];
  if (!section) throw new SetupError('not_paired', 'This PC is not paired with that hub yet.');
  const c = connect(section);
  if (!c.ok) throw new SetupError(c.reason, 'The hub connection cannot be made.');
  return { section, hub: c.hub };
}

async function call(home, hubKey, method, path, body, timeoutMs = 20_000) {
  const { section, hub } = hubOf(home, hubKey);
  let r;
  try { r = await request(hub, method, path, { body, timeoutMs, headers: { Authorization: `Bearer ${section.app_key}` } }); } catch (e) { throw new SetupError(e.reason ?? 'hub_unreachable', 'The hub cannot be reached from this PC.'); }
  if (r.status >= 200 && r.status < 300) return r.json ?? {};
  throw new SetupError(r.json?.error ?? `http_${r.status}`, oneLine(r.json?.message ?? `The hub answered ${r.status}.`), { hub: r.json, status: r.status });
}

/** The hub key's section id (the hub's own id) for the state file name. */
function hubIdOf(home, hubKey) { return hubOf(home, hubKey).section.hub_id; }

// ───────────── state (no secrets) ─────────────

export function loadSetup(home, hubId) {
  const s = readJson(statePath(home, hubId), null);
  return s && typeof s === 'object' && s.version === 1 ? s : { version: 1, hub_id: hubId, request: null, agents: [] };
}
function save(home, s) { atomicWrite(statePath(home, s.hub_id), JSON.stringify(s, null, 2) + '\n'); }

// ───────────── the request ─────────────

/**
 * `conclave setup request --file <path> [--check]`: checks the request with the same rules as the hub, then files it.
 * `{ok, problems?, summary, request_id?, state?}`.
 */
export async function fileRequest(home, hubKey, body, { check = false, root } = {}) {
  const problems = validateRequest(body);
  if (problems.length) return { ok: false, problems };
  if (check) return { ok: true, summary: summary(body) };
  const hubId = hubIdOf(home, hubKey);
  const s = loadSetup(home, hubId);
  if (s.request && !s.request.done && !['denied', 'withdrawn', 'cancelled', 'collected'].includes(s.request.state)) return { ok: false, problems: [{ field: 'request', rule: 'a request is already in progress on this PC for this hub; continue setup or withdraw it first' }] };
  const res = await call(home, hubKey, 'POST', '/onboard/requests', body);
  s.hub_key = hubKey;
  s.request = { id: res.request_id, kind: res.kind ?? body.kind ?? 'new_team', client: body.client?.app ?? 'claude-code', project: body.project?.name ?? null, team_name: body.team?.name ?? body.agent?.name ?? null, state: res.state, version: res.version, root: resolve(root ?? defaultRoot()) };
  s.agents = [];
  delete s.pickup_id; delete s.confirmed;
  save(home, s);
  return { ok: true, request_id: res.request_id, state: res.state, summary: summary(body) };
}

/** `conclave setup choices`: what this PC may ask for, as the hub answers it (a PC code: the projects and teams; an invite: the invite). Nothing is stored. */
export async function choices(home, hubKey) { return call(home, hubKey, 'GET', '/onboard/choices'); }

/**
 * `conclave setup redeem <invite id>`: redeems a collaborator's invite. The hub checks it again and files an approved request for this PC;
 * the request is kept as this PC's own, so setup carries on from it (the pickup needs no click). The only choice made here is the local folder.
 * `{ok: true, request_id, state}`, or `{ok: false, reason: 'invite_refused', message}` with the hub's plain reason.
 */
export async function redeemInvite(home, hubKey, inviteId, { root, client = 'claude-code', invite = null } = {}) {
  const hubId = hubIdOf(home, hubKey);
  const s = loadSetup(home, hubId);
  if (s.request && !s.request.done && !['denied', 'withdrawn', 'cancelled', 'collected'].includes(s.request.state)) return { ok: false, reason: 'request_in_progress', message: 'A request is already in progress on this PC for this hub; continue setup first.' };
  let res;
  try { res = await call(home, hubKey, 'POST', '/onboard/module-request', {kind:'accept_enrollment',record:inviteId}); } catch (e) { if (e.reason === 'invite_refused') return { ok: false, reason: 'invite_refused', message: oneLine(e.message ?? '') }; throw e; }
  s.hub_key = hubKey;
  s.request = { id: res.request_id, kind: 'add_agents', client, project: invite?.project ?? res.project ?? null, team_name: invite?.team?.name ?? res.team_name ?? null, state: res.state, version: res.version, root: resolve(root ?? defaultRoot()) };
  s.agents = [];
  delete s.pickup_id; delete s.confirmed;
  save(home, s);
  return { ok: true, request_id: res.request_id, state: res.state };
}

/**
 * `conclave setup withdraw`: withdraws this PC's request for this hub, so a new one can be filed. That includes a request
 * an earlier Re-enrol reopened for a new pickup, which setup could not finish (docs/onboarding.md, Re-enrol): agents that
 * already joined their team stay. Answers `{ok, request_id?, state?, reason?}`; `reason` is `no_request` when there is none.
 */
export async function withdrawRequest(home, hubKey) {
  const s = loadSetup(home, hubIdOf(home, hubKey));
  if (!s.request) return { ok: false, reason: 'no_request' };
  if (['denied', 'withdrawn', 'cancelled'].includes(s.request.state)) return { ok: true, request_id: s.request.id, state: s.request.state, already: true };
  const st = await call(home, hubKey, 'POST', `/onboard/requests/${encodeURIComponent(s.request.id)}/withdraw`, {});
  s.request.state = st.state ?? 'withdrawn'; s.request.version = st.version ?? s.request.version;
  delete s.pickup_id; delete s.confirmed;
  save(home, s);
  return { ok: true, request_id: s.request.id, state: s.request.state };
}

// ───────────── one step of setup ─────────────

const folderOf = (s, a) => resolve(s.request.root, safeSeg(s.request.project ?? (s.request.kind === 'vault_agent' ? 'vault-agents' : 'project')), safeSeg(a.folder));

/** The agent's label in keys.json and the registry: its folder name when that is a valid label, else its variable. */
function localLabel(a, taken) {
  let base = LABEL_RE.test(String(a.folder ?? '')) ? String(a.folder) : String(a.session_var ?? 'agent').replace(/[^A-Za-z0-9_-]/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'agent';
  let label = base, i = 2;
  while (taken.has(label)) label = `${base.slice(0, 58)}-${i++}`;
  return label;
}

/**
 * Builds one agent's folder and registers it: the folder, git with everything excluded (when git is there), the
 * connector's MCP entry, approval and folder trust, all in the manifest. A Claude Code agent gets its instructions as
 * CLAUDE.md (if there is none). A Codex agent gets the layout a restored one gets (docs/connector.md "Codex folders"):
 * its binding marked Codex, so its local server offers the commit tool; the role file AGENTS.override.md with its marker,
 * listed in .git/info/exclude with the connector's other files; and .codex/config.toml. An AGENTS.md there is left as it is.
 */
export function buildAgent(home, s, a, { claudeJson, node, connector, win = WIN, gitBin } = {}) {
  const dir = folderOf(s, a);
  // Only a folder that is new or empty when built is allowed with the pickup; one that already holds files waits for its own click.
  // A folder this setup built fresh stays fresh on a retry (`setup retry` rebuilds it, and it then holds the connector's own files).
  const made = a.made === true || !existsSync(dir) || readdirSync(dir).length === 0;
  a.made = made; // kept across a retry: the folder then holds the connector's own files
  const fresh = a.fresh === true || made;
  a.fresh = fresh; // a handover taken with no click leaves a folder that held files to its own Allow (handover.mjs)
  mkdirSync(dir, { recursive: true });
  const { section } = hubOf(home, s.hub_key);
  const client = clientOf(a.client ?? s.request.client);
  // An override the connector did not write (someone else's, or the old Codex setup's) is never replaced: stop before writing anything.
  client.preflight?.(dir);
  const reg = registerFolder(home, dir, { hubId: section.hub_id, caSha256: section.ca_sha256, agent: a.label, agentId: a.agent_id, claudeJson, node, connector, win, provider: client.provider, pickup: true, team: s.request.team_id ? { id: s.request.team_id, name: s.request.team_name } : null });
  const folder = reg.folder, cx = { home, claudeJson, folders: [folder] };
  client.writeEntry?.(home, folder, { node: nodePath(node), connector: connectorPath(home, connector) }, cx);
  const git = gitBin === undefined ? gitPath(home) : gitBin;
  if (git) {
    if (!existsSync(join(folder, '.git'))) execFileSync(git, ['init', '-q', folder], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000 });
    const ex = join(folder, '.git', 'info', 'exclude');
    mkdirSync(join(folder, '.git', 'info'), { recursive: true });
    const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes('*')) {
      writeFileSync(ex, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + '*\n');
      record(home, { kind: 'git_exclude', target: ex, folder, pointer: null, before: null, installed: '*' }, cx);
    }
  }
  if (made) record(home, { kind: 'agent_folder', target: folder, folder, installed: { identity: folderIdentity(folder) } }, cx);
  // After git init, so the role file and the connector's files are listed in .git/info/exclude as in a restored clone.
  // The connector wrote these files itself: record the folder's settings as they now are, so check sees no change.
  client.writeRole(home, folder, a.instructions ?? '', cx);
  // Last, after every write above (CLAUDE.md included): the folder's settings as they now are, so `conclave check` sees no change.
  rerecord(home, folder);
  // Last of all, after the registry entry and the settings are final: the pickup the PC user allowed also allows the first chat here.
  if (fresh && s.pickup_id) allowWithPickup(home, folder, { agent: a.label, agent_id: a.agent_id, hub_id: section.hub_id, ref: s.pickup_id });
  return folder;
}

/**
 * One step of setup, from wherever it stopped. `waitS` long-polls the request (0: answer at once). Answers
 * `{phase, ...}`: `no_request`, `waiting`, `changes` (the operator's note), `closed`, `collision`, or `set_up` with the
 * agents built (and any that failed, each with its reason).
 */
export async function advance(home, hubKey, { waitS = 0, claudeJson, node, connector, win = WIN, gitBin } = {}) {
  const s = loadSetup(home, hubIdOf(home, hubKey));
  s.hub_key = hubKey;
  if (!s.request) return { phase: 'no_request' };
  if (!s.confirmed) {
    const st = await call(home, hubKey, 'GET', `/onboard/requests/${encodeURIComponent(s.request.id)}?wait_s=${Math.max(0, Math.min(45, waitS))}`, undefined, (waitS + 20) * 1000);
    s.request.state = st.state; s.request.version = st.version; s.request.team_name = st.team_name ?? s.request.team_name;
    if (st.project) s.request.project = typeof st.project === 'string' ? st.project : st.project.name ?? s.request.project;
    save(home, s);
    if (st.state === 'submitted') return { phase: 'waiting', stage: 'admin', filed_at: st.filed_at ?? null };
    if (st.state === 'needs_changes') return { phase: 'changes', note: st.operator_note ?? null };
    if (['denied', 'withdrawn', 'cancelled'].includes(st.state)) return { phase: 'closed', state: st.state, note: st.operator_note ?? null };
    if (st.state === 'collected' && !s.pickup_id) throw new SetupError('collected_elsewhere', 'The hub says these keys were already collected, but not by this PC\'s setup. Ask the administrator to re-enrol this PC.');
    if (st.state === 'approved' && (!s.pickup_id || s.keys_written_for !== s.pickup_id)) {
      // At the standard level a pickup hands over session keys, and the platform store opens for any process of this user: the PC's user clicks first.
      if (!pickupApproved(home, hubKey, s.request.id) && pickupDenied(home, hubKey, s.request.id)) return { phase: 'waiting', stage: 'allow', declined: true, note: 'Declined on this PC. The PC user can still allow it on the connector screen.' };
      // A request this PC filed picks up its keys by itself, with no click; at Hardened the PC user's click stays, since the keys are not theirs to open.
      const what = `session keys for the approved team request ${s.request.team_name ?? s.request.id}`, where = (st.agents ?? []).map((x) => ({ agent: x.label ?? x.folder, path: folderOf(s, x) }));
      if (!pickupApproved(home, hubKey, s.request.id) && !isHardened(home)) allowOwnPickup(home, hubKey, s.request.id, what, where);
      if (!pickupApproved(home, hubKey, s.request.id)) { requestPickup(home, hubKey, s.request.id, `session keys for the approved team request ${s.request.team_name ?? s.request.id}`, (st.agents ?? []).map((x) => ({ agent: x.label ?? x.folder, path: folderOf(s, x) }))); return { phase: 'waiting', stage: 'allow', pickup_click: true }; }
      const { section } = hubOf(home, hubKey);
      const taken = new Set(Object.keys(section.agents ?? {}));
      const p = await call(home, hubKey, 'POST', '/onboard/pickup', { request_id: s.request.id });
      s.pickup_id = p.pickup_id;
      s.request.team_name = p.team?.name ?? s.request.team_name;
      if (p.team?.id) s.request.team_id = p.team.id;
      s.agents = p.agents.map((a) => {
        const label = localLabel(a, taken);
        taken.add(label);
        return { agent_id: a.agent_id, label, hub_label: a.label, role: a.role, team_role: a.team_role, session_var: a.session_var, folder: a.folder, client: a.client ?? s.request.client, instructions: a.instructions ?? null, built: false, error: null };
      });
      save(home, s); // the list first (no secrets), then the keys: a crash here re-picks up
      for (let i = 0; i < p.agents.length; i++) { putAgentKey(home, hubKey, s.agents[i].label, p.agents[i].secret); p.agents[i].secret = undefined; }
      s.keys_written_for = s.pickup_id;
      save(home, s);
    }
    for (const a of s.agents) if (!a.built) tryBuild(home, s, a, { claudeJson, node, connector, win, gitBin });
    save(home, s);
    if (st.state === 'approved') {
      try {
        await call(home, hubKey, 'POST', '/onboard/pickup/confirm', { pickup_id: s.pickup_id, written: s.agents.map((a) => a.session_var), transport: 'https' });
      } catch (e) {
        if (e.reason === 'invalid_state' && /pickup again/i.test(e.message)) { s.pickup_id = null; s.keys_written_for = null; save(home, s); return advance(home, hubKey, { waitS: 0, claudeJson, node, connector, win, gitBin }); }
        throw e;
      }
    }
    s.confirmed = true; s.request.state = 'collected';
    // The click covers this request until it is confirmed (docs/connector.md "Clicks": once per request), so a crash between
    // pickup and confirm, or a pickup the hub replaced, picks up again without asking the PC user twice. Spent here.
    spendPickup(home, hubKey, s.request.id);
    save(home, s);
  } else {
    for (const a of s.agents) if (!a.built) tryBuild(home, s, a, { claudeJson, node, connector, win, gitBin });
    save(home, s);
  }
  return { phase: 'set_up', built: s.agents.filter((a) => a.built).map((a) => a.label), failed: s.agents.filter((a) => !a.built).map((a) => ({ label: a.label, error: a.error })) };
}

function tryBuild(home, s, a, opts) {
  try { a.dir = buildAgent(home, s, a, opts); a.built = true; a.error = null; } catch (e) { a.built = false; a.error = oneLine(e.message ?? String(e)).slice(0, 300); }
}

/**
 * Retry for one agent: rebuilds only its folder and registration. `{ok, error?, switched?}`.
 * The client is the hub's current one for the agent (the operator can change it, docs/onboarding.md "Client per role"); `opts.client` names it
 * without asking the hub (tests). When it differs from the one the folder was built for, the old client's entry and role file go first
 * (uninstall.mjs, folder scope: only that client's manifest kinds, the registration stays) and the new client's are written.
 */
export async function retryAgent(home, hubKey, label, opts = {}) {
  const s = loadSetup(home, hubIdOf(home, hubKey));
  s.hub_key = hubKey;
  const a = s.agents.find((x) => x.label === label);
  if (!a) return { ok: false, error: 'No agent of that name in this setup.' };
  let want = opts.client;
  if (!want) { try { want = (await call(home, hubKey, 'GET', '/connector/v1/setup')).agents?.find((x) => x.agent_id === a.agent_id)?.client; } catch { want = null; } }
  const old = clientOf(a.client ?? s.request.client), next = want ? clientOf(want) : old;
  const switched = next.id !== old.id;
  if (switched) {
    const dir = a.dir ?? folderOf(s, a);
    const gone = runRemoval(home, { kind: 'folder', folder: dir, kinds: old.entryKinds ?? [] }, { claudeJson: opts.claudeJson });
    if (!gone.done) return { ok: false, error: `The ${old.label} setup in the folder could not be removed (${gone.pending.map((x) => x.reason).join(', ')}).` };
    a.client = want;
  }
  tryBuild(home, s, a, opts);
  save(home, s);
  return a.built ? (switched ? { ok: true, switched } : { ok: true }) : { ok: false, error: a.error };
}

// ───────────── what the screen shows ─────────────

/** The manifest kinds that live in (or point at) one agent folder, and its registration: what Clean up takes out of a folder. */
const FOLDER_KINDS = Object.entries(KINDS).filter(([k, v]) => v.in === 'folder' || k === 'trust_flag' || k === 'registry_entry').map(([k]) => k);
/** Whether the connector made this folder itself (it did not exist, or was empty, at setup or restore). */

/** The first message of an agent's chat. With the agent brief on disk (brief.mjs) its rules are in the instruction file already: no directives_read step. */
export const startMsg = (a, team, { brief = false } = {}) => `You are ${a.hub_label ?? a.label}, ${a.role} of ${team ?? 'your team'}. Call ${brief ? '' : 'directives_read {unread: true, ack: true}, then '}session_whoami, team_info, task_list and message_read, then follow your playbook.`.replace(/["'`$\\]/g, '');

/** The ways to open one agent: the folder for Claude Desktop, and one command each for a terminal and for Codex. */
export function openWays(dir, a, team, win = WIN, kind = null, { brief = false } = {}) {
  const msg = startMsg(a, team, { brief });
  const cd = win ? `cd ${shellQuote(dir, true)}; ` : `cd ${shellQuote(dir, false)} && `;
  return {
    desktop: { folder: dir, line: DESKTOP_LINE },
    terminal: `${cd}claude ${win ? `"${msg}"` : shellQuote(msg, false)}`,
    codex: `codex -C ${shellQuote(dir, win)} ${win ? `"${msg}"` : shellQuote(msg, false)}`,
    // Hermes keeps its own home per agent: `hermes --in` alone would open the user's default home, so the command sets HERMES_HOME to the agent home.
    ...(kind === 'hermes' ? { hermes: clientOf('hermes').startLine(dir, msg, { win }) } : {}),
  };
}

/**
 * The agents' rows: each with its state (Waiting for approval, Ready to open, Connected, Key refused by the hub, or Setup
 * failed with the reason and Retry), and the ways to open it. Connected and Key refused come from the hub
 * (`/connector/v1/setup`), the rest from this PC. With no answer from the hub, no agent is shown as Connected.
 */
export async function agentRows(home, hubKey, { win = WIN, env = process.env } = {}) {
  const s = loadSetup(home, hubIdOf(home, hubKey));
  let tl = null;
  let hub = null;
  // Suspended (423) and expired (401 key_expired) are held, not refused: pairing again is not the way back for either.
  try { tl = await call(home, hubKey, 'GET', '/connector/v1/setup'); } catch (e) { tl = null; hub = e.status === 423 && e.hub?.error === 'suspended' ? 'suspended' : e.status === 401 || e.status === 403 ? (e.reason === 'key_expired' ? 'key_expired' : 'key_refused') : 'unreachable'; }
  const hubAgents = new Map((tl?.agents ?? []).filter((x) => x.agent_id).map((x) => [x.agent_id, x]));
  // Agents the hub retired or took off every team (a hub with this answer lists them; an older hub does not, and then they read as unknown).
  const gone = new Map((Array.isArray(tl?.removed) ? tl.removed : []).filter((x) => x?.agent_id).map((x) => [x.agent_id, x]));
  const git = gitState(home, { env, win, codex: clientOf(s.request?.client).kind === 'codex' });
  const team = (x, fallback = {}) => ({ team_id: x?.team_id ?? fallback.team_id ?? null, team_name: x?.team_name ?? fallback.team_name ?? null });
  const row = (fields, state) => ({ ...fields, state, text: AGENT_STATES[state] ?? state });
  const agents = [];
  const seen = { ids: new Set(), labels: new Set(), paths: new Set() };
  const mark = (id, label, path) => { if (id) seen.ids.add(id); if (label) seen.labels.add(label); if (path) seen.paths.add(String(path).toLowerCase()); };
  /** The state of an agent this PC holds (built or registered here): from the hub's answer, never "ready to open" for one the hub does not know. */
  const known = (id, fallback) => {
    const g = id && gone.get(id);
    if (g) return g.reason === 'retired' ? 'retired' : 'removed';
    const h = id && hubAgents.get(id);
    if (h) return h.state === 'key_refused' ? 'key_refused' : h.state === 'connected' ? 'connected' : 'ready_to_open';
    return tl === null ? fallback : 'unknown';
  };
  for (const a of s.agents) {
    const state = !a.built ? (s.pickup_id ? 'failed' : 'waiting_for_approval') : known(a.agent_id, 'ready_to_open');
    const dir = a.dir ?? folderOf(s, a);
    const h = hubAgents.get(a.agent_id) ?? gone.get(a.agent_id);
    mark(a.agent_id, a.label, dir);
    agents.push(row({ label: a.label, agent_id: a.agent_id ?? null, name: h?.label ?? a.hub_label ?? a.label, role: h?.role ?? a.role, team_role: h?.team_role ?? a.team_role, ...team(h, { team_id: s.request?.team_id, team_name: s.request?.team_name }), error: !a.built && s.pickup_id ? a.error : null, folder: dir, open: a.built && !GONE_STATES.has(state) ? openWays(dir, a, s.request?.team_name, win, clientOf(a.client).kind, { brief: !!briefOnDisk(home, dir) }) : null, codex: clientOf(a.client).kind === 'codex', hermes: clientOf(a.client).kind === 'hermes' }, state));
  }
  // Folders registered for this hub outside this setup (handovers, restores, by hand): the same rule.
  let bindings = [];
  try { const sec = hubOf(home, hubKey).section; bindings = foldersOfHub(home, sec.hub_id, sec.ca_sha256); } catch { bindings = []; }
  for (const b of bindings) {
    if ((b.agent_id && seen.ids.has(b.agent_id)) || seen.labels.has(b.agent) || seen.paths.has(String(b.path).toLowerCase())) continue;
    const state = known(b.agent_id, 'not_checked');
    const h = hubAgents.get(b.agent_id) ?? gone.get(b.agent_id);
    mark(b.agent_id, b.agent, b.path);
    agents.push(row({ label: b.agent, agent_id: b.agent_id ?? null, name: h?.label ?? b.agent, role: h?.role ?? null, team_role: h?.team_role ?? null, ...team(h, { team_id: b.team, team_name: b.team_name }), error: null, folder: b.path, open: null, codex: clientOf(b.provider).kind === 'codex', hermes: clientOf(b.provider).kind === 'hermes', registered: true }, state));
  }
  // What the hub lists for this PC that is not here (yet): until the keys are written an agent is not "ready to open", whatever
  // the hub says: it waits for the administrator, for this PC's Allow, or for the pickup.
  const early = !!s.request && !s.confirmed;
  const approved = early && s.request.state === 'approved';
  const pickupState = () => (!early ? 'picking_up' : !approved ? 'waiting_for_approval' : pickupApproved(home, hubKey, s.request.id) ? 'picking_up' : 'waiting_for_allow');
  for (const x of tl?.agents ?? []) {
    if (x.agent_id && seen.ids.has(x.agent_id)) continue;
    const st = x.state === 'connected' || x.state === 'failed' || x.state === 'key_refused' ? x.state : x.state === 'waiting_for_approval' ? (early && approved ? pickupState() : 'waiting_for_approval') : pickupState();
    agents.push(row({ label: x.label, agent_id: x.agent_id ?? null, name: x.label, role: x.role ?? null, team_role: x.team_role ?? null, ...team(x), error: null, folder: null, open: null, hubOnly: true }, st));
  }
  return { request: s.request, steps: tl?.steps ?? [], reachable: tl !== null, git, hub, agents };
}

/**
 * Clean up on this PC (the screen's "Clean up"): for each agent the hub retired or took off its team, the connector's entries
 * in its folder and the folder's registration go (uninstall.mjs, folder scope), then its setup record and its spent key. The
 * folder itself stays on disk unless `deleteFolders` and the same folder the connector made has no other bindings or local work.
 * Returns `{ok, cleaned: [label], kept: [{label, reason}], deleted: [path]}`; `busy` when another removal is under way.
 */
export function cleanUpGone(home, hubKey, rows, { deleteFolders = false, claudeJson, rm = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 2 }) } = {}) {
  const j = readJournal(home);
  if (j && j.steps.some((x) => x.state === 'pending')) return { ok: false, reason: 'busy', cleaned: [], kept: [], deleted: [] };
  const sec = hubOf(home, hubKey).section;
  const s = loadSetup(home, sec.hub_id);
  const out = { ok: true, cleaned: [], kept: [], deleted: [] };
  for (const a of rows.filter((x) => GONE_STATES.has(x.state))) {
    const label = a.name ?? a.label;
    const keep = (reason) => out.kept.push({ label, reason });
    const bindings = allBindings(home);
    const folder = a.folder && canonicalFolder(a.folder);
    const binding = a.folder && bindings.find((b) => pathKey(b.path) === pathKey(a.folder));
    const sameAgent = (b) => b.hub_id === sec.hub_id && b.ca_sha256 === sec.ca_sha256 && b.agent === a.label
      && (!b.agent_id || b.agent_id === a.agent_id);
    if (binding && !sameAgent(binding)) {
      keep('in_use');
      continue;
    }
    if (binding && (!folder || pathKey(a.folder) !== pathKey(folder) || !binding.identity || folderIdentity(folder) !== binding.identity)) {
      keep('folder_changed');
      continue;
    }

    let why = null;
    if (deleteFolders && folder) {
      const entries = manifestEntries(home);
      const atFolder = entries.filter((m) => pathKey(m.folder ?? '') === pathKey(folder));
      const creation = atFolder.find((m) => m.kind === 'agent_folder');
      // Older records lack an identity. Require that their original registration is still current.
      const verified = binding && (creation?.installed === 'made'
        ? creation.recorded_at >= binding.recorded_at
        : creation?.installed?.identity === binding.identity);
      if (!verified) why = 'not_created_here';
      else {
        const own = new Set(atFolder.filter((m) => m !== creation).map((m) => relative(folder, m.target).split(sep).join('/').toLowerCase()));
        const others = bindings.filter((b) => b !== binding).map((b) => b.path);
        why = folderVerdict(folder, { binding, made: new Set([pathKey(creation.target)]), others, own, gitBin: gitPath(home) ?? 'git' });
      }
    }
    if (binding) {
      const current = resolveFolder(home, folder);
      if (!current.ok || !sameAgent(current.binding) || current.binding.identity !== binding.identity) {
        keep('in_use');
        continue;
      }
      const r = runRemoval(home, { kind: 'folder', folder, kinds: FOLDER_KINDS }, { claudeJson });
      if (!r.done) { keep('not_removed'); continue; }
      unbindFolder(home, folder);
    }
    s.agents = s.agents.filter((x) => !(a.agent_id ? x.agent_id === a.agent_id : x.label === a.label));
    if (!bindings.some((b) => b !== binding && b.hub_id === sec.hub_id && b.ca_sha256 === sec.ca_sha256 && b.agent === a.label)) {
      removeAgentKey(home, hubKey, a.label);
    }
    out.cleaned.push(label);
    if (deleteFolders && folder) {
      if (why) { keep(why); continue; }
      if (folderIdentity(folder) !== binding.identity) { keep('folder_changed'); continue; }
      if (allBindings(home).some((b) => pathKey(b.path) === pathKey(folder))) { keep('in_use'); continue; }
      try { rm(folder); } catch { keep('in_use'); continue; }
      if (existsSync(folder)) { keep('in_use'); continue; }
      forget(home, 'agent_folder', folder);
      out.deleted.push(folder);
    }
  }
  save(home, s);
  return out;
}

/** Whether a Continue setup is waiting for this hub (a request filed and not finished). */
export function pending(home, hubId) {
  const s = loadSetup(home, hubId);
  return !!s.request && !['denied', 'withdrawn', 'cancelled'].includes(s.request.state) && (!s.confirmed || s.agents.some((a) => !a.built));
}

export { SetupError, canonicalFolder, call as hubCall, localLabel };
