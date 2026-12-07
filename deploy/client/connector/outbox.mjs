/**
 * The outbox of order results (docs/connector.md, "Delivery orders"): a result is written here BEFORE it is sent and removed once
 * the hub has it, so a crash, a dropped connection or a hub that is down never loses one. Every check-in sends what is left.
 * `not_found` (404) means the hub has the result already (or the order is not this PC's), so the entry is dropped; so is any other
 * answer that a resend cannot change (a 4xx other than 401, 403, 408, 429). At 200 pending results the
 * worker waits before taking new orders. Work already in progress can still persist its result.
 */
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { atomicWrite } from './paths.mjs';
import { request as defaultRequest } from './hubclient.mjs';

const INTAKE_LIMIT = 200;
const MAX_FAILED_RESULTS = 3;
const file = (home, hubKey) => join(home, 'orders', `${createHash('sha256').update(hubKey).digest('hex').slice(0, 24)}.outbox.json`);
const load = (home, hubKey) => {
  try {
    const saved = JSON.parse(readFileSync(file(home, hubKey), 'utf8'));
    if (!Array.isArray(saved?.results) || saved.results.some(row => typeof row?.id !== 'string'))
      throw new Error('Invalid result journal');
    return { results: saved.results, resume: saved.resume };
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
}
export function dropResult(home, hubKey, id) {
  const outbox = load(home, hubKey);
  const rest = outbox.results.filter(r => r.id !== id);
  if (rest.length !== outbox.results.length) save(home, hubKey, { ...outbox, results: rest });
}

/** True when the hub's answer ends the entry: it has the result, or no resend would be accepted. */
const settled = (status) => status === 200 || (status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status));

/** Sends one result: kept first, dropped once the hub answers. ctx: {home, hubKey, hub, auth, request?, log?}. Returns true when settled. */
/** Where a delivered item went (docs/connector.md, Delivery orders): a hub older than these codes refuses them, and then hears the plain `done`. */
export const NEWER_CODES = new Set(['new_session', 'open_session']);

async function postResult(ctx, { id, state, result, solo_job }) {
  const { home, hubKey, hub, auth } = ctx, req = ctx.request ?? defaultRequest;
  const post = value => req(hub, 'POST', `/connector/v1/orders/${id}/result`, { body: { state, result: value ?? null }, headers: auth })
    .catch(e => ({ status: 0, reason: e?.reason }));
  let r = await post(result);
  if (r.status === 400 && state === 'done' && NEWER_CODES.has(result?.code)) {
    queueResult(home, hubKey, id, state, null, solo_job);
    r = await post(null);
  }
  return r;
}

function settleResult(ctx, id, soloJob) {
  try { if (soloJob) ctx.onSoloSettled?.(soloJob, id); }
  catch { ctx.log?.(`order ${id}: local result cleanup could not finish; it is kept for retry`); return false; }
  dropResult(ctx.home, ctx.hubKey, id);
  return true;
}

export async function sendResult(ctx, id, state, result, soloJob) {
  const { home, hubKey } = ctx;
  queueResult(home, hubKey, id, state, result, soloJob);
  if (soloJob && pendingResults(home, hubKey).find(row => row.solo_job === soloJob)?.id !== id) return false;
  const r = await postResult(ctx, { id, state, result, solo_job: soloJob });
  if (settled(r.status)) return settleResult(ctx, id, soloJob);
  ctx.log?.(`order ${id}: the result could not be sent (${r.status || r.reason || 'no answer'}); it is kept and sent again`);
  return false;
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
    const response = await postResult(ctx, row);
    if (settled(response.status)) {
      if (settleResult(ctx, row.id, row.solo_job)) { pending.delete(row.id); sent++; continue; }
    } else {
      ctx.log?.(`results: ${row.id} could not be sent (${response.status || response.reason || 'no answer'}); it is kept for retry`);
      // Transport, authentication, and rate-limit failures can affect the entire hub.
      if (!response.status || [401, 403, 429].includes(response.status)) return sent;
    }
    if (++failed === MAX_FAILED_RESULTS) {
      next = ordered[index + 1]?.id;
      break;
    }
  }
  // Continue beyond a burst of failed results next time, even if the connector restarts.
  if (next !== resume) save(home, hubKey, { ...load(home, hubKey), resume: next });
  return sent;
}
