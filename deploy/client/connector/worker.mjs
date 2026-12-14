/**
 * The connector service's worker (docs/connector.md "The connector service"): for every hub in the key file it checks in,
 * fetches PC actions on the pinned poll, runs the bridge's transfers with the app key, and looks for approved updates.
 * When a hub refuses the app key because it disconnected this PC, the worker finishes Disconnect this hub from this PC
 * (disconnect.mjs) on that tick and on the next ones until it is over, so an interrupted one resumes.
 * New token events trigger usage reporting at check-in. An hourly sweep also picks up transcript updates.
 * A hub whose check-in answers `measure_only` has this PC as a compute machine (see the optional module documentation): while the
 * machine's user turned measuring on, the worker samples the whole machine every 15 seconds and sends that hub its samples
 * at each check-in, and it refuses that hub's orders but Update (Disconnect comes on its own route).
 * `runSupervisor` is what the logon entry starts: it runs the worker as a child through the launcher and restarts it, so
 * an update or a crash comes back on the current build.
 */
import { runRelease } from './releaseorder.mjs';
import { onTransferKey, runPack, sweepTransferKeys } from './packorder.mjs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { readKeyFile, keyFilePresent, encryptInPlace, markDisconnected } from './keyfile.mjs';
import { isHardened } from './isolation.mjs';
import { storeName } from './keystore.mjs';
import { startBroker } from './broker.mjs';
import { createWake, applyWakeDefaults } from './wake.mjs';
import { migrateClientHomes } from './register.mjs';
import { onResetOrder } from './reset.mjs';
import { grandfather, allowRegistered, resignLapsed, unauditedGrandfathered, markAudited, unauditedPickupAllowed, markPickupAudited, unreportedDenials, markDenialsReported, pruneDenied } from './approvals.mjs';
import { restoreShim } from './shim.mjs';
import { manifestPath } from './manifest.mjs';
import { recordStarted, forgetStarted, takeProcessLock } from './processes.mjs';
import { connect, request, download, pinnedFetch, openStream } from './hubclient.mjs';
import { syncSkills, reportSkills } from './skillsync.mjs';
import { refreshBrief, briefPath } from './brief.mjs';
import { recordDelivery, installationId } from './deliveries.mjs';
import { foldersOfHub } from './registry.mjs';
import { backfillAgentIds } from './agentid.mjs';
import { runCheck } from './check.mjs';
import { gitPath } from './entries.mjs';
import { CLIENTS } from './clients/index.mjs';
import { readSettings, autoUpdateOn, checksOff } from './settings.mjs';
import { hostname } from 'node:os';
import { pruneShortLogins, syncShortLogins } from './shortLogin.mjs';
import { runReach, logReach } from './reach.mjs';
import { runningAgents } from './run.mjs';
import { validateOrder, wasHandled, needsReceipt, beginExecution, finishExecution, holdOrder, ORDER_REASONS } from './orders.mjs';
import { forgetSoloCompletion, runSoloJob } from './soloJob.mjs';
import { localContainerRuntime } from './container-runtime.mjs';
import { sendResult, flushOutbox, resultOutboxFull, replayOrderReceipt, reconcileHeldOrders } from './outbox.mjs';
import { updateTo, pickUpdate, updateLine, failedVersions } from './update.mjs';
import { confirm, launcherPath, readBuilds, markUp, UP_MS } from './builds.mjs';
import { platformId } from './release.mjs';
import { CONNECTOR_VERSION } from './version.mjs';
import { execDefault, servicePidPath, workerLockPath, recordCheckIn, STALE_CHECK_IN_MS, isStopped, STOP_GRACE_MS } from './service.mjs';
import { atomicWrite, oneLine, removeLeftovers } from './paths.mjs';
import { runDisconnect } from './disconnect.mjs';
import { collectUsage, eventsPath, sendUsage, usageOptIn, noteUsageDefault } from './usage.mjs';
import { runLoop as runBridge, foreignFoldersOf, ownFoldersOf } from './transfers.mjs';
import { createSyncHost } from './syncrunner.mjs';
import { repositoryPairingCurrent, runProjectRepositories } from './projectRepository.mjs';
import { sampler, queueSample, hardwareOptIn, SAMPLE_MS, SAMPLE_MAX } from './hardware.mjs';
import { reportDestinations } from './destinations.mjs';
import { contextReport } from './contextsize.mjs';
import { agentIdOf } from './run.mjs';
import { legacyLeftoverKinds } from './migrate.mjs';

/** The leftover kinds for the check-in, read at most once a minute (on Windows it reads the registry through a child process). */
let leftoversMemo = { at: 0, home: null, value: [] };
export function legacyLeftoverKindsCached(home, now = Date.now(), read = legacyLeftoverKinds) {
  if (leftoversMemo.home !== home || now - leftoversMemo.at >= 60_000) leftoversMemo = { at: now, home, value: read(home) };
  return leftoversMemo.value;
}
import { beginRestore, runRestore, activeRestores, finishRestore, restoreAnswer, save as saveRestore } from './restore.mjs';
import { runHandovers } from './handover.mjs';
import { hermesModels as readHermesModels } from './hermesmodels.mjs';
import { advance as advanceSetup, loadSetup } from './onboard.mjs';

export const CHECK_IN_MS = 60_000;
/** How often the log says a hub still answers, when nothing else is written. */
export const ALIVE_MS = 60 * 60_000;
export const UPDATE_CHECK_MS = 6 * 3600_000;
export const USAGE_MS = 3600_000;
/** Days sent: 30 on the first pass after the user opted in (or the worker started), then the last 3 (a day sent again replaces it). */
export const USAGE_FIRST_DAYS = 30, USAGE_DAYS = 3;
/** Exit code of a worker that installed an update and wants to start again on it. */
export const RESTART = 75;
/** Exit code of a worker that found no hub left (the key file gone, or empty) for EMPTY_TICKS check-ins in a row. */
export const NO_HUBS = 76;
export const EMPTY_TICKS = 3;
/** Exit code of a worker (or a supervisor) that found another one of this installation running: it holds the lock. */
export const LOCKED = 77;

/**
 * Appends to connector.log, only while the connector is installed (its manifest is there): never creates its folder again. A line
 * the file does not take is not lost without a trace: it goes to stderr (a service's journal), after one line that says why.
 */
export const logTo = (home, { err = (s) => writeSync(2, s) } = {}) => {
  let failing = null;
  return (what) => {
    const text = `${new Date().toISOString()} service ${oneLine(what)}\n`;
    try {
      if (!existsSync(manifestPath(home))) return;
      appendFileSync(join(home, 'connector.log'), text);
      failing = null;
    } catch (e) {
      try {
        const why = e.code ?? e.message;
        if (failing !== why) { failing = why; err(`conclave: connector.log cannot be written (${oneLine(why)}); its lines go here until it can\n`); }
        err(text);
      } catch { /* no stderr either */ }
    }
  };
};
const verOf = (text) => /(\d+\.\d+\.\d+(?:-[a-z0-9.]+)?)/.exec(String(text ?? ''))?.[1] ?? null;

/** Node, git and the clients on this PC: `{node, git, clients}`; a client whose version cannot be read is `null`. */
export function versionsOnPc(home, exec = execDefault, win = process.platform === 'win32') {
  const git = gitPath(home);
  const gitVer = git ? verOf(exec(git, ['--version']).stdout) : null;
  const clients = [];
  for (const c of CLIENTS) {
    const client = c.id;
    for (const n of (win ? [c.program.name + '.exe', c.program.name + '.cmd'] : [c.program.name])) {
      const r = exec(n, ['--version']);
      if (r.status === 0 || verOf(r.stdout)) { clients.push({ client, version: verOf(r.stdout) }); break; }
    }
  }
  return { node: process.versions.node, git: gitVer, clients };
}

/**
 * The check-in body for one hub section (docs/connector.md "The connector's report"). The context field (numbers only, under the
 * usage opt-in; left out while it is off) needs the section and the worker's reader cache (contextsize.mjs).
 */
export function report(home, hubKey, pc, section = null, contextCache = null, soloJobs = false, repositories = false) {
  const s = readSettings(home);
  // The isolation level (docs/connector.md): standard here; the hardened service reports its own.
  const context = contextCache ? contextReport(home, hubKey, section, contextCache, { labelToId: (l) => agentIdOf(home, hubKey, l) }) : undefined;
  return { version: CONNECTOR_VERSION, platform: platformId(), node: pc.node, git: pc.git, clients: pc.clients, ...(pc.hermes_models ? { hermes_models: pc.hermes_models } : {}), ...s, hardware_opt_in: hardwareOptIn(home), usage_opt_in: usageOptIn(home), isolation: isHardened(home) ? 'hardened' : 'standard', key_store: isHardened(home) ? 'service' : storeName(home), agents: runningAgents(home, hubKey), destinations: reportDestinations(home, soloJobs, hubKey, repositories), ...(() => { const k = legacyLeftoverKindsCached(home); return { legacy_leftovers: k.length > 0, legacy_leftover_kinds: k }; })(), ...(context ? { context } : {}) };
}

/** The rows a `check` order reports: one per agent folder of that hub, then the connector's own. At most 40. */
export async function checkRows(home, section, claudeJson) {
  const rows = [];
  for (const b of foldersOfHub(home, section.hub_id, section.ca_sha256).slice(0, 36)) {
    const r = await runCheck(home, b.path, { claudeJson });
    // A folder blocked since it was allowed names what changed (check.mjs pc_detail, at most 200 characters), not the general sentence.
    rows.push({ name: `Agent ${b.agent}`, ok: r.ok, detail: (r.pc_detail ?? r.line).slice(0, 200) });
  }
  rows.push({ name: 'Connector', ok: true, detail: `Version ${CONNECTOR_VERSION} on ${platformId()}.` });
  rows.push({ name: 'Updates', ok: true, detail: autoUpdateOn(home) ? 'Updates to approved versions are on.' : 'Updates are turned off on this PC by its user.' });
  const rb = readBuilds(home).rolled_back;
  if (rb) rows.push({ name: 'Rollback', ok: false, detail: `Version ${rb} did not start, so this PC went back to the previous verified build.` });
  return rows;
}

/**
 * A refused renewal (pause, lockdown, suspended key) ends a run the wake started: the broker tells the wake which folder and hub,
 * and the wake stops the whole process tree of the run there. A chat opened by hand is not the wake's to stop (stopFolder says false).
 */
export function wireRefusal(broker, wake) {
  if (broker) broker.onRefused = (run) => wake.stopFolder(run.folder, run.hubKey);
}

/**
 * One worker: resolves `'restart'` after an update, `'no_hubs'` once no hub is left for EMPTY_TICKS check-ins in a row
 * (after an uninstall or the last hub's disconnect), or `'stopped'` when `signal` aborts. `deps` replaces the clock, the
 * interval, the update, the disconnect, the usage interval (`usageMs`) and the exec for tests.
 */
export async function runWorker({ home, signal, log = logTo(home), claudeJson, deps = {} }) {
  let localConsole;
  // One worker per installation: run/worker.json names it (process id and start time). A second one stops at once, so
  // two workers never check in, run orders or write state side by side.
  // Only while the connector is installed here (its manifest is there): a folder an uninstall emptied gets no file back.
  const lock = deps.noLock || !existsSync(manifestPath(home)) ? { ok: true, release: () => {} } : takeProcessLock(workerLockPath(home), 'worker');
  if (!lock.ok) { log(`another worker is running (${holderText(lock.holder)}); this one stops`); return 'locked'; }
  process.once('exit', lock.release);
  // What a save that never finished left behind is removed at every start (paths.mjs), where the connector is installed.
  if (existsSync(manifestPath(home))) { const n = removeLeftovers(home); if (n) log(`removed ${n} temporary file(s) that unfinished saves had left`); }
  // Short-lived SSH logins whose certificates all expired are removed at every start, also for a hub that no longer answers.
  try { pruneShortLogins(home); } catch { log('expired short-lived task logins could not be removed'); }
  const exec = deps.exec ?? execDefault;
  const update = deps.updateTo ?? updateTo;
  const disconnect = deps.disconnect ?? runDisconnect;
  const usageEvery = deps.usageMs ?? USAGE_MS;
  const usageMinInterval = deps.usageMinIntervalMs ?? CHECK_IN_MS;
  let usageAt = 0, usageRevision = '', backfilled = false;
  const usageEventRevision = () => {
    try {
      const { size, mtimeMs } = statSync(eventsPath(home));
      return `${size}:${mtimeMs}`;
    } catch { return ''; }
  };
  let lastAnswerAt = Date.now(), watching = false;
  const checkIns = new Map();
  // Measure-only hubs and the samples waiting for each; sampling runs only while one exists and the user opted in.
  const measured = new Map();
  let sample = null;
  const sampling = setInterval(() => {
    if (!measured.size) return;
    if (!hardwareOptIn(home)) { sample = null; for (const q of measured.values()) q.length = 0; return; }
    if (!sample) { sample = (deps.sampler ?? sampler)(); return; } // the first reading only starts the CPU clock
    try { const s = sample(); for (const q of measured.values()) queueSample(q, s); } catch (e) { log(`the machine could not be measured (${e.message})`); }
  }, deps.sampleMs ?? SAMPLE_MS);
  signal?.addEventListener('abort', () => clearInterval(sampling), { once: true });

  /** Sends a measure-only hub its waiting samples; they are kept for the next check-in only when the hub could not be reached. */
  async function sendSamples(section, hub, auth, q) {
    if (!q.length) return;
    const batch = q.splice(0, q.length);
    const r = await request(hub, 'POST', '/connector/v1/hardware', { body: { samples: batch }, headers: auth }).catch((e) => ({ status: 0, reason: e.reason }));
    if (r.status === 0 || r.status >= 500) { const keep = [...batch, ...q].slice(-SAMPLE_MAX); q.length = 0; q.push(...keep); log(`hub ${section.hub_id}: samples not sent (${r.reason ?? r.status}); kept for the next check-in`); }
    else if (r.status !== 200) log(`hub ${section.hub_id}: samples refused (${r.json?.error ?? r.status})`);
  }

  /** Reads usage once for every hub and sends each hub only its own days, over its pinned connection with its app key. */
  async function reportUsage(hubs) {
    if (!usageOptIn(home)) { backfilled = false; return false; }
    const days = backfilled ? USAGE_DAYS : USAGE_FIRST_DAYS;
    let failed = false;
    const u = await collectUsage(home, { days });
    for (const h of u.hubs) {
      const section = Object.values(hubs).find((x) => x && x.hub_id === h.hub_id && x.ca_sha256 === h.ca_sha256);
      if (!section) continue;
      const c = connect(section);
      if (!c.ok) { failed = true; continue; }
      const auth = { Authorization: `Bearer ${section.app_key}` };
      const post = async (path, body) => {
        const r = await request(c.hub, 'POST', path, { body, headers: auth });
        if (r.status !== 200 || r.json?.ok !== true) throw new Error(`usage was not acknowledged (HTTP ${r.status})`);
        const rejected = Array.isArray(r.json?.rejected) ? r.json.rejected.length : 0;
        if (rejected) log(`hub ${h.hub_id}: kept valid usage for ${body.day}; the hub rejected ${rejected} row(s)`);
      };
      try { const sent = await sendUsage(home, h, post); if (sent.length) log(`hub ${h.hub_id}: usage sent for ${sent.length} day(s)`); }
      catch (e) { log(`hub ${h.hub_id}: ${e.reason ?? e.message}`); failed = true; } // the next hubs still get theirs
    }
    if (!failed) backfilled = true; // a hub that missed its 30 days gets them on the next pass
    return !failed;
  }
  const interval = deps.intervalMs ?? CHECK_IN_MS;
  const bridges = new Map();
  const refusedHubs = new Set();
  const features = new Map();
  const supports = (hubKey, feature) => features.get(hubKey)?.has(feature) ?? false;
  // Vault sync (docs/vault-sync.md): the mirrors of this PC, one loop each, nudged by the stream's `vault_changed`.
  const syncHost = createSyncHost({ home, log: (m) => log(m), ...(deps.syncHost ?? {}) });
  const repositoryRuns = new Set();
  // The context reader's state per session the connector started, kept in memory: each check-in reads only what was added.
  const contextCache = new Map();
  let pc = versionsOnPc(home, exec), pcAt = Date.now(), confirmed = false, encrypted = false, restart = false;
  // The model names Hermes can reach (read only, names only; hermesmodels.mjs), looked up with the client versions: once an hour, only where Hermes is installed.
  let hadModels = false; // Hermes gone from the PC after it listed models: say the list is empty once, so the hub drops it.
  const withHermesModels = async (p) => {
    if (p.clients.some((c) => c.client === 'hermes')) p.hermes_models = await (deps.hermesModels ?? readHermesModels)().catch(() => []);
    else if (hadModels) p.hermes_models = [];
    hadModels = !!p.hermes_models?.length;
  };
  await withHermesModels(pc);
  const sleepOn = (signal, ms) => new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });

  // A result is kept in the outbox before it is sent and resent at every check-in until the hub has it (outbox.mjs).
  const outboxContext = (hubKey, hub, auth) => ({ home, hubKey, hub, auth, request, log,
    onSoloSettled: (jobId, orderId) => forgetSoloCompletion(home, hubKey, jobId, orderId) });
  const result = (hubKey, hub, auth, id, state, res, soloJob) => sendResult(outboxContext(hubKey, hub, auth), id, state, res, soloJob);
  const inflight = new Set();
  const deferredOrders = new Set();
  const resultIntakePaused = new Set();
  const stopOnlyHubs = new Set();
  const intakePaused = (hubKey, section) => {
    if (!resultOutboxFull(home, hubKey)) {
      resultIntakePaused.delete(hubKey);
      return false;
    }
    if (!resultIntakePaused.has(hubKey)) log(`hub ${section.hub_id}: new orders wait until queued results can be delivered`);
    resultIntakePaused.add(hubKey);
    return true;
  };
  const wakeTicks = new Map(), wakeDeliveries = new Map();
  const moreDeliveries = new Set();
  const updateChecked = new Map(), updateHolds = new Map(), updateCandidates = new Map();
  let activeJob = null;
  let updating = false;

  const busy = () => activeJob || wakeTicks.size || wakeDeliveries.size;
  const canUpdate = () => !busy() && !updating && !restart && !signal?.aborted;
  const orderedUpdateWaiting = () => [...updateHolds.values()].some(until => until > Date.now());
  const updateWaiting = () => (orderedUpdateWaiting() || updateCandidates.size) && autoUpdateOn(home);
  const forgetUpdates = (hubKey) => { updateHolds.delete(hubKey); updateCandidates.delete(hubKey); updateChecked.delete(hubKey); };

  async function approvedVersions(hub, auth) {
    const a = await request(hub, 'GET', '/connector/v1/versions/approved', { headers: auth });
    return a.status === 200 && Array.isArray(a.json?.versions) ? a.json.versions : null;
  }

  async function installUpdate(hub, auth, want, approved) {
    // The files come from this hub first and from GitHub when the hub cannot give one (update.mjs); either way the signature decides.
    const u = await update(home, { version: want, approved, hub });
    const from = u.source === 'hub' ? ' from the hub' : u.source === 'github' ? ' from GitHub' : u.source === 'hub+github' ? ' from the hub and GitHub' : '';
    log(u.ok ? `updated to ${want}${from}; restarting on it` : `update to ${want} refused${from}: ${u.reason}${u.reason === 'new_needs_node' ? ` (${updateLine(u.reason, u)})` : ''}`);
    // The hub keeps the outcome for the PC's page, and raises an alert when the PC refused a release it could not trust. An older hub
    // has no such route (404): the update itself is not affected.
    const reason = !u.ok && /^[a-z_]{1,40}$/.test(String(u.reason ?? '')) ? u.reason : null;
    await request(hub, 'POST', '/connector/v1/update-result', { headers: auth, body: { version: want, ok: !!u.ok, reason, source: ['hub', 'github', 'hub+github'].includes(u.source) ? u.source : null } }).catch(() => {});
    return u;
  }

  async function checkAutomaticUpdate(hubKey, section, hub, auth) {
    if (Date.now() < (updateChecked.get(hubKey) ?? 0)) return;
    const approved = await approvedVersions(hub, auth).catch(() => null);
    const at = Date.now();
    updateChecked.set(hubKey, at + (approved ? UPDATE_CHECK_MS : CHECK_IN_MS));
    const version = approved && pickUpdate(approved, CONNECTOR_VERSION, failedVersions(home));
    if (version) updateCandidates.set(hubKey, { version, hub, auth, approved, at, section });
    else updateCandidates.delete(hubKey);
  }

  async function applyAutomaticUpdate() {
    if (!updateCandidates.size || !canUpdate() || orderedUpdateWaiting() || !autoUpdateOn(home)) return;
    const version = pickUpdate([...updateCandidates.values()].map(c => c.version), CONNECTOR_VERSION, failedVersions(home));
    if (!version) { updateCandidates.clear(); return; }
    const [hubKey, candidate] = [...updateCandidates].find(([, c]) => c.version === version);
    updating = true;
    try {
      // Recheck the hub after waiting for a long job. Local approval and the release signature still decide.
      const { hub, auth, at } = candidate;
      const approved = Date.now() - at >= CHECK_IN_MS ? await approvedVersions(hub, auth) : candidate.approved;
      if (!approved?.includes(version)) updateChecked.delete(hubKey);
      else if (autoUpdateOn(home) && !restart && !signal?.aborted && sectionNow(hubKey, candidate.section)) {
        const installed = await installUpdate(hub, auth, version, approved);
        if (installed?.ok) restart = true;
      }
    } catch (e) { log(`update check failed (${e.reason ?? e.message})`); }
    finally { updating = false; updateCandidates.delete(hubKey); }
  }

  // A response from a previous pairing must never start work on this PC.
  function sectionNow(hubKey, previous) {
    const keys = readKeyFile(home);
    const current = keys.ok && keys.data.hubs?.[hubKey];
    return current && !current.disconnected_at && current.app_key === previous.app_key && current.origin === previous.origin ? current : null;
  }
  const containers = deps.containers ?? localContainerRuntime({ home });
  let containersSweptAt = 0;

  async function orders(hubKey, section, hub, auth, given, rehanded = []) {
    let stopOnly = intakePaused(hubKey, section);
    if (stopOnly && !given && !stopOnlyHubs.has(hubKey)) return;
    let list = given;
    if (!list) {
      const r = await request(hub, 'GET', '/connector/v1/orders' + (stopOnly ? '?stop_only=1' : ''), { headers: {...auth,'x-conclave-order-replay':'1'} });
      if (r.status !== 200 || !Array.isArray(r.json?.orders)) return;
      list = r.json.orders;
      rehanded = r.json.rehanded ?? [];
    }
    // Keep the PC free for an explicit update once the current job drains. A fetch can temporarily omit an
    // already handed-out order, so only a timeout or loss of the hub's connection clears an unanswered hold.
    const updateOrders = list.filter(raw => raw?.kind === 'update' && validateOrder(raw).ok && !wasHandled(home, hubKey, raw.id));
    const now = Date.now();
    if (updateOrders.length) updateHolds.set(hubKey, now + 2 * CHECK_IN_MS);
    else if ((updateHolds.get(hubKey) ?? 0) <= now) updateHolds.delete(hubKey);
    if (updateOrders.length) list = [...updateOrders, ...list.filter(raw => !updateOrders.includes(raw))];
    for (const raw of list) {
      if (restart || signal?.aborted || refusedHubs.has(hubKey)) break;
      if (typeof raw?.id !== 'string' || !/^pca_[A-Za-z0-9_-]{1,80}$/.test(raw.id)) { log('an order without a valid id was ignored'); continue; }
      // The hub offers orders again until their results arrive. A pending wake stays eligible and deduplicates against its local queue.
      const key = `${hubKey}:${raw.id}`;
      if (inflight.has(key)) continue;
      const handled = wasHandled(home, hubKey, raw.id);
      if (handled && !rehanded.includes(raw.id)) continue;
      // An unfinished checkout has its own resumable journal. resumeRestores verifies the order before advancing it.
      if (raw.kind === 'restore' && rehanded.includes(raw.id) && activeRestores(home, hubKey).some(s =>
        s.order_id === raw.id && s.checkout_id === raw.payload?.checkout_id && s.destination_id === raw.payload?.destination_id)) continue;
      if (needsReceipt(home, hubKey, raw.id, { rehanded: rehanded.includes(raw.id), deferredHere: deferredOrders.has(key) })) {
        const known = await replayOrderReceipt(outboxContext(hubKey, hub, auth), raw.id);
        if (!known) await request(hub,'POST',`/connector/v1/orders/${raw.id}/uncertain`,{headers:auth,body:{}}).catch(() => {});
        continue;
      }
      // Work deferred in this process has not run. After a restart a rehand needs a receipt or operator review, unless the journal
      // says it was held back unstarted (held below): that one simply runs.
      if (deferredOrders.size >= 1000) deferredOrders.delete(deferredOrders.values().next().value);
      deferredOrders.add(key);
      section = sectionNow(hubKey, section);
      if (!section) return;
      stopOnly ||= intakePaused(hubKey, section);
      if (stopOnly && !(raw?.kind === 'deliver' && raw.payload?.reason === 'stop')) continue;
      const job = raw.kind === 'check' && ['solo_start', 'solo_cleanup'].includes(raw.payload?.operation);
      const delivery = raw.kind === 'deliver' && !['reset', 'stop'].includes(raw.payload?.reason);
      // Held back: the hub will offer it again. The journal keeps it as held, not started, across a restart.
      const hold = () => { try { holdOrder(home, hubKey, raw.id); } catch (e) { log(`order ${raw.id}: could not note it as held (${e.message})`); } };
      if (job && (activeJob || updating || updateWaiting())) { hold(); continue; }
      if (delivery && (updating || updateWaiting())) { hold(); continue; }
      if (delivery && wakeDeliveries.has(hubKey)) { hold(); moreDeliveries.add(hubKey); continue; }
      const controller = job ? new AbortController() : null;
      inflight.add(key);
      const execute = async () => {
        // Waiting orders stay eligible for redelivery. A running order is deduplicated until its result is journaled.
        let begun = false;
        try {
          beginExecution(home,hubKey,raw.id);
          begun = true;
          const outcome=await handleOrder(hubKey, section, hub, auth, raw, controller?.signal);
          finishExecution(home,hubKey,raw.id,outcome !== 'wait');
          if (outcome !== 'wait') deferredOrders.delete(key);
        }
        // An order that failed while running may have done part of its work, so it stays marked as started: the hub offers it again,
        // and this PC answers with its result if one was kept, or asks the operator to review it. Only one that never began runs again.
        catch (e) {
          log(begun ? `order ${raw.id} failed while running (${e.reason ?? e.message}); it may have done part of its work, so it is not run again here: the hub asks the operator to review it unless its result was kept`
            : `order ${raw.id} could not start (${e.reason ?? e.message}); nothing ran, and it is handed out again`);
        }
        finally { inflight.delete(key); }
      };
      if (controller) {
        const running = { hubKey, controller, done: null };
        activeJob = running;
        running.done = execute().finally(() => { activeJob = null; });
      } else if (delivery) {
        // A typed answer may take a model turn. Keep the order journal and deduplication while the check-in loop continues.
        wakeDeliveries.set(hubKey, execute().finally(() => {
          wakeDeliveries.delete(hubKey);
          if (moreDeliveries.delete(hubKey) && !restart && !signal?.aborted && !updating && !updateWaiting()) {
            return orders(hubKey, section, hub, auth).catch((e) => log(`hub ${section.hub_id}: orders failed (${e.reason ?? e.message})`));
          }
        }));
      } else await execute();
    }
  }

  async function handleOrder(hubKey, section, hub, auth, raw, jobSignal) {
    {
      const v = validateOrder(raw);
      if (!v.ok) { log(`order ${raw.id} refused: ${v.reason}`); await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS[v.reason] }); return; }
      const { kind, payload } = v.order;
      if (kind === 'container_work') {
        const outcome=measured.has(hubKey) ? {state:'failed',result:{status:'refused'}} : await containers.work(hubKey,payload,section.hub_id);
        await result(hubKey,hub,auth,raw.id,outcome.state,outcome.result);
      } else if (kind === 'check' && ['solo_start', 'solo_cleanup'].includes(payload.operation)) {
        if (measured.has(hubKey)) {
          await result(hubKey, hub, auth, raw.id, 'failed', { problem: payload.operation === 'solo_start' ? 'client_missing' : 'cleanup_off' }, payload.job_id);
          return;
        }
        const plan = await request(hub, 'POST', '/connector/v1/solo-job/plan', { headers: auth, body: { order: raw.id, job_id: payload.job_id, ...(supports(hubKey, 'solo_files') ? { file_jobs: true } : {}), ...(supports(hubKey, 'solo_folder_access') ? { folder_jobs: true } : {}),
          ...(supports(hubKey, 'solo_folder_preflight') ? { folder_preflight: true } : {}), ...(supports(hubKey, 'solo_ssh_evidence') ? { ssh_jobs: true, ssh_evidence: true } : {}),
          ...(supports(hubKey, 'solo_additional_source') ? { additional_source: true } : {}),
          ...(supports(hubKey, 'solo_project_edits') ? { project_edits: true } : {}), ...(supports(hubKey, 'solo_claude') ? { claude_jobs: true } : {}), ...(supports(hubKey, 'solo_hermes') ? { hermes_jobs: true } : {}),
          ...(supports(hubKey, 'solo_hermes_job_model') ? { hermes_job_model: true } : {}), ...(supports(hubKey, 'solo_teams') ? { team_jobs: true } : {}), ...(supports(hubKey, 'solo_apply') ? { apply_jobs: true } : {}) } }).catch(() => null);
        // A job already queued on a hub without SSH receipts cannot run safely. Its old result parser still accepts this failure.
        const oldSshRefusal = !supports(hubKey, 'solo_ssh_evidence') && plan?.status === 409
          && plan.json?.message === 'This order requires a connector with SSH job support.';
        const oldSshPlan = plan?.status === 200 && plan.json?.job_id === payload.job_id && plan.json.operation === 'solo_start'
          && plan.json.ssh_target && (!supports(hubKey, 'solo_ssh_evidence') || plan.json.ssh_evidence !== true);
        if (oldSshRefusal || oldSshPlan) {
          log(`hub ${section.hub_id}: SSH job refused before launch because the hub cannot record verification`);
          await result(hubKey, hub, auth, raw.id, 'failed', { problem: 'file_run_failed' }, payload.job_id);
          return;
        }
        if (plan?.status !== 200 || plan.json?.job_id !== payload.job_id || plan.json.operation !== payload.operation) return 'wait';
        const registerJobSsh = supports(hubKey, 'solo_ssh_evidence') && plan.json.register_ssh_target === true
          ? async alias => {
            if (jobSignal.aborted) return false;
            const r = await request(hub, 'POST', '/connector/v1/solo-job/ssh-target',
              { headers: auth, body: { order: raw.id, job_id: payload.job_id, alias } }).catch(() => null);
            return !jobSignal.aborted && r?.status === 200 && r.json?.ok === true;
          } : undefined;
        const jobController = new AbortController();
        const signal = AbortSignal.any([jobSignal, jobController.signal]);
        let progress;
        const renew = async () => {
          if (signal.aborted) return false;
          try {
            const r = await request(hub, 'POST', `/connector/v1/orders/${raw.id}/progress`, { headers: auth, body: { note: 'Files job is running.' } });
            if ([401, 403, 404, 409, 423].includes(r?.status)) jobController.abort();
            return r?.status === 200 && !signal.aborted;
          } catch { return false; }
        };
        if (plan.json.renewable === true) {
          if (!await renew()) return 'wait';
          progress = setInterval(renew, 60_000);
          progress.unref?.();
        }
        let outcome;
        try {
          outcome = await (deps.runSoloJob ?? runSoloJob)({ home, hubKey, plan: plan.json, orderId: raw.id, signal, registerJobSsh, log });
        } finally { clearInterval(progress); }
        if (outcome.state === 'wait') return 'wait';
        await result(hubKey, hub, auth, raw.id, outcome.state, outcome.result, payload.job_id);
      }
      else if (kind !== 'update' && measured.has(hubKey)) await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS.measure_only });
      else if (kind === 'check' && payload.operation === 'work_grant') {
        const code = await wake.grantWorkFolder({ hubKey, section, hub, auth }, payload);
        await result(hubKey, hub, auth, raw.id, 'done', { code });
      }
      else if (kind === 'check' && payload.operation === 'work_access') {
        const code = await wake.checkWorkAccess({ hubKey, section, hub, auth }, payload);
        await result(hubKey, hub, auth, raw.id, 'done', { code: !payload.detailed_reasons && code.startsWith('work_') ? 'unmanaged_permissions' : code });
      }
      else if (kind === 'check' && payload.operation === 'open_console') {
        const now = Date.now(), expires = Number(payload.expires_at);
        let opened = { ok: false, reason: 'The request to open the console expired.' };
        if (isHardened(home)) opened = { ok: false, reason: 'The isolated connector has no desktop session.' };
        else if (expires > now && expires - now <= 120_000) {
          if (!localConsole) {
            const { createConsoleOpener } = await import('./screen.mjs');
            localConsole = createConsoleOpener(home, { claudeJson });
          }
          opened = await localConsole.open();
        }
        await result(hubKey, hub, auth, raw.id, opened.ok ? 'done' : 'failed', opened.ok ? null : { reason: opened.reason });
      }
      else if (kind === 'check') await result(hubKey, hub, auth, raw.id, 'done', { checks: await checkRows(home, section, claudeJson) });
      else if (kind === 'reach') {
        // Hardware's check of machines on this network (reach.mjs): fixed ports and method, local addresses only, typed results only.
        if (checksOff(home)) { log(`check of ${payload.targets.length} machine(s) refused: checks are off on this PC`); await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS.checks_off, code: 'checks_off' }); return; }
        const results = await (deps.runReach ?? runReach)(payload.targets, deps.reachDeps ?? {});
        const answered = results.filter((r) => r.state === 'reachable').length;
        try { logReach(home, { at: Date.now(), hub: section?.hub_id ?? null, machines: results.length, answered }); } catch { /* the screen's list only */ }
        log(`checked ${results.length} machine(s) for the hub: ${answered} answered`);
        await result(hubKey, hub, auth, raw.id, 'done', { results });
      }
      else if (kind === 'update') {
        if (!autoUpdateOn(home)) {
          updateHolds.delete(hubKey);
          await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS.auto_update_off });
          return;
        }
        if (!canUpdate()) return 'wait';
        updating = true;
        let installed;
        try {
          const approved = await approvedVersions(hub, auth).catch(() => null);
          if (!sectionNow(hubKey, section) || refusedHubs.has(hubKey) || signal?.aborted) return 'wait';
          if (!autoUpdateOn(home)) {
            await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS.auto_update_off });
            return;
          }
          installed = await installUpdate(hub, auth, payload.version, approved ?? [])
            .catch(e => ({ ok: false, reason: e.reason ?? 'download_failed' }));
          await result(hubKey, hub, auth, raw.id, installed?.ok ? 'done' : 'failed', installed?.ok ? null : { reason: updateLine(installed?.reason, installed) });
        } finally {
          if (installed?.ok) restart = true;
          updating = false;
          updateHolds.delete(hubKey);
        }
      } else if (kind === 'deliver' && payload.reason === 'reset') {
        // Reset (reset.mjs): a hand-opened chat is answered now with the person's steps; a session the wake holds waits for its turn to end.
        const r = onResetOrder(home, hubKey, v.order);
        if (r.state === 'failed') await result(hubKey, hub, auth, raw.id, 'failed', { reason: r.reason, code: r.code });
      } else if (kind === 'deliver' && payload.reason === 'stop') {
        // The operator's Stop (audited by the hub): the run ends, its session is kept.
        const stopped = await wake.stop({ hubKey, section, hub, auth }, payload.agent_id, payload.run).catch(() => null);
        const reason = stopped === null ? 'The connector could not stop the running process.' : ORDER_REASONS.no_run;
        await result(hubKey, hub, auth, raw.id, stopped ? 'done' : 'failed', stopped ? null : { reason });
      } else if (kind === 'deliver') {
        // The wake (wake.mjs): a turn starts, the running turn takes the item as a notice, or the order says why not.
        const r = await wake.onDeliver({ hubKey, section, hub, auth, wakeBudget: supports(hubKey, 'token_wake_budget'), briefs: briefVersions.get(hubKey) ?? null }, v.order, ORDER_REASONS);
        if (r.state === 'done') await result(hubKey, hub, auth, raw.id, 'done', null);
        else if (r.state === 'failed') await result(hubKey, hub, auth, raw.id, 'failed', { reason: r.reason, code: r.code });
        else if (r.state === 'open') return 'wait';
      } else if (kind === 'release') {
        // A team moved to another PC leaves this one (releaseorder.mjs): its runs stop, its entries and keys go, clean folders it made too.
        const r = await runRelease(home, hubKey, payload, { stopAgent: (id) => wake.stop({ hubKey, section, hub, auth }, id), claudeJson });
        log(`released ${r.removed.length + r.kept.length} agent(s) of a moved team: ${r.removed.length} folder(s) removed, ${r.kept.length} kept`);
        await result(hubKey, hub, auth, raw.id, 'done', r);
      } else if (kind === 'transfer_key') {
        // The target of a Soul and data transfer (packorder.mjs): its key pair, the private half kept on this PC only.
        try { sweepTransferKeys(home); } catch { /* the next order sweeps */ }
        const r = onTransferKey(home, hubKey, payload);
        await result(hubKey, hub, auth, raw.id, r.state, r.result);
      } else if (kind === 'pack') {
        // A Soul and data member of a transfer (packorder.mjs): its folder and memory, sealed to the target's key and uploaded.
        const r = await (deps.runPack ?? runPack)(home, hubKey, payload, { hub, auth, request, stopAgent: (id) => wake.stop({ hubKey, section, hub, auth }, id), gitBin: deps.gitBin });
        if (r.state === 'wait') { log(`pack for a transfer waits for the PC user's answer on the connector screen`); return 'wait'; }
        log(r.state === 'done' ? `packed ${payload.agent_id} for a transfer (${r.result.chunks} chunk(s))` : `pack for a transfer failed (${r.result.code})`);
        await result(hubKey, hub, auth, raw.id, r.state, r.result);
      } else if (kind === 'restore') beginRestore(home, hubKey, v.order); // carried out by resumeRestores, at once and on every later check-in
      else await result(hubKey, hub, auth, raw.id, 'failed', { reason: ORDER_REASONS.disconnect_elsewhere });
    }
  }

  /**
   * Carries every unfinished restore of this hub as far as it goes. A restore order stays open while its checkout is live, so
   * one the connector restarted in the middle of, or one that waits for the PC's user, is taken up again here at each check-in.
   */
  // A restore whose order the hub no longer has (closed, expired, or the checkout gone) answers 404 not_found. A restored hub can
  // answer that for a while, so the restore stops only after this many such answers in a row, spread over at least this long.
  const RESTORE_GONE_ANSWERS = deps.restoreGoneAnswers ?? 5, RESTORE_GONE_MS = deps.restoreGoneMs ?? 6 * 3600_000;
  async function resumeRestores(hubKey, section, hub, auth) {
    for (const s of activeRestores(home, hubKey)) {
      if (signal?.aborted || restart) return;
      // A restored hub can hold this order while its onboarding request still looks active.
      // The progress route accepts only this PC's open order. Preserve the journal if the hub cannot confirm it.
      const progressPath = `/connector/v1/orders/${s.order_id}/progress`;
      const permit = await request(hub, 'POST', progressPath, { headers: auth, body: { note: s.last_note || 'Checking checkout progress.' } }).catch(() => null);
      const hadGone = Boolean(s.gone);
      const answer = restoreAnswer(s, permit, Date.now(), { answers: RESTORE_GONE_ANSWERS, ms: RESTORE_GONE_MS });
      if (answer === 'ended') {
        log(`restore ${s.checkout_id}: the hub no longer has its order (not found ${s.gone.answers} times since ${new Date(s.gone.since).toISOString()}); stopped`);
        finishRestore(home, s, 'ended');
        continue;
      }
      if (answer === 'gone') { saveRestore(home, s); continue; }
      if (answer === 'absent') continue;
      if (hadGone) saveRestore(home, s);
      const r = await (deps.runRestore ?? runRestore)({ home, hubKey, section, hub, auth, claudeJson, node: deps.node, connector: deps.connector, gitBin: deps.gitBin }, s);
      if (r.phase === 'waiting') {
        if (r.retry) log(`restore ${s.checkout_id}: will try again (${r.retry})`);
        if (r.note && r.note !== s.last_note) {
          const p = await request(hub, 'POST', progressPath, { body: { note: r.note }, headers: auth }).catch((e) => ({ status: 0, reason: e.reason }));
          if (p.status === 200) { s.last_note = r.note; saveRestore(home, s); }
        }
      } else if (r.phase === 'done') { log(`restore ${s.checkout_id}: confirmed`); await result(hubKey, hub, auth, s.order_id, 'done', { start_lines: r.start_lines, ...(r.notes?.length ? { notes: r.notes } : {}) }); }
      else if (r.phase === 'failed') { finishRestore(home, s, 'failed'); log(`restore ${s.checkout_id}: failed (${r.reason})`); await result(hubKey, hub, auth, s.order_id, 'failed', { reason: String(r.reason).slice(0, 200) }); }
      else { finishRestore(home, s, 'ended'); log(`restore ${s.checkout_id}: the checkout ended; stopped`); }
    }
  }

  /**
   * The team request this PC filed (docs/onboarding.md, "The installer, in one step"): one step of setup each check-in, so an approved request is
   * picked up, built and confirmed with no one at the screen and no command to run. Nothing happens while there is no request, or one that is finished or closed.
   * A phase is logged once when it changes.
   */
  const setupPhase = new Map();
  // A step that failed (an error, or agents whose folders did not build) is tried again after a wait that doubles from one minute to half an hour, so a request that cannot finish does not retry at every check-in. Any other answer starts the wait over.
  const setupRetry = new Map();
  const SETUP_BACKOFF_BASE = deps.setupBackoffMs ?? 60_000, SETUP_BACKOFF_MAX = deps.setupBackoffMaxMs ?? 1_800_000;
  const setupFailed = (hubKey) => { const o = setupRetry.get(hubKey) ?? { n: 0 }; o.n += 1; o.at = Date.now() + Math.min(SETUP_BACKOFF_MAX, SETUP_BACKOFF_BASE * 2 ** (o.n - 1)); setupRetry.set(hubKey, o); };
  async function setupStep(hubKey, section) {
    if ((setupRetry.get(hubKey)?.at ?? 0) > Date.now()) return;
    let st;
    try { st = loadSetup(home, section.hub_id); } catch { return; }
    if (!st?.request || st.confirmed || ['denied', 'withdrawn', 'cancelled', 'collected'].includes(st.request.state)) return;
    try {
      const r = await (deps.advanceSetup ?? advanceSetup)(home, hubKey, { waitS: 0, claudeJson, node: deps.node, connector: deps.connector, gitBin: deps.gitBin });
      if (r.phase === 'set_up' && r.failed?.length) setupFailed(hubKey); else setupRetry.delete(hubKey);
      const line = r.phase === 'set_up' ? `set up (${r.built.length} built${r.failed.length ? `, ${r.failed.length} failed` : ''})` : r.phase === 'waiting' ? `waiting (${r.stage ?? 'admin'})` : r.phase;
      if (setupPhase.get(hubKey) !== line) { setupPhase.set(hubKey, line); log(`hub ${section.hub_id}: team request ${line}`); }
    } catch (e) { setupFailed(hubKey); const line = `not carried out (${e.reason ?? e.message})`; if (setupPhase.get(hubKey) !== line) { setupPhase.set(hubKey, line); log(`hub ${section.hub_id}: team request ${line}`); } }
  }

  /**
   * Key handovers waiting for this PC (docs/onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc): a rotated key
   * or a recruit's agents, picked up only after the PC's user allowed it on the local screen. One run per hub at a time; a hint while
   * one runs runs it again after.
   */
  const handing = new Map();
  async function handovers(hubKey, section) {
    if (refusedHubs.has(hubKey) || measured.has(hubKey) || !sectionNow(hubKey, section)) return;
    if (handing.get(hubKey)) { handing.set(hubKey, 'again'); return; }
    handing.set(hubKey, 'busy');
    try {
      do {
        handing.set(hubKey, 'busy');
        const r = await (deps.runHandovers ?? runHandovers)(home, hubKey, { claudeJson, node: deps.node, connector: deps.connector, gitBin: deps.gitBin });
        for (const h of r.handovers) {
          if (h.phase === 'confirmed' && h.agents) log(`hub ${section.hub_id}: key handover ${h.id} confirmed${h.failed?.length ? `; ${h.failed.length} folder(s) not built` : ''}`);
          else if (h.phase === 'failed') log(`hub ${section.hub_id}: key handover ${h.id} failed (${h.reason})`);
        }
      } while (handing.get(hubKey) === 'again' && !refusedHubs.has(hubKey) && !measured.has(hubKey) && sectionNow(hubKey, section));
    } catch (e) { log(`hub ${section.hub_id}: key handovers not carried out (${e.reason ?? e.message})`); } finally { handing.delete(hubKey); }
  }

  /**
   * The push stream for one hub (docs/connector.md, "The push stream"). It only says "orders waiting": after every open and every
   * event the orders are fetched as always, so a dropped stream loses nothing. When it cannot open (a proxy that blocks it, an
   * older hub) the same orders come by a long poll. Reconnects back off from 2 s to 60 s and honour the hub's Retry-After.
   */
  const streams = new Map();
  async function runStream(hubKey, section, hub, auth, ac) {
    const sig = ac.signal, install = (deps.installationId ?? installationId)(home);
    let fails = 0, pending = false, again = false;
    const fetchOrders = async () => {
      if (pending) { again = true; return; }
      pending = true;
      try { do { again = false; await orders(hubKey, section, hub, auth).catch((e) => log(`hub ${section.hub_id}: orders failed (${e.reason ?? e.message})`)); } while (again && !sig.aborted); } finally { pending = false; }
    };
    while (!sig.aborted && !restart) {
      const t0 = Date.now();
      const r = await openStream(hub, { headers: auth, signal: sig, query: `?installation=${install}`, onOrders: fetchOrders, onEvent: (n, d) => { if (n === 'vault_changed' && typeof d?.reader === 'string') syncHost.hint(d.reader, hubKey); else if (n === 'handovers') handovers(hubKey, section); }, ...(deps.streamTimings ?? {}) });
      if (sig.aborted || restart) break;
      if (r.status === 401 || r.status === 403) { log(`hub ${section.hub_id}: the push stream was refused (${r.status}); stopped`); break; }
      fails = Date.now() - t0 > 30_000 ? 0 : fails + 1;
      if (r.status === 0 && r.reason === 'tls_refused') { log(`hub ${section.hub_id}: the push stream was refused (tls_refused)`); fails = Math.max(fails, 3); }
      // The stream could not open or keeps failing: take the orders by long poll for a while, then try the stream again.
      if (r.reason === 'no_open' || r.status === 404 || r.status === 501 || fails >= 3) {
        log(`hub ${section.hub_id}: no push stream (${r.reason}); long polling`);
        // A stream that is not there at all (a proxy that blocks it, an older hub) is tried again after 5 min; one that only broke (a hub restart, a dropped
        // connection) after a minute, so a stream lost to an outage is not left on the long poll for long.
        const gone = r.reason === 'no_open' || r.status === 404 || r.status === 501;
        const until = Date.now() + (deps.longPollWindowMs ?? (gone ? 5 * 60_000 : 60_000));
        while (!sig.aborted && !restart && Date.now() < until) {
          const stopOnly = intakePaused(hubKey, section);
          if (stopOnly && !stopOnlyHubs.has(hubKey)) { await sleepOn(sig, 5000); continue; }
          const p = await request(hub, 'GET', `/connector/v1/orders?wait=${deps.longPollWait ?? 25}${stopOnly ? '&stop_only=1' : ''}`, { headers: {...auth,'x-conclave-order-replay':'1'}, timeoutMs: ((deps.longPollWait ?? 25) + 10) * 1000 }).catch((e) => ({ status: 0, reason: e.reason }));
          if (sig.aborted || restart) return;
          if (p.status === 200 && Array.isArray(p.json?.orders)) { if (p.json.orders.length) await orders(hubKey, section, hub, auth, p.json.orders, p.json.rehanded ?? []).catch((e) => log(`hub ${section.hub_id}: orders failed (${e.reason ?? e.message})`)); }
          else if (p.status === 401 || p.status === 403) return;
          else await sleepOn(sig, 5000);
        }
        fails = 0;
        continue;
      }
      // Backoff with jitter (half to one and a half times the step), so PCs that lost the hub together do not return together. Forever: only a refusal ends it.
      await sleepOn(sig, Math.max((r.retryAfter ?? 0) * 1000, Math.min(60_000, (deps.streamBackoffMs ?? 2000) * 2 ** Math.min(fails, 5)) * (0.5 + (deps.random ?? Math.random)())));
    }
  }

  function ensureStream(hubKey, section, hub, auth) {
    if (deps.noStream || measured.has(hubKey)) return;
    // A stream opened on an origin the key file no longer names (the hub moved behind a relay) is dropped and opened again on the new one.
    const open = streams.get(hubKey);
    if (open && (open.origin !== hub.origin || open.appKey !== section.app_key)) { log(`hub ${section.hub_id}: the pairing changed; reopening the push stream`); open.abort(); streams.delete(hubKey); }
    if (streams.has(hubKey)) return;
    const ac = new AbortController();
    ac.origin = hub.origin; ac.appKey = section.app_key;
    const stop = () => ac.abort();
    signal?.addEventListener('abort', stop, { once: true });
    streams.set(hubKey, ac);
    runStream(hubKey, section, hub, auth, ac).catch((e) => log(`hub ${section.hub_id}: the push stream stopped (${e.message})`)).finally(() => { signal?.removeEventListener('abort', stop); if (streams.get(hubKey) === ac) streams.delete(hubKey); });
  }

  /** One audit entry per grandfathered folder of this hub; kept and tried again at the next check-in when the hub does not take them. */
  /** One audit entry per folder allowed with a pickup (docs/connector.md, "Clicks"); kept and tried again until the hub takes it. */
  async function auditPickupAllowed(hubKey, section, hub, auth) {
    const todo = unauditedPickupAllowed(home, section.hub_id).slice(0, 100);
    if (!todo.length) return;
    try {
      const r = await request(hub, 'POST', '/connector/v1/folders-allowed-with-pickup', { body: { allowed: todo.map((t) => ({ agent_id: t.agent_id, ref: t.ref })) }, headers: auth });
      if (auditAcknowledged(r, todo.length)) markPickupAudited(home, todo.map((t) => t.key)); else log(`hub ${section.hub_id}: folders allowed with a pickup not audited yet (${r.status})`);
    } catch (e) { log(`hub ${section.hub_id}: folders allowed with a pickup not audited yet (${e.reason ?? e.message})`); }
  }

  async function auditGrandfathered(hubKey, section, hub, auth) {
    const todo = unauditedGrandfathered(home, section.hub_id).slice(0, 200);
    if (!todo.length) return;
    try {
      const r = await request(hub, 'POST', '/connector/v1/folders-grandfathered', { body: { agents: todo.map((t) => t.agent) }, headers: auth });
      if (auditAcknowledged(r, todo.length)) markAudited(home, todo.map((t) => t.key)); else log(`hub ${section.hub_id}: grandfathered folders not audited yet (${r.status})`);
    } catch (e) { log(`hub ${section.hub_id}: grandfathered folders not audited yet (${e.reason ?? e.message})`); }
  }

  /**
   * The real folder of each agent bound for this hub goes to the hub, which keeps each as a proposed folder for the operator to approve
   * (the transfers into this PC check approved folders only). Sent again only when the list changed; kept and tried again at the next
   * check-in when the hub does not take it. Never anything but the folder's canonical path and the agent's label.
   */
  const sentFolders = new Map();
  const idTries = new Map();
  async function registerFolders(hubKey, section, hub, auth) {
    // A folder `conclave migrate` registered by its old bridge name has no agent id yet: its key tells the hub who it is (agentid.mjs), once.
    try { const n = await backfillAgentIds(home, section.hub_id, section.ca_sha256, { tries: idTries }); if (n) log(`hub ${section.hub_id}: learned the agent id of ${n} folder(s) from their keys`); } catch (e) { log(`hub ${section.hub_id}: agent ids not learned yet (${e.reason ?? e.message})`); }
    const list = foldersOfHub(home, section.hub_id, section.ca_sha256).filter((b) => b.agent && b.path).map((b) => ({ agent: b.agent, ...(b.agent_id ? { agent_id: b.agent_id } : {}), path: b.path })).sort((a, b) => (a.path < b.path ? -1 : 1)).slice(0, 200);
    const sig = JSON.stringify(list);
    if (!list.length || sentFolders.get(hubKey) === sig) return;
    try {
      const r = await request(hub, 'POST', '/connector/v1/folders', { body: { folders: list }, headers: auth });
      if (r.status === 200 && Number.isInteger(r.json?.proposed)) { sentFolders.set(hubKey, sig); if (r.json?.proposed) log(`hub ${section.hub_id}: ${r.json.proposed} folder(s) proposed; the operator approves them in the console`); if (r.json?.refused?.length) log(`hub ${section.hub_id}: the hub refused ${r.json.refused.length} folder(s) (${[...new Set(r.json.refused.map((x) => x.reason))].join(', ')})`); }
      else log(`hub ${section.hub_id}: folders not registered yet (${r.status})`);
    } catch (e) { log(`hub ${section.hub_id}: folders not registered yet (${e.reason ?? e.message})`); }
  }

  /**
   * What the PC user denied on the connector screen, told to the hub once each: a folder's chat (the agent's label) or a key pickup
   * (the request id). Kept and tried again at the next check-in when the hub does not take it. The hub keeps one audit entry per
   * denial and alerts on repeats for one agent.
   */
  function auditAcknowledged(r, count) {
    const audited = r.json?.audited;
    return r.status === 200 && Number.isInteger(audited) && audited >= 0 && audited <= count;
  }
  async function reportDenied(hubKey, section, hub, auth, supportsReceipts) {
    const todo = unreportedDenials(home).filter((d) => (d.kind === 'pickup' ? d.hub_key === hubKey : d.hub_id === section.hub_id)).slice(0, 50);
    if (!todo.length) return;
    try {
      const denied = todo.map(d => ({
        ...(d.kind === 'pickup' ? { what: 'pickup', request: String(d.request).slice(0, 100) } : { what: 'folder', agent: String(d.agent).slice(0, 100) }),
        ...(supportsReceipts ? { receipt: d.receipt } : {}),
      }));
      const r = await request(hub, 'POST', '/connector/v1/folders-denied', { body: { denied }, headers: auth });
      if (auditAcknowledged(r, todo.length)) { markDenialsReported(home, todo); pruneDenied(home); } else log(`hub ${section.hub_id}: a denial is not reported yet (${r.status})`);
    } catch (e) { log(`hub ${section.hub_id}: a denial is not reported yet (${e.reason ?? e.message})`); }

  }

  /**
   * One hub's agent briefs (brief.mjs, docs/agent-library.md §7): every agent folder of this hub that the check-in names is brought to the
   * hub's version, so the file on disk is current for a chat opened by hand too. A wake brings it up to date again before its run starts.
   */
  const briefVersions = new Map(); // hubKey → the latest check-in's `briefs`
  async function briefs(hubKey, section, hub, auth, manifest) {
    for (const b of foldersOfHub(home, section.hub_id, section.ca_sha256)) {
      const agentId = b.agent_id ?? agentIdOf(home, hubKey, b.agent);
      if (!b.path || !agentId || !Object.hasOwn(manifest, agentId)) continue;
      await refreshBrief({ home, folder: b.path, provider: b.provider, agentId, hubId: section.hub_id, want: manifest[agentId], cx: { claudeJson },
        fetchBrief: (id) => request(hub, 'GET', briefPath(id), { headers: auth }), log: (m) => log(`hub ${section.hub_id}: ${m}`) });
    }
  }

  /** One hub's skills: install, remove and restore as its manifest says, then tell it what happened. */
  async function skills(section, hub, auth, manifest) {
    try {
      await syncSkills({ home, section, manifest, claudeJson, download: (path, maxBytes) => download(hub, path, { headers: auth, maxBytes }), log: (m) => log(`hub ${section.hub_id}: ${m}`) });
    } catch (e) { log(`hub ${section.hub_id}: skills not brought up to date (${e.reason ?? e.message})`); }
    try { await reportSkills({ home, hubId: section.hub_id, post: (body) => request(hub, 'POST', '/connector/v1/skills/report', { body, headers: auth }), log }); } catch (e) { log(`hub ${section.hub_id}: skill reports not sent (${e.reason ?? e.message})`); }
  }

  // A good check-in writes nothing, so a quiet connector's log would stop and look broken: now and then it says it still checks in.
  const startedAt = Date.now(), aliveAt = new Map(); // hub id → when the log last said so
  function noteAlive(hubId) {
    const t = Date.now();
    if (t - (aliveAt.get(hubId) ?? startedAt) < (deps.aliveEveryMs ?? ALIVE_MS)) return;
    aliveAt.set(hubId, t); log(`hub ${hubId}: checked in`);
  }

  // A refusal must refer to the same hub's last success. Persist state changes immediately.
  function noteAnswer(hubKey, hubId, refused) {
    const now = Date.now();
    const previous = checkIns.get(hubKey);
    const at = refused ? previous?.at ?? null : now;
    const write = !previous || previous.refused !== refused || now - previous.written >= 20_000;
    checkIns.set(hubKey, { at, refused, written: write ? now : previous.written });
    if (write) recordCheckIn(home, hubId, at, refused ? now : null);
  }
  let keysSweptAt = 0;
  function stopHubWork(hubKey) {
    if (activeJob?.hubKey === hubKey) activeJob.controller.abort();
    bridges.get(hubKey)?.abort(); bridges.delete(hubKey);
    streams.get(hubKey)?.abort(); streams.delete(hubKey);
    syncHost.stop(hubKey);
    features.delete(hubKey);
  }
  async function tick(hubKey, section) {
    // A transfer key the hub never asked to drop goes after 72 hours (packorder.mjs), checked hourly, not only when a key order comes.
    if (Date.now() - keysSweptAt > 3600_000) { keysSweptAt = Date.now(); try { sweepTransferKeys(home); } catch { /* the next hour sweeps */ } }
    const c = connect(section);
    if (!c.ok) { forgetUpdates(hubKey); log(`hub ${section.hub_id}: not contacted (${c.reason})`); return; }
    const hub = c.hub, auth = { Authorization: `Bearer ${section.app_key}` };
    let r;
    try { r = await request(hub, 'POST', '/connector/v1/check-in', { body: { ...report(home, hubKey, pc, section, contextCache, supports(hubKey, 'solo_jobs'), supports(hubKey, 'project_repositories')), solo_job_opt_in: true, solo_files_opt_in: true, solo_claude_opt_in: true, solo_hermes_opt_in: true, solo_ssh_evidence_opt_in: true }, headers: auth }); } catch (e) { forgetUpdates(hubKey); log(`hub ${section.hub_id}: check-in failed (${e.reason})`); return; }
    if (!sectionNow(hubKey, section)) return;
    // Any answer at all (even a refusal or a 5xx) shows a hub is there: the watchdog restarts a worker that gets no answer, not one that is refused,
    // because a suspended PC or a revoked key is a normal state and a restart would not change it.
    if (r.status > 0) lastAnswerAt = Date.now();
    if (r.status !== 200) forgetUpdates(hubKey);
    if (r.status === 401 || r.status === 403) {
      refusedHubs.add(hubKey);
      noteAnswer(hubKey, section.hub_id, true);
      stopHubWork(hubKey);
      await syncShortLogins(home,hubKey,[],async()=>null).catch(()=>log('Local logins could not be removed.'));
      if (r.status !== 401 || r.json?.error !== 'disconnected') { log(`hub ${section.hub_id}: the app key was refused (PC suspended or key revoked)`); return; }
      log(`hub ${section.hub_id}: this hub disconnected this PC; finishing the disconnect`);
      const d = await disconnect(home, { hubId: section.hub_id, caSha256: section.ca_sha256 }, { claudeJson }).catch((e) => ({ state: 'resume_later', error: e.message }));
      log(`hub ${section.hub_id}: disconnect ${d.state === 'resume_later' ? 'not finished; tried again at the next check-in' : d.state}`);
      // With remote cleanup off nothing is removed, so the hub's section stays: it is marked, and the worker stops checking in with it.
      if (d.state === 'cleanup_off' && d.reported) { try { markDisconnected(home, hubKey); } catch (e) { log(`hub ${section.hub_id}: could not be marked as disconnected (${e.message})`); } }
      return;
    }
    if (r.status !== 200) { log(`hub ${section.hub_id}: check-in answered ${r.status}`); return; }
    if (r.json?.ok !== true) {
      forgetUpdates(hubKey);
      log(`hub ${section.hub_id}: invalid check-in response`);
      return;
    }
    refusedHubs.delete(hubKey);
    features.set(hubKey, new Set(Object.keys(r.json).filter(key => r.json[key] === true)));
    if (r.json?.measure_only === true) {
      if (!measured.has(hubKey)) measured.set(hubKey, []);
      stopHubWork(hubKey);
    } else measured.delete(hubKey);
    if (r.json?.stop_only_orders === true) stopOnlyHubs.add(hubKey); else stopOnlyHubs.delete(hubKey);
    noteAnswer(hubKey, section.hub_id, false);
    noteAlive(section.hub_id);
    await flushOutbox(outboxContext(hubKey, hub, auth)).catch((e) => log(`hub ${section.hub_id}: results not sent (${e.reason ?? e.message})`));
    await auditGrandfathered(hubKey, section, hub, auth);
    await auditPickupAllowed(hubKey, section, hub, auth);
    if (r.json?.recovery_pending) await reconcileHeldOrders(outboxContext(hubKey,hub,auth)).catch(() => log('Receipt reconciliation will retry on the next check-in.'));
    await reportDenied(hubKey, section, hub, auth, r.json?.denial_receipts === true);
    await registerFolders(hubKey, section, hub, auth);
    await syncShortLogins(home,hubKey,r.json?.short_logins,async (body)=>{
      const issued=await request(hub,'POST','/connector/v1/short-login',{body,headers:auth});
      return issued.status===200?issued.json:null;
    }).catch(()=>log('Short-lived task logins could not sync.'));
    if (!confirmed) { confirmed = true; if (confirm(home)) log(`version ${CONNECTOR_VERSION} confirmed after its first check-in`); }
    // A key file from an older connector is plain text. It is encrypted only now, after this version's first check-in is confirmed: a rollback to the
    // build before it must still be able to read the file.
    if (!encrypted) { encrypted = true; try { if (encryptInPlace(home)) log('the key file is now encrypted at rest'); } catch (e) { log(`the key file could not be encrypted (${e.reason ?? e.message})`); } }
    const oldBridge = bridges.get(hubKey);
    if (oldBridge && (oldBridge.origin !== hub.origin || oldBridge.appKey !== section.app_key)) { oldBridge.abort(); bridges.delete(hubKey); }
    if (!measured.has(hubKey) && !bridges.has(hubKey) && !deps.noBridge) {
      const ac = new AbortController();
      ac.origin = hub.origin; ac.appKey = section.app_key;
      const stop = () => ac.abort();
      signal?.addEventListener('abort', stop, { once: true });
      bridges.set(hubKey, ac);
      // A send reads only from the sending agent's own folder on this hub, never the connector's own folder (docs/transfers.md).
      const agentFolders = (who) => ownFoldersOf(foldersOfHub(home, section.hub_id, section.ca_sha256), who, (b) => agentIdOf(home, hubKey, b.agent));
      // A save lands in no other agent's folder: every folder bound on this hub to an agent other than the receiver.
      // The receiver is told apart by its agent id where this PC knows it (the binding's, else the id its relay recorded), by label only where it does not.
      const foreignFolders = (who) => foreignFoldersOf(foldersOfHub(home, section.hub_id, section.ca_sha256), who, (b) => agentIdOf(home, hubKey, b.agent));
      runBridge({ hub: hub.origin, key: section.app_key, signal: ac.signal, fetch: pinnedFetch(hub), log: (...a) => log(`transfers ${section.hub_id}: ${a.join(' ')}`), agentFolders, foreignFolders, refusedDirs: [home] })
        .catch((e) => log(`transfers ${section.hub_id} stopped: ${e.message}`)).finally(() => { signal?.removeEventListener('abort', stop); if (bridges.get(hubKey) === ac) bridges.delete(hubKey); });
    }
    if (!measured.has(hubKey)) {
      ensureStream(hubKey, section, hub, auth);
      if (!deps.noSync) {
        if (r.json.project_repositories && !repositoryRuns.has(hubKey)) {
          repositoryRuns.add(hubKey);
          const active = () => !signal?.aborted && !refusedHubs.has(hubKey) && !measured.has(hubKey) &&
            repositoryPairingCurrent(home, hubKey, section);
          runProjectRepositories(home, hubKey, hub, auth, { log, active })
            .catch(e => log('Repository sync will retry (' + e.message + ').')).finally(() => repositoryRuns.delete(hubKey));
        }
        try { syncHost.ensure(section, hub, signal); }
        catch (e) { log(`sync: could not start (${e.message})`); }
      }
    }
    // Skills (skillsync.mjs) come before the wake, so an agent's next turn sees what the console turned on. An older hub sends no `skills`.
    if (!measured.has(hubKey) && r.json?.skills) await skills(section, hub, auth, r.json.skills);
    // The briefs too, before the wake. An older hub sends no `briefs`: its agents keep the role file they have.
    const briefManifest = r.json?.briefs && typeof r.json.briefs === 'object' && !Array.isArray(r.json.briefs) ? r.json.briefs : null;
    if (briefManifest) briefVersions.set(hubKey, briefManifest); else briefVersions.delete(hubKey);
    if (!measured.has(hubKey) && briefManifest) await briefs(hubKey, section, hub, auth, briefManifest).catch((e) => log(`hub ${section.hub_id}: briefs not brought up to date (${e.reason ?? e.message})`));
    let wctx;
    if (!measured.has(hubKey)) {
      wctx = { hubKey, section, hub, auth, wakeBudget: supports(hubKey, 'token_wake_budget'), briefs: briefManifest };
      if (!adopted.has(hubKey)) { adopted.add(hubKey); await wake.adopt(wctx).catch((e) => log(`wake: ${e.message}`)); }
    }
    if (measured.has(hubKey) && hardwareOptIn(home)) await sendSamples(section, hub, auth, measured.get(hubKey));
    if (r.json?.handovers > 0) await handovers(hubKey, section);
    await setupStep(hubKey, section);
    if (r.json?.orders > 0 || updateHolds.has(hubKey) || resultIntakePaused.has(hubKey))
      await orders(hubKey, section, hub, auth).catch((e) => log(`hub ${section.hub_id}: orders failed (${e.reason ?? e.message})`));
    if (restart) return;
    if (!measured.has(hubKey)) await resumeRestores(hubKey, section, hub, auth).catch((e) => log(`hub ${section.hub_id}: restore failed (${e.reason ?? e.message})`));
    if (!restart && !updating && autoUpdateOn(home)) await checkAutomaticUpdate(hubKey, section, hub, auth);
    if (wctx && !restart && !updating && !updateWaiting() && !wakeTicks.has(hubKey)) {
      const run = wake.tick(wctx).catch((e) => log(`wake: ${e.message}`)).finally(() => { wakeTicks.delete(hubKey); });
      wakeTicks.set(hubKey, run);
    }
  }

  log(`worker ${CONNECTOR_VERSION} started`);
  // A new build that stays up a minute takes back the start the launcher counted (builds.mjs `markUp`), so starts while the
  // PC is offline never add up to a rollback; only starts that crash early do.
  const upTimer = setTimeout(() => { try { if (markUp(home, CONNECTOR_VERSION)) log(`version ${CONNECTOR_VERSION} has run a minute; this start is not a failed one`); } catch (e) { log(`the start could not be recorded as good (${e.message})`); } }, deps.upMs ?? UP_MS);
  upTimer.unref?.();
  // The upgrade to turn tokens, once: a folder registered before it and unchanged since needs no click (approvals.mjs, grandfather).
  try { grandfather(home, (m) => log(m)); } catch (e) { log(`folders could not be grandfathered (${e.message})`); }
  // And the registered folders that pass turned away only because their instruction files or local permissions had changed (approvals.mjs, allowRegistered).
  try { allowRegistered(home, (m) => log(m)); } catch (e) { log(`registered folders could not be allowed (${e.message})`); }
  // Codex and Hermes folders an older build left behind are brought up to date by the connector, with no repair and no new click (register.mjs).
  try { migrateClientHomes(home, {}, (m) => log(m)); } catch (e) { log(`client folders could not be brought up to date (${e.message})`); }
  // A lost `conclave` command is put back (shim.mjs), and an allowance lapsed only by the connector's own changes is signed again.
  try { const s = restoreShim(home); if (s) log(s.ok ? `the conclave command was put back at ${s.target}` : `the conclave command could not be put back at ${s.target} (${s.reason})`); } catch (e) { log(`the conclave command could not be checked (${e.message})`); }
  try { resignLapsed(home, (m) => log(m)); } catch (e) { log(`lapsed allowances could not be checked (${e.message})`); }
  // Waking is on by default for every agent on this PC: the one-time move of the old choices and the one notice (wake.mjs).
  try { applyWakeDefaults(home, (m) => log(m)); } catch (e) { log(`wake defaults could not be applied (${e.message})`); }
  // The broker is how every session gets its turn token (broker.mjs); no other process loads a key.
  let broker = null;
  if (!deps.noBroker) { try { broker = await startBroker({ home, log: (w) => log(w), deps: deps.broker ?? {} }); } catch (e) { log(`the local broker could not start (${e.message}); sessions get no turn token until it does`); } }
  const wake = createWake({ home, log: (m) => log(m), broker, deps: deps.wake ?? {} });
  // A refused renewal (pause, lockdown, suspended key) ends a run the wake started, not only its token (broker.mjs, renewAll).
  wireRefusal(broker, wake);
  const adopted = new Set(), quiet = new Set();
  let empty = 0, noHubs = false, usageNoted = false;
  // The watchdog: a worker that has not reached any hub for a while (a stream or a request that stalled in a way no timeout caught, a hub that
  // moved) restarts itself, even if a step of the loop never returns; the supervisor starts it again at once. Only while a hub is configured.
  const watchMs = deps.watchdogMs ?? STALE_CHECK_IN_MS;
  let stallNow = () => {};
  const stalled = new Promise((r) => { stallNow = r; });
  const watchdog = setInterval(() => {
    if (restart || signal?.aborted || !watching || Date.now() - lastAnswerAt < watchMs) return;
    log(`no check-in with any hub for ${Math.round((Date.now() - lastAnswerAt) / 60_000)} min; the worker restarts`);
    restart = true; stallNow();
    // A step that never returns would keep the worker alive: leave anyway shortly after, for the supervisor to start it again.
    setTimeout(() => (deps.forceExit ?? process.exit)(RESTART), deps.forceExitMs ?? 30_000).unref?.();
  }, deps.watchdogCheckMs ?? Math.min(30_000, Math.max(50, watchMs / 4)));
  watchdog.unref?.();
  while (!signal?.aborted && !restart) {
    if (containers.configured && Date.now()-containersSweptAt >= 60_000) {
      containersSweptAt = Date.now();
      await containers.sweep().catch(() => log('the local runtime could not confirm work container cleanup'));
    }
    if (Date.now() - pcAt > 3600_000) { pc = versionsOnPc(home, exec); pcAt = Date.now(); await withHermesModels(pc); }
    const kf = readKeyFile(home);
    if (!keyFilePresent(home) || (kf.ok && !Object.keys(kf.data.hubs).length)) {
      if (++empty >= (deps.emptyTicks ?? EMPTY_TICKS)) { noHubs = true; break; }
    } else {
      empty = 0;
      // Usage reports are on by default: one line in connector.log the first time, for a PC that never chose (usage.mjs); only where a hub is configured.
      if (!usageNoted) { usageNoted = true; try { noteUsageDefault(home, (m) => log(m)); } catch (e) { log(`usage default notice could not be written (${e.message})`); } }
    }
    if (!kf.ok) log(`the key file cannot be used (${kf.reason})`);
    // A hub that is configured and not disconnected is one the watchdog expects to reach; with none, its clock only waits.
    watching = kf.ok && Object.values(kf.data.hubs).some((h) => !h.disconnected_at);
    if (!watching) lastAnswerAt = Date.now();
    for (const k of new Set([...streams.keys(), ...bridges.keys(), ...syncHost.hubs(), ...(activeJob ? [activeJob.hubKey] : [])])) {
      if (!kf.ok || !kf.data.hubs[k] || kf.data.hubs[k].disconnected_at) stopHubWork(k);
    }
    if (kf.ok) {
      for (const k of updateChecked.keys()) if (!kf.data.hubs[k] || kf.data.hubs[k].disconnected_at) forgetUpdates(k);
      for (const [k, s] of Object.entries(kf.data.hubs)) {
        if (signal?.aborted || restart) break;
        // A hub that disconnected this PC while its user kept remote cleanup off: no check-in until the PC is paired again.
        if (s.disconnected_at) { if (!quiet.has(k)) { quiet.add(k); log(`hub ${s.hub_id}: disconnected this PC (remote cleanup is off); no more check-ins until it is paired again`); } continue; }
        await Promise.race([tick(k, s), stalled]);
      }
      if (!signal?.aborted && !restart) await Promise.race([applyAutomaticUpdate(), stalled]);
      if (!signal?.aborted && !restart) {
        if (!usageOptIn(home)) {
          usageAt = 0;
          usageRevision = '';
          backfilled = false;
        } else {
          const revision = usageEventRevision();
          const elapsed = Date.now() - usageAt;
          if (elapsed >= usageEvery || (revision !== usageRevision && elapsed >= usageMinInterval)) {
            usageAt = Date.now();
            const hubs = Object.fromEntries(Object.entries(kf.data.hubs).filter(([, s]) => !s.disconnected_at));
            try { if (await reportUsage(hubs)) usageRevision = revision; }
            catch (e) { log(`usage could not be read (${e.message})`); }
          }
        }
      }
    }
    if (!restart) await sleepOn(signal, interval);
  }
  for (const ac of bridges.values()) ac.abort();
  for (const ac of streams.values()) ac.abort();
  const stoppingJob = activeJob;
  stoppingJob?.controller.abort();
  await stoppingJob?.done;
  await Promise.all([...wakeTicks.values(), ...wakeDeliveries.values()]);
  syncHost.stop();
  clearInterval(sampling);
  clearInterval(watchdog);
  clearTimeout(upTimer);
  localConsole?.close();
  await broker?.close().catch(() => {});
  process.off('exit', lock.release); lock.release();
  if (noHubs) log('no hub is left on this PC; the worker stops');
  return restart ? 'restart' : noHubs ? 'no_hubs' : 'stopped';
}

/**
 * The logon entry's process. It records its pid (so `service remove` can stop it), runs `launcher service worker` as a
 * child, and starts it again after it exits: at once after an update, otherwise after a pause that grows to a minute
 * while the worker keeps failing quickly.
 */
export async function runSupervisor({ home, log = logTo(home), node = process.execPath, signal, deps = {} }) {
  // Stopped on purpose (`conclave stop`, a removal): nothing is started, and nothing is written.
  if (isStopped(home)) return { locked: null, stopped: true };
  // One supervisor per installation (run/service.json, its process id and start time); a second one stops at once.
  const lock = takeProcessLock(servicePidPath(home), 'service');
  if (!lock.ok) { log(`the service is already running (${holderText(lock.holder)}); this one stops`); return { locked: lock.holder }; }
  process.once('exit', lock.release);
  let child = null, stopping = false, fails = 0, by = null, gone = false;
  // A worker still running after its time to stop is ended, so the service is never held up by a step that does not return.
  const stop = () => { stopping = true; const c = child; c?.kill(); if (c) setTimeout(() => { if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL'); }, deps.stopMs ?? STOP_GRACE_MS + 2000).unref(); };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => { by = s; stop(); });
  signal?.addEventListener('abort', stop, { once: true });
  log('service started');
  while (!stopping && !isStopped(home)) {
    const t0 = Date.now();
    // Whatever goes wrong in one round (a spawn that throws, a state file that is locked) counts as a failed start and is
    // retried after the same growing pause, never ends the service.
    const code = await new Promise((res) => {
      const script = launcherPath(home);
      child = spawn(node, [script, 'service', 'worker'], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, CONCLAVE_HOME: home, HOME: process.env.HOME ?? homedir() } });
      const out = (d) => { for (const l of String(d).split(/\r?\n/)) if (l.trim()) log(l); };
      // Recorded, so an uninstall or a disconnect (stopStarted) ends the worker too, not only this supervisor.
      const pid = child.pid;
      if (pid) { try { recordStarted(home, { pid, image: node, script, what: 'service worker' }); } catch (e) { log(`the worker could not be recorded (${e.message})`); } }
      child.stdout.on('data', out); child.stderr.on('data', out);
      child.on('exit', (c) => { if (pid) { try { forgetStarted(home, pid); } catch { /* dropped at the next start */ } } res(c ?? 1); });
      child.on('error', () => res(1));
    }).catch((e) => { log(`the worker could not be started (${e.message})`); return 1; });
    child = null;
    if (stopping) break;
    if (code === RESTART) { fails = 0; continue; }
    // No hub left and the connector removed (its launcher is gone): nothing to supervise any more.
    if (code === NO_HUBS && !existsSync(launcherPath(home))) { gone = true; break; }
    fails = Date.now() - t0 < 30_000 ? fails + 1 : 0;
    const wait = Math.min(60_000, (deps.backoffMs ?? 2000) * 2 ** Math.min(fails, 5));
    log(`worker exited (${code}); starting again in ${wait / 1000} s`);
    await new Promise((r) => setTimeout(r, wait));
  }
  // A signal with no stop mark was not asked for through the connector (a kill, a logoff, the service manager itself).
  const unasked = by !== null && !isStopped(home) ? by : null;
  log(unasked ? `service stopped by ${unasked}, not by conclave stop` : 'service stopped');
  process.off('exit', lock.release); lock.release();
  return { locked: null, ...(unasked ? { unasked } : {}), ...(gone ? { stopped: true } : {}) };
}

/** "process 1234, started 2026-11-21T09:00:00Z": who holds a lock, for the log and the command line. */
export const holderText = (h) => `process ${h?.pid ?? 'unknown'}${h?.started_at ? `, started ${h.started_at}` : ''}`;
