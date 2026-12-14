/**
 * The outbox of order results (docs/connector.md, "Delivery orders"): a result is written here BEFORE it is sent and removed once
 * the hub has it, so a crash, a dropped connection or a hub that is down never loses one. Every check-in sends what is left.
 * `not_found` (404) means the hub has the result already (or the order is not this PC's), so the entry is dropped; so is any other
 * answer that a resend cannot change. Bare route 404s, suspension, authentication failures, timeouts and rate limits retain it. Any other
 * refusal (an answer this connector does not expect) is tried MAX_REFUSALS times, then given up and logged, so it does not hold a place
 * forever. At 200 pending results the worker waits before taking new orders. Work already in progress can still persist its result.
 */
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { atomicWrite } from './paths.mjs';
import { request as defaultRequest } from './hubclient.mjs';

const INTAKE_LIMIT = 200;
const MAX_FAILED_RESULTS = 3;
export const MAX_REFUSALS = 5;
// Answers that say "not now" (the hub is away, this PC is held or not signed in, a route this hub does not have yet): kept, never counted.
const retained = (status) => !status || status >= 500 || [401, 403, 404, 408, 423, 425, 429].includes(status);
const sending = new Set();
const file = (home, hubKey) => join(home, 'orders', `${createHash('sha256').update(hubKey).digest('hex').slice(0, 24)}.outbox.json`);
const load = (home, hubKey) => {
  try {
    const saved = JSON.parse(readFileSync(file(home, hubKey), 'utf8'));
    if (!Array.isArray(saved?.results) || saved.results.some(row => typeof row?.id !== 'string'))
      throw new Error('Invalid result journal');
    if (saved.receipts !== undefined && !Array.isArray(saved.receipts)) throw new Error('Invalid receipt journal');
    return { results: saved.results, receipts: saved.receipts ?? [], resume: saved.resume };
  } catch (error) {
    if (error.code === 'ENOENT') return { results: [] };
    throw Object.assign(new Error('The result journal could not be read.', { cause: error }), { reason: 'outbox_unavailable' });
  }
};
const save = (home, hubKey, outbox) => atomicWrite(file(home, hubKey), JSON.stringify(outbox) + '\n', true);

/** The results not yet reported, oldest first. */
export const pendingResults = (home, hubKey) => load(home, hubKey).results;
export function resultOutboxFull(home, hubKey) {
  try { return pendingResults(home, hubKey).length >= INTAKE_LIMIT; }
  catch { return true; }
}

/** Keeps a result for this hub (a newer one for the same order replaces the older). */
export function queueResult(home, hubKey, id, state, result, soloJob) {
  const outbox = load(home, hubKey);
  const index = outbox.results.findIndex(row => row.id === id);
  const entry = { id, state, result: result ?? null, ...(soloJob ? { solo_job: soloJob } : {}) };
  if (index >= 0) outbox.results[index] = entry;
  else outbox.results.push(entry);
  save(home, hubKey, outbox);
  return entry;
}
export function dropResult(home, hubKey, id, remember = false) {
  const outbox = load(home, hubKey);
  const rest = outbox.results.filter(r => r.id !== id);
  if (rest.length === outbox.results.length) return;
  let receipts = outbox.receipts ?? [];
  if (remember) {
    // The local file already contains the result. Move it atomically, before discarding the pending copy.
    const entry = outbox.results.find(row => row.id === id);
    const newest = [entry, ...receipts.filter(row => row.id !== id)];
    let bytes = 0;
    receipts = [];
    for (const row of newest) {
      const size = Buffer.byteLength(JSON.stringify(row));
      if (size > 8 * 1024 * 1024) continue;
      if (receipts.length >= 500 || bytes + size > 8 * 1024 * 1024) break;
      receipts.push(row);
      bytes += size;
    }
  }
  save(home, hubKey, { ...outbox, receipts, results: rest });
}

/** True when the hub's answer ends the entry: it has the result, or no resend would be accepted. */
const settled = ({ status, json }) => {
  if (status === 200) return json?.ok === true;
  if (status === 400) return ['invalid_argument', 'contains_key'].includes(json?.error);
  if (status === 409) return ['conflict', 'invalid_state'].includes(json?.error);
  if (status === 413) return json?.error === 'too_large' || json?.code === 'FST_ERR_CTP_BODY_TOO_LARGE';
  return status === 404 && json?.error === 'not_found';
};

/** Sends one result: kept first, dropped once the hub answers. ctx: {home, hubKey, hub, auth, request?, log?}. Returns true when settled. */
/** Where a delivered item went (docs/connector.md, Delivery orders): a hub older than these codes refuses them, and then hears the plain `done`. */
export const NEWER_CODES = new Set(['new_session', 'open_session']);

async function postResult(ctx, entry) {
  const { home, hubKey, hub, auth } = ctx, req = ctx.request ?? defaultRequest;
  const { id, state, result, solo_job } = entry;
  const current = () => JSON.stringify(pendingResults(home, hubKey).find(row => row.id === id)) === JSON.stringify(entry);
  if (!current()) return { skipped: true };
  const post = value => req(hub, 'POST', `/connector/v1/orders/${id}/result`, { body: { state, result: value ?? null }, headers: auth })
    .catch(e => ({ status: 0, reason: e?.reason }));
  let r = await post(result);
  if (!current()) return { skipped: true };
  if (r.status === 400 && r.json?.error === 'invalid_argument' && state === 'done' && NEWER_CODES.has(result?.code)) {
    entry = queueResult(home, hubKey, id, state, null, solo_job);
    r = await post(null);
    if (!current()) return { skipped: true };
  }
  if (!settled(r)) {
    if (!retained(r.status)) {
      const refusals = (entry.refusals ?? 0) + 1;
      const code = r.json?.error ? ` ${r.json.error}` : '';
      if (refusals >= MAX_REFUSALS) {
        ctx.log?.(`order ${id}: the hub refused the result ${refusals} times (HTTP ${r.status}${code}); it is given up and the order needs review on the hub`);
        dropResult(home, hubKey, id);
        return { ...r, given_up: true };
      }
      countRefusal(home, hubKey, entry, refusals);
      ctx.log?.(`order ${id}: the hub refused the result (HTTP ${r.status}${code}), try ${refusals} of ${MAX_REFUSALS}; it is kept for retry`);
      return r;
    }
    ctx.log?.(`order ${id}: the result could not be sent (${r.status || r.reason || 'no answer'}); it is kept for retry`);
    return r;
  }
  if (r.status !== 200 && r.status !== 404) ctx.log?.(`order ${id}: the hub rejected the result (HTTP ${r.status}); retry stopped`);
  return { ...r, sent: settleResult(ctx, id, solo_job, r.status === 200 || r.status === 404) };
}

// The count of unexpected refusals stays with the entry on disk, so a restart does not start it over. A newer result for the order resets it.
function countRefusal(home, hubKey, entry, refusals) {
  const outbox = load(home, hubKey);
  const index = outbox.results.findIndex(row => JSON.stringify(row) === JSON.stringify(entry));
  if (index < 0) return;
  outbox.results[index] = { ...entry, refusals };
  save(home, hubKey, outbox);
}

// Push and periodic check-in can both attempt to report the same journaled result.
async function reportEntry(ctx, entry) {
  const key = JSON.stringify([ctx.home, ctx.hubKey, entry.id]);
  if (sending.has(key)) return { skipped: true };
  sending.add(key);
  try { return await postResult(ctx, entry); }
  finally { sending.delete(key); }
}

function settleResult(ctx, id, soloJob, remember) {
  try { if (soloJob) ctx.onSoloSettled?.(soloJob, id); }
  catch { ctx.log?.(`order ${id}: local result cleanup could not finish; it is kept for retry`); return false; }
  dropResult(ctx.home, ctx.hubKey, id, remember);
  return true;
}

export async function sendResult(ctx, id, state, result, soloJob) {
  const { home, hubKey } = ctx;
  const entry = queueResult(home, hubKey, id, state, result, soloJob);
  if (soloJob && pendingResults(home, hubKey).find(row => row.solo_job === soloJob)?.id !== id) return false;
  return (await reportEntry(ctx, entry)).sent === true;
}

/** Retry independent results, keeping older results for the same solo job ahead of dependent ones. */
export async function flushOutbox(ctx) {
  const { home, hubKey } = ctx;
  const { results, resume } = load(home, hubKey);
  const start = Math.max(0, results.findIndex(row => row.id === resume));
  const ordered = [...results.slice(start), ...results.slice(0, start)];
  const lastForJob = new Map(), predecessor = new Map();
  for (const row of results) if (row.solo_job) {
    predecessor.set(row.id, lastForJob.get(row.solo_job));
    lastForJob.set(row.solo_job, row.id);
  }
  const pending = new Set(results.map(row => row.id));
  let sent = 0, failed = 0, next;
  for (const [index, row] of ordered.entries()) {
    if (pending.has(predecessor.get(row.id))) continue;
    const response = await reportEntry(ctx, row);
    if (response.skipped) continue;
    if (response.sent) { pending.delete(row.id); sent++; continue; }
    if (response.given_up) { pending.delete(row.id); continue; }
    if (!response.status || [401, 403, 423, 429].includes(response.status)) return sent;
    if (++failed === MAX_FAILED_RESULTS) {
      next = ordered[index + 1]?.id;
      break;
    }
  }
  // Continue beyond a burst of failed results next time, even if the connector restarts.
  if (next !== resume) save(home, hubKey, { ...load(home, hubKey), resume: next });
  return sent;
}

/** Resend a known result without invoking its order handler or repeating local cleanup. */
export async function replayOrderReceipt(ctx, id) {
  const local = load(ctx.home, ctx.hubKey);
  const pending = local.results.find(row => row.id === id);
  const archived = local.receipts?.find(row => row.id === id);
  if (!pending && !archived) return false;
  const entry = pending ?? queueResult(ctx.home, ctx.hubKey, id, archived.state, archived.result);
  const response = await reportEntry(ctx, entry);
  // A result given up after repeated refusals is gone: the caller asks the operator to review the order.
  if (response.given_up) return false;
  // A definite validation failure needs review. Connection errors leave the result journaled.
  return !response.status || !settled(response) || response.status === 200 || response.status === 404;
}

/** The hub sees order IDs only. An outcome is sent back only for a matching held order on this PC. */
export async function reconcileHeldOrders(ctx) {
  const local = load(ctx.home, ctx.hubKey);
  const ids = [...new Set([...local.results, ...(local.receipts ?? [])].map(row => row.id))];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const response = await (ctx.request ?? defaultRequest)(ctx.hub, 'POST', '/connector/v1/recovery-receipts',
      { headers: ctx.auth, body: { ids: batch } });
    if (response.status !== 200 || !Array.isArray(response.json?.needed)) return;
    for (const id of response.json.needed) if (batch.includes(id)) await replayOrderReceipt(ctx, id);
  }
}