/**
 * `conclave check`: a local, read-only report that names ONE fixed reason (docs/connector.md).
 *
 * It reads the key file, the registry, the folder's own entry and ~/.claude.json, and changes nothing. It looks in the
 * fixed ORDER of reasons.mjs and stops at the first problem, so the answer is always one line. With `probe` it also
 * asks the hub once whether the agent can sign in, WITHOUT caching a token or changing anything; that is the only
 * network step, and it only runs when asked. For an agent that wakes, it then looks for the program a woken run starts.
 */
import { join } from 'node:path';
import { resolveContext } from './context.mjs';
import { entryState } from './entries.mjs';
import { nodePath, connectorPath, isApproved, programFor } from './entries.mjs';
import { wakeEnabled } from './wake.mjs';
import { trustStatus } from './trust.mjs';
import { askBroker } from './brokerclient.mjs';
import { line } from './reasons.mjs';
import { hasLegacyEntry, leftoversOffer } from './migrate.mjs';
import { canonicalFolder } from './paths.mjs';
import { clientFor } from './clients/index.mjs';
import { storeName, STORE_LINES } from './keystore.mjs';
import { isHardened } from './isolation.mjs';
import { folderApproved, allowanceChanges } from './approvals.mjs';
import { changesLine } from './guard.mjs';
import { changedSkills } from './skills.mjs';
import { briefRecord, briefEdits } from './brief.mjs';

/**
 * A lookup of the program that starts a folder's woken runs, answered by the running connector: it searches with its own environment
 * (a service often has a shorter PATH than a shell). When it cannot say (not running, or an older one), this process looks itself.
 * Returns `async (binding) => boolean`.
 */
export function programFinder(home, { ask = askBroker, find = programFor } = {}) {
  let down = false;
  return async (binding) => {
    if (!down) {
      const r = await ask(home, { op: 'program', folder: binding.path }, { timeoutMs: 5_000 });
      if (r.ok && typeof r.found === 'boolean') return r.found;
      down = r.reason === 'connector_not_running';
    }
    return !!find(home, binding.provider, binding.path);
  };
}

/** `{ok, reason, line, steps}`: `steps` lists each check and whether it passed, in the order run. */
export async function runCheck(home, folderArg, { claudeJson, node, connector, probe = false, win, codex = {} } = {}) {
  const steps = [];
  const stop = (reason) => { steps.push({ step: reason, ok: false }); return { ok: false, reason, line: line(reason), steps }; };
  const cf = canonicalFolder(folderArg); if (cf && hasLegacyEntry(cf)) return stop('old_layout');
  const ctx = resolveContext(home, folderArg);
  if (!ctx.ok) return stop(ctx.reason);
  steps.push({ step: ctx.binding.ca_sha256 === 'public' ? 'registered, hub key and agent key found, hub trusted through the public certificate authorities only (Public mode, no CA pin)' : 'registered, hub key and agent key found, hub pinned over https', ok: true });
  const st = storeName(home);
  steps.push({ step: isHardened(home) ? 'Hardened isolation: the keys are held by the Conclave key service under its own account; this PC user cannot read one. Sessions get a turn token, never a key.' : `Standard isolation: ${st ? STORE_LINES[st] : 'the key file has no secret yet.'} Sessions get a turn token, never a key.`, ok: true });
  // A chat with no allowance is refused with needs_click, so the check must not pass while that is so; the other findings come first.
  const allowed = folderApproved(home, ctx.folder, ctx.binding, { inspect: true });
  if (allowed) steps.push({ step: 'the PC user has allowed a chat in this folder to work as its agent', ok: true });
  const want = { node: nodePath(node), connector: connectorPath(home, connector), folder: ctx.folder };
  const es = entryState(ctx.folder, want);
  if (es === 'stale' || es === 'missing') return stop('entry_stale');
  steps.push({ step: es === 'foreign' ? 'the folder has its own entry named conclave (left alone)' : 'the folder entry names this Node and this connector by absolute path', ok: true });
  steps.push({ step: isApproved(ctx.folder) ? 'the folder settings approve the server' : 'the folder settings do not approve the server yet (the client will ask once)', ok: true });
  const t = trustStatus(claudeJson, ctx.folder, ctx.binding, { win });
  if (t.action === 'ask' && ['trust_withdrawn', 'folder_changed', 'identity_changed'].includes(t.reason)) return stop(t.reason === 'identity_changed' ? 'identity_changed' : t.reason);
  steps.push({ step: t.action === 'none' ? 'folder trust is set' : 'folder trust entry is missing and repair can restore it', ok: true });
  const client = clientFor(ctx.binding.provider);
  if (client.checkFolder) {
    const c = client.checkFolder(home, ctx.folder, { codex });
    if (c.stop) return stop(c.stop);
    steps.push(...c.steps);
  }
  // The agent brief (docs/agent-library.md §6): a hand edit is reported until the next refresh writes the hub's text over it.
  const brief = briefRecord(home, ctx.folder);
  if (brief?.file) {
    const edited = briefEdits(home, ctx.folder);
    steps.push(edited.length
      ? { step: `${edited.join(', ')} was changed by hand on this PC: the connector writes the hub's brief over it at the next start or check-in`, ok: false, edited }
      : { step: `the brief v${brief.version} from the hub is in ${brief.file}`, ok: true });
  } else if (brief?.kept) steps.push({ step: `${brief.kept} here was not written by Conclave, so the brief from the hub is not written: move the file away to get it`, ok: false });
  if (changedSkills(home, ctx.folder).length) steps.push({ step: 'a skill installed here was changed on this PC: the connector moves it aside before the next chat run or check-in', ok: true });
  if (!allowed) {
    // A lapsed allowance names what changed since it was made (docs/connector.md): `blocked` under the line, and the list in --json.
    const changes = allowanceChanges(home, ctx.folder, ctx.binding, { inspect: true });
    if (!changes) return stop('needs_click');
    const r = stop('allowance_changed'), w = changesLine(changes);
    // `pc_detail`: the same words in at most 200 characters, for the PC page's check rows (worker.mjs checkRows).
    return w ? { ...r, blocked: `blocked: ${w}`, pc_detail: `blocked: ${changesLine(changes, { limit: 191 })}`, changes } : r;
  }
  if (probe) {
    // The connector's broker makes the one call (a turn token, revoked at once): no other process signs in with a key.
    const r = await askBroker(home, { op: 'probe', folder: ctx.folder }, { timeoutMs: 15_000 });
    if (!r.ok) return stop(typeof r.reason === 'string' ? r.reason : 'connector_not_running');
    steps.push({ step: 'the hub accepted this agent (nothing kept)', ok: true });
    if (wakeEnabled(home, ctx.binding)) {
      if (!(await programFinder(home)(ctx.binding))) return stop(client.program.missing ?? 'program_not_found');
      steps.push({ step: `${client.label} is on this PC, so a woken turn can start`, ok: true });
    }
  }
  // Old setup left on the PC: offered in plain words, never run, and never a reason to fail the check.
  const offer = leftoversOffer(home);
  if (offer) steps.push({ step: offer, ok: true, offer: 'migrate --finish --remove-legacy-ca' });
  return { ok: true, reason: null, line: 'Conclave is set up for this folder.', steps };
}
