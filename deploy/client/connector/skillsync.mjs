/**
 * Brings this PC's skills in line with what one hub's check-in answered (see the optional module documentation): removes what an
 * agent should no longer have, downloads and installs what it should, honours Restore, and reports back. The hub's answer is data: every
 * name, path and hash in it is checked (skills.mjs) before anything touches the disk, and only folders this PC registered for that hub
 * are ever written.
 */
import { foldersOfHub } from './registry.mjs';
import { canonicalFolder, pathKey, sha256 } from './paths.mjs';
import { clientFor } from './clients/index.mjs';
import { SKILL_PREFIX, SKILL_NAME, LIMITS, checkFiles, installedSkills, installSkill, removeSkill, sweepSkills, quarantinedSkills, releaseSkill, closeRefusals, restoreActed, markRestore, queueEvent, pendingEvents, eventsSent, skillPlace } from './skills.mjs';

/** What the operator reads in the console when a skill could not be installed. */
export const REFUSALS = {
  not_ours: 'A folder with this skill\'s name is already there and the connector did not write it. It was left alone.',
  no_place: 'This agent\'s client has no per-folder place for skills on this PC.',
  redirected_path: 'The skills folder is reached through a link, so nothing was written there.',
  hash_mismatch: 'A downloaded file did not match its approved hash, so nothing was written.',
  too_large: 'The skill is larger than the connector accepts.',
  write_failed: 'The skill could not be written on this PC.',
  bad_package: 'The skill\'s file list is not one the connector accepts.',
};

/** The manifest's entry for one skill, in the shape the disk part takes; null when it is not one. */
function parseSkill(raw) {
  if (!raw || typeof raw.skill_id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(raw.skill_id)) return null;
  if (typeof raw.name !== 'string' || !SKILL_NAME.test(raw.name) || raw.folder !== SKILL_PREFIX + raw.name) return null;
  if (!Number.isInteger(raw.version) || raw.version < 1 || !Array.isArray(raw.files)) return null;
  const files = raw.files.map((f) => ({ path: f?.path, sha256: String(f?.sha256 ?? '').replace(/^sha256:/, '') }));
  // `restore_at` is a token for one press of Restore: only ever compared with the last one acted on, never with this PC's clock.
  const restore = ['string', 'number'].includes(typeof raw.restore_at) && raw.restore_at !== '' ? String(raw.restore_at).slice(0, 100) : null;
  return { skill_id: raw.skill_id, name: raw.name, version: raw.version, files, restore };
}

const sameFiles = (have, files) => Object.keys(have).length === files.length && files.every((f) => have[f.path] === f.sha256);

/**
 * `manifest` is the check-in's `skills` field. `download(path)` resolves `{status, body: Buffer}` for a connector route. Never throws for
 * one skill or folder; what failed is tried again at the next check-in.
 */
export async function syncSkills({ home, section, manifest, download, claudeJson, log = () => {} }) {
  if (!manifest || typeof manifest !== 'object') return;
  const hubId = section.hub_id;
  const bindings = foldersOfHub(home, hubId, section.ca_sha256).filter((b) => b.path && canonicalFolder(b.path));
  const note = (rows) => { for (const q of rows) log(`skill ${q.name} in ${q.folder}: ${q.reason === 'removed_on_pc' ? 'deleted on this PC' : 'changed on this PC, moved aside'}; it waits for Restore`); };
  const remove = (e) => {
    try {
      const r = removeSkill(home, e);
      log(`skill ${e.installed.name} in ${e.folder}: ${r.state === 'quarantined' ? 'changed on this PC, moved aside instead of removed' : r.state === 'kept' ? `not removed (${r.reason})` : 'removed'}`);
    } catch (err) { log(`skill ${e.installed.name} could not be removed (${err.message})`); }
  };

  const bound = new Set(bindings.map((b) => pathKey(canonicalFolder(b.path))));
  /** Takes away what the connector's own records name (installed, or waiting for Restore) and `mine` picks, in any folder still there. */
  const takeAway = (mine) => {
    for (const e of installedSkills(home)) if (mine({ ...e.installed, folder: e.folder }) && canonicalFolder(e.folder ?? '')) remove(e);
    // After the removals: a changed copy just moved aside waits for no Restore when the skill is going away.
    for (const q of quarantinedSkills(home)) if (mine(q) && canonicalFolder(q.folder ?? '')) releaseSkill(home, q.folder, q.name, { gone: true });
  };

  // A refusal leaves nothing on disk to remove: the hub is still told `removed` once the skill is no longer wanted, and a later refusal is said anew.
  const close = (agentId, wanted) => {
    for (const id of closeRefusals(home, hubId, agentId, wanted)) for (const slot of refused.keys()) if (slot.endsWith(`|${id}`)) refused.delete(slot);
  };
  if (manifest.module === 'off') {
    takeAway((r) => r.hub_id === hubId || bound.has(pathKey(r.folder)));
    close();
    return;
  }
  if (manifest.module !== 'on' || !Array.isArray(manifest.agents)) return;

  // An agent the hub does not list is left as it is (a locked PC lists none): only a listed agent's list says what to remove.
  const listed = manifest.agents.filter((a) => typeof a?.agent_id === 'string' && Array.isArray(a.skills));
  // What was written for a listed agent in a folder that is no longer its own goes first, whatever client the folder or the agent now is.
  for (const agent of listed) {
    const its = new Set(bindings.filter((b) => b.agent_id === agent.agent_id).map((b) => pathKey(canonicalFolder(b.path))));
    takeAway((r) => r.agent_id === agent.agent_id && r.hub_id === hubId && !its.has(pathKey(r.folder)));
  }
  for (const agent of listed) {
    const parsed = agent.skills.map(parseSkill);
    const readable = parsed.every(Boolean); // an entry this connector cannot read never makes it remove one
    const desired = new Map(parsed.filter(Boolean).map((s) => [s.name, s]));
    for (const b of bindings.filter((x) => x.agent_id === agent.agent_id)) {
      const folder = canonicalFolder(b.path);
      try {
        note(sweepSkills(home, folder));
        const kind = clientFor(b.provider).skills?.kind ?? null;
        if (readable) {
          // A record stays only for the same skill of the same agent: another one under that name replaces it, and the old one is reported.
          const stays = (r) => { const d = desired.get(r.name); return !!d && (!r.skill_id || r.skill_id === d.skill_id) && (!r.agent_id || r.agent_id === agent.agent_id); };
          for (const e of installedSkills(home, folder)) if (!stays(e.installed) || e.kind !== kind) remove(e);
          for (const q of quarantinedSkills(home, folder)) if (!stays(q)) releaseSkill(home, folder, q.name, { gone: true });
        }
        for (const s of desired.values()) await bring(b, folder, agent.agent_id, s);
      } catch (e) { log(`skills of ${b.agent} could not be brought up to date (${e.message})`); }
    }
    if (!readable) continue;
    const ids = new Set(parsed.map((s) => s.skill_id));
    close(agent.agent_id, (id) => ids.has(id));
  }

  async function bring(b, folder, agentId, s) {
    const meta = { skill_id: s.skill_id, agent_id: agentId, hub_id: hubId };
    const asked = s.restore !== null && restoreActed(home, folder, meta) !== s.restore;
    const held = quarantinedSkills(home, folder).find((q) => q.name === s.name);
    if (held && !asked) return; // it waits for the operator's Restore
    const slot = `${folder}|${s.skill_id}`;
    if (asked) {
      markRestore(home, folder, meta, s.restore);
      refused.delete(slot);
      if (held) { releaseSkill(home, folder, s.name); log(`skill ${s.name} in ${folder}: restore asked in the console`); }
    }
    const have = installedSkills(home, folder).find((e) => e.installed.name === s.name);
    if (have && have.installed.version === s.version && sameFiles(have.installed.files, s.files)) {
      if (asked) queueEvent(home, meta, s.version, 'installed'); // already the approved copy: saying so clears the Restore
      return;
    }
    const what = `${s.version}|${s.files.map((f) => f.sha256).join()}`;
    if (refused.get(slot)?.final === what) return; // the same bytes were refused for what they say: not downloaded again
    const refuse = (reason, detail) => {
      const text = (detail ?? REFUSALS[reason] ?? REFUSALS.bad_package).slice(0, 500);
      const said = refused.get(slot)?.said;
      refused.set(slot, { said: `${s.version}|${text}`, final: detail ? what : null });
      if (said === `${s.version}|${text}`) return; // said once, not at every check-in
      queueEvent(home, meta, s.version, 'refused', { reason: text });
      log(`skill ${s.name} in ${folder}: not installed (${reason})`);
    };
    const list = checkFiles(s.files);
    if (!list.ok) return refuse(list.detail ? list.reason : 'bad_package', list.detail);
    if (!skillPlace(home, folder, b.provider, s.name)) return refuse('no_place');
    const contents = new Map();
    let total = 0;
    for (const f of s.files) {
      const q = new URLSearchParams({ version: String(s.version), path: f.path, agent: agentId });
      const r = await download(`/connector/v1/skills/${encodeURIComponent(s.skill_id)}/files?${q}`, LIMITS.fileBytes);
      // Anything but the file (a newer version, no longer assigned): the next check-in's manifest says what to do.
      if (r.status !== 200) { log(`skill ${s.name}: a file was not downloaded (${r.status}); tried again at the next check-in`); return; }
      if (sha256(r.body) !== f.sha256) return refuse('hash_mismatch');
      total += r.body.length;
      if (total > LIMITS.bytes) return refuse('too_large');
      contents.set(f.path, r.body);
    }
    const r = installSkill(home, folder, b.provider, { ...s, ...meta }, contents, { claudeJson });
    if (r.ok) { refused.delete(slot); if (r.state === 'installed') log(`skill ${s.name} version ${s.version} installed in ${folder}`); }
    else if (r.reason !== 'quarantined') refuse(r.reason, r.detail);
  }
}
/** Refusals of this process: what was said (each is reported once per version and reason) and, for refused content, which bytes. */
const refused = new Map();

/** Sends the hub the reports waiting for it; what it does not take is kept for the next check-in. `post(body)` resolves `{status}`. */
export async function reportSkills({ home, hubId, post, log = () => {} }) {
  const waiting = pendingEvents(home, hubId).slice(0, 100);
  if (!waiting.length) return;
  const events = waiting.map(({ agent_id, skill_id, version, state, reason, files }) => ({ agent_id, skill_id, version, state, ...(reason ? { reason } : {}), ...(files?.length ? { files: files.slice(0, 64) } : {}) }));
  const r = await post({ events });
  if (r.status === 200) eventsSent(home, waiting); else log(`hub ${hubId}: skill reports not taken (${r.status})`);
}
