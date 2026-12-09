/**
 * What a folder's allowance is bound to (approvals.mjs): everything in the folder that decides WHAT runs in a chat there, apart from the
 * connector's own entries (its MCP server, its hooks, its approval), which the connector rewrites itself on update and repair.
 *
 * The rule is "everything except", so a setting nobody listed cannot slip through:
 * - `.mcp.json`: every key and every server except the connector's own;
 * - `.claude/settings.json`: every key except the connector's own hooks and its entry in enabledMcpjsonServers;
 * - `.claude/settings.local.json`: every key except the NARROW permissions the user grants in a chat (permissions.allow, which Claude Code
 *   appends to) and permissions.deny and ask (which only restrict). A BROAD allow rule stays in (see broadRule);
 * - every other file under `.claude/` (hook scripts, agents, skills, commands): path and content, except launch.json, the Claude desktop app's
 *   own list of previews, which is hashed apart (launch.json below), and *.lock files (Claude Code's own run-time locks);
 * - `.claude/launch.json`: only what runs (each configuration's runtimeExecutable, runtimeArgs, cwd and env), because an
 *   agent can start a preview itself and that runs the command; a name, url, port or reordering is not a change;
 * - `.codex/config.toml`: everything except the connector's own table.
 * Hook scripts kept outside `.claude/` are not hashed (a hook's command line is). Not part of it: CLAUDE.md, AGENTS.md and AGENTS.override.md (the folder's user and the hub's playbook rewrite them after registration, and
 * a registered folder must not ask for a click again because of that). The registry's whole-folder hash (registry.mjs configHash) still
 * covers every file for `conclave check`. Outside the folder, Claude Code's local-scope MCP servers live in ~/.claude.json, keyed by the
 * folder's path: only the PC's user can write there, and the guard cannot see them.
 */
import { sha256 } from './paths.mjs';
import { empty, isObj } from './clients/shared.mjs';
import { clientFor, CLIENTS } from './clients/index.mjs';
import { approvedSkillFiles } from './skills.mjs';
import { approvedSubagentFiles } from './brief.mjs';

/** The connector's own files under `.claude/` that still hold what was approved: intact skills, and the brief's subagent files (brief.mjs). */
const approvedFiles = (home, folder, opts) => new Set([...approvedSkillFiles(home, folder, opts), ...approvedSubagentFiles(home, folder)]);
export { broadRule } from './clients/claude.mjs';

// A file of a skill the connector installed is left out while the skill is intact (`home` given): it is checked against its own approved
// hash, and a changed one is moved aside (skills.mjs). Every other file in a skills folder stays in the guard. With `movable` (a look that
// changes nothing) a changed skill is left out too: it would be moved aside before the guard is read for real.
// An absent file and a file holding nothing guarded are the same: null.
// The hash keeps the order it has always had: Claude Code's four file parts, every other client's parts, then launch.json (Claude Code's again).
const parts = (folder, home, opts) => {
  const claude = clientFor(null).guardParts(folder, { skip: home ? approvedFiles(home, folder, opts) : null });
  return [...claude.slice(0, 4), ...CLIENTS.filter((c) => c.kind !== 'claude').flatMap((c) => c.guardParts(folder)), ...claude.slice(4)].map((v) => (empty(v) ? null : v));
};

/** One hash over what a chat in the folder would run, without the connector's own entries, the instruction files and the user's narrow permissions. */
export function guardHash(folder, home = null, opts = {}) {
  return sha256(JSON.stringify(parts(folder, home, opts)));
}

/**
 * The same parts as a list a person can read (docs/connector.md, "Folders allowed with a pickup": what changed is named): one entry per
 * MCP server, hook event, setting, broad permission, file under `.claude/`, preview command and other client's settings file, keyed by
 * `kind\u0000name\u0000file` and holding a short hash of its content. Kept with the hash at each allowance, so a lapsed one can say what
 * changed. Keys hold names only (a server's, a setting's, a file's), never a value.
 */
export function guardItems(folder, home = null, opts = {}) {
  const claude = clientFor(null).guardParts(folder, { skip: home ? approvedFiles(home, folder, opts) : null });
  const out = {};
  const put = (kind, name, file, v) => { if (!empty(v)) out[`${kind}\u0000${safeName(name)}\u0000${file}`] = sha256(JSON.stringify(v)).slice(0, 16); };
  const keys = (part, file, map) => {
    if (empty(part)) return;
    if (!isObj(part) || part.invalid) return put('file', file, '', part);
    for (const [k, v] of Object.entries(part)) {
      if (map[k] && isObj(v)) for (const [n, x] of Object.entries(v)) put(map[k], n, file, x);
      // A list is named by its text entries only; anything else in it gets a fixed label, so no value becomes a name.
      else if (map[k] === 'enabled' && Array.isArray(v)) v.forEach((x, i) => put(map[k], typeof x === 'string' ? x : `an entry that is not a name (${i + 1})`, file, x));
      else put('setting', k, file, v);
    }
  };
  const [mcp, settings, local, files, launch] = claude;
  keys(mcp, '.mcp.json', { mcpServers: 'server' });
  keys(settings, '.claude/settings.json', { hooks: 'hook', enabledMcpjsonServers: 'enabled' });
  if (isObj(local) && !local.invalid && isObj(local.permissions)) {
    const { permissions: { allow, ...perms }, ...rest } = local;
    keys(rest, '.claude/settings.local.json', {});
    for (const [k, v] of Object.entries(perms)) put('setting', `permissions.${k}`, '.claude/settings.local.json', v);
    if (Array.isArray(allow)) for (const r of allow) put('permission', String(r), '.claude/settings.local.json', r); else put('setting', 'permissions.allow', '.claude/settings.local.json', allow);
  } else keys(local, '.claude/settings.local.json', {});
  for (const [p, h] of Array.isArray(files) ? files : []) put('file', `.claude/${p}`, '', h);
  for (const c of CLIENTS.filter((x) => x.kind !== 'claude')) for (const v of c.guardParts(folder)) put('client', c.label, '', v);
  if (isObj(launch) && Array.isArray(launch.configurations)) {
    const seen = {};
    for (const cfg of launch.configurations) {
      // Named by the program's file name only: its arguments, working folder and environment can hold a value (a token), so they never become a name.
      const exe = isObj(cfg) && typeof cfg.runtimeExecutable === 'string' ? cfg.runtimeExecutable.split(/[\\/]/).pop() : '';
      const base = /^[A-Za-z0-9._+-]{1,40}$/.test(exe) ? exe : 'a program';
      seen[base] = (seen[base] ?? 0) + 1;
      put('preview', seen[base] > 1 ? `${base} (${seen[base]})` : base, '.claude/launch.json', cfg);
    }
  } else if (!empty(launch)) put('file', '.claude/launch.json', '', launch);
  return out;
}

/** What differs between two guard item lists: `[{kind, name, file, change: 'added' | 'removed' | 'changed'}]`, in a stable order. */
export function guardChanges(was, now) {
  const out = [];
  for (const k of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
    const change = !(k in was) ? 'added' : !(k in now) ? 'removed' : was[k] !== now[k] ? 'changed' : null;
    if (!change) continue;
    const [kind, name, file] = k.split('\u0000');
    out.push({ kind, name, file, change });
  }
  return out;
}

/**
 * A name from the folder's own files as it is kept and shown. One that looks like a key or a token (a known key prefix, or a long run of
 * letters and digits) is replaced by "a hidden name" and a short hash, so two such names stay apart and neither is ever written out.
 */
// A key-like word: a known key prefix at the start of a word, or 32+ letters and digits in a row with a digit among them (marks such as / - _ end a run,
// so each part of a path is checked alone). Ordinary names (task-planner, frontend-design/SKILL.md, skipDangerousModePermissionPrompt) stay as they are.
const SECRETISH = /(?<![A-Za-z0-9])(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|ah_(app|ses)_|AKIA|ASIA|AIza|eyJ)[A-Za-z0-9_-]{6,}|(?<![A-Za-z0-9])(?=[A-Za-z]*[0-9])[A-Za-z0-9]{32,}/;
export const safeName = (n) => { const t = String(n); return SECRETISH.test(t) ? `a hidden name ${sha256(t).slice(0, 6)}` : t; };
// A name as it is shown: no control characters or backticks, at most 80 characters.
const shown = (n) => { const t = String(n).replace(/[\u0000-\u001f\u007f`]/g, '').trim(); return t.length > 80 ? `${t.slice(0, 79)}…` : t || '(no name)'; };
const WHAT = {
  server: (c) => `MCP server \`${shown(c.name)}\``,
  enabled: (c) => `the approval of MCP server \`${shown(c.name)}\` in ${c.file}`,
  hook: (c) => `a hook on \`${shown(c.name)}\` in ${c.file}`,
  setting: (c) => `setting \`${shown(c.name)}\` in ${c.file}`,
  permission: (c) => `the broad permission \`${shown(c.name)}\``,
  file: (c) => `file ${shown(c.name)}`,
  client: (c) => `the ${shown(c.name)} settings`,
  preview: (c) => `preview \`${shown(c.name)}\` in ${c.file}`,
};
/**
 * The changes in plain words: "MCP server `x` was added since you allowed this folder; …", at most five and then "and N more".
 * Null when there is nothing to name (an allowance made before guard_items existed).
 */
export function changesLine(changes, { limit = Infinity } = {}) {
  if (!changes?.length) return null;
  const all = changes.map((c) => `${(WHAT[c.kind] ?? WHAT.file)(c)} was ${c.change}`);
  // `limit` (characters, for the PC page's 200): as many as fit, at least one, and the rest counted.
  const tail = ' since you allowed this folder.', words = [];
  for (const w of all.slice(0, 5)) {
    const more = all.length - words.length - 1;
    const len = [...words, w].join('; ').length + (more ? `, and ${more} more`.length : 0) + tail.length;
    if (words.length && len > limit) break;
    words.push(w);
  }
  const rest = all.length - words.length;
  return `${words.join('; ')}${rest ? `, and ${rest} more` : ''}${tail}`;
}

/** True if the folder holds something a chat would run beyond the connector's own entries: another MCP server or hook, a setting, a broad permission, a script, a plugin. */
export function guardHasExtras(folder, home = null) {
  return parts(folder, home).some(Boolean);
}

/** True if the folder still holds the connector's own entry for itself (any Node or connector path: repair puts a moved one right). `provider` is the binding's: a Codex folder keeps it in .codex/config.toml. */
export function connectorEntryIntact(folder, provider = null) {
  return clientFor(provider).entryIntact(folder);
}
