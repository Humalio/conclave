/**
 * PC actions as the connector receives them (docs/connector.md "PC actions on the pinned poll", review-v2 §1 point 2).
 *
 * The hub may ask only for the fixed list, each with exactly its typed fields. An order with any other kind, a missing or
 * extra field, or any value that looks like a path or a command is invalid AS A WHOLE: nothing in it runs. An order id is
 * handled once: the ids already handled are kept per hub, so a replay does nothing.
 */
import { join } from 'node:path';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { readJson, atomicWrite } from './paths.mjs';
import { VERSION_RE } from './release.mjs';
import { containerCommands } from './container-runtime.mjs';

const ID_RE = /^pca_[A-Za-z0-9_-]{1,80}$/;
const CHECKOUT_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** A restore destination the PC's user approved, by id (the hub's DESTINATION_RE); never a path. */
const DESTINATION_RE = /^dst_[a-z0-9]{6,32}$/;
/** kind → its fields and each field's form. */
export const ORDER_KINDS = {
  check: {},
  restore: { checkout_id: CHECKOUT_RE, destination_id: DESTINATION_RE },
  update: { version: VERSION_RE },
  disconnect: {},
  container_work: null,
  // The hub's own order: items wait on one agent of this PC (ids and fixed words only; its payload is checked on its own below).
  deliver: null,
  // Hardware's check of machines on this PC's network (see the optional module documentation): typed targets, checked on their own below.
  reach: null,
  // The hub's own order to a moved team's old PC (docs/connector.md, checkout.md §8): ids only, checked on their own below.
  release: null,
  // A transfer's Soul and data (docs/checkout.md §2.2): the target makes (or drops) its key; the member's PC packs and seals its work.
  transfer_key: { checkout_id: CHECKOUT_RE, action: /^(make|drop)$/ },
  pack: { checkout_id: CHECKOUT_RE, agent_id: /^[A-Za-z0-9_-]{1,100}$/, key_id: /^[A-Za-z0-9_-]{4,64}$/, recipient: /^[A-Za-z0-9_-]{43}$/, approve: /^(yes|no)$/, full: /^(yes|no)$/,
    // The team's clone the member works in, beside its folder ('' for none), and the target PC's name for the approval card.
    clone_folder: /^(?:|[A-Za-z0-9][A-Za-z0-9._-]{0,99})$/, target_name: /^[A-Za-z0-9 ._()-]{1,80}$/ },
};
/** At most this many agents in one release order. */
export const RELEASE_MAX = 200;
const KEY_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
function validRelease(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some((k) => k !== 'checkout_id' && k !== 'entries')) return false;
  if (typeof p.checkout_id !== 'string' || !CHECKOUT_RE.test(p.checkout_id)) return false;
  if (!Array.isArray(p.entries) || p.entries.length < 1 || p.entries.length > RELEASE_MAX) return false;
  return p.entries.every((e) => e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 3
    && typeof e.agent_id === 'string' && AGENT_RE.test(e.agent_id) && typeof e.credential_id === 'string' && AGENT_RE.test(e.credential_id)
    && typeof e.key_id === 'string' && KEY_ID_RE.test(e.key_id));
}
const AGENT_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** Why a `deliver` order was sent: a fixed list, never free text (spec review step 3, change 16). None given means item. */
export const DELIVER_REASONS = ['item', 'team_start', 'write_handout', 'resume', 'reset', 'stop', 'transfer_stop'];
/** The kinds this connector has words of its own for (wake.mjs, deliveries.mjs); an order may carry others. */
export const NOTICES = ['task_assigned', 'changes_requested', 'review_requested', 'decision', 'task_accepted', 'task_opened', 'team_resumed', 'message', 'plan_request', 'task_approved', 'task_blocked', 'task_unblocked', 'decision_asked', 'idea_comment', 'idea_promoted', 'task_released', 'task_question', 'standby_stop', 'standby_resumed', 'knowledge_jobs', 'status_request', 'decision_needs_info', 'request'];
/** A kind this connector does not know yet still wakes the agent, in general words (docs/connector.md, "Delivery orders"): a newer hub
   may add one, and one unknown item must not cost the agent the wake for the others. Only the shape is fixed: a short id, never text. */
const NOTICE_KIND = /^[a-z][a-z0-9_]{0,39}$/;
function validDeliver(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (Object.keys(p).some((k) => !['agent_id', 'items', 'agent_msg', 'reason', 'run'].includes(k))) return false;
  if (p.reason !== undefined && !DELIVER_REASONS.includes(p.reason)) return false;
  if (p.run !== undefined && (p.reason !== 'stop' || typeof p.run !== 'string' || !AGENT_RE.test(p.run))) return false;
  if (typeof p.agent_id !== 'string' || !AGENT_RE.test(p.agent_id) || (p.agent_msg !== undefined && typeof p.agent_msg !== 'boolean')) return false;
  // Only an item order carries items; every other reason (Start team, the handout, resume, reset, stop) is about the agent, not a task.
  if (!Array.isArray(p.items) || p.items.length < (p.reason === undefined || p.reason === 'item' ? 1 : 0) || p.items.length > 20) return false;
  if (p.reason !== undefined && p.reason !== 'item' && p.items.length > 0) return false;
  return p.items.every((i) => i && typeof i === 'object' && !Array.isArray(i) && Object.keys(i).every((k) => k === 'notice' || k === 'task')
    && typeof i.notice === 'string' && NOTICE_KIND.test(i.notice) && (i.task === undefined || (typeof i.task === 'string' && AGENT_RE.test(i.task))));
}
const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/;
/** The Check address rule, as the hub's: a hostname, an IP address or an SSH alias name; never a leading dash, @, space, slash, % or port. */
export function validHost(h) {
  if (typeof h !== 'string' || !h || h.length > 253) return false;
  if (h.includes(':')) return /^[0-9A-Fa-f:.]+$/.test(h) && isIP(h) === 6;
  return HOST_NAME.test(h);
}
/** At most this many machines in one reach order. */
export const REACH_MAX = 50;
function validReach(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some((k) => k !== 'targets')) return false;
  if (!Array.isArray(p.targets) || p.targets.length < 1 || p.targets.length > REACH_MAX) return false;
  return p.targets.every((t) => t && typeof t === 'object' && !Array.isArray(t) && Object.keys(t).length === 2
    && typeof t.machine_id === 'string' && AGENT_RE.test(t.machine_id) && validHost(t.host));
}
/** What makes a value a path or a command: a slash or backslash, a home or parent reference, a drive, a shell character. */
const PATHISH = /[\\/~`$;|&<>\n\r\0]|\.\.|^[A-Za-z]:/;

/** `{ok: true, order: {id, kind, payload}}` or `{ok: false, reason}`. */
export function validateOrder(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, reason: 'invalid_order' };
  const extra = Object.keys(o).filter((k) => !['id', 'kind', 'payload'].includes(k));
  if (extra.length || typeof o.id !== 'string' || !ID_RE.test(o.id)) return { ok: false, reason: 'invalid_order' };
  if (!Object.hasOwn(ORDER_KINDS, o.kind)) return { ok: false, reason: 'unknown_kind' };
  if (o.kind === 'deliver') return validDeliver(o.payload) ? { ok: true, order: { id: o.id, kind: 'deliver', payload: { agent_id: o.payload.agent_id, items: o.payload.items.map((i) => ({ ...i })), ...(o.payload.reason ? { reason: o.payload.reason } : {}), ...(o.payload.agent_msg ? { agent_msg: true } : {}), ...(o.payload.run ? { run: o.payload.run } : {}) } } } : { ok: false, reason: 'invalid_order' };
  if (o.kind === 'release') return validRelease(o.payload) ? { ok: true, order: { id: o.id, kind: 'release', payload: { checkout_id: o.payload.checkout_id, entries: o.payload.entries.map((e) => ({ agent_id: e.agent_id, credential_id: e.credential_id, key_id: e.key_id })) } } } : { ok: false, reason: 'invalid_order' };
  if (o.kind === 'reach') return validReach(o.payload) ? { ok: true, order: { id: o.id, kind: 'reach', payload: { targets: o.payload.targets.map((t) => ({ machine_id: t.machine_id, host: t.host })) } } } : { ok: false, reason: 'invalid_order' };
  if (o.kind === 'container_work') {
    const p = o.payload;
    const spec = p?.operation === 'start' ? containerCommands.start : p?.operation === 'stop' ? containerCommands.stop : null;
    if (!spec || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length !== Object.keys(spec).length
        || !Object.entries(spec).every(([k, re]) => Object.hasOwn(p, k) && typeof p[k] === 'string' && re.test(p[k]))) return { ok: false, reason: 'invalid_order' };
    return { ok: true, order: {id:o.id, kind:o.kind, payload:{...p}} };
  }
  const spec = ORDER_KINDS[o.kind];
  const p = o.payload ?? {};
  if (typeof p !== 'object' || Array.isArray(p) || p === null) return { ok: false, reason: 'invalid_order' };
  const keys = Object.keys(p);
  if (o.kind === 'check' && ['solo_start', 'solo_cleanup'].includes(p.operation)) {
    return keys.length === 2 && typeof p.job_id === 'string' && /^job_[A-Za-z0-9_-]{12,40}$/.test(p.job_id)
      ? { ok: true, order: { id: o.id, kind: o.kind, payload: { operation: p.operation, job_id: p.job_id } } }
      : { ok: false, reason: 'invalid_order' };
  }
  if (o.kind === 'check' && p.operation === 'work_grant') {
    return keys.every(k => ['operation', 'agent_id', 'team_id', 'folder', 'mode', 'expires_at', 'coordinator', 'approver'].includes(k))
      && typeof p.agent_id === 'string' && AGENT_RE.test(p.agent_id)
      && typeof p.team_id === 'string' && AGENT_RE.test(p.team_id)
      && (p.mode === undefined || ['requested_path', 'commands', 'unrestricted', 'max_security', 'on_demand'].includes(p.mode))
      && (p.coordinator === undefined || p.coordinator === true)
      && (p.approver === undefined || (p.mode === 'on_demand' && ['operator', 'coordinator'].includes(p.approver)))
      && (p.mode === undefined || p.mode === 'requested_path'
        ? typeof p.folder === 'string' && p.folder.length > 0 && p.folder.length <= 600 : p.folder === undefined)
      && typeof p.expires_at === 'number' && Number.isSafeInteger(p.expires_at)
      ? { ok: true, order: { id: o.id, kind: o.kind, payload: p } } : { ok: false, reason: 'invalid_order' };
  }
  if (o.kind === 'check' && p.operation === 'work_access') {
    const team = p.team_id;
    return keys.every(k => ['operation', 'agent_id', 'folder_digest', 'team_id'].includes(k)) &&
      typeof p.agent_id === 'string' && AGENT_RE.test(p.agent_id) && typeof p.folder_digest === 'string' && /^[a-f0-9]{64}$/.test(p.folder_digest) &&
      (team === undefined || typeof team === 'string' && AGENT_RE.test(team))
      ? { ok: true, order: { id: o.id, kind: o.kind, payload: { operation: 'work_access', agent_id: p.agent_id, folder_digest: p.folder_digest, ...(team ? { team_id: team } : {}) } } }
      : { ok: false, reason: 'invalid_order' };
  }
  if (o.kind === 'check' && p.operation === 'open_console') {
    return keys.length === 2 && Object.hasOwn(p, 'operation') && Object.hasOwn(p, 'expires_at')
      && typeof p.expires_at === 'string' && /^\d{13}$/.test(p.expires_at)
      ? { ok: true, order: { id: o.id, kind: o.kind, payload: { operation: 'open_console', expires_at: p.expires_at } } }
      : { ok: false, reason: 'invalid_order' };
  }
  if (keys.some((k) => !Object.hasOwn(spec, k)) || Object.keys(spec).some((k) => !(k in p))) return { ok: false, reason: 'invalid_order' };
  for (const k of keys) {
    const v = p[k];
    if (typeof v !== 'string') return { ok: false, reason: 'invalid_order' };
    if (PATHISH.test(v)) return { ok: false, reason: 'path_or_command' };
    if (!spec[k].test(v)) return { ok: false, reason: 'invalid_order' };
  }
  return { ok: true, order: { id: o.id, kind: o.kind, payload: { ...p } } };
}

const seenPath = (home, hubKey) => join(home, 'orders', `${createHash('sha256').update(hubKey).digest('hex').slice(0, 24)}.json`);
/**
 * An order is HANDLED once its result is durable or a restore has begun: `wasHandled` / `markHandled`.
 * The hub hands an order out again until its result arrives, so one lost in a crash runs on the next fetch and a handled one is skipped.
 * An order HELD back unstarted (a job or an update was running) is kept too, `holdOrder` / `wasHeld`: after a restart the hub hands
 * it out again as already fetched, and it runs then, where an order that may have started needs the operator's review.
 */
function orderJournal(home, hubKey) {
  const file=seenPath(home,hubKey);
  const doc=readJson(file,{ids:[]});
  if (!Array.isArray(doc?.ids) || (doc.started !== undefined && !Array.isArray(doc.started)) || (doc.held !== undefined && !Array.isArray(doc.held)))
    throw new Error('The local order journal is unreadable. Restore it or review outstanding orders.');
  return {file, ids:doc.ids, started:doc.started ?? [], held:doc.held ?? []};
}
function writeJournal(journal) {
  atomicWrite(journal.file,JSON.stringify({ids:journal.ids,started:journal.started,...(journal.held.length ? {held:journal.held} : {})})+'\n',true);
}
export function wasHandled(home,hubKey,id) { return orderJournal(home,hubKey).ids.includes(id); }
export function executionStarted(home,hubKey,id) { return orderJournal(home,hubKey).started.includes(id); }
export function wasHeld(home,hubKey,id) { return orderJournal(home,hubKey).held.includes(id); }
/** Records an order held back before it started (the newest 500 are kept; one that is gone from the hub ages out). */
export function holdOrder(home,hubKey,id) {
  const journal=orderJournal(home,hubKey);
  if (journal.held.includes(id) || journal.started.includes(id) || journal.ids.includes(id)) return;
  journal.held=[...journal.held,id].slice(-500);writeJournal(journal);
}
/**
 * Whether an order the hub offers must not run again here: its result is kept (replay it), it began and may have done part of its
 * work, or the hub handed it out before (`rehanded`) and neither this process (`deferredHere`) nor the journal knows it as held back
 * unstarted. Such an order is answered from its kept result, or reported uncertain for the operator's review.
 */
export function needsReceipt(home,hubKey,id,{rehanded=false,deferredHere=false}={}) {
  const journal=orderJournal(home,hubKey);
  return journal.ids.includes(id) || journal.started.includes(id) || (rehanded && !deferredHere && !journal.held.includes(id));
}
export function beginExecution(home,hubKey,id) {
  const journal=orderJournal(home,hubKey);
  const held=journal.held.includes(id);
  if (held) journal.held=journal.held.filter(other=>other!==id);
  if (!journal.started.includes(id)) journal.started.push(id);
  else if (!held) return;
  writeJournal(journal);
}
export function finishExecution(home,hubKey,id,handled=true) {
  const journal=orderJournal(home,hubKey);
  journal.started=journal.started.filter(other=>other!==id);
  if (handled && !journal.ids.includes(id)) journal.ids=[...journal.ids,id].slice(-500);
  writeJournal(journal);
}
export function markHandled(home,hubKey,id) { finishExecution(home,hubKey,id); }
export function firstTime(home,hubKey,id) {
  if(wasHandled(home,hubKey,id))return false;
  markHandled(home,hubKey,id);return true;
}
/** The fixed sentences a failed order reports (at most 200 characters; never text from the order). */
export const ORDER_REASONS = {
  invalid_order: 'The order was refused: it is not one of the fixed PC actions with its typed fields.',
  unknown_kind: 'The order was refused: this kind of PC action is not on the fixed list.',
  path_or_command: 'The order was refused: it carries a path or a command, which no PC action may.',
  auto_update_off: 'Updates are turned off on this PC by its user.',
  measure_only: 'The order was refused: this compute machine only measures itself, so it takes Update and Disconnect and nothing else.',
  agent_unknown: 'Not delivered: this PC has no folder registered for that agent. Set the agent up on this PC again, or run conclave register in its folder.',
  agent_key_refused: 'Not delivered: the hub no longer accepts the key this PC holds for that agent (it was replaced or revoked). Hand the agent its new key on this PC, or set it up here again.',
  chat_in_use: 'Not delivered: the agent chat is in use.',
  wake_held: 'Not delivered: waking is off for this agent on this PC (its user turned it off, or paused all waking). Its user turns it on on the connector screen or with conclave wake on; until then the item shows there and at the next prompt.',
  no_run: 'Nothing to stop: no run of this agent is going.',
  team_paused: 'Not started: the team was paused, so the work that waited for this agent was dropped.',
  disconnect_elsewhere: 'A disconnect is fetched with its receipt credential, not on this poll.',
  checks_off: "Not checked: this PC's user turned off checking machines from this PC.",
};
