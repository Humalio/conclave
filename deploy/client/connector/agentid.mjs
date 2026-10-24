/**
 * The agent id of a folder registered without one. `conclave migrate` (before this) bound each folder by the old bridge's name,
 * which is not always the agent's label ("Acme-cad_flex", "Orbit-Developers-coordinator"), and the hub could not tell whose
 * folder it was. The folder's own key knows: one sign-in answers with the agent's id. It is written into the registry once, and
 * the hub then matches the folder by id (docs/connector.md, "Folders"). A folder that cannot sign in is tried again after
 * RETRY_MS, not at every check-in; nothing is changed for it meanwhile.
 */
import { foldersOfHub, markAgentId } from './registry.mjs';
import { resolveContext, signIn } from './context.mjs';

export const RETRY_MS = 10 * 60_000;

/** Returns how many folders got an id. `resolve` and `sign` are for tests. */
export async function backfillAgentIds(home, hubId, caSha256, { tries = new Map(), now = Date.now, resolve = resolveContext, sign = signIn } = {}) {
  let learned = 0;
  for (const b of foldersOfHub(home, hubId, caSha256)) {
    if (b.agent_id || !b.agent || !b.path) continue;
    const last = tries.get(b.path);
    if (last !== undefined && now() - last < RETRY_MS) continue;
    tries.set(b.path, now());
    const cx = resolve(home, b.path);
    if (!cx.ok) continue;
    const s = await sign(home, cx);
    if (s.ok && s.agentId && markAgentId(home, b, s.agentId)) { learned++; tries.delete(b.path); }
  }
  return learned;
}
