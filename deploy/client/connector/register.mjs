/**
 * Registering a folder with the connector, and repairing it (docs/connector.md). Pairing and setup call `registerFolder`
 * once the PC user has approved the agent folder; `repairFolder` is `conclave repair`. Every change goes through the
 * manifest with its value before and installed, entry by entry.
 */
import { join } from 'node:path';
import { bindFolder, rerecord, resolveFolder, configHash, allBindings } from './registry.mjs';
import { mcpEntry, nodePath, connectorPath, writeMcpEntry, approveInSettings, writeHookEntries, entryState, SERVER_NAME } from './entries.mjs';
import { grantTrust as grantTrustFlag, applyTrust } from './trust.mjs';
import { record, entries } from './manifest.mjs';
import { canonicalFolder, trustKeys } from './paths.mjs';
import { readKeyFile, findHub } from './keyfile.mjs';
import { clientFor } from './clients/index.mjs';
import { folderApproved, resignAllowance } from './approvals.mjs';

const folderCtx = (home, claudeJson) => ({ claudeJson, folders: [], home });
function ctxWith(home, claudeJson, folder) { return { ...folderCtx(home, claudeJson), folders: [folder] }; }

/**
 * Binds the folder, writes the connector's MCP entry and its approval, grants folder trust (the user approved this
 * folder at setup) and records each change. `hubId` and `caSha256` must name a section that exists in the key file.
 */
export function registerFolder(home, folderArg, { hubId, caSha256, agent, agentId = null, claudeJson, node, connector, win, held = false, provider = null, team = null, pickup = false }) {
  const folder = canonicalFolder(folderArg);
  if (!folder) throw new Error('the folder does not exist');
  const kf = readKeyFile(home);
  const found = kf.ok ? findHub(kf.data, hubId, caSha256) : null;
  if (!found?.ok) throw new Error('no key-file section for that hub and CA yet; pair first');
  const cx = ctxWith(home, claudeJson, folder);
  const entry = mcpEntry({ node: nodePath(node), connector: connectorPath(home, connector), folder });
  const e1 = writeMcpEntry(folder, entry);
  const e2 = approveInSettings(folder);
  // The hook is optional: a path it cannot carry leaves the folder without it, never without its registration.
  let e3 = null;
  try { e3 = writeHookEntries(folder, { node: nodePath(node), connector: connectorPath(home, connector) }); } catch { e3 = null; }
  const target = (f) => join(folder, f);
  // The registry and the manifest are written after the files they describe: the settings hash is of the finished folder.
  const binding = bindFolder(home, folder, { hubId, caSha256, agent, agentId, held, provider, team, pickup, origin: found.section.origin });
  record(home, { kind: 'mcp_entry', target: target('.mcp.json'), folder, pointer: `mcpServers.${SERVER_NAME}`, before: e1.before, installed: e1.installed }, cx);
  record(home, { kind: 'mcp_approval', target: target('.claude/settings.json'), folder, pointer: 'enabledMcpjsonServers', before: e2.before, installed: true }, cx);
  if (e3) record(home, { kind: 'hook', target: target('.claude/settings.json'), folder, pointer: 'hooks', before: e3.before, installed: e3.installed }, cx);
  // A held folder (restore found agent config in it) is registered without trust: its user grants it (repair --grant-trust).
  const t = held ? null : grantTrustFlag(claudeJson, folder, { win });
  if (t) record(home, { kind: 'trust_flag', target: claudeJson, folder, pointer: `projects.${trustKeys(folder, win)[0]}.hasTrustDialogAccepted`, before: t.before === 'absent' ? null : t.before === 'true', installed: true }, cx);
  record(home, { kind: 'registry_entry', target: join(home, 'registry.json'), pointer: `folders.${folder}`, before: null, installed: { hub_id: hubId, agent } }, cx);
  return { folder, binding };
}

/**
 * `conclave repair`: rewrites the connector's entry if Node or the connector moved, re-applies a trust entry that
 * disappeared (when applyTrust allows it), and reports what it left alone. It never turns trust back on after the user
 * turned it off, or for a folder whose settings changed, unless the user says so: `grantTrust` (after being asked about
 * trust) and `acceptChanges` (after reviewing the folder's own settings). Returns `{actions, asked}`.
 */
export function repairFolder(home, folderArg, { claudeJson, node, connector, win, grantTrust: grant = false, acceptChanges = false }) {
  const r = resolveFolder(home, folderArg);
  if (!r.ok) return { actions: [], asked: [r.reason] };
  const folder = r.folder, actions = [], asked = [];
  const want = { node: nodePath(node), connector: connectorPath(home, connector), folder };
  const cx = ctxWith(home, claudeJson, folder);
  const st = entryState(folder, want);
  const was = folderApproved(home, folder, r.binding); // read before any change: the connector's own edits keep an allowance the folder had
  const unchanged = configHash(folder) === r.binding.config_sha256; // only then is the connector's own rewrite the sole change
  if (st === 'stale' || st === 'missing') {
    const e = writeMcpEntry(folder, mcpEntry(want));
    record(home, { kind: 'mcp_entry', target: join(folder, '.mcp.json'), folder, pointer: `mcpServers.${SERVER_NAME}`, before: e.before, installed: e.installed }, cx);
    actions.push(st === 'stale' ? 'entry_rewritten' : 'entry_added');
    if (unchanged) rerecord(home, folder); // the connector's own change is not a change by someone else; any other change stays visible
  } else if (st === 'foreign') asked.push('entry_foreign');
  // The folder hooks: put back if missing or naming a Node or connector that moved. The prompt hook only at its two events, the silent context hook only at Stop and PostToolUse.
  try {
    const h = writeHookEntries(folder, { node: want.node, connector: want.connector });
    if (JSON.stringify(h.before) !== JSON.stringify(h.installed)) {
      record(home, { kind: 'hook', target: join(folder, '.claude', 'settings.json'), folder, pointer: 'hooks', before: h.before, installed: h.installed }, cx);
      actions.push('hook_written');
      if (unchanged) rerecord(home, folder);
    }
  } catch { /* the hook is optional */ }
  // A client's own entry outside the folder (Hermes: the agent home's config.yaml and credential links).
  try {
    const en = clientFor(r.binding.provider).repairEntry?.(home, folder, want, cx) ?? {};
    for (const x of en.actions ?? []) { actions.push(x); }
    if (en.actions?.length && unchanged) rerecord(home, folder);
    for (const x of en.asked ?? []) asked.push(x);
  } catch (e) { asked.push('hermes_config_unreadable'); }
  // A Codex folder's role file: the recorded text goes back over a missing or edited one; an unmarked one is never replaced.
  const o = clientFor(r.binding.provider).repairRole?.(home, folder, cx) ?? {};
  if (o.action) { actions.push(o.action); if (unchanged) rerecord(home, folder); } else if (o.asked) asked.push(o.asked);
  if (acceptChanges) { rerecord(home, folder); actions.push('settings_accepted'); }
  if (actions.length) resignAllowance(home, folder, was);
  const fresh = resolveFolder(home, folder);
  const t = applyTrust(claudeJson, folder, fresh.binding, { win });
  if (t.wrote) actions.push('trust_reapplied');
  else if (t.action === 'ask') {
    if (grant && ['trust_withdrawn', 'folder_changed', 'identity_changed'].includes(t.reason)) { grantTrustFlag(claudeJson, folder, { win }); actions.push('trust_granted_by_user'); } else asked.push(t.reason);
  }
  return { actions, asked, manifest: entries(home).length };
}

/**
 * The second half of `conclave repair`: the hub's current role text (asked by the broker, op `role`) into the folder's role
 * file, which a role change on the hub does not rewrite by itself. Returns the client's `{action}`, `{kept}` or `{}`.
 */
export function refreshRoleFile(home, folderArg, instructions, { claudeJson } = {}) {
  const r = resolveFolder(home, folderArg);
  if (!r.ok) return {};
  const folder = r.folder;
  const was = folderApproved(home, folder, r.binding);
  const unchanged = configHash(folder) === r.binding.config_sha256;
  const o = clientFor(r.binding.provider).refreshRole?.(home, folder, instructions, ctxWith(home, claudeJson, folder)) ?? {};
  if (o.action) { if (unchanged) rerecord(home, folder); resignAllowance(home, folder, was); }
  return o;
}

/**
 * At every start of the worker (so the first start after an update does it): what an older build left in a Codex or Hermes folder is
 * brought up to date with no manual repair. Codex: the approval line in the connector's own table. Hermes: the agent home's `.env`
 * filtered to the model's credentials, the provider entry copied, the gateway off. A change made here is the connector's own: a folder
 * that was allowed stays allowed (resignAllowance); one that was not stays as it is. Returns the folders it changed.
 */
export function migrateClientHomes(home, { node, connector, claudeJson } = {}, log = () => {}) {
  let bs; try { bs = allBindings(home); } catch { return []; }
  const done = [];
  for (const b of bs) {
    try {
      const prov = clientFor(b.provider);
      if (!b.path || !['codex', 'hermes'].includes(prov.kind)) continue;
      const r = resolveFolder(home, b.path);
      if (!r.ok) continue;
      const folder = r.folder;
      const was = folderApproved(home, folder, r.binding);
      const unchanged = configHash(folder) === r.binding.config_sha256;
      const en = prov.repairEntry?.(home, folder, { node: nodePath(node), connector: connectorPath(home, connector), folder }, ctxWith(home, claudeJson, folder)) ?? {};
      if (!en.actions?.length) continue;
      if (unchanged) rerecord(home, folder);
      resignAllowance(home, folder, was);
      done.push(folder);
      log(`folder ${folder}: brought up to date by the connector (${en.actions.join(', ')})`);
    } catch (e) { log(`a folder could not be brought up to date (${e.message})`); }
  }
  return done;
}
