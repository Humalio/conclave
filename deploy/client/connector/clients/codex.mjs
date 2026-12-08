/**
 * The Codex client adapter (design-hermes H0): everything the connector knows about Codex in one place. The permission
 * table and the `.codex/config.toml` entry, then the role file AGENTS.override.md.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { entries, record } from '../manifest.mjs';
import { sha256 as sha256Hex } from '../paths.mjs';
import { grantCodexTrust } from '../profiles.mjs';
import { codexToolsState } from '../codextools.mjs';
import { shellQuote } from '../request.mjs';
import { SERVER_NAME, STARTUP_TIMEOUT_SEC, TOOL_TIMEOUT_SEC, MODEL_NAME, raw } from './shared.mjs';

/**
 * The Codex permission table (docs/checkout.md §6): a Claude Code permission mode → ask, standard or auto. A copy of
 * codexPermission in the hub (server/src/checkout/fields.ts); a test keeps them equal.
 */
export function codexPermission(p) {
  switch (p) {
    case 'plan': return { level: 'ask', approval_policy: 'on-request', sandbox_mode: 'read-only' };
    case 'default': case 'acceptEdits': return { level: 'standard', approval_policy: 'on-request', sandbox_mode: 'workspace-write' };
    case 'bypassPermissions': return { level: 'auto', approval_policy: 'never', sandbox_mode: 'workspace-write' };
    default: return null;
  }
}

/** The top-level sandbox_mode of a Codex config file (before its first table), or null. */
function sandboxOf(file) {
  let text; try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const top = text.split(/^\s*\[/m)[0];
  return /^\s*sandbox_mode\s*=\s*"([^"\n]*)"/m.exec(top)?.[1] ?? null;
}

/**
 * What a woken Codex run may do, for the hub (its turn key) and for its prompt (migration 0271), in the same terms as a
 * Claude Code run: shell is a sandbox that lets its commands change files (the folder's own .codex/config.toml, else the
 * run's CODEX_HOME config; `codex exec` is read-only without one), folders is a repository in its folder (a Codex agent
 * set up for code works in its own clone). A run with neither cannot do code work.
 */
export function codexRunAccess(folder, codexHome) {
  const mode = sandboxOf(join(folder, '.codex', 'config.toml')) ?? (codexHome ? sandboxOf(join(codexHome, 'config.toml')) : null) ?? 'read-only';
  return { shell: mode !== 'read-only', folders: existsSync(join(folder, '.git')) };
}

/**
 * The [mcp_servers.conclave] table for a Codex project config (.codex/config.toml). With approveTools (the auto
 * level, approval policy never) the server's tools are approved up front: default_tools_approval_mode = "approve".
 */
export function codexToml({ node, connector, folder, approveTools = false }) {
  const q = (s) => JSON.stringify(String(s).replace(/\\/g, '/')); // TOML basic string; forward slashes work on every platform
  return `[mcp_servers.${SERVER_NAME}]\ncommand = ${q(node)}\nargs = [${[connector, 'mcp', folder].map(q).join(', ')}]\nstartup_timeout_sec = ${STARTUP_TIMEOUT_SEC}\ntool_timeout_sec = ${TOOL_TIMEOUT_SEC}\n${approveTools ? 'default_tools_approval_mode = "approve"\n' : ''}`;
}

/**
 * A connector table built before the approval line existed gets it: `default_tools_approval_mode = "approve"`. Only the connector's own
 * table (it names this folder), never one the PC user wrote. Returns the table written, or null when nothing changed.
 */
export function approveToolsInTable(toml, folder) {
  const before = readFileSync(toml, 'utf8');
  const m = /^\[mcp_servers\.conclave\]([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(before);
  if (!m || !m[1].includes(`"mcp", ${JSON.stringify(folder.replace(/\\/g, '/'))}]`) || /^\s*default_tools_approval_mode\s*=/m.test(m[1])) return null;
  const table = m[0].replace(/\n*$/, '\n') + 'default_tools_approval_mode = "approve"\n';
  writeFileSync(toml, before.replace(m[0], () => table + (m[0].endsWith('\n\n') ? '\n' : '')));
  return table;
}

/** The user's own Codex folder (`CODEX_HOME`, else `~/.codex`), where its `config.toml` lists the folders it trusts. */
export const codexHomeDir = (env = process.env) => (env.CODEX_HOME ? env.CODEX_HOME : join(homedir(), '.codex'));

export const OVERRIDE = 'AGENTS.override.md';
/** The first line of every override the connector writes. Nothing else counts as the connector's. */
export const OVERRIDE_MARKER = '<!-- conclave:role-file v1. Written by the Conclave connector on this PC; local only, never committed. -->';
/** The first line of an override the old codex.mjs wrote (agentsOverride there). */
const OLD_MARKER = /^<!-- Written by Conclave setup\.mjs /;
/**
 * What git must never see from a Codex folder: the role file, the Codex config, and the files the connector writes there
 * for itself at registration (its MCP entry, and `.claude/` for the approval and hook). A file the repo tracks stays tracked.
 */
export const CODEX_EXCLUDE = [OVERRIDE, '.codex/', '.claude/', '.mcp.json'];

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const firstLine = (t) => t.replace(/^﻿/, '').split(/\r?\n/, 1)[0];

/** The override's whole text: the marker, what the file is, then the hub's text (playbook and sections) unchanged. */
export function overrideText(instructions) {
  const body = String(instructions ?? '').replace(/\r\n/g, '\n').trim();
  return [
    OVERRIDE_MARKER,
    '# Your role in Conclave',
    '',
    'The Conclave connector wrote this file from the hub\'s text. It belongs to this PC and git ignores it here. Do not edit it: `conclave check` reports a change, and `conclave repair` puts the hub\'s text back.',
    '',
    '- **Read this folder\'s `AGENTS.md` as well, when there is one.** Codex loads only this file, not both, and that file holds the project\'s own conventions.',
    '- **Commit with the `commit` tool of the `conclave` server.** Name the files, the message and your branch. Your own `git commit` is refused here because the sandbox keeps `.git` read-only. Nothing is pushed.',
    '',
    ...(body ? [body, ''] : []),
  ].join('\n');
}

/** What is at `<folder>/AGENTS.override.md`: `absent`, `ours` (the marker), `old` (the old codex.mjs) or `unmarked`. */
export function overrideState(folder) {
  const p = join(folder, OVERRIDE);
  let st;
  try { st = lstatSync(p); } catch { return 'absent'; }
  if (!st.isFile()) return 'unmarked'; // a link or a folder is never the connector's
  const head = firstLine(readFileSync(p, 'utf8'));
  if (head === OVERRIDE_MARKER) return 'ours';
  return OLD_MARKER.test(head) ? 'old' : 'unmarked';
}

/** The body an old codex.mjs override carries (its hub text, after its own five header lines), for migrate. */
export function oldOverrideBody(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const start = lines[1]?.startsWith('# ') && /agent_hub/.test(lines[3] ?? '') ? 5 : 1;
  return lines.slice(start).join('\n');
}

/** Adds lines to the repo's own `.git/info/exclude` (a `.git` folder only: never a worktree's pointer file). */
export function excludeInRepo(folder, lines) {
  const gitDir = join(folder, '.git');
  let st;
  try { st = lstatSync(gitDir); } catch { return false; }
  if (!st.isDirectory()) return false;
  const ex = join(gitDir, 'info', 'exclude');
  mkdirSync(dirname(ex), { recursive: true });
  const cur = existsSync(ex) ? readFileSync(ex, 'utf8') : '';
  const have = new Set(cur.split(/\r?\n/));
  const add = lines.filter((l) => !have.has(l));
  if (add.length) writeFileSync(ex, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + add.join('\n') + '\n');
  return true;
}

/**
 * Writes the override (absent or ours only; the caller refuses the rest first), excludes it from the folder's repo and
 * records it with its text, so repair can write it back. `cx` is the manifest context ({home, claudeJson, folders}).
 * Only `conclave migrate` passes `replaceOld`, to replace the old codex.mjs override; an unmarked one is never replaced.
 */
export function writeOverride(home, folder, instructions, cx, { replaceOld = false } = {}) {
  const state = overrideState(folder);
  if (state !== 'absent' && state !== 'ours' && !(replaceOld && state === 'old')) throw new Error(`${OVERRIDE} here was not written by Conclave (${state}); it is left as it is`);
  const text = overrideText(instructions);
  const p = join(folder, OVERRIDE);
  writeFileSync(p, text);
  excludeInRepo(folder, CODEX_EXCLUDE);
  record(home, { kind: 'codex_role', target: p, folder, pointer: null, before: null, installed: { sha256: sha256(text), text } }, { ...cx, home });
  return p;
}

/** The connector's record of this folder's override, or null. */
export function recordedOverride(home, folder) {
  const p = join(folder, OVERRIDE).toLowerCase();
  return entries(home).find((e) => e.kind === 'codex_role' && String(e.target).toLowerCase() === p) ?? null;
}

/**
 * The role-file check of a Codex folder: null when the override is the text the connector recorded, else the reason:
 * `role_file_missing`, `role_file_unmarked` (not the connector's file, or an old one) or `role_file_edited`.
 */
export function roleFileProblem(home, folder) {
  const state = overrideState(folder);
  if (state === 'absent') return 'role_file_missing';
  if (state !== 'ours') return 'role_file_unmarked';
  const rec = recordedOverride(home, folder);
  const want = rec?.installed?.sha256;
  if (!want) return 'role_file_edited'; // marked, but the connector has no record of writing it
  return sha256(readFileSync(join(folder, OVERRIDE), 'utf8')) === want ? null : 'role_file_edited';
}

/** `conclave repair` for the role file: writes the recorded text back over a missing or edited override (never an unmarked one). */
export function repairOverride(home, folder, cx) {
  const problem = roleFileProblem(home, folder);
  if (!problem) return { action: null };
  if (problem === 'role_file_unmarked') return { asked: 'role_file_unmarked' };
  const rec = recordedOverride(home, folder);
  if (typeof rec?.installed?.text !== 'string') return { asked: problem };
  const p = join(folder, OVERRIDE);
  writeFileSync(p, rec.installed.text);
  excludeInRepo(folder, CODEX_EXCLUDE);
  record(home, { kind: 'codex_role', target: p, folder, pointer: null, before: null, installed: rec.installed }, { ...cx, home });
  return { action: 'role_file_rewritten' };
}

/** `conclave repair`: the hub's current text into the override, while it holds exactly what the connector recorded. */
export function refreshOverride(home, folder, instructions, cx) {
  if (!instructions || roleFileProblem(home, folder) || recordedOverride(home, folder).installed.text === overrideText(instructions)) return {};
  writeOverride(home, folder, instructions, cx);
  return { action: 'role_file_refreshed' };
}

// ───────────── what the guard hash covers (guard.mjs) ─────────────

/** `text` without its top-level `model = "..."` line (the one before the first table): the hub's model choice is not part of what a folder runs. */
function withoutTopModel(text) {
  const t = text.search(/^\[/m), head = t < 0 ? text : text.slice(0, t);
  return head.replace(/^model\s*=.*\n?/m, '') + (t < 0 ? '' : text.slice(t));
}

function configPart(folder) {
  const p = join(folder, '.codex', 'config.toml');
  if (!existsSync(p)) return null;
  let rest = withoutTopModel(String(raw(p))).replace(/^\[mcp_servers\.conclave\][\s\S]*?(?=^\[|(?![\s\S]))/m, '');
  // The PC user's own "Always allow" for the conclave server's tools (approval_mode = "approve", nothing else in the table) only
  // takes a prompt away; it adds nothing a chat could run, so it is not a change to what the folder runs.
  rest = rest.replace(/^\[mcp_servers\.conclave\.tools\.[^\]\n]+\]\s*\n(?:approval_mode\s*=\s*"approve"\s*\n?)+/gm, '');
  return rest.trim() === '' ? {} : { toml: sha256Hex(rest) };
}


/** True if `.codex/config.toml` still holds the connector's own table for this folder. */
export function entryIntact(folder) {
  const m = /^\[mcp_servers\.conclave\]([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(String(raw(join(folder, '.codex', 'config.toml'))));
  return !!m && m[1].includes(`"mcp", ${JSON.stringify(folder.replace(/\\/g, '/'))}]`);
}

/** The guard parts of a Codex folder: the project config without the connector's table. */
export const guardParts = (folder) => [configPart(folder)];

// ───────────── the adapter ─────────────

/** What the connector asks of a client (design-hermes H0), for Codex: a binding with provider `codex`. */
export const codex = {
  id: 'codex',
  matches: /codex/i,
  requestName: 'codex',
  kind: 'codex',
  provider: 'codex',
  /** Manifest kinds this client owns in a folder, removed when the agent is switched to another client (uninstall.mjs, folder scope). */
  entryKinds: ['codex_entry', 'codex_instructions', 'codex_role'],
  label: 'Codex',
  shortLabel: 'Codex',
  roleFile: OVERRIDE,
  program: { name: 'codex', packageScript: ['@openai', 'codex', 'bin', 'codex.js'] },
  hasCommitTool: true,         // the sandbox keeps .git read-only: the local server offers a `commit` tool (commit.mjs)
  newSessionId: () => null,    // Codex names its own session; the connector reads it from the run's output
  wakeArgs: ({ prompt, session, resume }) => (resume ? ['exec', 'resume', session, '--json', prompt] : ['exec', '--json', prompt]),
  /** Before setup writes anything: an override the connector did not write (someone else's, or the old Codex setup's) is never replaced. */
  preflight(folder) {
    const st = overrideState(folder);
    if (st === 'old') throw new Error(`This folder holds an ${OVERRIDE} from the old Codex setup. Run conclave migrate (it replaces it), then Retry.`);
    if (st === 'unmarked') throw new Error(`This folder holds an ${OVERRIDE} that Conclave did not write, and setup never overwrites it. Move it away, then Retry.`);
  },
  /**
   * The model the hub says this agent uses, applied before a wake (wake.mjs): the top-level `model = "..."` line of .codex/config.toml, set to the
   * name or removed for PC default (null); nothing else in the file is touched. True when the file changed. Never throws.
   */
  applyModel(folder, model) {
    try {
      const p = join(folder, '.codex', 'config.toml'), want = model && MODEL_NAME.test(model) ? model : null;
      if (!existsSync(p)) return false;
      const text = readFileSync(p, 'utf8'), t = text.search(/^\[/m), head = t < 0 ? text : text.slice(0, t), tail = t < 0 ? '' : text.slice(t);
      const m = /^model\s*=\s*"([^"\n]*)"[ \t]*(?:#[^\n]*)?\n?/m.exec(head);
      if ((m ? m[1] : null) === want) return false;
      if (!m && /^model\s*=/m.test(head)) return false; // a line the connector did not write the way it does: left alone
      const line = want ? `model = ${JSON.stringify(want)}\n` : '';
      const nextHead = m ? head.replace(m[0], () => line) : want ? line + head : head;
      writeFileSync(p, nextHead + tail);
      return true;
    } catch { return false; }
  },
  /** The folder's `.codex/config.toml` entry, added when there is none (the PC user's own table of that name stays). */
  writeEntry(home, folder, { node, connector, codexHome = codexHomeDir() }, cx) {
    const toml = join(folder, '.codex', 'config.toml');
    const before = existsSync(toml) ? readFileSync(toml, 'utf8') : null;
    if (before === null || !/\[mcp_servers\.conclave\]/.test(before)) {
      mkdirSync(join(folder, '.codex'), { recursive: true });
      // The conclave server's tools are approved up front (no "Allow the conclave MCP server to run tool X?" prompt, which a
      // headless or phone session cannot answer). Only this server: the PC user's own servers and tables are not touched.
      const entry = codexToml({ node, connector, folder, approveTools: true });
      writeFileSync(toml, (before ? before.replace(/\n?$/, '\n\n') : '') + entry);
      record(home, { kind: 'codex_entry', target: toml, folder, pointer: 'mcp_servers.conclave', before: null, installed: entry }, cx);
    } else {
      // A folder built before: the connector's own table gets the approval line too (a table the PC user wrote keeps what it has).
      const table = approveToolsInTable(toml, folder);
      if (table) record(home, { kind: 'codex_entry', target: toml, folder, pointer: 'mcp_servers.conclave', before: null, installed: table }, cx);
    }
    // Codex asks "Trust this folder?" for a folder its user config does not list. The connector built this folder, so it adds
    // [projects."<folder>"] trust_level = "trusted" to the user's own Codex config, for this folder only; a trust_level the user already set wins.
    try { grantCodexTrust(join(codexHome, 'config.toml'), folder); } catch { /* the user's Codex config could not be written: check says the folder is untrusted */ }
  },
  /** `conclave repair` and the update: a folder built before gets the approval line in the connector's own table. */
  repairEntry(home, folder, _want, cx) {
    const toml = join(folder, '.codex', 'config.toml');
    if (!existsSync(toml)) return { actions: [], asked: [] };
    const table = approveToolsInTable(toml, folder);
    if (!table) return { actions: [], asked: [] };
    record(home, { kind: 'codex_entry', target: toml, folder, pointer: 'mcp_servers.conclave', before: null, installed: table }, cx);
    return { actions: ['tools_approved'], asked: [] };
  },
  writeRole: (home, folder, instructions, cx) => writeOverride(home, folder, instructions ?? '', cx),
  /** `conclave repair`: the recorded role text goes back over a missing or edited override. */
  repairRole: (home, folder, cx) => repairOverride(home, folder, cx),
  refreshRole: (home, folder, instructions, cx) => refreshOverride(home, folder, instructions, cx),
  /** Folder trust inside an account profile's own config folder. */
  trustProfile: (profile, folder, { win } = {}) => grantCodexTrust(join(profile.dir, 'config.toml'), folder, { win }),
  /** What `conclave check` looks at in this client's folder, after the common steps: `{stop: reason}` or `{steps}`. */
  checkFolder(home, folder, { codex: probe = {} } = {}) {
    const role = roleFileProblem(home, folder);
    if (role) return { stop: role };
    const steps = [{ step: 'the Codex role file (AGENTS.override.md) is the one the connector wrote', ok: true }];
    const cx = codexToolsState({ folder, ...probe });
    if (cx.state === 'broken') return { stop: 'codex_tools_broken' };
    steps.push({ step: cx.step, ok: true });
    return { steps };
  },
  /** How to open one restored agent: `codex -C` with the permission flags. */
  startLine(dir, msg, { permissions = null, win = false } = {}) {
    const p = codexPermission(permissions);
    const flags = p ? ` -a ${p.approval_policy} -s ${p.sandbox_mode}` : '';
    return `codex -C ${shellQuote(dir, win)}${flags} ${win ? `"${msg}"` : shellQuote(msg, false)}`;
  },
  entryIntact,
  guardParts,
};
