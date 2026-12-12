/**
 * What the PC's user has clicked to allow on the connector's local screen (docs/connector.md, "Isolation levels").
 *
 * - A hand-opened chat's FIRST registration in an agent folder waits for a click, once per folder: registration is
 *   self-asserted, and this is what keeps a process from claiming another agent's folder unseen.
 * - At the standard level a KEY PICKUP waits for a click too, because the platform store opens for any process of the same
 *   user and a pickup hands over a rotated session key.
 *
 * `pending.json` is written by the connector when something waits; `approvals.json` only by the screen's own handlers
 * (approve*), which check that the thing is waiting. Neither file holds a key or a token. Neither level separates two live
 * agents of one OS user: a process that writes approvals.json itself is outside what this file protects, and the docs say so.
 */
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { keyFilePath } from './keyfile.mjs';
import { readJson, atomicWrite, pathKey, canonicalFolder, folderIdentity } from './paths.mjs';
import { allBindings, configHash, registryPath, resolveFolder } from './registry.mjs';
import { guardHash, guardItems, guardChanges, guardHasExtras, connectorEntryIntact, changesLine } from './guard.mjs';
import { clientFor } from './clients/index.mjs';
import { sweepSkills } from './skills.mjs';

export const approvalsPath = (home) => join(home, 'approvals.json');
export const pendingPath = (home) => join(home, 'pending.json');
const EMPTY = () => ({ version: 1, folders: {}, pickups: {} });
const load = (path) => { const v = readJson(path, EMPTY()); return v && typeof v === 'object' && !Array.isArray(v) && v.folders && v.pickups ? v : EMPTY(); };
/** A pending request is dropped after a day with no click. */
export const PENDING_MS = 24 * 3600_000;
/** What an allowance is bound to: the guard hash, and the list of what it covered, so a lapsed one can say what changed (guard.mjs guardItems). */
const guardRecord = (dir, home) => ({ guard_sha256: guardHash(dir, home), guard_items: guardItems(dir, home) });

/**
 * True if this folder, as bound now (same agent, hub and filesystem identity), was allowed by the PC's user. A changed installed skill
 * is moved aside first; with `inspect` nothing on the disk changes (`conclave check`), and the answer is what it would be after that.
 */
export function folderApproved(home, folder, binding, { inspect = false } = {}) {
  const a = load(approvalsPath(home)).folders[pathKey(folder)];
  if (!a || a.agent !== binding.agent || a.hub_id !== binding.hub_id || a.identity !== (binding.identity ?? null)) return false;
  // An allowance holds only while what a chat there would run is as it was when it was made (guard.mjs: not the instruction files, the
  // connector's own entries or the user's narrow permissions). Whatever made it. One made before guard_sha256 existed has no such hash: a pickup's
  // was bound to the whole-folder hash, and the others to nothing until allowRegistered records one.
  const dir = canonicalFolder(folder) ?? folder;
  // An installed skill that changed is moved aside first, so it is never loaded and never locks the folder (skills.mjs).
  if (!inspect) sweepSkills(home, dir);
  if (a.guard_sha256) return guardHash(dir, home, { movable: inspect }) === a.guard_sha256;
  if (a.by === 'pickup' && a.config_sha256 && configHash(dir) !== a.config_sha256) return false;
  return true;
}

/** True if this folder WAS allowed (same agent, hub and identity) but what a chat there would run changed since: it needs a new click, and the reason says so. */
export function allowanceChanged(home, folder, binding, opts) {
  const a = load(approvalsPath(home)).folders[pathKey(folder)];
  return !!a && a.agent === binding.agent && a.hub_id === binding.hub_id && a.identity === (binding.identity ?? null) && !folderApproved(home, folder, binding, opts);
}

/**
 * What changed since the folder was allowed, when its allowance lapsed (allowanceChanged): `[{kind, name, file, change}]` (guard.mjs guardChanges),
 * empty when the allowance was made before its list was kept, and null when it did not lapse. `inspect` as for folderApproved.
 */
export function allowanceChanges(home, folder, binding, opts = {}) {
  if (!allowanceChanged(home, folder, binding, opts)) return null;
  const a = load(approvalsPath(home)).folders[pathKey(folder)];
  if (!a?.guard_items || typeof a.guard_items !== 'object') return [];
  return guardChanges(a.guard_items, guardItems(canonicalFolder(folder) ?? folder, home, { movable: !!opts.inspect }));
}

/** Records that a folder's chat waits for a click. Idempotent. */
export function requestFolder(home, folder, binding, now = Date.now()) {
  const p = load(pendingPath(home));
  const k = pathKey(folder);
  if (live(denied(p)[`f|${k}`], now)) return;
  // The row on the connector's screen shows which program asks, how long ago, and whether the folder's settings changed since it was registered.
  const prior = p.folders[k];
  const details = { folder, agent: binding.agent, hub_id: binding.hub_id, identity: binding.identity ?? null,
    program: clientFor(binding.provider).kind, config_sha256: binding.config_sha256 ?? null };
  if (prior && now - prior.at < PENDING_MS && Object.entries(details).every(([key, value]) => prior[key] === value)) return;
  p.folders[k] = { ...details, at: now };
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
}

/** A deny is remembered for this long: the chat is told it was not allowed, and its row stays under "Denied" (where it can still be allowed). */
export const DENY_MS = 10 * 60_000;
const denied = (p) => (p.denied && typeof p.denied === 'object' ? p.denied : (p.denied = {}));
const live = (d, now) => !!d && now - d.denied_at < DENY_MS;
/** True if a folder's chat was denied within the last ten minutes (it is not asked about again until then). */
export function folderDenied(home, folder, now = Date.now()) {
  return live(denied(load(pendingPath(home)))[`f|${pathKey(folder)}`], now);
}
/** True if a key pickup (one request on one hub) was denied within the last ten minutes. */
export function pickupDenied(home, hubKey, requestId, now = Date.now()) {
  return live(denied(load(pendingPath(home)))[`p|${pickupKey(hubKey, requestId)}`], now);
}

/** True if the folder's settings differ from what was recorded when it was registered (or were held then). Unknown is not a warning. */
function settingsChanged(w) {
  if (!w.config_sha256) return false;
  if (w.config_sha256 === 'held') return true;
  const canon = canonicalFolder(w.folder);
  return !!canon && configHash(canon) !== w.config_sha256;
}
// `changed`: what changed since the folder was allowed (its allowance lapsed), in the words of `conclave check`, or null.
const whatChanged = (home, v) => { try { const c = canonicalFolder(v.folder); return c ? changesLine(allowanceChanges(home, c, v, { inspect: true })) : null; } catch { return null; } };
const folderRow = (home, key, v) => ({ key, folder: v.folder, agent: v.agent, hub_id: v.hub_id, program: v.program ?? 'claude', at: v.at, config_changed: settingsChanged(v), changed: whatChanged(home, v) });
const pickupRow = (key, v) => ({ key, hub_key: v.hub_key, request: v.request, what: v.what, folders: v.folders ?? [], ...(v.card ? { card: v.card } : {}), at: v.at });

/**
 * What waits for a click now, and what was denied in the last ten minutes:
 * `{folders: [{key, folder, agent, hub_id, program, at, config_changed, changed}], pickups: [{key, hub_key, request, what, at}], denied: [{kind, key, denied_at, ...the same fields}]}`.
 */
export function pendingList(home, now = Date.now()) {
  const p = load(pendingPath(home));
  return {
    folders: Object.entries(p.folders).filter(([, v]) => now - v.at < PENDING_MS).map(([key, v]) => folderRow(home, key, v)),
    pickups: Object.entries(p.pickups).filter(([, v]) => now - v.at < PENDING_MS).map(([key, v]) => pickupRow(key, v)),
    denied: Object.values(denied(p)).filter((v) => live(v, now)).map((v) => (v.kind === 'pickup' ? { kind: 'pickup', ...pickupRow(v.key, v), denied_at: v.denied_at } : { kind: 'folder', ...folderRow(home, v.key, v), denied_at: v.denied_at })).sort((x, y) => y.denied_at - x.denied_at),
  };
}

/** The PC user's click on a waiting (or just denied) folder. Returns whether it was waiting (and is now allowed). */
export function approveFolder(home, key) {
  const p = load(pendingPath(home)), d = denied(p), w = p.folders[key] ?? (d[`f|${key}`]?.kind === 'folder' ? d[`f|${key}`] : null);
  if (!w) return false;
  const canon = canonicalFolder(w.folder);
  if (!canon || pathKey(canon) !== key || folderIdentity(canon) !== w.identity && w.identity !== null) return false;
  const a = load(approvalsPath(home));
  a.folders[key] = { agent: w.agent, hub_id: w.hub_id, identity: w.identity, ...guardRecord(canon, home), approved_at: Date.now() };
  delete p.folders[key]; delete d[`f|${key}`];
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
  return true;
}

/**
 * The PC user's Deny on a waiting folder. The chat is told it was not allowed (broker, reason `denied`), the row moves to the
 * "Denied" list for ten minutes, and the hub gets one audit entry (unreportedDenials). Returns whether it was waiting.
 */
export function denyFolder(home, key) {
  const p = load(pendingPath(home)), w = p.folders[key];
  if (!w) return false;
  delete p.folders[key];
  denied(p)[`f|${key}`] = { ...w, kind: 'folder', key, denied_at: Date.now(), reported: false };
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
  return true;
}
/** Deny on a waiting key pickup: it is not made, and the hub is told it was declined on this PC. */
export function denyPickup(home, key) {
  const p = load(pendingPath(home)), w = p.pickups[key];
  if (!w) return false;
  delete p.pickups[key];
  denied(p)[`p|${key}`] = { ...w, kind: 'pickup', key, denied_at: Date.now(), reported: false };
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
  return true;
}
/** Denials the hub has not been told about: `[{id, kind, agent?, hub_id?, hub_key?, request?}]`. Kept (and tried again) until markDenialsReported. */
export function unreportedDenials(home) {
  return Object.entries(denied(load(pendingPath(home)))).filter(([, v]) => v.reported === false).map(([id, v]) => ({
    id, receipt: denialReceipt(id, v),
    ...(v.kind === 'pickup' ? { kind: 'pickup', hub_key: v.hub_key, request: v.request } : { kind: 'folder', agent: v.agent, hub_id: v.hub_id }),
  }));
}
const denialReceipt = (id, value) => createHash('sha256').update(JSON.stringify([id, value.denied_at])).digest('hex');
export function markDenialsReported(home, entries) {
  const p = load(pendingPath(home)), d = denied(p);
  for (const { id, receipt } of entries) if (d[id] && denialReceipt(id, d[id]) === receipt) d[id].reported = true;
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
}
/** Forgets what is older than the deny memory (and was reported). */
export function pruneDenied(home, now = Date.now()) {
  const p = load(pendingPath(home)), d = denied(p);
  let n = 0;
  for (const [k, v] of Object.entries(d)) if (!live(v, now) && v.reported !== false) { delete d[k]; n++; }
  if (n) atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
}

/** The connector's own launcher starts a run it knows (the wake): it allows that folder without a click, because nothing self-asserted is involved. */
export function approveFolderByConnector(home, folder, binding) {
  const a = load(approvalsPath(home));
  a.folders[pathKey(folder)] = { agent: binding.agent, hub_id: binding.hub_id, identity: binding.identity ?? null, ...guardRecord(canonicalFolder(folder) ?? folder, home), approved_at: Date.now() };
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
}

/**
 * The upgrade to turn tokens, once per PC: a folder registered BEFORE it, whose settings still hash as they did when it was registered
 * (and whose filesystem identity is unchanged), is allowed without a click, because the PC's user already set it up. A folder whose
 * settings changed or are held, and every folder registered after this runs, still waits for its click. Each grandfathered folder gets
 * one connector.log line (`log`) and one audit entry on its hub (unauditedGrandfathered, markAudited). Returns the folders it allowed.
 */
export function grandfather(home, log = () => {}) {
  // A folder that is not a connector home (removed, or holding only the user's files) is not written to; a real home is marked even before pairing, so a folder registered after this start still waits for its click.
  if (![join(home, 'conclave.mjs'), keyFilePath(home), registryPath(home)].some((p) => existsSync(p))) return [];
  const a = load(approvalsPath(home));
  if (a.grandfathered_at) return [];
  const done = [];
  let bindings;
  try { bindings = allBindings(home); } catch { return []; } // no readable registry: tried again at the next start
  for (const b of bindings) {
    const canon = b.path && canonicalFolder(b.path);
    if (!canon || !b.agent || !b.config_sha256 || b.config_sha256 === 'held') { log(`folder ${b.path ?? '?'} not grandfathered (its settings are held or not recorded); it waits for a click`); continue; }
    if ((b.identity ?? null) !== folderIdentity(canon) || configHash(canon) !== b.config_sha256) { log(`folder ${canon} not grandfathered (changed since it was registered); it waits for a click`); continue; }
    a.folders[pathKey(canon)] = { agent: b.agent, hub_id: b.hub_id, identity: b.identity ?? null, ...guardRecord(canon, home), approved_at: Date.now(), by: 'upgrade', audited: false };
    done.push({ folder: canon, agent: b.agent, hub_id: b.hub_id });
    log(`folder ${canon} grandfathered: registered before the upgrade and unchanged since, so it is allowed as ${b.agent} without a click`);
  }
  a.grandfathered_at = Date.now();
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  return done;
}

/**
 * The second pass of that upgrade, once per PC, for the folders it turned away: a registered folder whose own filesystem identity is unchanged,
 * whose settings are not held and which still holds the connector's own entry is allowed without a click. The first pass refused a folder
 * for any change to its settings since registration, and the instruction files and local permissions change after registration as a rule, so
 * it refused nearly every team folder. The rows it clears leave the connector's screen. Same audit entry as the first pass (by 'upgrade').
 * Returns the folders it allowed. A folder moved, replaced, held, or without the connector's entry still waits for its click.
 */
export function allowRegistered(home, log = () => {}) {
  if (![join(home, 'conclave.mjs'), keyFilePath(home), registryPath(home)].some((p) => existsSync(p))) return [];
  const a = load(approvalsPath(home));
  if (a.registered_allowed_at) return [];
  let bindings;
  try { bindings = allBindings(home); } catch { return []; }
  const p = load(pendingPath(home)), done = [];
  for (const b of bindings) {
    const canon = b.path && canonicalFolder(b.path);
    if (!canon || !b.agent || !b.hub_id || b.config_sha256 === 'held') continue;
    if ((b.identity ?? null) !== folderIdentity(canon) || !connectorEntryIntact(canon, b.provider)) continue;
    const key = pathKey(canon), have = a.folders[key];
    const same = have && have.agent === b.agent && have.hub_id === b.hub_id && have.identity === (b.identity ?? null);
    const extras = guardHasExtras(canon, home);
    if (same) {
      // An allowance that is already there is never replaced by this pass: one that lapsed (its guard changed) waits for a click. One made
      // before the guard hash existed gets it now when the folder holds nothing beyond the connector's entries; otherwise it is withdrawn, so
      // what the folder holds is allowed once, by a click.
      if (have.guard_sha256 || have.by === 'pickup') continue;
      if (!extras) Object.assign(have, guardRecord(canon, home)); else { delete a.folders[key]; log(`folder ${canon}: its allowance is withdrawn, the folder holds hooks, servers, settings or scripts beyond the connector's own; it waits for a click`); }
      continue;
    }
    if (extras) { log(`folder ${canon} not allowed without a click (it holds hooks, servers, settings or scripts beyond the connector's own); it waits for a click`); continue; }
    a.folders[key] = { agent: b.agent, hub_id: b.hub_id, identity: b.identity ?? null, ...guardRecord(canon, home), approved_at: Date.now(), by: 'upgrade', audited: false };
    delete p.folders[key]; if (p.denied) delete p.denied[`f|${key}`];
    done.push({ folder: canon, agent: b.agent, hub_id: b.hub_id });
    log(`folder ${canon} allowed as ${b.agent} without a click: it is registered here, unchanged in place, holds the connector's entry and nothing beyond it`);
  }
  // Every other allowance with no guard hash (a pickup's, bound to the whole-folder hash, is the one exception) that the loop above skipped, because its
  // identity changed, its entry is gone or the registry no longer holds the folder: stamped if the folder is clean and still the bound one, withdrawn otherwise.
  const byKey = new Map(bindings.map((b) => [b.path ? pathKey(b.path) : '', b]));
  for (const [key, ent] of Object.entries(a.folders)) {
    if (ent.guard_sha256 || (ent.by === 'pickup' && ent.config_sha256)) continue;
    const b = byKey.get(key), canon = b?.path && canonicalFolder(b.path);
    if (b && canon && b.agent === ent.agent && b.hub_id === ent.hub_id && (b.identity ?? null) === ent.identity && folderIdentity(canon) === ent.identity && !guardHasExtras(canon, home)) Object.assign(ent, guardRecord(canon, home));
    else { delete a.folders[key]; log(`folder ${canon || key}: its allowance is withdrawn, it cannot be checked against the folder; it waits for a click`); }
  }
  a.registered_allowed_at = Date.now();
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  if (done.length) atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
  return done;
}

/** Grandfathered folders of one hub whose audit entry the hub has not yet confirmed: `[{key, agent}]`. */
export function unauditedGrandfathered(home, hubId) {
  return Object.entries(load(approvalsPath(home)).folders).filter(([, v]) => v.by === 'upgrade' && v.audited === false && v.hub_id === hubId).map(([key, v]) => ({ key, agent: v.agent }));
}
export function markAudited(home, keys) {
  const a = load(approvalsPath(home));
  for (const k of keys) if (a.folders[k]?.by === 'upgrade') a.folders[k].audited = true;
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
}

/**
 * A folder the connector itself built and registered inside a key pickup or restore the PC user allowed counts as allowed for that agent on
 * that hub: nothing self-asserted is involved (the same reason a run the connector starts needs no click). Called only after the folder is
 * fully built and its registry entry saved; it records the folder's settings hash and identity as they are now, so a later change waits for
 * a click (folderApproved). Returns whether it was recorded; a folder that is not bound to this agent and hub, or whose settings are held, is not.
 * One audit entry on the hub, under its own name (unauditedPickupAllowed, markPickupAudited).
 */
export function allowWithPickup(home, folder, { agent, agent_id = null, hub_id, ref }) {
  const canon = canonicalFolder(folder);
  if (!canon || !agent || !hub_id) return false;
  let r;
  try { r = resolveFolder(home, canon); } catch { return false; }
  if (!r?.ok || r.binding.agent !== agent || r.binding.hub_id !== hub_id) return false;
  const hash = configHash(canon);
  if (!hash || r.binding.config_sha256 === 'held') return false;
  const a = load(approvalsPath(home));
  a.folders[pathKey(canon)] = { agent, hub_id, identity: folderIdentity(canon), config_sha256: hash, ...guardRecord(canon, home), approved_at: Date.now(), by: 'pickup', ref: String(ref ?? '').slice(0, 100), agent_id, audited: false };
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  return true;
}
/** Allowances that came with a pickup whose audit entry the hub has not confirmed: `[{key, agent_id, ref}]`. */
export function unauditedPickupAllowed(home, hubId) {
  return Object.entries(load(approvalsPath(home)).folders).filter(([, v]) => v.by === 'pickup' && v.audited === false && v.hub_id === hubId && v.agent_id).map(([key, v]) => ({ key, agent_id: v.agent_id, ref: v.ref }));
}
export function markPickupAudited(home, keys) {
  const a = load(approvalsPath(home));
  for (const k of keys) if (a.folders[k]?.by === 'pickup') a.folders[k].audited = true;
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
}

/** Withdraws an allowance (a folder that was unregistered, or an agent moved to another folder). */
export function revokeFolder(home, folder) {
  const a = load(approvalsPath(home)), k = pathKey(folder);
  if (!a.folders[k]) return false;
  delete a.folders[k];
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  return true;
}

const pickupKey = (hubKey, requestId) => `${hubKey}|${requestId}`;
/** True once the PC user allowed this key pickup (one request on one hub). */
export const pickupApproved = (home, hubKey, requestId) => !!load(approvalsPath(home)).pickups[pickupKey(hubKey, requestId)];
/** Records that a pickup waits for a click. `what` says in plain words what is being picked up. */
export function requestPickup(home, hubKey, requestId, what, folders = [], card = null) {
  const p = load(pendingPath(home)), k = pickupKey(hubKey, requestId);
  // `folders`: the agent folders this pickup builds, shown before the click: the click also allows the first chat in each.
  const list = (Array.isArray(folders) ? folders : []).slice(0, 50).map((f) => ({ agent: String(f.agent ?? '').slice(0, 100), path: String(f.path ?? '').slice(0, 400) }));
  // `card` `{kind: 'pack', agent, target, shared, memory}` (`shared`: its git work is in a clone other members use too): a data export for a transfer, which gets its own card (screen.mjs), not a key pickup's.
  const c = card?.kind === 'pack' ? { kind: 'pack', agent: String(card.agent ?? '').slice(0, 100), target: String(card.target ?? '').slice(0, 80), shared: card.shared === true, memory: (Array.isArray(card.memory) ? card.memory : []).slice(0, 50).map((m) => String(m).slice(0, 200)) } : null;
  p.pickups[k] = { hub_key: hubKey, request: requestId, what: String(what).slice(0, 120), folders: list, ...(c ? { card: c } : {}), at: p.pickups[k]?.at ?? Date.now() };
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
}
export function approvePickup(home, key) {
  const p = load(pendingPath(home)), d = denied(p), w = p.pickups[key] ?? (d[`p|${key}`]?.kind === 'pickup' ? d[`p|${key}`] : null);
  if (!w) return false;
  const a = load(approvalsPath(home));
  a.pickups[key] = { approved_at: Date.now() };
  delete p.pickups[key]; delete d[`p|${key}`];
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n');
  return true;
}
/**
 * The pickup of a request this PC itself filed, allowed with no click (docs/onboarding.md, "The prompt"). The request came from this connector and the
 * keys go only to it, so there is nothing self-asserted to confirm. Not used at the hardened level, where the PC user is not the one who opens the keys.
 * Spent like a click, when the pickup is made.
 */
export function allowOwnPickup(home, hubKey, requestId, what, folders = []) {
  requestPickup(home, hubKey, requestId, what, folders);
  return approvePickup(home, pickupKey(hubKey, requestId));
}
/** One pickup is allowed once: a click is spent when the pickup is made. */
export function spendPickup(home, hubKey, requestId) {
  const a = load(approvalsPath(home)), k = pickupKey(hubKey, requestId);
  if (!a.pickups[k]) return;
  delete a.pickups[k];
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
}
/** A pickup the hub no longer lists (cancelled, expired, skipped): its click and any waiting request go, so the click cannot be reused. */
export function dropPickup(home, hubKey, requestId) {
  const k = pickupKey(hubKey, requestId);
  const a = load(approvalsPath(home)), p = load(pendingPath(home));
  if (a.pickups[k]) { delete a.pickups[k]; atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n'); }
  if (p.pickups[k]) { delete p.pickups[k]; atomicWrite(pendingPath(home), JSON.stringify(p, null, 2) + '\n'); }
}

/**
 * On each start: an allowance that lapsed (allowanceChanged) while the folder holds nothing but the connector's own entries is signed
 * again. The folder must still be the bound one (same identity), hold the connector's entry and hold nothing a chat could run beyond it
 * (no other server, hook, setting, broad permission or script), and its settings must not be held. Whatever else changed stays with its
 * click: a folder that now holds anything beyond the connector's own is never touched here. Returns the folders signed again.
 */
export function resignLapsed(home, log = () => {}) {
  let bindings; try { bindings = allBindings(home); } catch { return []; }
  const done = [];
  for (const b of bindings) {
    try {
      if (!b.path || !b.agent || !b.hub_id || b.config_sha256 === 'held') continue;
      const canon = canonicalFolder(b.path);
      if (!canon || (b.identity ?? null) !== folderIdentity(canon)) continue;
      if (!allowanceChanged(home, canon, b) || folderDenied(home, canon)) continue;
      if (!connectorEntryIntact(canon, b.provider) || guardHasExtras(canon, home)) continue;
      if (resignAllowance(home, canon, true)) { done.push(canon); log(`folder ${canon}: its allowance is signed again, it holds only the connector's own entries`); }
    } catch { /* one folder never stops the rest */ }
  }
  return done;
}

/**
 * The connector changed something in a folder itself (repair, or the update moving an old agent home on): an allowance the folder
 * HAD, with nothing but this change since, is signed again for the folder as it is now. A folder the user or anything else changed
 * before (no valid allowance) is left to its click, and so is one that never had an allowance. `was` is folderApproved, read BEFORE the change.
 */
export function resignAllowance(home, folder, was) {
  if (!was) return false;
  const dir = canonicalFolder(folder) ?? folder;
  const a = load(approvalsPath(home));
  const row = a.folders[pathKey(dir)] ?? a.folders[pathKey(folder)];
  if (!row) return false;
  if (row.guard_sha256) Object.assign(row, guardRecord(dir, home));
  if (row.config_sha256) row.config_sha256 = configHash(dir);
  atomicWrite(approvalsPath(home), JSON.stringify(a, null, 2) + '\n');
  return true;
}
