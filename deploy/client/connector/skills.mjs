/**
 * Skills the connector installs from the hub's approved library (see the optional module documentation). This module is the part
 * on the PC's disk: where a client keeps skills, how a package is checked and written, what was written (the manifest), whether it is
 * still what was written, and how it is taken away again. It talks to no hub (skillsync.mjs does).
 *
 * Rules:
 * - A skill lives in `conclave-<name>` in the client's own per-folder place, never in the user's global folder, and a folder of that
 *   name the connector did not write is never touched.
 * - Every file is checked against its approved SHA-256 before anything is written; the package is staged and moved into place.
 * - A skill may not grant itself anything: its `SKILL.md` header holds only the allowed keys, and no Markdown file runs a command.
 *   The connector checks this itself and does not rely on the hub.
 * - An installed skill is exactly the recorded files. Anything else (a changed, added, missing or linked file) means the skill is no
 *   longer the approved one: it is moved aside (quarantine, outside every client's skills folder) and waits for Restore.
 * - Removal deletes only files whose hash still matches what was written.
 */
import { join, dirname } from 'node:path';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, rmdirSync, cpSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { readJson, atomicWrite, withLock, sha256, pathKey, canonicalFolder, oneLine } from './paths.mjs';
import { KINDS, record, forget, entries, noRedirect } from './manifest.mjs';
import { clientFor, CLIENTS } from './clients/index.mjs';

export const SKILL_PREFIX = 'conclave-';
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** The package limits; the hub checks them first, the connector checks them again before it writes. */
export const LIMITS = { files: 64, fileBytes: 1024 * 1024, bytes: 5 * 1024 * 1024, depth: 4, part: 100 };
const PART = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
/** Files an operating system drops into any folder it shows; they are not a change to a skill. */
const OS_NOISE = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const SKILL_KINDS = () => new Set(CLIENTS.map((c) => c.skills?.kind).filter(Boolean));

export const skillsStatePath = (home) => join(home, 'skills.json');
export const quarantineDir = (home) => join(home, 'quarantine', 'skills');
const stagingDir = (home) => join(home, 'skills-staging');

/**
 * `skills.json`: `quarantined` ("<folder key>|<name>": the row that waits for Restore), `events` (what the hub has not been told yet,
 * one per agent and skill, the latest winning), `restored` (the last Restore token acted on, per agent, skill and folder) and
 * `refused` (the skills whose last report is `refused`: the hub waits for `removed` once nothing of them is left). No file content.
 */
function loadState(home) {
  const s = readJson(skillsStatePath(home), null);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return { version: 1, quarantined: obj(s?.quarantined), events: obj(s?.events), restored: obj(s?.restored), refused: obj(s?.refused) };
}
const saveState = (home, s) => atomicWrite(skillsStatePath(home), JSON.stringify(s, null, 2) + '\n');
/** One change at a time, across processes (the worker and a `conclave` command). The function given is synchronous. */
const locked = (home, fn) => withLock(skillsStatePath(home), fn);
const keyOf = (folder, name) => `${pathKey(folder)}|${name}`;

function putEvent(s, meta, version, state, extra = {}) {
  if (!meta?.skill_id || !meta?.agent_id) return;
  const who = { hub_id: meta.hub_id ?? null, agent_id: meta.agent_id, skill_id: meta.skill_id };
  s.events[`${who.agent_id}|${who.skill_id}`] = { ...who, version, state, at: Date.now(), ...extra };
  const k = `${who.hub_id}|${who.agent_id}|${who.skill_id}`;
  if (state === 'refused') s.refused[k] = { ...who, version }; else delete s.refused[k];
}
/** Queues a report for the hub. */
export function queueEvent(home, meta, version, state, extra = {}) {
  locked(home, () => { const s = loadState(home); putEvent(s, meta, version, state, extra); saveState(home, s); });
}
/** The reports waiting for one hub. */
export const pendingEvents = (home, hubId) => Object.values(loadState(home).events).filter((e) => e.hub_id === hubId);
/** Drops the reports the hub took (one that changed meanwhile stays). */
export function eventsSent(home, sent) {
  locked(home, () => {
    const s = loadState(home);
    for (const e of sent) { const k = `${e.agent_id}|${e.skill_id}`; if (s.events[k]?.at === e.at && s.events[k]?.state === e.state) delete s.events[k]; }
    saveState(home, s);
  });
}

/** The skills waiting for Restore (all folders, or one). */
export function quarantinedSkills(home, folder = null) {
  return Object.values(loadState(home).quarantined).filter((q) => !folder || pathKey(q.folder) === pathKey(folder));
}
const sameSkill = (a, b) => a.agent_id === b.agent_id && a.skill_id === b.skill_id && (a.hub_id ?? null) === (b.hub_id ?? null);
/** True while the same agent still has this skill installed in another place: it is not `removed` for that agent yet. */
const installedElsewhere = (home, meta) => installedSkills(home).some((e) => sameSkill(e.installed, meta));
/**
 * Restore (`gone` false), or the skill going away from this agent (`gone` true, which the hub is told as `removed`): the row that
 * waits is dropped, so the skill may be installed again. The kept copy stays where it is.
 */
export function releaseSkill(home, folder, name, { gone = false } = {}) {
  if (!folder || !loadState(home).quarantined[keyOf(folder, name)]) return false;
  return locked(home, () => {
    const s = loadState(home);
    const row = s.quarantined[keyOf(folder, name)];
    if (!row) return false;
    delete s.quarantined[keyOf(folder, name)];
    if (gone && !installedElsewhere(home, row)) putEvent(s, row, row.version, 'removed', row.kept ? { reason: KEPT_REASON } : {});
    saveState(home, s);
    return true;
  });
}

/**
 * For one hub's agent (or all its agents): each refused skill that `wanted` does not name, with nothing of it installed or waiting for
 * Restore on this PC, is reported `removed`. Returns those skills' ids.
 */
export function closeRefusals(home, hubId, agentId = null, wanted = () => false) {
  const due = (s) => Object.values(s.refused).filter((r) => r.hub_id === hubId && (!agentId || r.agent_id === agentId) && !wanted(r.skill_id)
    && !installedElsewhere(home, r) && !Object.values(s.quarantined).some((q) => sameSkill(q, r)));
  if (!due(loadState(home)).length) return [];
  return locked(home, () => {
    const s = loadState(home), rows = due(s);
    for (const r of rows) putEvent(s, r, r.version, 'removed');
    saveState(home, s);
    return rows.map((r) => r.skill_id);
  });
}

const restoreKey = (folder, m) => `${m.agent_id}|${m.skill_id}|${pathKey(folder)}`;
/** The Restore token last acted on for this agent, skill and folder, or null. A token is only ever compared with this, never with a clock. */
export const restoreActed = (home, folder, meta) => loadState(home).restored[restoreKey(folder, meta)] ?? null;
export function markRestore(home, folder, meta, token) {
  locked(home, () => { const s = loadState(home); s.restored[restoreKey(folder, meta)] = token; saveState(home, s); });
}

/** The only keys a skill's `SKILL.md` header may hold. Any other (`allowed-tools`, `hooks`) would give a skill powers with no click on this PC. */
const HEADER_KEYS = ['name', 'description', 'license', 'version', 'metadata'];
// Characters another reader may take as a line break, or may hide: every control character but tab, NEL, the Unicode line separators, a stray byte order mark.
const ODD_CHARS = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\ufeff]/;
const HEADER_BYTES = 8 * 1024;
const QUOTED = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/;
/** A one-line value every YAML reader takes as text: not the start of a collection, anchor, tag, comment or block; a quote that opens also closes. */
const plainValue = (v) => (/^["']/.test(v) ? QUOTED.test(v) : !/^(?:[{}[\]&*!%@`,?|>#]|- |: )/.test(v));
const unquote = (v) => (QUOTED.test(v) ? v.slice(1, -1) : v);
const trimBlank = (v) => String(v ?? '').replace(/^[ \t]+|[ \t]+$/g, '');

/**
 * Reads a `SKILL.md` header the strict way : what is not plainly an allowed key and its text refuses
 * the package, so no YAML reader can find more in it than was checked. Returns the reason as a sentence, or null.
 */
function headerProblem(skill, text) {
  const missing = 'SKILL.md needs front matter with name and description.';
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 0) return missing;
  // Bounded before it is read, so no header can keep the connector busy.
  if (Buffer.byteLength(lines.slice(1, end).join('\n')) > HEADER_BYTES) return 'SKILL.md front matter is over 8 KB.';
  const cant = (i) => `SKILL.md front matter line ${i + 1} can't be read: write it as key: value.`;
  const seen = new Map(), mapKeys = new Set();
  let open = null, indent = 0; // `description` (a > or | block) or `metadata` (a map), while its indented lines last
  for (let i = 1; i < end; i++) {
    const l = lines[i];
    if (ODD_CHARS.test(l)) return cant(i);
    if (/^[ \t]*$/.test(l)) continue;
    if (/^[ \t]/.test(l)) {
      const n = l.length - l.replace(/^ +/, '').length;
      if (!open || !n || (indent && (open === 'description' ? n < indent : n !== indent))) return cant(i);
      indent ||= n;
      if (open === 'description') { seen.set(open, 'text'); continue; }
      const m = /^ +([A-Za-z0-9_.-]+): +(.+)$/.exec(l);
      if (!m || mapKeys.has(m[1]) || !trimBlank(m[2]) || !plainValue(trimBlank(m[2]))) return cant(i);
      mapKeys.add(m[1]);
      continue;
    }
    open = null; indent = 0;
    const m = /^([A-Za-z0-9_-]{1,64}):(?: (.*))?$/.exec(l);
    if (!m) return cant(i);
    const [, key] = m, value = trimBlank(m[2]);
    if (!HEADER_KEYS.includes(key)) return `SKILL.md front matter has ${key}, which is not accepted (only name, description, license, version and metadata).`;
    if (seen.has(key)) return `SKILL.md front matter has ${key} twice.`;
    if (key === 'description' && /^[>|][-+]?$/.test(value)) { open = key; seen.set(key, ''); continue; }
    if (key === 'metadata' && !value) { open = key; seen.set(key, ''); continue; }
    // `metadata` is only a map, and `name` is never quoted.
    if (key === 'metadata' || !value || !plainValue(value) || (key === 'name' && /^["']/.test(value))) return cant(i);
    seen.set(key, value);
  }
  if (seen.has('metadata') && !mapKeys.size) return cant(lines.findIndex((l) => l.startsWith('metadata:')));
  const named = seen.get('name');
  if (!named || !unquote(seen.get('description') ?? '')) return missing;
  return named === skill ? null : `SKILL.md names the skill ${oneLine(named).slice(0, 60)}, but this skill is ${skill}.`;
}

// Claude Code runs a command written in a skill's Markdown when the skill loads: inline !`command`, or a fence opening with ```!.
// Three characters are enough to know a fence, which keeps the check linear on a long run of them.
const COMMAND = /!`|(?:```|~~~)[ \t]*!/;

/**
 * The content of a package's Markdown, checked before anything is written (every file already matches its hash): the `SKILL.md`
 * header, and no command in any `.md` file. `{ok: true}` or `{ok: false, reason: 'not_text' | 'bad_header' | 'runs_command', detail}`.
 */
export function checkContents(name, files, contents) {
  const texts = new Map();
  for (const f of files) {
    if (!/\.md$/i.test(f.path)) continue;
    try { texts.set(f.path, new TextDecoder('utf-8', { fatal: true }).decode(contents.get(f.path))); }
    catch { return { ok: false, reason: 'not_text', detail: `${f.path} is not text.` }; }
  }
  const header = headerProblem(name, texts.get('SKILL.md') ?? '');
  if (header) return { ok: false, reason: 'bad_header', detail: header };
  for (const [path, text] of texts) if (COMMAND.test(text)) return { ok: false, reason: 'runs_command', detail: `${path} runs a command (!\`…\`), which is not accepted.` };
  return { ok: true };
}

/**
 * A package's file list, checked before anything is written: relative paths with forward slashes, parts of plain characters that do not
 * start or end with a dot, no names Windows reads differently, no two files or folders that are one on a case-blind disk, a SKILL.md
 * at the top and no other (Hermes reads one in a folder as a skill of its own, with a header nothing checked), within the limits.
 */
export function checkFiles(files) {
  if (!Array.isArray(files) || !files.length) return { ok: false, reason: 'no_files' };
  if (files.length > LIMITS.files) return { ok: false, reason: 'too_many_files' };
  const seen = new Set(), dirs = new Map(); // a folder's name in lower case → as first written
  for (const f of files) {
    const p = f?.path;
    if (typeof p !== 'string' || !p) return { ok: false, reason: 'bad_path' };
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) return { ok: false, reason: 'bad_hash' };
    const parts = p.split('/');
    if (parts.length > LIMITS.depth) return { ok: false, reason: 'bad_path' };
    for (const s of parts) {
      if (s.length > LIMITS.part || !PART.test(s) || s.endsWith('.') || RESERVED.test(s) || OS_NOISE.has(s)) return { ok: false, reason: 'bad_path' };
    }
    if (parts.length > 1 && parts.at(-1).toLowerCase() === 'skill.md') return { ok: false, reason: 'nested_skill_md', detail: `${p} is a second SKILL.md; only the one at the top is allowed.` };
    const low = p.toLowerCase();
    if (seen.has(low)) return { ok: false, reason: 'duplicate_path' };
    seen.add(low);
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/'), k = d.toLowerCase();
      if (dirs.has(k) && dirs.get(k) !== d) return { ok: false, reason: 'duplicate_path' };
      dirs.set(k, d);
    }
  }
  if ([...seen].some((p) => dirs.has(p))) return { ok: false, reason: 'duplicate_path' };
  if (!files.some((f) => f.path === 'SKILL.md')) return { ok: false, reason: 'no_skill_md' };
  return { ok: true };
}

/** Where this folder's client keeps one skill: `{kind, root, base, target}`, or null for a client with no place (Codex, or a Hermes home not set up). */
export function skillPlace(home, folder, provider, name) {
  const s = clientFor(provider).skills;
  const at = s?.place(home, folder);
  return at ? { kind: s.kind, ...at, target: join(at.root, SKILL_PREFIX + name) } : null;
}

/** The manifest entries of installed skills (all folders, or one). */
export function installedSkills(home, folder = null) {
  const kinds = SKILL_KINDS();
  return entries(home).filter((e) => kinds.has(e.kind) && e.installed && typeof e.installed.files === 'object' && (!folder || pathKey(e.folder ?? '') === pathKey(folder)));
}

/** Every file under a directory, `[relative path, absolute path, kind]`; links are not followed; it stops far past the file limit. */
function walk(dir) {
  const out = [];
  const go = (d, rel) => {
    for (const n of readdirSync(d)) {
      if (out.length > LIMITS.files * 4) return;
      const p = join(d, n), r = rel ? `${rel}/${n}` : n, st = lstatSync(p);
      if (st.isSymbolicLink()) out.push([r, p, 'link']);
      else if (st.isDirectory()) go(p, r);
      else out.push([r, p, st.isFile() ? 'file' : 'other']);
    }
  };
  go(dir, '');
  return out;
}

/** The directory an entry may not leave: the agent folder, or for a Hermes agent home the connector's folder. */
const rootOf = (home, e) => (KINDS[e.kind]?.in === 'home' ? home : canonicalFolder(e.folder ?? ''));
const reachable = (home, e) => { const root = rootOf(home, e); return !!root && noRedirect(root, e.target); };

/** What is at an installed skill's place now: `{state, files}` with state `intact`, `changed`, `gone` or `unsafe` (a link on the way: never touched). */
function examine(home, e) {
  if (!reachable(home, e)) return { state: rootOf(home, e) ? 'unsafe' : 'gone', files: [] };
  let st; try { st = lstatSync(e.target); } catch { return { state: 'gone', files: [] }; }
  if (!st.isDirectory()) return { state: 'changed', files: [] };
  const want = e.installed.files, bad = new Set();
  try {
    const found = new Set();
    for (const [r, p, k] of walk(e.target)) {
      if (k === 'file' && OS_NOISE.has(r.split('/').at(-1))) continue;
      found.add(r);
      if (k !== 'file' || !Object.hasOwn(want, r) || sha256(readFileSync(p)) !== want[r]) bad.add(r);
    }
    for (const r of Object.keys(want)) if (!found.has(r)) bad.add(r);
  } catch { return { state: 'changed', files: [] }; }
  return { state: bad.size ? 'changed' : 'intact', files: [...bad].sort().slice(0, LIMITS.files) };
}
export const inspectSkill = (home, e) => examine(home, e).state;

/** Moves a directory, across disks too. */
function move(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  try { renameSync(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true, force: true });
  }
}

const QUARANTINE_REASONS = {
  changed: 'The installed copy was changed on this PC. It was moved aside; Restore writes the approved version again.',
  removed_on_pc: 'The installed copy was deleted on this PC. Restore writes the approved version again.',
};
const KEPT_REASON = 'The skill was removed from this agent. Its changed copy is kept aside on this PC.';

/**
 * A skill that is no longer the approved one: moved out of the client's skills folder (nothing to move when it was deleted), its record
 * dropped, a row kept until Restore and a report queued. Returns the row, or null when it could not be moved. Caller holds the lock.
 */
function quarantine(home, e, reason, files = []) {
  const name = e.installed.name;
  let kept = null;
  if (reachable(home, e)) {
    let there = true; try { lstatSync(e.target); } catch { there = false; }
    if (there) {
      kept = join(quarantineDir(home), `${name}-${Date.now()}-${randomBytes(3).toString('hex')}`);
      try { move(e.target, kept); } catch { return null; }
    }
  } else if (rootOf(home, e)) return null;
  const s = loadState(home);
  const row = { folder: e.folder, name, version: e.installed.version, skill_id: e.installed.skill_id ?? null, agent_id: e.installed.agent_id ?? null, hub_id: e.installed.hub_id ?? null, reason, files, at: Date.now(), kept };
  s.quarantined[keyOf(e.folder, name)] = row;
  putEvent(s, e.installed, e.installed.version, 'quarantined', { reason: QUARANTINE_REASONS[reason] ?? QUARANTINE_REASONS.changed, files });
  saveState(home, s);
  forget(home, e.kind, e.target);
  return row;
}

/** Checks every installed skill (of one folder, or all) and moves aside each one that changed. Returns the new quarantine rows. Never throws. */
export function sweepSkills(home, folder = null) {
  const out = [];
  try {
    const due = (e) => { const x = examine(home, e); return x.state === 'changed' || (x.state === 'gone' && !!canonicalFolder(e.folder ?? '')) ? x : null; };
    if (!installedSkills(home, folder).some(due)) return out; // the usual case takes no lock
    locked(home, () => {
      for (const e of installedSkills(home, folder)) { // read again under the lock: an install in another process has finished by now
        try {
          const x = due(e);
          const row = x && quarantine(home, e, x.state === 'gone' ? 'removed_on_pc' : 'changed', x.files);
          if (row) out.push(row);
        } catch { /* one skill never stops the rest */ }
      }
    });
  } catch { /* the next check-in tries again; the guard counts a changed skill's files meanwhile */ }
  return out;
}

/** The installed skills of a folder that are not the approved copy and are still where a client would load them. */
export const changedSkills = (home, folder) => installedSkills(home, folder).filter((e) => ['changed', 'unsafe'].includes(inspectSkill(home, e))).map((e) => e.installed.name);

/**
 * The files under `.claude/` that belong to an intact installed skill, relative to `.claude`: the guard leaves them out (guard.mjs).
 * With `movable` (a look that changes nothing, `conclave check`) also everything in a changed skill's folder, which a sweep would
 * move aside.
 */
export function approvedSkillFiles(home, folder, { movable = false } = {}) {
  const out = new Set();
  const kind = clientFor(null).skills.kind;
  try {
    for (const e of installedSkills(home, folder)) {
      if (e.kind !== kind) continue;
      const state = inspectSkill(home, e), base = `skills/${SKILL_PREFIX}${e.installed.name}`;
      if (state === 'intact') for (const r of Object.keys(e.installed.files)) out.add(`${base}/${r}`);
      else if (movable && state === 'changed') {
        if (!lstatSync(e.target).isDirectory()) out.add(base);
        else for (const [r] of walk(e.target)) out.add(`${base}/${r}`);
      }
    }
  } catch { /* nothing more is left out: the guard counts every other file */ }
  return out;
}

/** Hides installed skills from git. One line for all of them; the prefix is the connector's own. */
const GIT_EXCLUDE_LINE = '.claude/skills/conclave-*/';
/** In a git clone, an installed skill stays out of the user's commits (uninstall takes the line out again). Never stops an install. */
function keepOutOfGit(home, folder, ctx) {
  try {
    if (!lstatSync(join(folder, '.git')).isDirectory()) return;
    const ex = join(folder, '.git', 'info', 'exclude');
    if (!noRedirect(folder, ex)) return;
    const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
    if (cur.split(/\r?\n/).some((l) => l === '*' || l === GIT_EXCLUDE_LINE)) return;
    mkdirSync(dirname(ex), { recursive: true });
    writeFileSync(ex, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}${GIT_EXCLUDE_LINE}\n`);
    record(home, { kind: 'git_exclude', target: ex, folder, pointer: null, before: null, installed: GIT_EXCLUDE_LINE }, { ...ctx, home, folders: [folder] });
  } catch { /* not a clone, or its exclude file cannot be written: the skill works the same */ }
}

/** Deletes exactly the recorded files that still match, and the directories that leaves empty. */
function deleteFiles(e) {
  const dirs = new Set(['']);
  for (const [r, p, k] of walk(e.target)) {
    const parts = r.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    if (k === 'file' && OS_NOISE.has(parts.at(-1))) rmSync(p, { force: true });
  }
  for (const [r, hash] of Object.entries(e.installed.files)) {
    const p = join(e.target, ...r.split('/'));
    if (sha256(readFileSync(p)) === hash) rmSync(p);
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) { try { rmdirSync(d ? join(e.target, ...d.split('/')) : e.target); } catch { /* not empty: kept */ } }
}

/**
 * Takes one installed skill away (turned off, the agent left, the module off, disconnect, uninstall): `removed`, `gone`,
 * `quarantined` (it had changed: moved aside, never deleted) or `kept` (it could not be touched safely, or is in use).
 */
export function removeSkill(home, e) {
  return locked(home, () => {
    const x = examine(home, e);
    if (x.state === 'unsafe') return { state: 'kept', reason: 'redirected_path' };
    if (x.state === 'changed') {
      const row = quarantine(home, e, 'changed', x.files);
      return row ? { state: 'quarantined', kept: row.kept } : { state: 'kept', reason: 'in_use' };
    }
    if (x.state === 'intact') { try { deleteFiles(e); } catch { return { state: 'kept', reason: 'in_use' }; } }
    forget(home, e.kind, e.target);
    if (!installedElsewhere(home, e.installed)) {
      const s = loadState(home);
      putEvent(s, e.installed, e.installed.version, 'removed');
      saveState(home, s);
    }
    return { state: x.state === 'gone' ? 'gone' : 'removed' };
  });
}

/**
 * Installs or updates one approved skill in one folder. `skill`: `{name, version, files: [{path, sha256}], skill_id?, agent_id?, hub_id?}`
 * (sha256 in hex); `contents`: a Map of path to Buffer for every file; `ctx`: the manifest's context (`claudeJson`). Returns
 * `{ok: true, state: 'installed' | 'unchanged'}` or `{ok: false, reason, detail?}`: `bad_name`, a reason of checkFiles,
 * `hash_mismatch`, `too_large`, a reason of checkContents (a reason with a sentence for the operator carries it in `detail`), `no_place`, `not_ours`
 * (a folder of that name the connector did not write), `quarantined` (it waits for Restore), `redirected_path`, `write_failed`.
 */
export function installSkill(home, folder, provider, skill, contents, ctx = {}) {
  const { name, version, files, skill_id = null, agent_id = null, hub_id = null } = skill ?? {};
  if (typeof name !== 'string' || !SKILL_NAME.test(name)) return { ok: false, reason: 'bad_name' };
  const checked = checkFiles(files);
  if (!checked.ok) return checked;
  const canon = canonicalFolder(folder);
  const at = canon && skillPlace(home, canon, provider, name);
  if (!at) return { ok: false, reason: 'no_place' };
  // Every byte is checked before anything reaches the disk.
  let total = 0;
  for (const f of files) {
    const b = contents?.get(f.path);
    if (!Buffer.isBuffer(b) || sha256(b) !== f.sha256) return { ok: false, reason: 'hash_mismatch' };
    if (b.length > LIMITS.fileBytes) return { ok: false, reason: 'too_large' };
    total += b.length;
  }
  if (total > LIMITS.bytes) return { ok: false, reason: 'too_large' };
  const content = checkContents(name, files, contents);
  if (!content.ok) return content;
  const want = Object.fromEntries(files.map((f) => [f.path, f.sha256]));
  const meta = { name, version, files: want, ...(skill_id ? { skill_id, agent_id, hub_id } : {}) };
  const stage = join(stagingDir(home), randomBytes(6).toString('hex'));
  try {
    return locked(home, () => {
      if (quarantinedSkills(home, canon).some((q) => q.name === name)) return { ok: false, reason: 'quarantined' };
      if (!noRedirect(at.base, at.target)) return { ok: false, reason: 'redirected_path' };
      const old = installedSkills(home, canon).find((e) => e.kind === at.kind && pathKey(e.target) === pathKey(at.target));
      let there = true; try { lstatSync(at.target); } catch { there = false; }
      if (!old && there) return { ok: false, reason: 'not_ours' };
      if (old) {
        const x = examine(home, old);
        if (x.state === 'unsafe') return { ok: false, reason: 'redirected_path' };
        if (x.state !== 'intact') { quarantine(home, old, x.state === 'gone' ? 'removed_on_pc' : 'changed', x.files); return { ok: false, reason: 'quarantined' }; }
        const same = old.installed.version === version && Object.keys(want).length === Object.keys(old.installed.files).length && Object.entries(want).every(([p, h]) => old.installed.files[p] === h);
        if (same) return { ok: true, state: 'unchanged' };
      }
      for (const f of files) {
        const p = join(stage, ...f.path.split('/'));
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, contents.get(f.path), { flag: 'wx', mode: 0o644 }); // never executable: a script is run through its interpreter
      }
      mkdirSync(at.root, { recursive: true });
      // An update moves the old version out whole first (it stays if it is in use), and puts it back if the new one cannot be placed.
      const aside = old ? `${stage}-old` : null;
      if (aside) move(at.target, aside);
      const note = (installed) => record(home, { kind: at.kind, target: at.target, folder: canon, pointer: null, before: null, installed }, { ...ctx, home, folders: [canon] });
      try {
        // Recorded before it appears, so the guard never sees an installed file it does not know.
        note(meta);
        move(stage, at.target);
      } catch (e) {
        rmSync(at.target, { recursive: true, force: true }); // nothing was there: only a half-made copy of ours
        if (aside) { move(aside, at.target); note(old.installed); } else forget(home, at.kind, at.target);
        throw e;
      }
      if (aside) { try { deleteFiles({ ...old, target: aside }); } catch { /* what is left stays in the connector's own staging folder */ } }
      if (KINDS[at.kind].in === 'folder') keepOutOfGit(home, canon, ctx);
      const s = loadState(home);
      putEvent(s, meta, version, 'installed');
      saveState(home, s);
      return { ok: true, state: 'installed' };
    });
  } catch { return { ok: false, reason: 'write_failed' }; }
  finally { rmSync(stage, { recursive: true, force: true }); }
}
