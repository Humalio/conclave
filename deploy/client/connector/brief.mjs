/**
 * The agent brief on this PC (docs/agent-library.md §6–8): the hub builds one text per agent, and the connector writes it into the
 * agent's own folder before every start, resume and wake, and at check-in while the agent is idle, whenever the version on disk is not
 * the hub's. The hub's answer is data: its version is checked against its text and files before anything is written, and only an agent
 * folder this PC registered for that hub is written. A work folder is never written.
 *
 * - The instruction file: Claude Code `CLAUDE.md` (`CLAUDE.local.md` where the folder's repo tracks its own `CLAUDE.md`), Codex
 *   `AGENTS.override.md`, Hermes `.hermes.md`. One the connector wrote (a manifest record, or its marker) is always rewritten, hand edits
 *   included; one it did not write is left alone and said once.
 * - Claude Code subagents: `.claude/agents/conclave-<name>.md`, each recorded with the hash the hub approved. The guard leaves such a file
 *   out while it still holds that hash (`approvedSubagentFiles`), the same exemption installed skills have.
 * - `briefs.json` in the connector's folder: per folder, the version written, the files and their hashes. A file that no longer holds
 *   what was written makes the version on disk unknown, so the next refresh writes it again.
 */
import { join } from 'node:path';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readJson, atomicWrite, withLock, pathKey, canonicalFolder, sha256 } from './paths.mjs';
import { record, entries, forget, noRedirect } from './manifest.mjs';
import { gitPath } from './entries.mjs';
import { folderGit } from './git.mjs';
import { clientFor } from './clients/index.mjs';
import { excludeInRepo } from './clients/codex.mjs';
import { resolveFolder, rerecord, configHash } from './registry.mjs';
import { folderApproved, resignAllowance } from './approvals.mjs';

/** What the connector accepts from the hub: the brief's budget is 24 KiB (§5.2), so these leave room and still stop a runaway answer. */
export const BRIEF_LIMITS = { textBytes: 64 * 1024, fileBytes: 64 * 1024, files: 32 };
export const BRIEF_VERSION = /^[0-9a-f]{12}$/;
export const SUBAGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The brief's first line (§5.1) names its version. */
export const BRIEF_HEAD = /^<!-- conclave:brief v1 ([0-9a-f]{12}) /;
/** The folder under `.claude` that holds Claude Code subagents, and the prefix of the connector's own files there. */
export const SUBAGENT_DIR = 'agents';
export const SUBAGENT_PREFIX = 'conclave-';
const HEX64 = /^[0-9a-f]{64}$/;

export const briefsPath = (home) => join(home, 'briefs.json');

/**
 * The brief version (§3): the first 12 hex characters of SHA-256 over the text after its first line (which names the version itself),
 * then `\n<kind>/<name>/<sha256>` for each file in the order the hub sent them.
 */
export function briefVersion(text, files = []) {
  const i = text.indexOf('\n');
  const body = i < 0 ? '' : text.slice(i + 1);
  return sha256(body + files.map((f) => `\n${f.kind}/${f.name}/${f.sha256}`).join('')).slice(0, 12);
}

/** Checks the hub's answer to `GET /connector/v1/brief/:agent`: `{ok: true, brief}` or `{ok: false, reason}`. Never throws. */
export function parseBrief(raw) {
  const bad = (reason) => ({ ok: false, reason });
  if (!raw || typeof raw !== 'object') return bad('bad_brief');
  const { version, text } = raw, files = raw.files ?? [];
  if (typeof version !== 'string' || !BRIEF_VERSION.test(version) || typeof text !== 'string' || !Array.isArray(files)) return bad('bad_brief');
  if (Buffer.byteLength(text, 'utf8') > BRIEF_LIMITS.textBytes || files.length > BRIEF_LIMITS.files) return bad('too_large');
  if (BRIEF_HEAD.exec(text)?.[1] !== version) return bad('version_mismatch');
  const names = new Set(), out = [];
  for (const f of files) {
    if (!f || typeof f.kind !== 'string' || !/^[a-z_]{1,32}$/.test(f.kind) || typeof f.name !== 'string' || typeof f.content !== 'string') return bad('bad_brief');
    const hash = String(f.sha256 ?? '').replace(/^sha256:/, '');
    if (!HEX64.test(hash)) return bad('bad_brief');
    if (Buffer.byteLength(f.content, 'utf8') > BRIEF_LIMITS.fileBytes) return bad('too_large');
    if (sha256(Buffer.from(f.content, 'utf8')) !== hash) return bad('hash_mismatch');
    // A kind this connector does not know yet still counts in the version; it is not written.
    if (f.kind === 'subagent') {
      if (!SUBAGENT_NAME.test(f.name) || names.has(f.name)) return bad('bad_brief');
      names.add(f.name);
    }
    out.push({ kind: f.kind, name: f.name, content: f.content, sha256: hash });
  }
  if (briefVersion(text, out) !== version) return bad('version_mismatch');
  return { ok: true, brief: { version, text, files: out } };
}

// ───────────── the record ─────────────

const readAll = (home) => {
  const j = readJson(briefsPath(home), null);
  return j && j.version === 1 && j.folders && typeof j.folders === 'object' ? j : { version: 1, folders: {} };
};
/** The record of one folder's brief, or null. */
export const briefRecord = (home, folder) => readAll(home).folders[pathKey(folder)] ?? null;
function saveRecord(home, folder, rec) {
  withLock(briefsPath(home), () => {
    const all = readAll(home);
    if (rec) all.folders[pathKey(folder)] = rec; else delete all.folders[pathKey(folder)];
    atomicWrite(briefsPath(home), JSON.stringify(all, null, 2) + '\n');
  });
}
/** Forgets a folder's brief (its files are the manifest's to remove). */
export const forgetBrief = (home, folder) => { try { saveRecord(home, folder, null); } catch { /* nothing kept */ } };

const fileHash = (p) => { try { const st = lstatSync(p); return st.isFile() ? sha256(readFileSync(p)) : null; } catch { return null; } };

/** The files of a written brief that no longer hold what the connector wrote, by name relative to the folder (for `conclave check`). */
export function briefEdits(home, folder) {
  const rec = briefRecord(home, folder);
  if (!rec?.file) return [];
  const out = [];
  if (fileHash(join(folder, rec.file)) !== rec.sha256) out.push(rec.file);
  for (const [name, hash] of Object.entries(rec.subagents ?? {})) {
    const rel = `.claude/${SUBAGENT_DIR}/${SUBAGENT_PREFIX}${name}.md`;
    if (fileHash(join(folder, rel)) !== hash) out.push(rel);
  }
  return out;
}

/** The brief version this folder holds now: the one written, while every file still holds what was written; else null. */
export function briefOnDisk(home, folder) {
  const rec = briefRecord(home, folder);
  if (!rec?.file || !BRIEF_VERSION.test(rec.version ?? '')) return null;
  return briefEdits(home, folder).length ? null : rec.version;
}

/**
 * The subagent files under `.claude/` that hold exactly what the hub approved, relative to `.claude`: the guard leaves them out
 * (guard.mjs). Any other file there, a changed one included, stays in the guard.
 */
export function approvedSubagentFiles(home, folder) {
  const out = new Set();
  try {
    for (const [name, hash] of Object.entries(briefRecord(home, folder)?.subagents ?? {})) {
      const rel = `${SUBAGENT_DIR}/${SUBAGENT_PREFIX}${name}.md`;
      if (fileHash(join(folder, '.claude', rel)) === hash) out.add(rel);
    }
  } catch { /* nothing is left out */ }
  return out;
}

// ───────────── writing ─────────────

const recordedAt = (home, kind, target) => entries(home).some((e) => e.kind === kind && pathKey(e.target) === pathKey(target));

/** Whether the folder's own repo tracks a file of that name (any case). Not a repo, or no git: false. */
export function tracksFile(home, folder, name, { git = gitPath(home) ?? 'git' } = {}) {
  try { if (!lstatSync(join(folder, '.git')).isDirectory()) return false; } catch { return false; }
  // The agent can write this folder's .git/config: git runs with its fsmonitor and hooks off (git.mjs folderGit).
  const r = folderGit(git, folder, ['ls-files', '-z', '--', `:(icase)${name}`]);
  return r.status === 0 && r.out.length > 0;
}

/**
 * Claude Code's instruction file: `CLAUDE.md`, or `CLAUDE.local.md` when the repo tracks a `CLAUDE.md`. Written when it is absent or the
 * connector recorded writing it; `{kept}` for one it did not write.
 */
function writeClaude(home, folder, text, cx, opts) {
  const name = tracksFile(home, folder, 'CLAUDE.md', opts) ? 'CLAUDE.local.md' : 'CLAUDE.md';
  const p = join(folder, name);
  let st = null; try { st = lstatSync(p); } catch { /* absent: written */ }
  if (st && (!st.isFile() || !recordedAt(home, 'instructions', p))) return { kept: name };
  if (!noRedirect(folder, p)) return { kept: name };
  writeFileSync(p, text);
  if (name === 'CLAUDE.local.md') excludeInRepo(folder, ['CLAUDE.local.md']);
  record(home, { kind: 'instructions', target: p, folder, pointer: null, before: null, installed: { sha256: sha256(text) } }, cx);
  return { file: name };
}

/** Codex and Hermes: their own role file writers rewrite a file with the connector's marker and refuse any other. */
function writeMarked(home, folder, provider, text, cx) {
  const client = clientFor(provider);
  try { client.writeRole(home, folder, text, cx); } catch { return { kept: client.roleFile }; }
  return { file: client.roleFile };
}

/** Claude Code subagents: each listed one written (absent, or recorded), each one written before and no longer listed removed. */
function writeSubagents(home, folder, files, cx) {
  const dir = join(folder, '.claude', SUBAGENT_DIR);
  const want = new Map(files.filter((f) => f.kind === 'subagent').map((f) => [f.name, f]));
  const before = briefRecord(home, folder)?.subagents ?? {};
  const written = {}, kept = [];
  for (const name of Object.keys(before)) {
    if (want.has(name)) continue;
    const p = join(dir, `${SUBAGENT_PREFIX}${name}.md`);
    if (noRedirect(folder, p)) { try { rmSync(p, { force: true }); } catch { /* tried again at the next refresh */ } }
    try { forget(home, 'claude_subagent', p); } catch { /* the record goes with uninstall */ }
  }
  if (!want.size) return { written, kept };
  if (!noRedirect(folder, dir)) return { written, kept: [...want.keys()] };
  mkdirSync(dir, { recursive: true });
  for (const [name, f] of want) {
    const p = join(dir, `${SUBAGENT_PREFIX}${name}.md`);
    let st = null; try { st = lstatSync(p); } catch { /* absent */ }
    if (st && (!st.isFile() || !recordedAt(home, 'claude_subagent', p))) { kept.push(name); continue; }
    writeFileSync(p, f.content);
    record(home, { kind: 'claude_subagent', target: p, folder, pointer: null, before: null, installed: { sha256: f.sha256, name } }, cx);
    written[name] = f.sha256;
  }
  return { written, kept };
}

/**
 * Writes a checked brief into one agent folder. Returns `{version, file, kept, subagents_kept}`: `file` is the instruction file written,
 * or null when the file there is not the connector's (`kept` names it). Throws only when the disk refuses a write.
 */
export function writeBrief(home, folder, provider, brief, { cx, agentId = null, hubId = null, git } = {}) {
  // The instruction files are in the registry's folder hash (and an older allowance's): a folder that was as registered, or allowed, before the
  // connector's own write stays so after it, as `conclave repair` does for the role file (register.mjs refreshRoleFile).
  const reg = resolveFolder(home, folder);
  const was = reg.ok && folderApproved(home, reg.folder, reg.binding);
  const unchanged = reg.ok && configHash(reg.folder) === reg.binding.config_sha256;
  try { return writeBriefFiles(home, folder, provider, brief, { cx, agentId, hubId, git }); }
  finally { if (reg.ok) { if (unchanged) rerecord(home, reg.folder); resignAllowance(home, reg.folder, was); } }
}

function writeBriefFiles(home, folder, provider, brief, { cx, agentId, hubId, git }) {
  const kind = clientFor(provider).kind;
  const ctx = { home, folders: [folder], ...(cx ?? {}) };
  const r = kind === 'claude' ? writeClaude(home, folder, brief.text, ctx, { git }) : writeMarked(home, folder, provider, brief.text, ctx);
  if (!r.file) {
    const prev = briefRecord(home, folder);
    saveRecord(home, folder, { version: brief.version, agent_id: agentId, hub_id: hubId, file: null, kept: r.kept, at: new Date().toISOString(), ...(prev?.subagents ? { subagents: prev.subagents } : {}) });
    return { version: brief.version, file: null, kept: r.kept, subagents_kept: [] };
  }
  const subs = kind === 'claude' ? writeSubagents(home, folder, brief.files, ctx) : { written: {}, kept: [] };
  saveRecord(home, folder, { version: brief.version, agent_id: agentId, hub_id: hubId, file: r.file, sha256: fileHash(join(folder, r.file)), subagents: subs.written, at: new Date().toISOString() });
  return { version: brief.version, file: r.file, kept: null, subagents_kept: subs.kept };
}

/**
 * Brings one agent folder to the hub's brief version `want` (the check-in manifest's `briefs[agent]`). `fetchBrief(agentId)` resolves
 * `{status, json}` for `GET /connector/v1/brief/:agent`. Returns `{state, version?, ...}`:
 * `want` may be `'*'`: whatever the hub has now is fetched (restore, which has no check-in manifest at hand); a 404 there is an older hub.
 * - `none`: the hub named no version (an older hub): the old role file stays;
 * - `current`: the folder holds that version already;
 * - `kept`: the instruction file is not the connector's, already said for this version;
 * - `written`: written now (`kept` set when the instruction file was left alone);
 * - `not_fetched` / `refused`: nothing written; tried again at the next start or check-in.
 * Never throws. Only `log` says what happened, once per change.
 */
export async function refreshBrief({ home, folder, provider, agentId, hubId, want, fetchBrief, cx, git, log = () => {} }) {
  const any = want === '*';
  if (typeof want !== 'string' || (!any && !BRIEF_VERSION.test(want)) || !agentId) return { state: 'none' };
  const dir = canonicalFolder(folder);
  if (!dir) return { state: 'none' };
  // Only an agent folder this PC registered, for that agent: never a work folder, never another agent's.
  const reg = resolveFolder(home, dir);
  if (!reg.ok || (reg.binding.agent_id && reg.binding.agent_id !== agentId)) return { state: 'none' };
  try {
    if (!any && briefOnDisk(home, dir) === want) return { state: 'current', version: want };
    const rec = briefRecord(home, dir);
    // A file the connector did not write is said once per version; once it is moved away the brief is written at the next refresh.
    if (!any && rec && !rec.file && rec.version === want && rec.kept && existsSync(join(dir, rec.kept))) return { state: 'kept', version: want, kept: rec.kept };
    let r;
    try { r = await fetchBrief(agentId); } catch (e) { return { state: 'not_fetched', reason: e?.reason ?? 'hub_unreachable' }; }
    if (r?.status !== 200) return { state: any && r?.status === 404 ? 'none' : 'not_fetched', reason: `status_${r?.status ?? 0}` };
    const p = parseBrief(r.json);
    if (!p.ok) { log(`the brief for ${dir} was not written (${p.reason}); tried again at the next start or check-in`); return { state: 'refused', reason: p.reason }; }
    const w = writeBrief(home, dir, provider, p.brief, { cx, agentId, hubId, git });
    if (w.kept) log(`${w.kept} in ${dir} was not written by Conclave, so the brief v${w.version} was not written there; move the file away to get it`);
    else log(`brief v${w.version} written to ${w.file} in ${dir}`);
    if (w.subagents_kept.length) log(`subagent file(s) ${w.subagents_kept.map((n) => SUBAGENT_PREFIX + n).join(', ')} in ${dir} were not written by Conclave and were left alone`);
    return { state: 'written', version: w.version, file: w.file, ...(w.kept ? { kept: w.kept } : {}) };
  } catch (e) {
    log(`the brief for ${dir} could not be written (${e.message})`);
    return { state: 'refused', reason: 'write_failed' };
  }
}

/** The hub route for one agent's brief. */
export const briefPath = (agentId) => `/connector/v1/brief/${encodeURIComponent(agentId)}`;

/** The connector's `conclave-*.md` subagent files in a folder, by name (for tests and `conclave check`). */
export function subagentFiles(folder) {
  const dir = join(folder, '.claude', SUBAGENT_DIR);
  if (!existsSync(dir)) return [];
  try { return readdirSync(dir).filter((n) => n.startsWith(SUBAGENT_PREFIX) && n.endsWith('.md')); } catch { return []; }
}
