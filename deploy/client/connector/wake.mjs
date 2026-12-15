/**
 * The wake (docs/connector.md, "The wake"): the connector starts a headless turn for an agent when the hub has work for it.
 * It replaces codex-wake.mjs.
 *
 * - **One session per task.** A new task's first item starts a fresh `claude -p` (or `codex exec`) in the agent's folder: the role
 *   file, fixed wake instructions and the original operator brief when the hub confirms a linked task. Later items resume that session. When the task ends the session
 *   is forgotten and never resumed. An item with no task resumes the agent's one inbox session (under 12 h, same client, no chat open), else starts fresh and remembers it.
 * - **One turn at a time per agent folder.** An item for the running task (or with no task) reaches the turn as the hub's own
 *   inline notice, so it is answered at once. An item for another task waits here, its order open, and starts when the turn ends.
 * - **No keys.** The run is started by the connector's launcher (the folder is marked as a launcher run, so it needs no click), and
 *   the folder's `conclave mcp` asks the broker for a turn token. The run's environment holds no key (docs, "Isolation levels").
 * - **Completion** is checked against the hub (`wake/check`), never a process exit alone. `delivered_at` is set when the turn starts.
 * - **Long runs.** Nothing here stops a run for its length. The run writes to a file under the connector's state; the record keeps its
 *   process id and start time, so a restart re-adopts a live run and never a reused id. Usage limits (read from the run's structured
 *   events, never its text) pause every run on that account profile until the reset, spread over a few minutes; paid extra usage is
 *   never turned on. Stop is the operator's, through a `stop` order.
 *
 * Everything the wake needs from outside is a dependency (`deps`) so a test runs it with a fake program and no hub.
 */
import { join, dirname, delimiter, isAbsolute, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { shimTarget, isOurShim } from './shim.mjs';
import { spawn as spawnDefault } from 'node:child_process';
import { openSync, closeSync, readFileSync, readdirSync, statSync, mkdirSync, existsSync, rmSync, realpathSync, lstatSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { readJson, atomicWrite, pathKey, canonicalFolder, folderIdentity } from './paths.mjs';
import { runFolders, commandsOn, unrestrictedWorkOn, workPermissionControl, folderForDigest, probeWrite, wakeBaseline, setWakeBaseline, grantDelegatedWorkFolder } from './workaccess.mjs';
import { foldersOfHub, resolveFolder, allBindings, markPickup } from './registry.mjs';
import { programFor } from './entries.mjs';
import { runEnv as profileEnv, profileOf as profileOfBinding } from './profiles.mjs';
import { killTree, startTimeOf, recordStarted, forgetStarted } from './processes.mjs';
import { runningAgents, alive } from './run.mjs';
import { recordDelivery, deliveryLine, inboxReads, deliveryMayBeTruncated } from './deliveries.mjs';
import { sweepSkills, changedSkills } from './skills.mjs';
import { refreshBrief, briefOnDisk, briefPath } from './brief.mjs';
import { folderApproved, allowanceChanges, requestFolder } from './approvals.mjs';
import { guardHash, guardItems, guardChanges, changesLine } from './guard.mjs';
import { request } from './hubclient.mjs';
import { sendResult } from './outbox.mjs';
import { setWakeOwnsSession, resetIfIdle } from './reset.mjs';
import { markHandled, ORDER_REASONS } from './orders.mjs';
import { clientFor } from './clients/index.mjs';
import { failureOf } from './clients/hermes.mjs';
import { codexRunAccess } from './clients/codex.mjs';
import { usageOptIn, registerSession, recordUsageEvent, codexCheckpoint } from './usage.mjs';
import { answerOnly } from './answerOnly.mjs';
import { checkSignIn as signInOf, saveSignIn, SIGNIN_CHECK_MS } from './signin.mjs';
import { readPathSetting } from './settings.mjs';

export const INBOX_MAX_MS = 12 * 3600_000;    // an inbox session older than this is not resumed
export const WAKE_CAP_MS = 10 * 60_000;      // agent messages: one wake per agent per 10 minutes
export const NO_ACTIVITY_MS = 30 * 60_000;    // the console says "No activity for 30 min" after this; nothing stops
export const RESUME_SPREAD_MS = 4 * 60_000;   // resumes after a usage limit are spread over this long
export const HERMES_PAUSE_MS = 10 * 60_000;   // a rate-limited Hermes run waits this long before the same session resumes
export const RETRY_MAX_MS = 30 * 60_000;        // an item refused as chat_in_use is offered again for this long, once the agent is free
const PERMISSION_RETRY_MAX_MS = 24 * 3600_000;
export const MAX_RETRIES = 1;                 // a turn that left the work unacted is continued once
export const RELAY_EXIT_MS = 10_000;          // how long the next turn waits for the relay of an ended gateway to exit
export const START_GUESS_MS = 60_000;         // a start time guessed from the launch clock (the real one could not be read) matches within this

/**
 * Whether a recorded run is still the process it started, after a restart: the same id, and the same start time where both are
 * known. A start time read from the system must match exactly: the same process reports the same one, and any other is a process
 * that reused the id. One that was only guessed at launch (the launch clock, marked `started_guess`) matches within a minute, and one
 * the system cannot read now counts as the same process, so a live turn is never taken for ended and a second one started beside it.
 */
export function sameStartedProcess(run, alive, startedNow) {
  if (!alive) return false;
  if (startedNow == null || !Number.isFinite(startedNow) || !Number.isFinite(run?.started)) return true;
  return run.started_guess ? Math.abs(startedNow - run.started) <= START_GUESS_MS : startedNow === run.started;
}
/** Failures another turn would only repeat: a person fixes the provider, the credentials or the model first. */
const PERSON_ONLY = ['provider', 'credentials', 'model_unavailable'];

/** Where the account profile's environment comes from (account-profiles: CLAUDE_CONFIG_DIR / CODEX_HOME): profiles.mjs. */
const profileRunEnv = (home, folder) => { try { return profileEnv(home, folder); } catch { return {}; } };
export let runEnv = profileRunEnv;
export function setRunEnv(fn) { runEnv = typeof fn === 'function' ? fn : profileRunEnv; } // null puts the profiles back
/** The profile's name for a folder, or null (usage pauses also distinguish providers). */
const profileNameOf = (home, folder) => { try { const f = resolveFolder(home, folder); return f.ok ? profileOfBinding(home, f.binding)?.name ?? null : null; } catch { return null; } };
export let profileOf = profileNameOf;
export function setProfileOf(fn) { profileOf = typeof fn === 'function' ? fn : profileNameOf; }

/**
 * The environment of a woken run: a short allowlist of what a program needs to start, never the connector's whole environment. No
 * API key or token can reach a run this way (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `CODEX_API_KEY` would switch it to paid usage),
 * and the account profile adds its one variable. `extra` is for tests.
 */
const ENV_ALLOW = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|COMPUTERNAME|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|USER|LOGNAME|SHELL|TEMP|TMP|TMPDIR|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LANGUAGE|TERM|COLORTERM|TZ|NO_COLOR|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|CLAUDE_CODE_GIT_BASH_PATH|LC_[A-Z_]+|XDG_[A-Z_]+)$/i;
const ENV_DENY = /(API_KEY|AUTH_TOKEN|SECRET|PASSWORD|ANTHROPIC_|OPENAI_|CODEX_API|AH_|CONCLAVE_)/i;
export function runEnvironment(source, profile = {}, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source)) if (typeof v === 'string' && ENV_ALLOW.test(k) && !ENV_DENY.test(k)) out[k] = v;
  for (const [k, v] of Object.entries(profile)) if (typeof v === 'string' && !ENV_DENY.test(k)) out[k] = v;
  return { ...out, ...extra };
}

const dirOf = (home) => join(home, 'wake');
const hubFile = (home, hubKey) => join(dirOf(home), `${createHash('sha256').update(hubKey).digest('hex').slice(0, 24)}.json`);
const settingsFile = (home) => join(home, 'wake.json');
const EMPTY = () => ({ agents: {}, pause: {}, ids: {} });
const load = (home, hubKey) => { const d = readJson(hubFile(home, hubKey), null); return d && typeof d === 'object' && d.agents ? { pause: {}, ids: {}, ...d } : EMPTY(); };
const save = (home, hubKey, d) => atomicWrite(hubFile(home, hubKey), JSON.stringify(d) + '\n');

/**
 * Waking is ON by default for every agent on this PC, however it was added: set up by the connector (a pickup: the team request,
 * a key handover, a recruit), registered by hand, or moved over by `conclave migrate`. The PC user's choice is stored explicitly,
 * `true` or `false`, per hub and label (`<hub id>/<label>`): "never chose" (no entry: the default) and "turned off" (`false`) are
 * different, and nothing ever flips a `false` the PC user chose back on. `paused` (Pause all waking) makes the default off for
 * agents added later too, until the PC user turns waking back on for all.
 * wake.json: `{agents: {"hub/label": true|false}, agent_messages: true|false (default true), paused: bool, defaults: 2, notice: {...}}`.
 */
export const wakeKey = (b) => `${b.hub_id}/${b.agent}`;
const plural = (n) => `${n} agent${n === 1 ? '' : 's'}`;
/** The notice of the older update (defaults 1): it pinned agents off. Kept so the update after it can tell which `false` was its own. */
const noticeText = (n) => `Waking stays off for ${plural(n)} set up before this update. New agents the connector sets up wake with no configuration. Turn it on for all on this screen, or with conclave wake on --all.`;
/** The notice of this update (defaults 2), fixed words: it turned waking on for agents that were off only because of the old default. */
const onText = (n) => `Waking is now on for ${plural(n)} that ${n === 1 ? 'was' : 'were'} off only because of an older default. Every agent on this PC wakes unless you turn it off: here, under Choose agents or with the Wake agents for new work switch, or with conclave wake off.`;
/** The stored notice as it is now: only the older agents (its `keys`) that are still off count, and with none left there is no notice. */
function liveNotice(n, agents, home) {
  if (!n || typeof n !== 'object') return null;
  if (n.kind === 'on') return Number.isSafeInteger(n.count) && n.count > 0 ? { ...n, text: onText(n.count) } : null; // shown until OK

  let keys = Array.isArray(n.keys) ? n.keys.filter((k) => typeof k === 'string') : null;
  if (!keys) { try { keys = allBindings(home).filter((b) => b.pickup === true).map(wakeKey); } catch { keys = []; } } // written before the keys were kept: the connector-built agents
  const count = keys.filter((k) => agents[k] === false).length;
  return count ? { ...n, keys, count, text: noticeText(count) } : null;
}
export const wakeSettings = (home) => {
  const s = readJson(settingsFile(home), {}) ?? {};
  const agents = {};
  if (s.agents && typeof s.agents === 'object') for (const [k, v] of Object.entries(s.agents)) if (typeof v === 'boolean') agents[k] = v;
  return { agents, agent_messages: s.agent_messages !== false, open_chat: s.open_chat !== false, paused: s.paused === true, defaults: s.defaults ?? null, notice: liveNotice(s.notice, agents, home) };
};
const writeSettings = (home, s) => { const o = { ...s }; for (const k of ['notice', 'defaults']) if (o[k] == null) delete o[k]; atomicWrite(settingsFile(home), JSON.stringify(o, null, 2) + '\n'); };
const bindingsOf = (home, who) => {
  if (who && typeof who === 'object') return [who];
  try { return allBindings(home).filter((b) => b.agent === who); } catch { return []; }
};
/** Whether this agent wakes: its explicit choice, else off while waking is paused, else on, however the agent was added. `who` is a binding, or a label (every hub's agent of that label). */
export const wakeEnabled = (home, who) => {
  const s = wakeSettings(home);
  const bs = bindingsOf(home, who);
  return bs.length > 0 && bs.every((b) => (typeof s.agents[wakeKey(b)] === 'boolean' ? s.agents[wakeKey(b)] : !s.paused));
};
/** An agent the PC user chose for (on or off) no longer counts in the "stays off" notice: it is their choice now, not the update's. */
function chosen(s, keys) { if (s.notice && Array.isArray(s.notice.keys)) s.notice = { ...s.notice, keys: s.notice.keys.filter((k) => !keys.includes(k)) }; }
export function setWake(home, who, on) {
  const s = wakeSettings(home);
  for (const b of bindingsOf(home, who)) s.agents[wakeKey(b)] = !!on;
  chosen(s, bindingsOf(home, who).map(wakeKey));
  writeSettings(home, s);
}
/** Every agent on this PC at once. Off is "Pause all waking": kept (also for agents added later) until it is turned back on. */
export function setAllWake(home, on) {
  const s = wakeSettings(home);
  let bs = []; try { bs = allBindings(home); } catch { /* none */ }
  for (const b of bs) s.agents[wakeKey(b)] = !!on;
  chosen(s, bs.map(wakeKey));
  s.paused = !on;
  writeSettings(home, s);
}
export function setAgentMessages(home, on) { const s = wakeSettings(home); s.agent_messages = !!on; writeSettings(home, s); }
/** Into the open chat (openchat.mjs), for every agent on this PC: on by default; off always holds the item for the chat's next prompt. */
export function setOpenChat(home, on) { const s = wakeSettings(home); s.open_chat = !!on; writeSettings(home, s); }
export function dismissWakeNotice(home) { const s = wakeSettings(home); delete s.notice; writeSettings(home, s); }

/**
 * Once per PC, at the update that made waking on by default for every agent (`defaults: 2`; for a fresh install it counts
 * nothing). Entries keyed by label alone move to `hub/label`, true or false: both were the PC user's choice. A folder the connector
 * set up before (it has an agent id) is marked as a pickup, as the update before did. The `false` entries the update before this
 * one pinned (the agents still listed in its "Waking stays off" notice) were never the PC user's choice, so they are removed and
 * those agents follow the default again. So does an agent registered by hand or migrated that never chose. A `false` the PC user
 * chose, and Pause all waking, are kept. ONE notice on the screen and in connector.log says how many agents this turned on. The
 * items held while an agent was off are not replayed here (work still waiting reaches it through the hub's retries). A notice the PC user dismissed with OK lost its list, so the agents
 * it pinned cannot be told apart from a choice: they stay off. Returns the notice, or null.
 */
export function applyWakeDefaults(home, log = () => {}) {
  const raw = readJson(settingsFile(home), {}) ?? {};
  if (raw.defaults === 2) return null;
  let bs = []; try { bs = allBindings(home); } catch { return null; }
  if (!bs.length) { // nothing to move or mark; only the marker is kept, so the next worker start does not count a team set up later as turned on
    if ((!raw.agents || !Object.keys(raw.agents).length) && existsSync(join(home, 'installation.json'))) { const o = { ...raw, defaults: 2 }; delete o.notice; writeSettings(home, o); } // never creates anything in a folder that is not an installation
    return null;
  }
  const s = wakeSettings(home);
  const pinned = new Set(raw.defaults === 1 && s.notice?.keys ? s.notice.keys : []); // the older update's own `false`, still off
  const legacy = raw.agents && typeof raw.agents === 'object' ? raw.agents : {};
  for (const [k, v] of Object.entries(legacy)) {
    if (k.includes('/') || typeof v !== 'boolean') continue;
    for (const b of bs) if (b.agent === k && typeof s.agents[wakeKey(b)] !== 'boolean') s.agents[wakeKey(b)] = v;
  }
  for (const k of Object.keys(s.agents)) if (!k.includes('/')) delete s.agents[k];
  // What woke before this update: a choice, else (under the update before, unless paused) a connector-built agent; else nothing.
  const before = (b) => (typeof s.agents[wakeKey(b)] === 'boolean' ? s.agents[wakeKey(b)] : !s.paused && raw.defaults === 1 && b.pickup === true);
  const was = new Map(bs.map((b) => [wakeKey(b), before(b)]));
  for (const b of bs) if (b.agent_id && b.pickup !== true) { try { markPickup(home, b); } catch { /* the registry is rewritten at the next start */ } b.pickup = true; }
  for (const k of pinned) if (s.agents[k] === false) delete s.agents[k];
  const on = [...new Set(bs.filter((b) => !was.get(wakeKey(b)) && (typeof s.agents[wakeKey(b)] === 'boolean' ? s.agents[wakeKey(b)] : !s.paused)).map(wakeKey))];
  const n = on.length;
  s.defaults = 2;
  delete s.notice;
  if (n) s.notice = { kind: 'on', count: n, at: new Date().toISOString() };
  writeSettings(home, s);
  if (n) log(`wake: ${onText(n)}`);
  return n ? { ...s.notice, text: onText(n) } : null;
}

/** The words of a notice, fixed (never text from the hub). */
const WORDS = { task_assigned: 'a task was assigned to you', changes_requested: 'changes were requested on your task', review_requested: 'a review was requested', decision: 'a decision was answered', task_accepted: 'a backlog task was accepted', task_opened: 'the administrator opened a task for your team', retry: 'a task you worked on still waits on you', limit: 'your earlier turn was cut short by a usage limit', team_resumed: 'your team was resumed', message: 'a message arrived', plan_request: 'the administrator asked for a plan or refinement', task_approved: 'a task was approved', task_blocked: 'a task was blocked', task_unblocked: 'a task was unblocked, carry on with it', idea_comment: 'the administrator wrote in an idea discussion', idea_promoted: 'an idea was promoted', decision_asked: 'an operator question was asked', task_released: 'a task was released: if you were working on it or reviewing it, stop, and if it is open again, reassign it', task_question: 'a question was asked about a task', standby_stop: 'your team changed its way of working and you go on standby: write a short handout with task_progress for each task you hold and start nothing new', standby_resumed: 'you are back from standby and your tasks wait for you', knowledge_jobs: 'knowledge jobs wait for you', status_request: 'the operator asked your team for an update', decision_needs_info: 'the operator needs more detail on your question', request: 'the operator sent you a request' };
/** The prompt of a reason order (docs/connector.md, "Reason orders"): fixed words per reason, never text from the hub. */
const REASON_PROMPTS = {
  team_start: 'Conclave woke you for a check-in: your team was started from the console. Call directives_read {unread: true, ack: true} and task_list, start nothing new unless a task assigned to you says so, then end your turn.',
  write_handout: 'Conclave woke you: your team is being moved to another PC. Call checkout_status and follow its steps, write your handout with checkout_handout, then end your turn.',
  // With a brief on disk the run has its rules already (docs/agent-library.md §8): no directives_read step.
  team_start_brief: 'Conclave woke you for a check-in: your team was started from the console. Call task_list, start nothing new unless a task assigned to you says so, then end your turn.',
  resume: 'Conclave woke you: your team was moved to this PC. Call checkout_resume first, then task_list, and carry on with what waits on you.',
  transfer_stop: 'Conclave woke you: you are being moved to another PC with your work. Stop at a clean point now: save what you are editing, do not push, merge or delete anything. Then call checkout_progress {status: "stopped"} and end your turn; your folder is packed as it is.',
};
const TASK_NOTICES = new Set(['task_assigned', 'changes_requested', 'review_requested', 'task_accepted', 'task_opened', 'task_approved', 'task_blocked', 'task_unblocked', 'task_released', 'standby_stop', 'standby_resumed', 'retry']);
/** Whether a turn is for knowledge jobs alone: the hub woke a curator for its backlog (docs/connector.md, "The wake"). */
const knowledgeOnly = (items) => !!items?.length && items.every((i) => i.notice === 'knowledge_jobs');
const requestItem = (item) => item.notice === 'request' || item.notice === 'request_completion';
const taskWorkNotices = new Set(['task_assigned', 'changes_requested', 'review_requested', 'task_unblocked', 'retry', 'limit']);
const distinctItems = (items) => [...new Map(items.map((item) => [JSON.stringify([item.notice, item.task ?? null]), item])).values()];
function byTask(items) {
  const scopes = new Map();
  for (const item of items) {
    const task = item.task ?? null;
    if (!scopes.has(task)) scopes.set(task, []);
    scopes.get(task).push(item);
  }
  return [...scopes].map(([task, scopedItems]) => ({ task, items: scopedItems }));
}
/** The prompt of such a turn: the playbook as the hub holds it now (the folder's role file may be older), then the jobs. */
const KNOWLEDGE_PROMPT = 'Conclave woke you: knowledge jobs wait for you. Call team_info for your playbook, then call work_next and do each knowledge job it hands you until it says idle, then end your turn.';
/** What the prompt says to read: only what waits (a task item its task, a message the messages, a decision the decision log), never a read nothing waits on. */
Object.assign(WORDS, {
  task_access_refused: 'a task access issue needs checking',
  task_undelivered: 'a task pickup needs checking',
  task_overdue: 'a task check-in is overdue',
  blueprint_clarified: 'a Blueprint item was clarified',
  item_asked: 'the operator asked about a Blueprint item',
  item_answered: 'the operator answered a Blueprint item',
  budget_handoff: 'a budget handoff is waiting',
  access_decision: 'your access request was answered (approved or denied)',
  recruit_decision: 'your recruit request was answered (approved or denied)',
  replan_requested: 'a re-plan of your blueprint part needs your work',
  bp_proposal_action: 'a blueprint proposal needs your action',
});
const readsFor = (items, task) => {
  const readItems = items.map(i => i.notice === 'retry' && !i.task && task ? { ...i, task } : i);
  const targeted = inboxReads(readItems);
  if (targeted) return targeted;
  const kinds = new Set(items.map((i) => i.notice)), reads = [];
  const partial = deliveryMayBeTruncated(items);
  const taskItems = readItems.filter(i => TASK_NOTICES.has(i.notice));
  if (task || taskItems.length || partial) {
    const taskReads = inboxReads(taskItems);
    // The order's own task still names it when its items carry no id (a question's notice, an item without its task).
    reads.push(partial ? 'task_list' : taskReads?.[0] ?? (task ? `task_list {task_id: "${task}"}` : 'task_list'));
  }
  if (kinds.has('message') || partial) reads.push('message_read');
  // A request is answered with the real thing (a task, a question, a report) carrying its request_id: request_list names it.
  if (kinds.has('request') || partial) reads.push('request_list (each request says what the operator asked and how to answer)');
  // A question's notice carries no task id: the notice text names the task.
  if (kinds.has('task_question')) reads.push('task_question_read (session_whoami lists the notice that names the task)');
  if (kinds.has('decision') || kinds.has('decision_asked') || kinds.has('decision_needs_info')) reads.push('team_decisions');
  // An update request is answered with a report: its notice says what the operator asked.
  if (kinds.has('status_request')) reads.push('session_whoami (the notice says what the operator asked; answer with bp_report)');
  if ([...kinds].some(k => ['plan_request', 'task_access_refused', 'task_undelivered', 'task_overdue', 'blueprint_clarified', 'budget_handoff', 'item_asked', 'item_answered', 'access_decision', 'recruit_decision', 'replan_requested', 'bp_proposal_action'].includes(k))) {
    reads.push('session_whoami (the notice states what needs attention)');
  }
  if (kinds.has('knowledge_jobs')) reads.push('work_next (until it says idle)');
  // A kind this connector does not know yet (a newer hub's): the agent's notices say what it is.
  if ([...kinds].some((k) => !Object.hasOwn(WORDS, k))) reads.push('session_whoami (its notices say what else waits)');
  return reads.length ? reads : ['task_list', 'message_read']; // a notice with no read of its own (a plan request, a usage-limit re-run): both, as before
};
export const promptFor = (items, task, reason, { brief = false } = {}) => {
  const special = brief && reason === 'team_start' ? REASON_PROMPTS.team_start_brief : REASON_PROMPTS[reason];
  if (special) return special;
  if (!task && knowledgeOnly(items)) return KNOWLEDGE_PROMPT;
  const why = [...new Set(items.map((i) => Object.hasOwn(WORDS, i.notice) ? WORDS[i.notice] : 'other work waits for you'))].join('; ');
  const action = `Conclave woke you: ${why}${task ? ` (task ${task})` : ''}. Call ${readsFor(items, task).join(' and ')} for the details, do what waits on you, confirm the notices you handled with session_ack (the highest notice_seq you saw), then end your turn.`;
  if (!task) return action;
  const saving = 'If nearing a token limit, save completed edits, checks and your next step with task_progress before ending the turn.';
  const recovering = items.some((i) => i.notice === 'limit') ? ' Read the latest task progress and check existing files before repeating edits.' : '';
  return action + ' ' + saving + recovering;
};

/** The fixed lines the connector sends the hub about a run (never text from the run). */
export const STATES = ['running', 'waiting', 'paused_usage', 'needs_approval', 'ended', 'stopped'];

/** The text the hub-bound `note` of a state carries is built here from numbers and fixed words only. */
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);

/**
 * Codex reports its plan limit as an error of the run (an `error` event, or `turn.failed` with an `error`), never as agent text.
 * The reset time is its own structured field (`resets_at`, seconds since 1970, or `resets_in_seconds`) or the "try again in
 * 3 hours 20 minutes" of the error; with none the pause is an hour. `null` when the event is not a usage limit.
 */
const CODEX_LIMIT = /usage limit|hit your (?:\w+ )?limit|reached your (?:\w+ )?limit|rate limit(?:ed)? reached/i;
const DEFAULT_PAUSE_MS = 60 * 60_000;
/** No plan resets later than this; a reset given in the wrong unit (milliseconds read as seconds) must not pause a profile for years. */
export const MAX_PAUSE_MS = 8 * 24 * 3600_000;
export function codexLimitAt(e, nowMs) {
  const err = e.type === 'error' ? e : e.type === 'turn.failed' ? e.error : null;
  if (!err || typeof err !== 'object') return null;
  const message = typeof err.message === 'string' ? err.message : '';
  if (!CODEX_LIMIT.test(message) && !/usage_limit/i.test(String(err.code ?? err.type ?? ''))) return null;
  const info = err.rate_limits ?? err.rate_limit ?? err;
  const at = Number(info.resets_at), inSeconds = Number(info.resets_in_seconds ?? info.resets_in);
  if (Number.isFinite(at) && at > 0) return Math.max(at * 1000, nowMs);
  if (Number.isFinite(inSeconds) && inSeconds > 0) return nowMs + inSeconds * 1000;
  const m = /try again in\s+(?:(\d+)\s*(?:days?|d)\s*)?(?:(\d+)\s*(?:hours?|hrs?|h)\s*)?(?:(\d+)\s*(?:minutes?|mins?|m)\s*)?(?:(\d+)\s*(?:seconds?|secs?|s)\b)?/i.exec(message);
  const ms = m ? ((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000 : 0;
  return nowMs + (ms > 0 ? ms : DEFAULT_PAUSE_MS);
}

const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/**
 * The token numbers one result event carries, or null: Claude Code's `result` (usage with cache_read_input_tokens, the model named by
 * modelUsage), Codex's `turn.completed` (usage with cached_input_tokens, which its input_tokens already include) and an OpenAI-style
 * usage object on Hermes' result line (prompt_tokens / completion_tokens). Numbers and a model name only.
 */
export function usageOf(e) {
  const u = e && e.usage && typeof e.usage === 'object' ? e.usage : null;
  if (!u) return null;
  const input = count(u.input_tokens ?? u.prompt_tokens), output = count(u.output_tokens ?? u.completion_tokens);
  if (input === null || output === null) return null;
  const claudeStyle = u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined;
  const read = count(u.cache_read_input_tokens ?? u.cached_input_tokens ?? u.cache_read_tokens ?? u.cached_tokens ?? 0) ?? 0;
  const write = count(u.cache_creation_input_tokens ?? u.cache_write_input_tokens ?? u.cache_write_tokens ?? 0) ?? 0;
  const model = e.modelUsage && typeof e.modelUsage === 'object' ? Object.keys(e.modelUsage)[0] : e.model;
  if ((!model || model === 'unknown') && !input && !output && !read && !write) return null;
  return { model: typeof model === 'string' && model ? model : 'unknown', input: claudeStyle ? input : Math.max(0, input - read - write), output, cache_read: read, cache_write: write };
}

/** A resumed Codex turn reports cumulative counters over the thread. */
export function turnUsage(cumulative, before, resumed = false) {
  if (!cumulative || (resumed && !before)) return null;
  const fields = ['input', 'cache_read', 'cache_write', 'output'];
  const delta = Object.fromEntries(fields.map(field => [field, cumulative[field] - (before?.[field] ?? 0)]));
  if (Object.values(delta).some(value => !Number.isSafeInteger(value) || value < 0)) return null;
  const reasoning = count(cumulative.reasoning), prior = count(before?.reasoning ?? (before ? null : 0));
  return { ...delta, reasoning: reasoning !== null && prior !== null && reasoning >= prior ? reasoning - prior : null };
}

/** How Claude Code words a turn it could not make because nobody is signed in (matched against a failed result only). */
const SIGNED_OUT = /^\s*not logged in\b|please run \/login/i;

/** The first line of an error text, for the log: shortened, with anything that looks like a key taken out. */
function firstLine(t) {
  const line = String(t ?? '').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  return line.replace(/\bah_[a-z]+_[\w-]+|\b(?:sk|key|tok)[-_][\w-]{6,}|(?<=\bBearer\s+)\S+|[A-Za-z0-9_+=-]{32,}/gi, '[redacted]').slice(0, 200);
}

// Compare the target and its closest existing ancestor to the approved scope. A link out
// of the approved folder, a broken link or a protected settings path earns no retry.
/** The paths a background run may never edit, even in a verified work folder (clients/claude.mjs settingsDenyRules). */
const PROTECTED_PATH = /(?:^|\/)\.claude(?:\/|$)|(?:^|\/)\.mcp\.json$|(?:^|\/)\.codex(?:\/|$)/i;
/**
 * Why a background run's refused step was refused although its folder is verified (report fb_scad2lnubfjzm): `shell_off` for a
 * shell command while commands are off, `protected_path` for an edit under .claude/, .mcp.json or .codex/, `other` for any other
 * refused file step inside a verified work folder. Null when the step was outside the run's folders (a permission question covers
 * those) or the run had no verified scope.
 */
export function refusalCause(denial, deniedFile, scope) {
  if (!denial || !scope) return null;
  if (denial.tool === 'Bash') return scope.commands ? null : 'shell_off';
  // By the path alone: withinWorkFolder leaves out the protected paths themselves, which are the case to name here.
  const inside = folder => { const f = pathKey(folder).replace(/[\\/]+$/, ''), p = pathKey(deniedFile); return p === f || p.startsWith(f + pathKey(sep)); };
  if (!deniedFile || !(scope.dirs ?? []).some(inside)) return null;
  return PROTECTED_PATH.test(String(deniedFile).replace(/\\/g, '/')) ? 'protected_path' : 'other';
}

function withinWorkFolder(file, folder) {
  const inside = path => pathKey(path) === pathKey(folder) || pathKey(path).startsWith(pathKey(folder).replace(/[\\/]$/, '') + pathKey(sep));
  const protectedPath = path => /(?:^|[\\/])(?:\.git|\.claude|\.codex|\.mcp\.json)(?:$|[\\/])/i.test(path);
  if (!inside(file) || protectedPath(file)) return false;
  for (let target = file; inside(target); target = dirname(target)) {
    try { lstatSync(target); }
    catch (e) { if (e.code === 'ENOENT' && dirname(target) !== target) continue; return false; }
    try { const real = realpathSync.native(target); return inside(real) && !protectedPath(real); }
    catch { return false; }
  }
  return false;
}

/**
 * Reads a run's output file (JSON lines) for the numbers and structured facts that matter: the session id, whether the turn
 * produced a result, tool approvals it was refused, and a usage limit with its reset time (never later than 8 days from now). Text of
 * messages is never read; of a failed turn only one error line is kept, for the log. A turn that failed because Claude Code is not
 * signed in (its own `authentication_failed` mark, or those words as the failed result) reads `failure: 'signed_out'`.
 */
export function readRun(file, nowMs = Date.now()) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return { session: null, result: false, error: false, denials: 0, limit: null, last: null }; }
  return readRunOutput(text, nowMs);
}

function readRunOutput(text, nowMs) {
  const out = { session: null, result: false, error: false, denials: 0, limit: null, last: null, usage: null };
  let plain = '', signIn = false;
  for (const l of text.split('\n')) {
    if (!l.startsWith('{')) {
      // A program that stops before its result says why on stderr, which goes to the same file.
      if (!out.errorLine && /^\s*(error|fatal|[\w.]*(Error|Exception))\b\s*:/i.test(l)) out.errorLine = firstLine(l);
      if (l.trim()) plain = l;
      continue;
    }
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (typeof e.session_id === 'string') out.session = e.session_id;
    if (e.type === 'turn.completed') out.reasoning = count(e.usage?.reasoning_output_tokens);
    if (e.type === 'result' || e.type === 'turn.completed') {
      const u = usageOf(e);
      if (u) out.usage = e.type === 'result' && out.usage ? {
        model: out.usage.model === 'unknown' ? u.model : out.usage.model,
        input: out.usage.input + u.input, output: out.usage.output + u.output,
        cache_read: out.usage.cache_read + u.cache_read, cache_write: out.usage.cache_write + u.cache_write,
      } : u;
    }
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') out.session = e.thread_id;
    if (e.type === 'turn.started' || e.type === 'item.started' || e.type === 'item.completed') out.turnStarted = true;
    // Hermes' result line: exit_code 1 with the reason in its text (429 rate limited, 401 credentials); a rate limit pauses like a usage limit.
    if (e.type === 'result' && typeof e.exit_code === 'number') {
      out.result = true; out.error = e.exit_code !== 0;
      if (out.error) { out.errorLine = firstLine(e.text) || out.errorLine; out.failure = failureOf(e.text); if (out.failure === 'rate_limited') out.limit = nowMs + HERMES_PAUSE_MS; }
      continue;
    }
    if (e.type === 'assistant' && e.error === 'authentication_failed' && !e.parent_tool_use_id) signIn = true;
    if (e.type === 'result') {
      out.result = true; out.error = e.is_error === true;
      if (Array.isArray(e.permission_denials)) {
        out.denials = e.permission_denials.length;
        delete out.denial;
        delete out.deniedFile;
        const entry = e.permission_denials.find(d => typeof d?.tool_name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(d.tool_name));
        if (entry) {
          const path = /^(?:Glob|Grep)$/.test(entry.tool_name) ? entry.tool_input?.path
            : /^(?:Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(entry.tool_name)
              ? entry.tool_input?.file_path ?? entry.tool_input?.notebook_path : null;
          out.denial = { tool: entry.tool_name, ...(typeof path === 'string' && path.trim() ? { path: firstLine(path) } : {}) };
          // The hub receives only the redacted path. The PC needs the full local path to match a later grant.
          if (typeof path === 'string' && path.length <= 4096 && isAbsolute(path) &&
              !/\bah_[a-z]+_[\w-]+|\b(?:sk|key|tok)[-_][\w-]{6,}|\bBearer\s+\S+/i.test(path)
              && !/[\x00-\x1f]/.test(path) && !/(?:^|[\\/])\.{1,2}(?:$|[\\/])/.test(path)
              && (process.platform !== 'win32' || /^[A-Za-z]:[\\/][^:]*$/.test(path))) out.deniedFile = resolve(path);
        }
      }
      // Claude Code puts the reason of a failed turn in the result's text ("Not logged in · Please run /login") or its `errors`,
      // else only the kind of failure is known. The text of a turn that worked is not read.
      if (out.error) {
        const why = [e.result, ...(Array.isArray(e.errors) ? e.errors : [])].find((t) => typeof t === 'string' && firstLine(t)) ?? '';
        out.errorLine = firstLine(why) || (typeof e.subtype === 'string' && e.subtype !== 'success' ? firstLine(e.subtype) : '') || out.errorLine;
        if (SIGNED_OUT.test(why)) signIn = true;
      }
    }
    // Codex says why a turn failed in an error event.
    if (e.type === 'error' || e.type === 'turn.failed') { const why = e.error?.message ?? e.message; if (typeof why === 'string') out.errorLine = firstLine(why) || out.errorLine; }
    if (e.type === 'turn.completed') out.result = true;
    const cl = codexLimitAt(e, nowMs); if (cl) out.limit = cl;
    if (e.type === 'rate_limit_event' && e.rate_limit_info && e.rate_limit_info.status === 'rejected' && Number.isFinite(e.rate_limit_info.resetsAt)) out.limit = e.rate_limit_info.resetsAt * 1000;
  }
  if (out.limit) out.limit = Math.min(out.limit, nowMs + MAX_PAUSE_MS);
  // A failed turn that named no error: the last line the program wrote outside its JSON events.
  if (!out.errorLine && plain && (!out.result || out.error)) out.errorLine = firstLine(plain);
  if (signIn && (out.error || !out.result)) { out.failure = 'signed_out'; out.errorLine ||= 'authentication failed'; }
  return out;
}

/**
 * The environment of a woken turn with the `conclave` command's folder on its PATH (shim.mjs), added last so nothing already there is
 * shadowed, and only while the file there is the connector's own.
 */
export function withShimOnPath(env, shim = shimTarget()) {
  if (!isOurShim(shim)) return env;
  const dir = dirname(shim), key = Object.keys(env).find((k) => /^path$/i.test(k)) ?? 'PATH';
  const parts = String(env[key] ?? '').split(delimiter).filter(Boolean);
  const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return parts.some((p) => norm(p) === norm(dir)) ? env : { ...env, [key]: [...parts, dir].join(delimiter) };
}

/**
 * The wake of one worker. `broker` is the worker's broker (its `launcherRuns` set marks the folders it starts). `deps`: `spawn`,
 * `startTime`, `now`, `bin(provider)`, `isAlive`, `kill`, `args(provider, {prompt, session, resume})`, `relayExitMs`, `gateway` (how
 * a client's end-of-run cleanup looks at and ends a process: `{info, kill, homeOf}`).
 */
export function createWake({ home, log = () => {}, broker = null, deps = {} }) {
  let runSeq = 0;
  const now = deps.now ?? Date.now;
  const spawnFn = deps.spawn ?? spawnDefault;
  const req = deps.request ?? request;
  const startTime = deps.startTime ?? startTimeOf;
  const isAlive = deps.isAlive ?? alive;
  const kill = deps.kill ?? killTree;
  const runAnswer = deps.answerOnly ?? answerOnly;
  const checkpoint = deps.codexCheckpoint ?? codexCheckpoint;
  const liveTimers = new Map();
  const settlementDir = (ctx) => join(home, 'wake-budget', createHash('sha256').update(ctx.hubKey).digest('hex'));
  async function sendSettlement(ctx, path, body) {
    const r = await req(ctx.hub, 'POST', '/connector/v1/wake/settle', { headers: ctx.auth, body }).catch(() => null);
    if (r?.status === 200) rmSync(path, { force: true });
  }
  function settleSoon(ctx, agentId, run, counters, cancelled = false, budgetStop = false) {
    const path = join(settlementDir(ctx), run + '.json');
    const body = { agent_id: agentId, run, counters, ...(cancelled ? { cancelled: true } : {}), ...(budgetStop ? { budget_stop: true } : {}) };
    try { atomicWrite(path, JSON.stringify(body)); }
    catch { log('wake: could not keep a token settlement'); return; }
    return sendSettlement(ctx, path, body).catch(() => {});
  }
  function cancelReservation(ctx, agentId, run) {
    const d = load(home, ctx.hubKey), head = d.agents[agentId]?.queue[0];
    if (head?.budget_attempt === run) { delete head.budget_attempt; save(home, ctx.hubKey, d); }
    settleSoon(ctx, agentId, run, null, true);
  }
  async function flushSettlements(ctx) {
    const dir = settlementDir(ctx);
    let names;
    try { names = readdirSync(dir); } catch { return; }
    const pending = names.filter(name => /^[\da-f-]{36}\.json$/.test(name)).slice(0, 50);
    for (const name of pending) {
      const path = join(dir, name);
      const record = readJson(path, null);
      if (record) await sendSettlement(ctx, path, record).catch(() => {});
    }
  }
  function unwatch(run) {
    clearTimeout(liveTimers.get(run.id));
    liveTimers.delete(run.id);
  }
  function watchBudget(ctx, agentId, run) {
    if (!run.budget || (run.budget.input_cap === null && run.budget.deadline === null)) return;
    const tick = async () => {
      let a = load(home, ctx.hubKey).agents[agentId];
      if (a?.run?.id !== run.id) { unwatch(run); return; }
      let counters = null;
      if (run.provider === 'codex' && run.budget.input_cap !== null && usageOptIn(home)) {
        const id = run.session ?? readRun(run.out).session;
        if (typeof id === 'string' && /^[\da-f-]{36}$/i.test(id)) {
          const sample = await checkpoint(id, run.folder, run.token_home ? { ...process.env, CODEX_HOME: run.token_home } : process.env).catch(() => null);
          counters = turnUsage(sample, run.token_start, run.resumed);
        }
      }
      const d = load(home, ctx.hubKey);
      a = d.agents[agentId];
      if (a?.run?.id !== run.id) { unwatch(run); return; }
      if (counters) { a.run.budget_usage = counters; save(home, ctx.hubKey, d); }
      const hitInput = counters && counters.input + counters.cache_read + counters.cache_write >= run.budget.input_cap;
      const hitDeadline = run.budget.deadline !== null && now() >= run.budget.deadline;
      if (hitInput || hitDeadline) {
        try { await api.stop(ctx, agentId, run.id, 'team_budget'); }
        catch (e) { log(`wake: ${e.message}`); schedule(); }
      } else schedule();
    };
    const schedule = () => {
      const t = setTimeout(() => { void tick().catch(() => unwatch(run)); }, deps.budgetPollMs ?? 3000);
      t.unref?.();
      liveTimers.set(run.id, t);
    };
    schedule();
  }
  const children = new Map(); // live children and their exit results, by unique run ID
  const hubs = new Map();     // hubKey -> ctx, kept so a child's exit can finish its turn at once
  const starting = new Set(); // the queued head stays on disk until its child has actually spawned
  const chatOpen = (ctx, agentId) => broker?.hasOpenChat?.(ctx.hubKey, agentId) || broker?.hasListener?.(ctx.hubKey, agentId) ||
    runningAgents(home, ctx.hubKey).some(r => r.agent_id === agentId);
  const signInAt = new Map(); // hubKey -> when its agents' sign-in was last checked
  const signInPending = new Set();

  // The program is found by absolute path, never from the agent's folder (entries.mjs, clientProgram); `deps.bin` is for tests.
  const program = (provider, folder) => { const b = deps.bin?.(provider); return b ? { file: b, prefix: [] } : (deps.program ? deps.program(provider, { folder }) : programFor(home, provider, folder)); };
  // A Claude Code run edits with its own tools, confined to the agent's folder and its approved work folders (workaccess.mjs).
  const argsFor = (provider, o) => deps.args?.(provider, o) ?? clientFor(provider).wakeArgs(o);

  // The reset seam (reset.mjs): the wake holds an agent's session when it is on and has run, so a reset waits for the turn to end.
  setWakeOwnsSession((h, k, agentId) => { const a = load(h, k).agents[agentId], ctx = hubs.get(k), b = a && ctx ? folderOf(ctx, a.label) : null; return !!b && wakeEnabled(h, b); });

  const routeScope = w => Number.isSafeInteger(w.route_epoch) && w.route_epoch >= 0 ? { route_epoch: w.route_epoch } : {};
  const samePermissionBinding = (binding, hold) => binding?.team === hold.team &&
    binding.identity === hold.identity && canonicalFolder(binding.path) === hold.folder && folderIdentity(hold.folder) === hold.identity;
  const permissionGranted = (binding, hold) => samePermissionBinding(binding, hold) && (unrestrictedWorkOn(home, binding) || (hold.file
    ? runFolders(home, binding).some(folder => !hold.dirs.includes(pathKey(folder)) && withinWorkFolder(hold.file, folder))
    : commandsOn(home, binding, hold.team)));

  function rememberPermission(a, run, seen) {
    const scope = run.permissionScope;
    if (!scope || run.permissionRetry || !seen.session) return;
    const bash = seen.denial?.tool === 'Bash' && !scope.commands;
    const file = seen.deniedFile && !scope.dirs.some(folder => withinWorkFolder(seen.deniedFile, folder)) ? seen.deniedFile : null;
    if (!bash && !file) return;
    const at = now();
    const hold = { at, team: scope.team, identity: scope.identity, folder: run.folder, session: seen.session,
      task: run.task, turn: run.turn, ...routeScope(run), ...(file ? { file, dirs: scope.dirs.map(folder => pathKey(folder)) } : {}) };
    a.permissions = [...(a.permissions ?? []).filter(old => old.task !== hold.task && at - old.at < PERMISSION_RETRY_MAX_MS), hold].slice(-20);
  }
  /** What waiting work has already used up: its continuation count, a fresh start and its one retry. */
  const used = (w) => ({ tries: w.tries ?? 0, ...(w.fresh ? { fresh: true } : {}), ...(w.again ? { again: true } : {}),
    ...(w.turn ? { turn: w.turn } : {}), ...routeScope(w), ...(w.permissionRetry ? { permissionRetry: w.permissionRetry } : {}),
    ...((w.receipt ?? w.order) ? { receipt: w.receipt ?? w.order } : {}) });

  /**
   * An item the agent could not take now because its chat was in use: kept here (the order still fails with the reason, so the hub shows it)
   * and offered again as a turn of its own once nothing runs for the agent, for RETRY_MAX_MS. Nothing is lost by a busy moment. Holding
   * work never makes it new: it keeps what it used up and the time it was first held (`since`).
   */
  const keepForRetry = (a, work) => {
    const at = now(), { task, items, reason } = work;
    a.retry = [...(a.retry ?? []).filter((r) => at - r.at < RETRY_MAX_MS), { task: task ?? null, items: items?.length ? items.slice(0, 20) : [{ notice: 'message' }], ...(reason ? { reason } : {}), ...used(work), at: work.since ?? at }].slice(-20);
  };
  const agentOf = (d, id, label = null) => (d.agents[id] ??= { label, run: null, queue: [], sessions: {}, cap_at: 0 });
  // Save the result with the queue transition. A restart can then report the outcome even after the queue entry is gone.
  const stageDelivery = (d, id, state, result) => {
    if (id) (d.deliveryResults ??= {})[id] = { state, result };
  };
  const publishingDeliveries = new Set();
  async function publishDelivery(ctx, id) {
    if (!id) return;
    const key = `${ctx.hubKey}|${id}`, entry = load(home, ctx.hubKey).deliveryResults?.[id];
    if (!entry || publishingDeliveries.has(key)) return;
    publishingDeliveries.add(key);
    try {
      await sendResult({ home, hubKey: ctx.hubKey, hub: ctx.hub, auth: ctx.auth, request: req, log }, id, entry.state, entry.result);
      // sendResult settles the result or leaves it in the durable outbox. Only then can it leave the wake journal.
      markHandled(home, ctx.hubKey, id);
      const current = load(home, ctx.hubKey);
      delete current.deliveryResults[id];
      save(home, ctx.hubKey, current);
    } finally { publishingDeliveries.delete(key); }
  }
  async function publishDeliveries(ctx) {
    for (const id of Object.keys(load(home, ctx.hubKey).deliveryResults ?? {})) {
      try { await publishDelivery(ctx, id); }
      catch { log(`wake: order ${id} could not be moved to the result outbox; it will be retried`); }
    }
  }

  async function report(ctx, agentId, a, state, extra = {}) {
    const run = a.run;
    try {
      const body = { agent_id: agentId, state,
        ...((run?.id ?? extra.run) ? { run: run?.id ?? extra.run } : {}), ...((run?.turn ?? extra.turn) ? { turn: run?.turn ?? extra.turn } : {}), ...routeScope(run ?? extra),
        ...(state === 'running' && run?.brief ? { brief_version: run.brief } : {}),
        ...(run?.task ? { task: run.task } : extra.task ? { task: extra.task } : {}), ...((run?.session ?? extra.session) ? { session_id: run?.session ?? extra.session } : {}),
        ...(run ? { last_activity: Math.floor(run.activity ?? run.began) } : {}), ...(extra.resumes_at ? { resumes_at: extra.resumes_at } : {}), ...(extra.waiting_on ? { waiting_on: extra.waiting_on } : {}), ...(extra.problem ? { problem: extra.problem } : {}), ...(extra.denial ? { denial: extra.denial } : {}) };
      const send = (b) => req(ctx.hub, 'POST', '/connector/v1/wake/report', { headers: ctx.auth, body: b });
      // A hub older than this problem refuses the whole report: it is sent again without it, so the run still ends there.
      let reply = await send(body);
      if (reply?.status === 400 && body.denial?.remote_control === false) {
        const { remote_control, ...denial } = body.denial;
        reply = await send({ ...body, denial });
      }
      if (reply?.status === 400 && (body.problem === 'claude_signed_out' || body.problem === 'work_scope_lost' || body.denial || body.turn || body.route_epoch !== undefined || body.brief_version)) {
        const { problem, denial, turn, route_epoch, brief_version, ...rest } = body;
        await send(rest);
      }
    } catch (e) { log(`wake: report to ${ctx.section.hub_id} failed (${e.reason ?? e.message})`); }
  }

  /** The hub agent id's label on this PC, learned once per label: a turn token is issued with the agent's key and revoked at once. */
  const keyRefused = new Map(); // hubKey → labels whose key the hub refused at the last try: the reason an agent stays unknown
  async function labelOf(ctx, agentId, d) {
    if (d.ids[agentId]) return d.ids[agentId];
    const found = {}, refused = new Set();
    for (const [label, k] of Object.entries(ctx.section.agents ?? {})) {
      if (Object.values(d.ids).includes(label)) continue;
      const r = await req(ctx.hub, 'POST', '/connector/v1/turn-tokens', { body: { session_key: k.session_key, run: `id-${randomUUID().slice(0, 8)}` }, headers: ctx.auth }).catch(() => null);
      if (r?.status === 401 || r?.status === 403) refused.add(label); // only a refusal, never a network error or a 5xx
      if (r?.status === 200 && r.json?.token) {
        found[r.json.agent_id] = label;
        await req(ctx.hub, 'POST', '/connector/v1/turn-tokens/revoke', { body: { token: r.json.token }, headers: ctx.auth }).catch(() => {});
      }
    }
    // The state is read again after the awaits: only the ids are added to what is on disk now.
    const fresh = load(home, ctx.hubKey);
    Object.assign(fresh.ids, found);
    save(home, ctx.hubKey, fresh);
    keyRefused.set(ctx.hubKey, refused);
    return fresh.ids[agentId] ?? null;
  }

  const folderOf = (ctx, label) => foldersOfHub(home, ctx.section.hub_id, ctx.section.ca_sha256).find((b) => b.agent === label) ?? null;

  const pauseKey = (provider, profile) => JSON.stringify([provider, profile ?? null]);
  /** The usage pause now in force for a provider and profile, or null. */
  const pausedUntil = (d, bind) => {
    const p = d.pause[pauseKey(clientFor(bind.provider).kind, profileOf(home, bind.path))];
    return p && p.until > now() ? p.until : null;
  };

  /**
   * The model the operator chose for this agent (the console's Model row), applied to the folder before the run starts: the hub is asked at every
   * start, so a change shows in the very next run. `null` is PC default (the client's own setting comes back). When the hub cannot be asked
   * (offline, an older hub without the route) the folder is left as it is. Returns `{model, changed}` for a choice, else null.
   */
  async function applyChosenModel(ctx, agentId, client, folder, label) {
    if (typeof client.applyModel !== 'function') return null;
    try {
      const r = await req(ctx.hub, 'POST', '/connector/v1/agent-model', { headers: ctx.auth, body: { agent_id: agentId } });
      if (r?.status !== 200 || r.json?.chosen !== true) return null; // nobody chose: the folder keeps its own model
      const model = r.json.model ?? null, changed = !!client.applyModel(folder, model);
      if (changed) log(`wake: ${label}: the model is ${model ?? 'the PC default'} from this run on`);
      return { model, changed };
    } catch { return null; /* the run goes on with what is there */ }
  }

  /** The output file of a run that never began holds nothing. */
  const dropOutput = (file) => { try { rmSync(file, { force: true }); } catch { /* best effort */ } };

  /** Why a turn did not start, said once: again only when the reason changes or after a turn has started. The work is tried at every check-in. */
  const cannotStart = (ctx, agentId, line) => {
    const d = load(home, ctx.hubKey), a = d.agents[agentId];
    if (a && a.blocked !== line) { a.blocked = line; save(home, ctx.hubKey, d); log(line); }
    return false;
  };

  /** What a kept session is compared by before it is resumed: its client, model and settings. */
  const sessionFacts = (run) => ({ provider: run.provider, ...('model' in run ? { model: run.model } : {}), ...(run.stamp ? { stamp: run.stamp } : {}) });

  /**
   * Why a Claude Code wake in this folder must wait for the PC user, or null (what changed is named, as a chat's refusal names it, in at
   * most 200 characters). A folder the PC user allowed is held to that allowance; one never allowed is held to what it was at the wake's
   * last run there (workaccess.mjs wakeBaseline), so a folder as it was set up needs no click (Add PC is enough).
   */
  const settingsHeld = (provider, folder, bind) => {
    if (provider !== 'claude' || folderApproved(home, folder, bind)) return null;
    const changes = allowanceChanges(home, folder, bind);
    if (changes) return { why: "its folder's settings changed since the PC's user allowed it", what: changesLine(changes, { limit: 200 }) };
    const base = wakeBaseline(home, folder);
    if (base && base.guard_sha256 !== guardHash(folder, home)) {
      const named = base.guard_items && typeof base.guard_items === 'object' ? changesLine(guardChanges(base.guard_items, guardItems(folder, home)), { limit: 200 }) : null;
      return { why: "its folder's settings changed since its last woken run", what: named };
    }
    return null;
  };

  const markLaunch = (ctx, folder, taskLaunch, access) => {
    const key = pathKey(folder);
    broker?.launcherRuns.add(key);
    if (taskLaunch) broker?.taskLaunches?.set(`${ctx.hubKey}|${key}`, taskLaunch);
    if (access) broker?.launchAccess?.set(key, access); else broker?.launchAccess?.delete(key);
  };
  const clearLaunch = (ctx, folder) => {
    const key = pathKey(folder);
    broker?.launcherRuns.delete(key);
    broker?.taskLaunches?.delete(`${ctx.hubKey}|${key}`);
    broker?.launchAccess?.delete(key);
  };

  /** Starts one turn. Returns the new state, or false if it could not start. */
  async function startTurn(ctx, agentId, a, work) {
    if (work.permissionRetry && now() - work.permissionRetry.at >= PERMISSION_RETRY_MAX_MS) return 'stale_work';
    const bind = folderOf(ctx, a.label);
    const folder = bind && canonicalFolder(bind.path);
    if (!folder) return false;
    const client = clientFor(bind.provider), provider = client.kind;
    if (provider === 'claude' && workPermissionControl(home, bind).unreadable) {
      const line = `wake: the turn for ${a.label} waits: restore work-access.json on this PC so the connector can read its work permissions`;
      if (a.blocked !== line) await report(ctx, agentId, a, 'needs_approval', { denial: { tool: 'WorkPermissions', remote_control: false } });
      return cannotStart(ctx, agentId, line);
    }
    // A changed skill is moved aside before the client can load it (skills.mjs); one that cannot be moved holds the run back.
    sweepSkills(home, folder);
    const changed = changedSkills(home, folder);
    if (changed.length) return cannotStart(ctx, agentId, `wake: the turn for ${a.label} waits: the skill ${changed.join(', ')} was changed on this PC and could not be moved aside`);
    // What a run there obeys before any tool check (hooks, MCP servers, settings: guard.mjs) is held to the PC user's word. A woken run cannot
    // change it (wakeArgs); if it changed anyway, or the folder holds more than the connector's own entries and nobody allowed that, the turn
    // waits for the PC user to allow the folder on the connector screen, and the hub shows it under Needs you (said once, as the log line is).
    const held = settingsHeld(provider, folder, bind);
    if (held) {
      const line = `wake: the turn for ${a.label} waits: ${held.why}; it starts once the folder is allowed again on the connector screen`;
      requestFolder(home, folder, bind, now());
      if (load(home, ctx.hubKey).agents[agentId]?.blocked !== line) {
        await report(ctx, agentId, a, 'needs_approval', { denial: { tool: 'FolderSettings', ...(held.what ? { path: held.what } : {}) } });
      }
      return cannotStart(ctx, agentId, line);
    }
    // Looked for first: with no program, nothing else is asked of the hub or written for this attempt.
    const prog = program(provider, folder);
    if (!prog) return cannotStart(ctx, agentId, `wake: the turn for ${a.label} could not start (${client.label} was not found on this PC); it stays waiting`);
    // The agent brief (brief.mjs) is brought to the hub's version before the run starts, when the last check-in named one. When the hub
    // cannot be asked, the run starts with what is on disk; it reports the version it started with.
    if (ctx.briefs && Object.hasOwn(ctx.briefs, agentId)) {
      await refreshBrief({ home, folder, provider: bind.provider, agentId, hubId: ctx.section.hub_id, want: ctx.briefs[agentId],
        fetchBrief: (id) => req(ctx.hub, 'GET', briefPath(id), { headers: ctx.auth }), log: (m) => log(`wake: ${m}`) });
    }
    const briefNow = briefOnDisk(home, folder);
    // An item with no task resumes the agent's inbox session while it is the same client and young enough; a reason order or a re-run after a failed resume starts fresh.
    // A turn for knowledge jobs alone starts fresh too, and is not kept as the inbox session: each job brings its own text, so a backlog's turns stay small.
    const solo = !work.task && knowledgeOnly(work.items);
    const inboxOk = !solo && !work.task && !work.reason && !work.fresh && a.inbox?.id && a.inbox.provider === provider && now() - a.inbox.at < INBOX_MAX_MS;
    let known = work.task ? a.sessions[work.task] : inboxOk ? a.inbox : null;
    // A record nothing can resume (an older connector kept a stopped Codex turn with no id) is dropped: the turn starts fresh.
    const noResume = known && !known.id && !(client.resumesByTitle && known.title);
    if (noResume) known = null;
    // The chosen model is applied before the session is picked: a client that keeps the model in its session state (Hermes) cannot resume a session
    // begun on another model, so that run starts a new session and says so (the record of the run, and the log).
    const chosen = await applyChosenModel(ctx, agentId, client, folder, a.label);
    const taskWork = work.task && (work.turn || work.route_epoch !== undefined || work.items.some((item) => taskWorkNotices.has(item.notice)));
    let operatorBrief = '', verifiedTeam, needsAccess = false;
    if (taskWork) {
      const path = '/connector/v1/wake/validate';
      const receipt = work.order ?? work.receipt;
      const check = await req(ctx.hub, 'POST', path, { headers: ctx.auth, body: { agent_id: agentId, task: work.task,
        ...(receipt ? { order: receipt } : {}), ...(work.turn ? { turn: work.turn } : {}), ...routeScope(work) } }).catch(() => null);
      if (check?.status === 200 && check.json?.state === 'stale') return 'stale_work';
      if (check?.status === 200 && check.json?.state === 'held') return work.permissionRetry ? 'permission_wait' : check.json.reason === 'wake_held' ? 'wake_held' : 'team_paused';
      const priorHub = check?.status === 404 && check.json?.message === `Route POST:${path} not found`;
      if (check?.status === 200 && check.json?.state === 'ready') {
        work.turn = check.json.turn;
        Object.assign(work, routeScope(check.json));
        if (typeof check.json.team_id === 'string') verifiedTeam = check.json.team_id;
        if (typeof check.json.operator_brief === 'string') operatorBrief = check.json.operator_brief;
        // A run without shell or folders stepped back from this turn: it waits for a session with access, so no such run starts again.
        needsAccess = check.json.needs_access === true;
      }
      else if (work.permissionRetry) return 'permission_wait';
      else if (!priorHub) return cannotStart(ctx, agentId, 'wake: the hub could not confirm the next task turn; it stays waiting');
    }
    // A relay can sign in while the hub is answering the model lookup. Keep the order queued so drain can hold it for that chat.
    if (!wakeEnabled(home, bind) || chatOpen(ctx, agentId)) return false;
    // It also keeps the providers and the rest of those settings, so a session that ran under other ones is not resumed either.
    const stamp = client.sessionStamp?.(folder) ?? null;
    let newModel = false, newSettings = false;
    if (known && client.pinsModel && chosen && (chosen.changed || known.model !== chosen.model)) newModel = true;
    else if (known && stamp && known.stamp !== stamp) newSettings = true;
    const newRoute = !!(work.task && known && (known.route_epoch ?? 0) !== (work.route_epoch ?? 0));
    if (newModel || newSettings || newRoute) known = null;
    if (work.permissionRetry) {
      if (known?.id !== work.permissionRetry.session || verifiedTeam !== work.permissionRetry.team ||
          !samePermissionBinding(bind, work.permissionRetry)) return 'stale_work';
      if (!permissionGranted(bind, work.permissionRetry)) return 'permission_wait';
    }
    const resume = !!known, session = known?.id ?? client.newSessionId();
    const clientEnv = runEnvironment(process.env, { ...runEnv(home, folder), ...(clientFor(provider).runEnv?.(folder) ?? {}) }, deps.env);
    const before = provider === 'codex' && resume && usageOptIn(home) ? await checkpoint(session, folder, clientEnv).catch(() => null) : null;
    // A client that finds a session by its title (Hermes) gets a title of its own for each new one. A session stopped before the client
    // gave it an id is known by that title alone.
    const title = known?.title ?? `conclave-${a.label}-${randomUUID().slice(0, 8)}`;
    const runId = work.budget_attempt ?? randomUUID();
    let budget = null;
    if (ctx.wakeBudget) {
      if (!work.budget_attempt) {
        const fresh = load(home, ctx.hubKey), head = fresh.agents[agentId]?.queue[0];
        if (!head) return false;
        head.budget_attempt = runId;
        save(home, ctx.hubKey, fresh);
      }
      const order = work.order ?? work.receipt;
      const reply = await req(ctx.hub, 'POST', '/connector/v1/wake/admit', { headers: ctx.auth,
        body: { agent_id: agentId, run: runId, ...(work.task ? { task: work.task } : {}), ...(order ? { order } : {}), ...routeScope(work),
          ...((work.route_epoch !== undefined || work.permissionRetry) && work.turn ? { turn: work.turn } : {}) } }).catch(() => null);
      if (reply?.status === 200 && reply.json?.state === 'stale') return 'stale_work';
      if (reply?.status === 200 && reply.json?.state === 'admitted') budget = reply.json;
      else if (reply?.status !== 200 || reply.json?.state !== 'unmetered')
        return cannotStart(ctx, agentId, 'wake: the hub has not admitted this wake under its team token budget; it stays waiting');
    }
    if (work.permissionRetry && !permissionGranted(folderOf(ctx, a.label), work.permissionRetry)) {
      if (budget) cancelReservation(ctx, agentId, runId);
      return 'permission_wait';
    }
    if (!wakeEnabled(home, bind) || chatOpen(ctx, agentId)) {
      if (budget) cancelReservation(ctx, agentId, runId);
      return false;
    }
    const access = provider === 'claude' ? { dirs: runFolders(home, bind), commands: commandsOn(home, bind, verifiedTeam), unrestricted: unrestrictedWorkOn(home, bind) } : {};
    // What this run may do, for the hub (its turn key) and for the prompt: known for Claude Code and Codex runs.
    const workDirs = access.dirs?.filter(dir => pathKey(dir) !== pathKey(folder)) ?? [];
    const runAccess = provider === 'claude' ? { shell: access.commands !== false, folders: access.unrestricted || workDirs.length > 0 }
      : provider === 'codex' ? codexRunAccess(folder, clientEnv.CODEX_HOME ?? join(homedir(), '.codex')) : null;
    const limited = !!runAccess && !runAccess.shell && !runAccess.folders;
    if (needsAccess && limited) {
      if (budget) cancelReservation(ctx, agentId, runId);
      log(`wake: ${a.label}'s task ${work.task} waits for a session with shell or folder access; no run without them is started for it`);
      return 'stale_work';
    }
    mkdirSync(dirOf(home), { recursive: true });
    const out = join(dirOf(home), `run-${createHash('sha256').update(ctx.hubKey + agentId).digest('hex').slice(0, 12)}-${now()}-${++runSeq}.jsonl`);
    const fd = openSync(out, 'a');
    let child;
    try {
      // The broker knows this folder as a launcher run (no click) for as long as the run lives, and not a moment longer: a chat a
      // person opens by hand afterwards waits for its click again. Nothing is written to approvals.json for it.
      markLaunch(ctx, folder, budget?.task_token === true ? runId : null, runAccess);
      client.beforeRun?.(folder); // a Hermes agent home's .env is derived again from the user's own before every start
      const base = promptFor(work.items, work.task, work.reason, { brief: !!briefNow });
      const taskPrompt = work.permissionRetry ? base + '\n\nThe PC user granted the permission that stopped your previous turn. Check the current task and any work already done before continuing.' : base;
      const workspace = access.unrestricted ? '\n\nThis run uses unrestricted work access. Use the files and tools needed for the assigned work.' : workDirs.length ? '\n\nWork folders approved on this PC: ' + JSON.stringify(workDirs) +
        '. Start in the relevant work folder when the task needs the project checkout. Keep searches inside the listed work folders or your own workspace.' : '';
      const shell = access.commands === false && !work.reason && (work.task || !knowledgeOnly(work.items)) ? '\n\nShell commands (Bash) are disabled for this wake on this PC. Use the available file and hub tools. If shell commands are essential, tell the coordinator what needs to run.' : '';
      const stepBack = limited && work.task ? '\n\nThis run has no shell commands and no work folder. If this task needs code or a shell, do not block it: end the run, and your working session will take it.' : '';
      const prompt = operatorBrief
        ? taskPrompt + workspace + shell + stepBack + '\n\nThe operator’s original brief (L1) follows verbatim. Use it as the acceptance contract. The task description contains the coordinator’s notes.\n\n' + operatorBrief
        : taskPrompt + workspace + shell + stepBack;
      // What the run starts with is what the next one is held to (settingsHeld).
      if (provider === 'claude') setWakeBaseline(home, folder, { guard_sha256: guardHash(folder, home), guard_items: guardItems(folder, home) });
      const env = withShimOnPath(clientEnv, deps.shim);
      child = spawnFn(prog.file, [...prog.prefix, ...argsFor(provider, { prompt, session, resume, title, ...access })], { cwd: folder, env, stdio: ['ignore', fd, fd], detached: true, windowsHide: true, shell: false });
    } catch (e) {
      closeSync(fd); dropOutput(out); clearLaunch(ctx, folder);
      if (budget) cancelReservation(ctx, agentId, runId);
      return cannotStart(ctx, agentId, `wake: the turn for ${a.label} could not start (${e.message})`);
    }
    closeSync(fd);
    // A launch is delivered only after the `spawn` event: a program that cannot start (not found, not allowed) emits `error` instead, and a
    // turn that never began must not be reported as delivered.
    const launched = await new Promise((resolve) => {
      if (typeof child?.once !== 'function') return resolve({ ok: true });
      const t = setTimeout(() => resolve({ ok: !!child.pid }), 5000);
      child.once('spawn', () => { clearTimeout(t); resolve({ ok: true }); });
      child.once('error', (e) => { clearTimeout(t); resolve({ ok: false, error: e }); });
    });
    if (!launched.ok) {
      dropOutput(out); clearLaunch(ctx, folder);
      if (budget) cancelReservation(ctx, agentId, runId);
      return cannotStart(ctx, agentId, `wake: the turn for ${a.label} could not start (${launched.error?.code ?? launched.error?.message ?? 'no process'})`);
    }
    const tracked = { child, ended: false, code: null };
    children.set(runId, tracked);
    child.on?.('error', (e) => log(`wake: ${a.label}: ${e.message}`));
    child.on?.('exit', (code) => {
      if (children.get(runId) !== tracked) return;
      tracked.ended = true;
      tracked.code = code;
      finishSoon(ctx.hubKey, agentId, runId);
    });
    child.unref?.();
    try { if (child.pid) recordStarted(home, { pid: child.pid, image: prog.file, ...(prog.prefix[0] ? { script: prog.prefix[0] } : {}), hubKey: ctx.hubKey, what: `woken turn for ${a.label}` }); } catch { /* not recorded: it is then never ended by Disconnect */ }
    // Deliveries append while the process starts. Commit only the reserved head and use the fresh queues and agent states.
    const d = load(home, ctx.hubKey);
    a = d.agents[agentId];
    a.queue.shift();
    if (work.task && a.permissions) a.permissions = a.permissions.filter(hold => hold.task !== work.task);
    if (noResume || newModel || newSettings || newRoute) { if (work.task) delete a.sessions[work.task]; else delete a.inbox; }
    a.run = { pid: child.pid, id: runId, ...(work.turn ? { turn: work.turn } : {}), ...routeScope(work),
      ...(!work.task && work.items.some(requestItem) ? { ask_receipt: work.order ?? work.receipt } : {}),
      ...(runAccess ? { access: runAccess } : {}), ...(budget ? { budget } : {}), ...(before ? { token_start: before } : {}),
      ...(clientEnv.CODEX_HOME && provider === 'codex' ? { token_home: clientEnv.CODEX_HOME } : {}),
      ...(work.permissionRetry ? { permissionRetry: work.permissionRetry } : {}),
      ...(provider === 'claude' && work.task && work.turn && verifiedTeam && bind.team === verifiedTeam && bind.identity
        ? { permissionScope: { team: verifiedTeam, identity: bind.identity, ...access } } : {}),
      ...startedOf(child.pid), began: now(), out, task: work.task ?? null, session, ...(session ? {} : { title }), provider, tries: work.tries ?? 0, items: work.items.length, work: work.items.slice(0, 20), ...(work.reason ? { reason: work.reason } : {}), ...(work.again ? { again: true } : {}), inbox: work.task || work.reason || solo ? null : (resume ? 'resumed' : 'fresh'), ...(resume ? { resumed: true } : {}), ...(chosen ? { model: chosen.model } : {}), ...(newModel ? { new_session: 'model_changed' } : newSettings ? { new_session: 'settings_changed' } : {}), ...(stamp ? { stamp } : {}), ...(briefNow ? { brief: briefNow } : {}), profile: profileOf(home, folder), folder };
    delete a.blocked;
    stageDelivery(d, work.order, 'done', { code: 'new_session' });
    save(home, ctx.hubKey, d);
    watchBudget(ctx, agentId, a.run);
    log(`wake: a turn started for ${a.label}${work.task ? ` on task ${work.task}` : ''} (${resume ? 'resumed' : 'fresh'} ${provider} session${newModel ? `, new because the model changed to ${chosen.model ?? 'the PC default'}` : newSettings ? ', new because the agent\'s settings are not the ones the earlier session ran with' : ''})`);
    return a;
  }

  let finishing = Promise.resolve();
  // An exit counts only for the run it belongs to: a stopped run's exit never ends the next one.
  const finishSoon = (hubKey, agentId, runId) => { finishing = finishing.then(() => { const ctx = hubs.get(hubKey); return ctx && load(home, hubKey).agents[agentId]?.run?.id === runId ? finish(ctx, agentId) : null; }).catch((e) => log(`wake: ${e.message}`)); };

  /** The tokens of a finished turn go to the usage record (numbers only), under the agent's hub id, while the PC's user has usage reports on; the session is registered so the hub attributes them. */
  function countRun(ctx, agentId, run, seen, budgetStop = false) {
    const sessionId = seen.session ?? run.session;
    const optedIn = usageOptIn(home);
    const total = seen.usage ? { ...seen.usage, reasoning: seen.reasoning ?? null } : null;
    const delta = run.provider === 'codex' ? turnUsage(total, run.token_start, run.resumed) ?? run.budget_usage
      : turnUsage(total, null);
    if (run.budget) settleSoon(ctx, agentId, run.id, optedIn ? delta ?? null : null, false, budgetStop);
    if (!delta || !sessionId || !optedIn) return;
    try {
      const client = clientFor(run.provider).id;
      registerSession(home, { client, sessionId, agentId, hubId: ctx.section.hub_id, caSha256: ctx.section.ca_sha256, folder: run.folder });
      recordUsageEvent(home, { client, sessionId, model: seen.usage?.model ?? run.model ?? 'unknown', at: new Date(now()).toISOString(), input: delta.input, output: delta.output, cacheRead: delta.cache_read, cacheWrite: delta.cache_write });
    } catch (e) { log(`wake: usage of a turn for ${run.folder ? 'an agent' : 'a run'} not kept (${e.message})`); }
  }

  // An ending run reconciles its task and pending work with the hub before another launch reserves the queue.
  // The old relay may still be stopping, so a delivery during this interval is queued without the chat-in-use check.
  const ending = new Set();
  async function finish(ctx, agentId) {
    const key = `${ctx.hubKey}|${agentId}`;
    if (ending.has(key)) return;
    ending.add(key);
    let advance;
    try { advance = await endRun(ctx, agentId); } finally { ending.delete(key); }
    if (advance) await drain(ctx, agentId);
  }

  function releaseRun(ctx, a, run) {
    children.delete(run.id);
    forgetStarted(home, run.pid);
    clearLaunch(ctx, run.folder);
    try {
      if (clientFor(run.provider).afterRun?.(run.folder, process.env, deps.gateway)) {
        log(`wake: ${a.label}: the run's gateway was ended`);
        return true;
      }
    } catch { /* the run is over either way */ }
    return false;
  }

  function sameProcess(run) {
    const tracked = children.get(run.id);
    if (tracked) return !tracked.ended && tracked.child.exitCode == null && tracked.child.signalCode == null && isAlive(run.pid);
    const alive = isAlive(run.pid);
    return sameStartedProcess(run, alive, alive ? startTime(run.pid) : null);
  }
  // The start time a run records: the process's own, or the launch clock marked as a guess when the system could not tell.
  function startedOf(pid) {
    const at = startTime(pid);
    return Number.isFinite(at) ? { started: at } : { started: now(), started_guess: true };
  }

  /** The run of this agent has ended: read what it left, close or keep its session, and start what waits. */
  // State rule: every function reads the state itself, changes it and saves it with no await in between, and reads it again after
  // any await. Nothing holds a copy across an await or is handed one by its caller, so a write never puts back stale data.
  async function endRun(ctx, agentId) {
    let d = load(home, ctx.hubKey), a = d.agents[agentId];
    if (!a?.run) return;
    const run = a.run, seen = readRun(run.out, now());
    const askReceipt = run.ask_receipt ? { receipt: run.ask_receipt } : {};
    unwatch(run);
    // Claude Code that is not signed in is this PC's problem, not the work's: the work waits, and nothing tries it again by itself.
    const signedOut = run.provider === 'claude' && seen.failure === 'signed_out' && !seen.limit;
    countRun(ctx, agentId, run, seen);
    const key = run.task ?? null;
    // Codex can announce a fresh thread and then exit before it has a rollout to resume.
    const unused = !run.resumed && ((signedOut && !(seen.usage?.output > 0)) ||
      (run.provider === 'codex' && !seen.turnStarted && !seen.result && !seen.limit));
    if (seen.session && key && !unused) a.sessions[key] = { id: seen.session, at: now(), ...sessionFacts(run), ...routeScope(run) };
    const failedResume = run.inbox === 'resumed' && !seen.result && !seen.limit && !signedOut;
    const inboxId = seen.session ?? (seen.result ? run.session : null);
    if (run.inbox && inboxId && !failedResume && !unused) a.inbox = { id: inboxId, at: now(), ...sessionFacts(run) };
    a.run = null;
    const code = children.get(run.id)?.code;
    const gatewayEnded = releaseRun(ctx, a, run);
    // A usage limit pauses every run on this profile until the reset; the work waits and the same session resumes (never paid extra usage).
    if (seen.limit) {
      const spread = Math.floor(parseInt(createHash('sha256').update(agentId).digest('hex').slice(0, 6), 16) / 0xffffff * RESUME_SPREAD_MS);
      d.pause[pauseKey(run.provider, run.profile)] = { until: seen.limit + spread };
      a.queue.unshift({ order: null, ...askReceipt, task: run.task, turn: run.turn, ...routeScope(run), items: !run.task && (run.ask_receipt || knowledgeOnly(run.work)) ? run.work : [{ notice: 'limit' }], tries: run.tries, ...(run.again ? { again: true } : {}), ...(run.permissionRetry ? { permissionRetry: run.permissionRetry } : {}) });
      save(home, ctx.hubKey, d);
      log(`wake: ${a.label}: usage limit, resumes at ${clock(seen.limit + spread)}`);
      await report(ctx, agentId, a, 'paused_usage', { run: run.id, task: run.task, resumes_at: seen.limit + spread, ...(seen.failure === 'rate_limited' ? { problem: 'rate_limited' } : {}) });
      return;
    }
    // A refused tool does not repeat without a matching, newly granted permission. Other tasks keep their place.
    if (seen.failure === 'provider') log(`wake: ${a.label}: Hermes cannot use the model's provider, so the turn is not tried again (check hermes model, then run conclave repair)`);
    if (seen.failure === 'credentials') log(`wake: ${a.label}: the model credentials are missing or invalid (run hermes model once)`);
    if (seen.failure === 'model_unavailable') log(`wake: ${a.label}: the model is not served by its endpoint (the run failed); choose another model on the agent's page`);
    if (seen.denials > 0) {
      rememberPermission(a, run, seen);
      save(home, ctx.hubKey, d);
      log(`wake: ${a.label}: ${seen.denial?.tool ?? 'a tool'} needed approval; the turn ended`);
      const currentBinding = folderOf(ctx, a.label);
      const cause = refusalCause(seen.denial, seen.deniedFile, run.permissionScope);
      if (cause) log(`wake: ${a.label}: refused inside a verified work folder (${cause === 'shell_off' ? 'shell commands are off' : cause === 'protected_path' ? 'a protected path' : 'refused by the client'})`);
      const denial = seen.denial && currentBinding && !workPermissionControl(home, currentBinding).remote
        ? { ...seen.denial, remote_control: false, ...(cause ? { cause } : {}) } : seen.denial && cause ? { ...seen.denial, cause } : seen.denial;
      await report(ctx, agentId, a, 'needs_approval', { run: run.id, task: run.task, turn: run.turn, ...routeScope(run), session: run.session, denial });
      return;
    }
    const failed = seen.error || !seen.result;
    if (failed) log(`wake: ${a.label}: the turn ended with an error${typeof code === 'number' ? ` (exit code ${code})` : ''}${seen.errorLine ? `: ${seen.errorLine}` : seen.result ? '' : ' and no result'}`);
    // A turn that worked shows this profile is signed in again: the other agents held on it carry on.
    const back = !failed && run.provider === 'claude' ? Object.keys(d.agents).filter((id) => id !== agentId && !d.agents[id].run && d.agents[id].signed_out?.profile === (run.profile ?? '-')) : [];
    for (const id of back) delete d.agents[id].signed_out;
    save(home, ctx.hubKey, d); // the run is over on disk before anything is awaited
    // A retried run that failed is the last: nothing more is queued for its work. Whatever follows a retried run, or a failed Hermes run,
    // carries the mark, so no chain of runs earns a second retry.
    const spent = failed && !!run.again;
    const mark = run.again || (failed && run.provider === 'hermes') ? { again: true } : {};
    // A reset waits for the turn's end (reset.mjs): the next item starts a fresh session.
    const r = await resetIfIdle(home, ctx.hubKey, agentId, { turnRunning: () => false, closeSession: () => { const x = load(home, ctx.hubKey); if (x.agents[agentId]) { x.agents[agentId].sessions = {}; delete x.agents[agentId].inbox; save(home, ctx.hubKey, x); } } });
    if (r.state === 'done' && r.order) await sendResult({ home, hubKey: ctx.hubKey, hub: ctx.hub, auth: ctx.auth, request: req, log }, r.order, 'done', null);
    // Completion is the hub's word: does the agent still hold work on this task?
    let check = null;
    try { const c = await req(ctx.hub, 'POST', '/connector/v1/wake/check', { body: { agent_id: agentId,
      ...(run.task ? { task: run.task, ...routeScope(run) } : {}) }, headers: ctx.auth }); if (c.status === 200) check = c.json; } catch { /* unreachable: the next check-in decides */ }
    d = load(home, ctx.hubKey); a = d.agents[agentId]; // read again: a delivery may have saved while the check was out
    if (!a) return;
    // A resumed inbox session that did not run (the client could not resume it): forget it and run the same items once more, fresh.
    if (failedResume) delete a.inbox;
    if (failedResume && !spent) { a.queue.unshift({ order: null, ...askReceipt, task: null, items: run.work?.length ? run.work : [{ notice: 'retry' }], tries: run.tries, fresh: true, ...mark }); log(`wake: ${a.label}: the inbox session could not be resumed; it starts fresh`); }
    if (run.task && check && check.task_open === false) delete a.sessions[run.task]; // the task ended: its session is closed for good
    const unacted = !!check && (run.task ? check.held?.some((h) => h.task === run.task && h.phase === 'queued') : false);
    // Signed out: the work goes back to the head of the queue, and nothing of this agent starts before new work or a restart (drain).
    if (signedOut) {
      a.signed_out = { profile: run.profile ?? '-', at: now() };
      const items = [...(run.work?.length ? run.work : [{ notice: 'retry' }]), ...(run.late ?? [])].slice(0, 20);
      const over = !!(run.task && check && check.task_open === false);
      if (!over) a.queue.unshift({ order: null, ...askReceipt, held: true, task: run.task, turn: run.turn, ...routeScope(run), items, ...(run.reason ? { reason: run.reason } : {}), tries: run.tries, ...(run.again ? { again: true } : {}) });
      const next = check?.paused ? 'the team is paused, so nothing waits' : over ? 'the task has ended, so nothing of it waits' : 'the work waits, and is tried again when new work arrives or the connector restarts';
      log(`wake: ${a.label}: Claude Code is not signed in on this PC. As the user the connector runs as, run: ${signInFor(run)} (${next})`);
    }
    // Stop team: the hub paused the team, so nothing more starts; the waiting orders say why, and the turn that just ended was the last.
    if (check?.paused) {
      const paused = a.queue.splice(0);
      for (const w of paused) stageDelivery(d, w.order, 'failed', { reason: ORDER_REASONS.team_paused, code: 'team_paused' });
      save(home, ctx.hubKey, d);
      for (const w of paused) await publishDelivery(ctx, w.order);
      log(`wake: ${a.label}: the team is paused; the turn ended and nothing more starts`);
      await report(ctx, agentId, a, 'ended', { run: run.id, ...(signedOut ? { problem: 'claude_signed_out' } : {}) });
      return;
    }
    // A Hermes turn that failed is run once more, in a new session (that start ends any live gateway of the home first). Not when only a
    // person can fix the cause or the task has ended, and only on the hub's answer: a PC it disconnected starts nothing.
    const forAPerson = PERSON_ONLY.includes(seen.failure);
    const again = failed && !failedResume && run.provider === 'hermes' && !run.again && !!check && !(run.task && check.task_open === false) && !forAPerson;
    if (again) {
      if (run.task) delete a.sessions[run.task];
      if (run.inbox) delete a.inbox;
      const items = [...(run.work?.length ? run.work : [{ notice: 'retry' }]), ...(run.late ?? [])].slice(0, 20);
      a.queue.unshift({ order: null, ...askReceipt, task: run.task, turn: run.turn, ...routeScope(run), items, ...(run.reason ? { reason: run.reason } : {}), tries: run.tries, fresh: true, again: true });
      log(`wake: ${a.label}: the turn is run once more`);
    }
    // An item that reached the hub while the turn was ending was told "delivered" (the running turn takes it inline) but the turn may never have read it: when the hub still holds unconfirmed work, one more turn carries those items.
    const canFollowUp = !signedOut && !again && !spent && !forAPerson && !!check;
    const lateRequest = run.late?.some(requestItem);
    const hasRequest = lateRequest || run.work?.some((item) => requestItem(item) || item.notice === 'task_approved');
    const waitingRequest = check && (check.pending_requests ?? (lateRequest ? check.pending : 0)) > 0;
    if (canFollowUp && hasRequest && waitingRequest && (lateRequest || run.tries < MAX_RETRIES) &&
        !a.queue.some((w) => !w.task && w.items.some(requestItem))) {
      a.queue.push({ order: null, ...askReceipt, task: null, items: [{ notice: 'request' }], tries: MAX_RETRIES, ...mark });
      log(`wake: ${a.label}: an unread request remains; one more turn checks the request inbox`);
    }
    const lateWork = (run.late ?? []).filter((item) => !requestItem(item));
    const lateLeft = canFollowUp && lateWork.length && check.pending > (check.pending_requests ?? 0) && !unacted;
    if (lateLeft) { a.queue.push({ order: null, task: run.task && check.task_open !== false ? run.task : null, turn: run.turn, ...routeScope(run), items: lateWork, tries: MAX_RETRIES, ...mark }); log(`wake: ${a.label}: ${lateWork.length} item${lateWork.length === 1 ? '' : 's'} arrived as the turn ended; one more turn carries ${lateWork.length === 1 ? 'it' : 'them'}`); }
    if (unacted && !signedOut && !again && !spent && run.tries < MAX_RETRIES && !seen.error) a.queue.unshift({ order: null, task: run.task, turn: run.turn, ...routeScope(run), items: [{ notice: 'retry' }], tries: run.tries + 1, ...mark });
    else if (unacted && !signedOut && !again) log(`wake: ${a.label}: the turn ended and task ${run.task} still waits on it; the hub's deadline flags it`);
    save(home, ctx.hubKey, d);
    // The hub has no word of its own for the provider: it asks for the same step as refused credentials (run hermes model).
    const problem = signedOut ? 'claude_signed_out' : seen.failure === 'credentials' || seen.failure === 'provider' ? 'model_credentials' : seen.failure === 'model_unavailable' ? 'model_unavailable' : null;
    await report(ctx, agentId, a, 'ended', { run: run.id, ...(problem ? { problem } : {}) });
    if (gatewayEnded) await relayGone(ctx.hubKey, agentId);
    for (const id of back) {
      const x = load(home, ctx.hubKey).agents[id];
      if (!x || x.run) continue;
      await report(ctx, id, x, 'ended'); // its "not signed in" is over on the hub too
      await drain(ctx, id);
    }
    return true;
  }

  /**
   * Asks the Claude Code (and Codex) each woken agent would run whether it is signed in, at start and every SIGNIN_CHECK_MS (no model
   * call; signin.mjs). Signed out: the agent is held as after a signed-out turn and the hub hears `claude_signed_out`, so the console
   * says so before a wake fails. Signed in again: the hold and the hub's warning clear, and held work starts, with no restart.
   * One check per program and account profile. The result is kept for the connector's screen (signin.json).
   */
  // A test's stand-in program (deps.bin, deps.program) does not answer a status check: only deps.signIn checks there.
  const signIn = deps.signIn ?? (deps.bin || deps.program ? null : signInOf);
  function scheduleSignIn(ctx, { force = false } = {}) {
    if (!signIn || signInPending.has(ctx.hubKey)) return;
    const t = now();
    if (!force && t - (signInAt.get(ctx.hubKey) ?? 0) < SIGNIN_CHECK_MS) return;
    signInAt.set(ctx.hubKey, t);
    signInPending.add(ctx.hubKey);
    checkSignIn(ctx, t).catch((e) => log(`wake: the sign-in check failed (${e.message})`))
      .finally(() => signInPending.delete(ctx.hubKey));
  }

  async function checkSignIn(ctx, t) {
    let d = load(home, ctx.hubKey);
    const woken = (label) => { const b = folderOf(ctx, label); return !!b && wakeEnabled(home, b) && ['claude', 'codex'].includes(clientFor(b.provider).kind); };
    const unknown = Object.keys(ctx.section.agents ?? {}).filter((l) => !Object.values(d.ids).includes(l) && woken(l));
    if (unknown.length) { await labelOf(ctx, null, d); d = load(home, ctx.hubKey); }
    const profiles = new Map(), agents = [];
    for (const [agentId, label] of Object.entries(d.ids)) {
      const bind = folderOf(ctx, label);
      if (!bind || !wakeEnabled(home, bind)) continue;
      const provider = clientFor(bind.provider).kind;
      if (provider !== 'claude' && provider !== 'codex') continue;
      let prog = null, env = {};
      try { prog = program(provider, bind.path); env = runEnvironment(process.env, { ...runEnv(home, bind.path), ...(clientFor(provider).runEnv?.(bind.path) ?? {}) }, deps.env); } catch { /* said as missing */ }
      const key = `${provider}|${prog?.file ?? '-'}|${env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME ?? '-'}`;
      if (!profiles.has(key)) {
        const setting = !!readPathSetting(home, clientFor(provider).program.pathSetting ?? '');
        profiles.set(key, { provider, prog, env, setting });
      }
      agents.push({ agentId, label, bind, provider, key, profile: profileOf(home, bind.path) ?? '-' });
    }

    // A batch may have several account profiles. Bound subprocess use without delaying the connector's check-in or wake heartbeat.
    const entries = Array.from(profiles);
    const results = new Map();
    for (let i = 0; i < entries.length; i += 4) {
      const batch = await Promise.all(entries.slice(i, i + 4).map(async ([key, { provider, prog, env, setting }]) => {
        try { return [key, await signIn(provider, prog, env, { setting })]; }
        catch (e) { log(`wake: the ${provider} sign-in check failed (${e.message})`); return [key, null]; }
      }));
      for (const [key, result] of batch) if (result) results.set(key, result);
    }

    for (const { agentId, label, bind, provider, key, profile } of agents) {
      const r = results.get(key);
      if (!r) continue;
      if (provider !== 'claude' || (r.state !== 'signed_out' && r.state !== 'signed_in')) continue;
      const current = folderOf(ctx, label);
      if (!current || current.path !== bind.path || current.recorded_at !== bind.recorded_at || !wakeEnabled(home, current)) continue;
      if ((profileOf(home, current.path) ?? '-') !== profile) continue;
      const x = load(home, ctx.hubKey), a = agentOf(x, agentId, label);
      if (a.run) continue; // a running turn says how it went when it ends
      if (r.state === 'signed_out' && !a.signed_out) {
        a.signed_out = { profile, at: now(), checked: true };
        save(home, ctx.hubKey, x);
        log(`wake: ${a.label}: ${r.line}`);
        await report(ctx, agentId, a, 'ended', { problem: 'claude_signed_out' });
      } else if (r.state === 'signed_in' && a.signed_out) {
        delete a.signed_out;
        save(home, ctx.hubKey, x);
        log(`wake: ${a.label}: Claude Code is signed in again; held work goes on`);
        if (a.queue.length) await drain(ctx, agentId); else await report(ctx, agentId, a, 'ended');
      }
    }
    const checks = Array.from(results.values(), ({ provider, source, state, command, line }) => ({ provider, source, state, command, line }));
    try { saveSignIn(home, ctx.hubKey, t, checks); } catch (e) { log(`wake: the sign-in check could not be saved (${e.message})`); }
  }

  /** The command that signs in the Claude Code this run used: the program the wake starts, with its account profile's folder. For this PC's log only (it holds paths). */
  function signInFor(run) {
    let prog = null, env = {};
    try { prog = program(run.provider, run.folder); env = runEnv(home, run.folder); } catch { /* the plain command is said */ }
    return clientFor(run.provider).signInLine(prog, env.CLAUDE_CONFIG_DIR);
  }

  /** The relay under an ended gateway takes a moment to exit, and until then the agent looks "in use": waiting work waits for it here. */
  async function relayGone(hubKey, agentId) {
    const end = Date.now() + (deps.relayExitMs ?? RELAY_EXIT_MS);
    while (load(home, hubKey).agents[agentId]?.queue.length && Date.now() < end && runningAgents(home, hubKey).some((r) => r.agent_id === agentId)) await new Promise((resolve) => setTimeout(resolve, 200));
  }

  /** One explicitly authorized quick answer. Persist it before a possibly lost hub reply. */
  async function tryAnswer(ctx, agentId, a, work) {
    const receipt = work.order ?? work.receipt;
    if (!receipt || work.task || work.items.length !== 1 || !['request', 'plan_request'].includes(work.items[0].notice)) return 'fallback';
    let result = work.answer_pending;
    if (!result) {
      const bind = folderOf(ctx, a.label), folder = bind && canonicalFolder(bind.path);
      const client = bind && clientFor(bind.provider);
      if (!folder || !client || !['codex', 'claude'].includes(client.kind)) return 'fallback';
      const reply = await req(ctx.hub, 'POST', '/connector/v1/wake/answer-plan',
        { headers: ctx.auth, body: { agent_id: agentId, order: receipt } }).catch(() => null);
      const plan = reply?.status === 200 ? reply.json?.plan : null;
      if (typeof plan?.text !== 'string' || typeof plan.id !== 'string' || !Number.isSafeInteger(plan.attempt)) return 'fallback';
      const prog = program(client.kind, folder);
      if (!prog) return 'fallback';
      const chosen = await applyChosenModel(ctx, agentId, client, folder, a.label);
      if (chatOpen(ctx, agentId)) return 'wait';
      const state = load(home, ctx.hubKey), queued = state.agents[agentId]?.queue[0];
      if (!queued || (queued.order ?? queued.receipt) !== receipt) return 'wait';
      if (queued.answer_fallback) return 'fallback';
      const run = queued.answer_attempt ?? randomUUID();
      queued.answer_attempt = run;
      save(home, ctx.hubKey, state);
      const admission = await req(ctx.hub, 'POST', '/connector/v1/wake/admit', {
        headers: ctx.auth, body: { agent_id: agentId, order: receipt, run, answer_only: true },
      }).catch(() => null);
      if (admission?.status !== 200) return 'wait';
      if (admission.json?.state === 'stale') return 'stale_work';
      if (admission.json?.state === 'standard_wake') return 'fallback';
      if (!['admitted', 'unmetered'].includes(admission.json?.state)) return 'wait';
      if (!wakeEnabled(home, bind) || chatOpen(ctx, agentId)) {
        const latest = load(home, ctx.hubKey), head = latest.agents[agentId]?.queue[0];
        if (head?.answer_attempt === run) { delete head.answer_attempt; save(home, ctx.hubKey, latest); }
        if (admission.json.state === 'admitted') await settleSoon(ctx, agentId, run, null, true);
        return 'wait';
      }
      const env = runEnvironment(process.env, { ...runEnv(home, folder), ...(client.runEnv?.(folder) ?? {}) }, deps.env);
      let seen = {};
      const observe = text => { seen = readRunOutput(text, now()); };
      const answer = await runAnswer({ home, client: client.kind, program: prog, model: chosen?.model ?? null, text: plan.text, env, observe }).catch(() => null);
      const d = load(home, ctx.hubKey), head = d.agents[agentId]?.queue[0];
      const current = head && (head.order ?? head.receipt) === receipt;
      if (current) {
        if (answer) {
          result = { agent_id: agentId, order: receipt, request_id: plan.id, attempt: plan.attempt, answer };
          head.answer_pending = result;
        } else head.answer_fallback = true;
        save(home, ctx.hubKey, d);
      }
      countRun(ctx, agentId, { id: run, provider: client.kind, folder, model: chosen?.model, budget: admission.json.state === 'admitted' }, seen);
      if (!current) return 'wait';
      if (!answer) return 'fallback';
    }
    const saved = await req(ctx.hub, 'POST', '/connector/v1/wake/answer-result', { headers: ctx.auth, body: result }).catch(() => null);
    if (saved?.status === 200 && saved.json?.ok === true) return 'answered';
    return [404, 409].includes(saved?.status) ? 'stale_work' : 'wait';
  }

  /** Starts the next waiting work of an agent, if it may run now. Reads the state itself. */
  async function drain(ctx, agentId) {
    const key = `${ctx.hubKey}|${agentId}`;
    const d = load(home, ctx.hubKey), a = d.agents[agentId];
    if (!a || a.run || starting.has(key) || ending.has(key) || !a.queue.length) return;
    const bind = folderOf(ctx, a.label);
    if (!bind) return;
    const enabled = wakeEnabled(home, bind), settings = wakeSettings(home);
    if (!enabled && (settings.paused || !settings.open_chat)) return;
    // A person opened this agent's chat while the item waited behind a turn: a chat they have open is never taken over (connector.md, "The wake"). Every waiting item is held as chat_in_use: kept for the prompt hook and the screen, its order reported failed.
    if (chatOpen(ctx, agentId) && !a.queue[0].answer_pending) {
      const head = a.queue[0];
      if (head.order && !head.reason && settings.open_chat && broker?.hasListener?.(ctx.hubKey, agentId)) {
        starting.add(key);
        try { await openChat(ctx, agentId, a.label, head); }
        finally { starting.delete(key); }
        return true;
      }
      const held = a.queue.splice(0);
      for (const w of held) {
        keepForRetry(a, w);
        stageDelivery(d, w.order, 'failed', { reason: ORDER_REASONS.chat_in_use, code: 'chat_in_use' });
      }
      save(home, ctx.hubKey, d);
      for (const w of held) {
        recordDelivery(home, ctx.hubKey, { payload: { agent_id: agentId, items: w.items?.length ? w.items : [{ notice: 'message' }] } });
        await publishDelivery(ctx, w.order);
      }
      log(`wake: ${a.label}: a chat is open, so ${held.length} waiting item${held.length === 1 ? '' : 's'} were held and no run started`);
      return true;
    }
    if (!enabled || a.signed_out) return;
    const until = pausedUntil(d, bind);
    if (until) { await report(ctx, agentId, a, 'paused_usage', { resumes_at: until }); return; }
    let next = a.queue[0];
    const scopes = byTask(next.items);
    if (scopes.length > 1) {
      // Older hubs and connector state can hold a mixed batch. Persist each continuation before acknowledging
      // the original order, and start each scoped task under its own file grant.
      a.queue.splice(0, 1, ...scopes.map((scope, index) => ({ ...next, ...scope, order: index ? null : next.order,
        receipt: next.receipt ?? next.order })));
      save(home, ctx.hubKey, d);
      next = a.queue[0];
    }
    let started;
    starting.add(key);
    try {
      const fast = await tryAnswer(ctx, agentId, a, next);
      if (fast === 'wait') return;
      if (fast === 'answered') {
        const current = load(home, ctx.hubKey), agent = current.agents[agentId];
        agent.queue.shift();
        stageDelivery(current, next.order, 'done', null);
        save(home, ctx.hubKey, current);
        await publishDelivery(ctx, next.order);
        return true;
      }
      started = fast === 'stale_work' ? fast : await startTurn(ctx, agentId, a, next);
    } finally { starting.delete(key); }
    if (typeof started === 'string') {
      const current = load(home, ctx.hubKey), agent = current.agents[agentId];
      agent.queue.shift(); // the reserved head was not started
      if (started === 'permission_wait' && next.permissionRetry) {
        agent.permissions = [...(agent.permissions ?? []), { ...next.permissionRetry, checkAfter: now() + 60_000 }];
      }
      const code = started;
      stageDelivery(current, next.order, 'failed', { reason: code === 'stale_work' ? 'The work changed or finished before launch.' : ORDER_REASONS[code], code });
      save(home, ctx.hubKey, current);
      await publishDelivery(ctx, next.order);
      return true;
    }
    if (!started) return;
    await Promise.all([report(ctx, agentId, started, 'running'), publishDelivery(ctx, next.order)]);
    return true;
  }

  /** A denial itself never queues a wake. Only a matching local grant can move it to the ordinary queue. */
  async function retryAfterPermission(ctx, agentId) {
    const key = `${ctx.hubKey}|${agentId}`;
    const d = load(home, ctx.hubKey), a = d.agents[agentId];
    if (!a?.permissions?.length || a.run || a.queue.length || a.signed_out || starting.has(key) || ending.has(key)) return;
    const binding = folderOf(ctx, a.label);
    if (!binding || !wakeEnabled(home, binding) || pausedUntil(d, binding) || chatOpen(ctx, agentId)) return;
    const at = now();
    const pending = a.permissions.filter(hold => at - hold.at < PERMISSION_RETRY_MAX_MS &&
      a.sessions[hold.task]?.id === hold.session && samePermissionBinding(binding, hold));
    const next = pending.find(hold => (hold.checkAfter ?? 0) <= at && permissionGranted(binding, hold));
    if (!next && pending.length === a.permissions.length) return;
    a.permissions = pending.filter(hold => hold !== next);
    if (next) a.queue.push({ order: null, task: next.task, turn: next.turn, ...routeScope(next),
      items: [{ notice: 'retry', task: next.task }], tries: MAX_RETRIES, permissionRetry: next });
    save(home, ctx.hubKey, d);
    if (next) await drain(ctx, agentId);
  }

  /** Items kept after `chat_in_use` are offered again once nothing runs for the agent; those older than RETRY_MAX_MS are dropped (the hub still shows why they were not delivered). */
  async function retryHeld(ctx, agentId) {
    const d = load(home, ctx.hubKey), a = d.agents[agentId];
    if (!a?.retry?.length || a.run) return;
    const live = a.retry.filter((r) => now() - r.at < RETRY_MAX_MS);
    if (live.length < a.retry.length) log(`wake: ${a.label}: ${a.retry.length - live.length} refused item(s) were not offered again (older than ${RETRY_MAX_MS / 60_000} minutes)`);
    if (!live.length) { delete a.retry; save(home, ctx.hubKey, d); return; }
    if (chatOpen(ctx, agentId)) { a.retry = live; save(home, ctx.hubKey, d); return; }
    delete a.retry;
    for (const r of live) a.queue.push({ order: null, task: r.task, items: r.items, ...(r.reason ? { reason: r.reason } : {}), ...used(r), since: r.at });
    save(home, ctx.hubKey, d);
    log(`wake: ${a.label}: the chat is free again; ${live.length} refused item${live.length === 1 ? '' : 's'} are offered again`);
    await drain(ctx, agentId);
  }

  /**
   * Into the open chat: the relay posts one fixed line and answers how it went. A started turn answers the order `done`
   * (`open_session`); anything else holds the items for the chat's next prompt and answers `chat_in_use`, as without it.
   */
  async function openChat(ctx, agentId, label, work) {
    const line = deliveryLine(work.items) ?? deliveryLine([{ notice: 'unknown' }]);
    let outcome = 'failed';
    try { outcome = await broker.nudge(ctx.hubKey, agentId, line); } catch { /* held below */ }
    log(`wake: ${label}: open chat ${outcome === 'turn_started' ? 'started a turn for the waiting work' : `did not start a turn (${outcome}); the work shows at its next message`}`);
    const d = load(home, ctx.hubKey), a = agentOf(d, agentId, label);
    if (a.queue[0]?.order !== work.order) return;
    a.queue.shift();
    if (outcome === 'turn_started') stageDelivery(d, work.order, 'done', { code: 'open_session' });
    else {
      keepForRetry(a, work);
      recordDelivery(home, ctx.hubKey, { payload: { agent_id: agentId, items: work.items } });
      stageDelivery(d, work.order, 'failed', { reason: ORDER_REASONS.chat_in_use, code: 'chat_in_use' });
    }
    save(home, ctx.hubKey, d);
    await publishDelivery(ctx, work.order);
  }

  /** Not delivered now: the item is kept for the local screen and the prompt hook (deliveries.mjs), and the order says why. */
  const held = (hubKey, order, code, reason) => { recordDelivery(home, hubKey, order); return { state: 'failed', code, reason }; };

  const api = {
    /**
     * A `deliver` order (reason item, team_start, resume, write_handout; a reset is reset.mjs's). Returns what the worker reports for it:
     * `{state: 'done'}` (a turn started, or the running turn takes the item as a notice), `{state: 'failed', code, reason}`, or
     * `{state: 'open'}` (the order stays open: it waits behind another task or a usage pause, and is reported when it starts), or
     * `{state: 'reported'}` (the wake already reported it).
     */
    async onDeliver(ctx, order, reasons) {
      hubs.set(ctx.hubKey, ctx);
      const p = order.payload, agentId = p.agent_id;
      const key = `${ctx.hubKey}|${agentId}`;
      if (load(home, ctx.hubKey).deliveryResults?.[order.id]) {
        await publishDelivery(ctx, order.id);
        return { state: 'reported' };
      }
      const label = await labelOf(ctx, agentId, load(home, ctx.hubKey));
      const d = load(home, ctx.hubKey); // after the await
      // No label: the agent's key on this PC is not one the hub accepts (replaced or revoked), or it was never set up here. Say which.
      if (!label) return held(ctx.hubKey, order, 'agent_unknown', keyRefused.get(ctx.hubKey)?.size ? reasons.agent_key_refused : reasons.agent_unknown);
      if (!folderOf(ctx, label)) return held(ctx.hubKey, order, 'agent_unknown', reasons.agent_unknown);
      const a = agentOf(d, agentId, label);
      a.label = label;
      const settings = wakeSettings(home);
      const enabled = wakeEnabled(home, folderOf(ctx, label));
      const canNudge = (!p.reason || p.reason === 'item') && settings.open_chat && broker?.hasListener?.(ctx.hubKey, agentId);
      if (!enabled && (settings.paused || !canNudge || a.run)) return held(ctx.hubKey, order, 'wake_held', reasons.wake_held);
      if (a.queue.some((work) => work.order === order.id)) return { state: 'open' };
      if (p.agent_msg) {
        if (!settings.agent_messages || now() - a.cap_at < WAKE_CAP_MS) return held(ctx.hubKey, order, 'wake_held', reasons.wake_held);
      }
      const task = p.items.find((i) => i.task)?.task ?? null;
      const reason = p.reason && p.reason !== 'item' ? p.reason : undefined;
      const askWake = p.items.some(requestItem);
      const scopedWake = askWake || p.items.some((i) => i.notice === 'status_request');
      const scopes = byTask(p.items);
      if (a.run && reason) {
        // A reason order is a turn of its own (one check-in, the handout, the resume): it waits for the running turn to end.
        a.queue.push({ order: order.id, task: null, items: [], reason, tries: 0 });
        save(home, ctx.hubKey, d);
        await report(ctx, agentId, a, 'waiting', { waiting_on: a.run.task ?? undefined });
        return { state: 'open' };
      }
      if (a.run) {
        // The running turn gets the item as the hub's inline notice; an item for another task waits behind it.
        // Ask and status receipts have their own team for admission, even while the coordinator is already running.
        if (!scopedWake && scopes.length < 2 && (!task || task === a.run.task)) {
          // Taken inline by the running turn, if it still reads: remembered, so the end of the turn checks that the hub's work was seen.
          a.run.late = distinctItems([...(a.run.late ?? []), ...p.items]).slice(-20);
          save(home, ctx.hubKey, d);
          return { state: 'done' };
        }
        // A running inbox can still read this Ask. Its separately admitted follow-up is the one extra inbox turn.
        a.queue.push({ order: order.id, task, items: p.items, tries: askWake && a.run.inbox ? MAX_RETRIES : 0 });
        save(home, ctx.hubKey, d);
        await report(ctx, agentId, a, 'waiting', { waiting_on: a.run.task ?? undefined });
        return { state: 'open' };
      }
      if (!starting.has(key) && !ending.has(key) && chatOpen(ctx, agentId)) {
        // A chat is open for the agent: no second session. Its relay is asked to post the prompt hook's fixed line into it
        // (openchat.mjs, docs/connector.md "Into the open chat"); the order is answered once the relay says how that went.
        if (canNudge) {
          a.queue.push({ order: order.id, task, items: p.items, tries: 0 });
          if (p.agent_msg) a.cap_at = now();
          save(home, ctx.hubKey, d);
          await drain(ctx, agentId);
          return { state: load(home, ctx.hubKey).agents[agentId]?.queue.some(w => w.order === order.id) ? 'open' : 'reported' };
        }
        keepForRetry(a, { task, items: p.items, reason, receipt: order.id });
        save(home, ctx.hubKey, d);
        return held(ctx.hubKey, order, 'chat_in_use', reasons.chat_in_use);
      }
      const bind = folderOf(ctx, label);
      const until = bind ? pausedUntil(d, bind) : null;
      // New work is the one new try of an agent held because Claude Code was signed out; it joins the held work of the same task,
      // unless that already answers an order (a try that could not start): each order is reported once.
      delete a.signed_out;
      const first = a.queue[0];
      if (!scopedWake && !starting.has(key) && first?.held && !first.order && !first.reason && !reason
          && !first.items.some((i) => i.notice === 'status_request' || requestItem(i)) && first.task === task && scopes.length === 1) {
        const merged = distinctItems([...first.items, ...p.items]);
        delete first.turn; // The new explicit order is validated against its own current task turn.
        delete first.route_epoch;
        delete first.receipt;
        Object.assign(first, { order: order.id, items: merged.slice(0, 20) });
        if (merged.length > 20) a.queue.splice(1, 0, { order: null, task, items: merged.slice(20), tries: first.tries });
      }
      else a.queue.push({ order: order.id, task, items: p.items, ...(reason ? { reason } : {}), tries: 0 });
      if (p.agent_msg) a.cap_at = now();
      save(home, ctx.hubKey, d);
      if (until) { await report(ctx, agentId, a, 'paused_usage', { resumes_at: until }); return { state: 'open' }; }
      const reported = await drain(ctx, agentId);
      // drain reports the order done itself when the turn starts; otherwise it stays open and is tried again at the next check-in.
      return { state: reported && !load(home, ctx.hubKey).agents[agentId]?.queue.some(w => w.order === order.id) ? 'reported' : 'open' };
    },

    async grantWorkFolder(ctx, { agent_id, team_id, folder, expires_at, mode, coordinator, approver }) {
      const label = await labelOf(ctx, agent_id, load(home, ctx.hubKey));
      const binding = label && folderOf(ctx, label);
      if (expires_at <= now() || expires_at - now() > 120_000) return 'grant_expired';
      if (!binding || (binding.team && binding.team !== team_id) || (binding.agent_id && binding.agent_id !== agent_id)
        || clientFor(binding.provider).kind !== 'claude') return 'delegation_disabled';
      return grantDelegatedWorkFolder(home, binding, folder, mode, { coordinator, approver, team: team_id });
    },

    async checkWorkAccess(ctx, { agent_id, folder_digest, team_id }) {
      const label = await labelOf(ctx, agent_id, load(home, ctx.hubKey));
      const binding = label && folderOf(ctx, label);
      const folder = binding && canonicalFolder(binding.path);
      if (!folder) return 'folder_missing';
      if (!wakeEnabled(home, binding)) return 'wake_disabled';
      // The folder the hub means: the agent's own or one the PC user approved for it on the connector screen (workaccess.mjs).
      const target = folderForDigest(home, binding, folder_digest);
      if (!target) return 'folder_mismatch';
      if (clientFor(binding.provider).kind !== 'claude') return 'work_provider_unsupported';
      try { if (!program('claude', folder)) return 'work_runtime_unavailable'; } catch { return 'work_runtime_unavailable'; }
      const written = await probeWrite(target);
      return written === 'files_allowed' && commandsOn(home, binding, team_id) ? 'files_and_commands_allowed' : written;
    },

    /** Each check-in: finds runs that ended (including ones this process did not start), heartbeats, resumes paused work. */
    async tick(ctx) {
      hubs.set(ctx.hubKey, ctx);
      await publishDeliveries(ctx);
      if (ctx.wakeBudget) await flushSettlements(ctx);
      scheduleSignIn(ctx);
      for (const agentId of Object.keys(load(home, ctx.hubKey).agents)) {
        // Each agent is read fresh: what an earlier agent's finish or drain saved (or a delivery during its awaits) is on disk.
        const d = load(home, ctx.hubKey), a = d.agents[agentId];
        if (!a) continue;
        if (a.run) {
          if (!sameProcess(a.run)) { await finish(ctx, agentId); continue; }
          try { a.run.activity = Math.max(a.run.began, statSync(a.run.out).mtimeMs); } catch { /* no output yet */ }
          save(home, ctx.hubKey, d);
          await report(ctx, agentId, a, 'running', {});
        } else if (a.queue.length) await drain(ctx, agentId);
        else if (a.retry?.length) await retryHeld(ctx, agentId);
        else if (a.permissions?.length) await retryAfterPermission(ctx, agentId);
      }
    },

    /** After a connector restart: a recorded run is taken up again only if the same process (id and start time) is still alive. */
    async adopt(ctx) {
      hubs.set(ctx.hubKey, ctx);
      await publishDeliveries(ctx);
      const d = load(home, ctx.hubKey);
      // A restart is a person's act or an update's: each agent held because Claude Code was signed out gets one new try.
      const released = Object.keys(d.agents).filter((id) => d.agents[id].signed_out);
      for (const id of released) delete d.agents[id].signed_out;
      if (released.length) save(home, ctx.hubKey, d);
      for (const [agentId, a] of Object.entries(d.agents)) {
        if (!a.run) continue;
        if (sameProcess(a.run)) {
          markLaunch(ctx, a.run.folder, a.run.budget?.task_token === true ? a.run.id : null, a.run.access);
          watchBudget(ctx, agentId, a.run);
          log(`wake: ${a.label}: a running turn was taken up again`);
          await report(ctx, agentId, a, 'running');
        }
      }
      // A released agent with nothing to try would show "not signed in" on the hub until new work: it is cleared, and the next run says so again if it still is.
      for (const id of released) {
        const x = load(home, ctx.hubKey).agents[id];
        if (x && !x.run && !x.queue.length) await report(ctx, id, x, 'ended');
      }
      // Start checking immediately without holding up orders or wake heartbeats.
      scheduleSignIn(ctx, { force: true });
    },

    /** The operator's Stop: ends the run (whole process tree) and records it as stopped; the session is kept. */
    async stop(ctx, agentId, expectedRun, problem) {
      const d = load(home, ctx.hubKey), a = d.agents[agentId];
      if (!a?.run || (expectedRun && expectedRun !== a.run.id)) return false;
      const run = a.run;
      if (!sameProcess(run)) { await finish(ctx, agentId); return false; }
      if (kill(run.pid) === false) throw new Error('The connector could not stop the running process.');
      unwatch(run);
      releaseRun(ctx, a, run);
      // A new session is recorded with what it was started with, only if the next turn can resume it: by its id, which Codex names in
      // the run's output as it starts, or by its title where the client finds a session by that (Hermes).
      const seen = readRun(run.out, now());
      if (run.budget) countRun(ctx, agentId, run, seen, problem === 'team_budget');
      const id = seen.session ?? run.session;
      if (run.task && (id || clientFor(run.provider).resumesByTitle)) a.sessions[run.task] = { id, at: now(), ...sessionFacts(run), ...routeScope(run), ...(run.title ? { title: run.title } : {}) };
      // A Stop keeps a thread the client already named, also for an inbox run (no task): endRun's rule for a fresh Codex thread that never
      // started a turn does not apply, since a stopped run is not finished there (a.run is cleared here first).
      else if (!run.task && run.inbox && id) a.inbox = { id, at: now(), ...sessionFacts(run) };
      a.run = null;
      save(home, ctx.hubKey, d);
      log(`wake: ${a.label}: ${problem === 'team_budget' ? 'the run reached its team budget' : problem ? 'the run ended after a connector restart without its work file grant' : 'the run was stopped by the operator'}`);
      await report(ctx, agentId, a, 'stopped', { run: run.id, task: run.task, turn: run.turn, ...routeScope(run), ...(problem ? { problem } : {}) });
      return true;
    },

    /** For tests and the local screen. */
    state: (hubKey) => load(home, hubKey),
    finishAll: () => finishing,
  };
  /**
   * The hub refused to renew a run's turn token (a pause, a lockdown or a suspended key): a run the wake started in that folder is
   * ended. Returns whether there was one; a chat opened by hand is not the wake's to stop.
   */
  api.stopFolder = async (folder, hubKey) => {
    const ctx = hubs.get(hubKey);
    if (!ctx) return false;
    for (const [agentId, a] of Object.entries(load(home, hubKey).agents)) if (a.run && pathKey(a.run.folder) === pathKey(folder)) return api.stop(ctx, agentId);
    return false;
  };
  return api;
}
