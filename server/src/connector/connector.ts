/**
 * The hub's side of the Conclave connector (docs/connector.md, "Hub route contract"): the connector's check-in, PC status,
 * the setup timeline, PC actions (stored orders the connector fetches), Disconnect's states and receipt credential,
 * connector versions, the messages a PC reports shown, and usage. A value no connector has reported is null (Unknown).
 * Nothing here runs on a PC: an order waits until the connector fetches it.
 */
import { posix, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { WakeBudget, type WakeCounters } from './wakeBudget.js';
import { CLIENT_SETUP, SOLO_ORDER_WAIT_MS, SoloJobs, soloResult } from './soloJobs.js';
import { reportedWorkClient, type WorkDestination } from './workDestination.js';
export { DESTINATION_RE } from './workDestination.js';
import type { Requests } from '../teams/requests.js';
import type { Teams } from '../teams/teams.js';
import type { Audit, Actor } from '../audit/audit.js';
import { hmacHex, randomToken, safeEqualHex, sha256Hex } from '../util/crypto.js';
import { KeyError } from '../keys/keys.js';
import type { Keys, RunAccess } from '../keys/keys.js';
import { screenPackResult } from '../checkout/packs.js';
import type { LeakGuard } from '../guard/leakGuard.js';
import type { Handovers } from '../keys/handover.js';
import { scrub } from '../audit/scrub.js';
import { Streams } from './stream.js';
import { CHANNEL_EVENT_MS } from '../teams/teams.js';
import { OFFLINE_ALERT, OFFLINE_ALERT_MS, expected, waitingTurns } from './offlineWork.js';
import { NO_CONTRIBUTIONS, type Contributions, type OrderKindSpec } from '../modules/contributions.js';

export const ONLINE_MS = 90_000;
/** A fetched order with no result this long after it was fetched expires, so it never blocks its kind for good. */
export const FETCHED_TTL_MS = 24 * 60 * 60_000;
export const ORDER_TTL_MS = 24 * 3600_000;
const OPEN_CONSOLE_TTL_MS = 60_000;
const OPEN_CONSOLE_VERSION = '1.0.10';
const WORK_ACCESS_WAIT_MS = 12_000;
/** The first connector whose woken Claude runs edit with their own tools in approved folders, shell off unless turned on. */
const NATIVE_EDITS_VERSION = '1.0.20';
export const WORK_GRANT_CODES = ['granted', 'delegation_disabled', 'remote_control_disabled', 'operator_required', 'max_security_enabled', 'outside_delegated_root', 'too_many_work_folders', 'grant_expired'] as const;
export const WORK_ACCESS_CODES = ['wake_disabled', 'folder_missing', 'folder_mismatch', 'unmanaged_permissions', 'files_allowed', 'files_and_commands_allowed',
  'work_provider_unsupported', 'work_runtime_unavailable', 'work_read_only', 'work_storage_full'] as const;
export const DISCONNECT_TTL_MS = 7 * 86400_000;
export const VERSION_RE = /^\d+\.\d+\.\d+(-[a-z0-9.]+)?$/;
/**
 * Why a connector did not update, in the operator's words: the fixed reason codes of deploy/client/connector/update.mjs. The hub keeps
 * its own sentences, so nothing the PC sends is shown as text. TRUST_REFUSALS are the ones where a file did not match the signed release.
 */
export const UPDATE_REFUSALS: Record<string, string> = {
  unsigned: 'The release has no signature.',
  unknown_key: 'The release is signed by a key the connector does not carry.',
  bad_signature: 'The release signature does not match: a file was changed after it was signed.',
  manifest_invalid: 'The release manifest is not valid.',
  version_mismatch: 'The release is for another version than the one approved.',
  wrong_platform: 'The release is not built for this PC\'s platform.',
  bundle_mismatch: 'The downloaded files do not match the signed release.',
  bundle_invalid: 'The downloaded bundle is not valid.',
  bundle_path: 'The bundle names a file outside the connector.',
  downgrade: 'The version is not above the one the PC runs.',
  not_approved: 'The version is not approved on this hub.',
  old_node: 'The PC\'s Node.js is too old for the connector.',
  new_needs_node: 'The new version needs a newer Node.js than the PC has.',
  self_test_failed: 'The new version did not start, so the PC stays on the current one.',
  not_published: 'The release files are neither on this hub nor on the Releases page.',
  download_failed: 'The release files could not be downloaded.',
  no_release_source: 'The connector knows no place to download the release from.',
};
export const TRUST_REFUSALS = new Set(['unsigned', 'unknown_key', 'bad_signature', 'manifest_invalid', 'version_mismatch', 'bundle_mismatch', 'bundle_invalid', 'bundle_path']);
export const updateRefusalLine = (reason: string | null | undefined): string => (reason && UPDATE_REFUSALS[reason]) || 'The update failed.';
const RECEIPT_RE = /^ah_dsc_([a-z2-7]{12})_([a-z2-7]{32})$/;
import { CLIENTS } from '../clients.js';
export { CLIENTS };
/** What a PC may report about its own agents; Waiting for approval and Ready to open are the hub's states. */
export const PC_REPORTED = ['open', 'repair_connection', 'chat_in_use'] as const;

/** What the console shows of the account profile a PC reported for a running agent: its name, that it is hidden, or nothing. */
export type PcProfile = { name: string } | { hidden: true } | null;
export const pcProfileOf = (a: { profile?: unknown; profile_hidden?: unknown } | undefined): PcProfile =>
  typeof a?.profile === 'string' && a.profile ? { name: a.profile } : a?.profile_hidden === true ? { hidden: true } : null;
/** At most this many versions wait for approval because PCs reported them. */
export const MAX_PENDING_REPORTED = 5;
export const ACTION_KINDS = ['check', 'restore', 'update', 'open_console'] as const;
export type OrderResultRejection = 'invalid_envelope' | 'invalid_result' | 'contains_key' | 'result_conflict' | 'order_unavailable';
/**
 * Notices that need a turn of their agent: only these make a delivery order. Everything else is shown at the next turn and
 * starts none: a directive change, a pause, a question asked or answered that the coordinator only hears about
 * (`decision_asked`, `decision_update`), a task waiting for the administrator's approval (`task_awaiting_approval`), and a
 * resume for a member with no live task (`team_resumed_note`). Core's notices; a loaded module names its own (modules/contributions.ts).
 */
export const TURN_NOTICES = new Set(['task_assigned', 'changes_requested', 'review_requested', 'decision', 'task_accepted', 'task_opened', 'team_resumed', 'plan_request', 'task_approved', 'task_blocked', 'task_unblocked', 'task_released', 'task_question', 'standby_stop', 'standby_resumed', 'status_request', 'decision_needs_info', 'request']);
for (const kind of ['task_access_refused', 'task_undelivered', 'task_overdue', 'blueprint_clarified', 'budget_handoff', 'item_answered', 'item_asked']) TURN_NOTICES.add(kind);
/**
 * The answer to something the agent itself asked for and may be waiting on: an access request, approved or denied, and a
 * recruit request, approved or denied. Each goes to the requester alone, so each wakes it (docs/connector.md, "Delivery
 * orders"), and Wake again may send one that is still unconfirmed when no task or request waits.
 */
export const DECISION_NOTICES: readonly string[] = ['access_decision', 'recruit_decision'];
for (const kind of DECISION_NOTICES) TURN_NOTICES.add(kind);
/**
 * Blueprint notices that ask the agent to act (docs/blueprint.md, Notices): a re-plan to rewrite and submit, or one sent back or
 * out of date (`replan_requested`), and a proposal to act on (`bp_proposal_action`: a member's decision to accept, an answered
 * question to record, a fresh proposal asked for, a stale one). Each wakes the agent. Their information-only twins,
 * `replan_update` and `bp_proposal`, never do.
 */
export const BLUEPRINT_TURN_NOTICES: readonly string[] = ['replan_requested', 'bp_proposal_action'];
for (const kind of BLUEPRINT_TURN_NOTICES) TURN_NOTICES.add(kind);
/**
 * The operator's requests to an agent (Ask for an update, more detail on a question) wake a connector older than
 * NOTICE_NATIVE_FROM as one of the kinds it takes: the agent reads the request itself in its notice. Up to 1.0.10 a PC refuses a
 * whole order with one kind it does not know; from 1.0.11 it knows these two and wakes for any other in general words.
 */
export const NOTICE_WIRE: Record<string, string> = { status_request: 'plan_request', decision_needs_info: 'decision', request: 'plan_request',
  task_access_refused: 'plan_request', task_undelivered: 'plan_request', task_overdue: 'plan_request',
  blueprint_clarified: 'plan_request', budget_handoff: 'plan_request', item_answered: 'plan_request', item_asked: 'plan_request',
  access_decision: 'plan_request', recruit_decision: 'plan_request', replan_requested: 'plan_request', bp_proposal_action: 'plan_request' };
export const NOTICE_NATIVE_FROM = '1.0.11';
/** A fetched order is handed out again when its last hand-out is this old and no result has come. */
export const REHAND_MS = 2 * 60_000;
/** What a delivery order's result may say when no turn started. */
export const WAKE_QUIET_MS = 30 * 60_000;
/** Why a woken run could not go on, in fixed words: the model ones come from Hermes runs, `claude_signed_out` from Claude Code runs. */
export const WAKE_PROBLEMS = ['model_credentials', 'rate_limited', 'model_unavailable', 'claude_signed_out', 'work_scope_lost', 'team_budget'] as const;
/** Why a background run was refused a step inside its verified work folder (wake.mjs refusalCause). */
export const REFUSAL_CAUSES = ['shell_off', 'protected_path', 'other'] as const;
export const WAKE_STATES = ['running', 'waiting', 'paused_usage', 'needs_approval', 'ended', 'stopped'] as const;
/** The states of a run that still lives, which Stop can end. */
const WAKE_LIVE: readonly string[] = ['running', 'waiting', 'paused_usage'];
const WAKE_ORDER = "(state IN ('running','waiting','paused_usage')) DESC, updated_at DESC, machine_id";
type WakeRunRow = {
  agent_id: string; machine_id: string; state: string; run_id: string | null; task_id: string | null;
  session_id: string | null; waiting_on: string | null; started_at: number | null; last_activity_at: number | null;
  resumes_at: number | null; problem: string | null; updated_at: number;
};
const RETIRED_WAKE_ATTEMPTS = 64;
export const DELIVER_REASONS = ['pc_offline', 'chat_in_use', 'wake_held', 'agent_unknown'] as const;
interface DeliveryItem { notice: string; task?: string; turn?: string; route_epoch?: number; request?: { id: string; attempt: number } }
/** Where a delivered item went (docs/connector.md, Delivery orders): a run the wake started, or the chat that was already open. */
export const DELIVER_VIA = ['new_session', 'open_session'] as const;
/**
 * The oldest connector that takes each order kind the hub added after 0.9.3 (docs/connector.md, "Delivery orders"). A PC whose
 * reported version is older is never handed such an order: it waits on the hub, and its items read "connector too old".
 */
export const ORDER_MIN_VERSION: Record<string, string> = { deliver: '0.9.4', release: '1.0.6', transfer_key: '1.0.6', pack: '1.0.6' };
/** Core's order kinds; a loaded module adds its own (modules/contributions.ts), and an order of a kind neither has is handed to no PC. */
export const CORE_ORDER_KINDS: readonly string[] = ['check', 'restore', 'update', 'disconnect', 'deliver', 'release', 'transfer_key', 'pack', 'container_work'];
/** The fields of core's own check-in answer; a module adds others (modules/contributions.ts, `checkIn`). */
export const CHECK_IN_FIELDS: readonly string[] = ['ok', 'orders', 'ignored_agents', 'handovers', 'measure_only', 'short_logins'];
/** The hub's own orders of a transfer's Soul and data members (docs/checkout.md §2.2): long, ended with their checkout, never by the clock. */
export const PACK_KINDS = ['transfer_key', 'pack'] as const;
export type PackKind = (typeof PACK_KINDS)[number];
/** Kinds an older connector refuses as unknown: they also wait while the PC has reported no version (takes). */
export const CONTRIBUTED_CORE_ORDER_KINDS: ReadonlySet<string> = new Set(['container_work']);
const NEEDS_VERSION = new Set(['release', 'transfer_key', 'pack', 'container_work']);
/** One release order names at most this many agents (docs/connector.md, "PC actions"). */
export const RELEASE_MAX = 200;
/** Why a release kept an agent's folder: fixed words, never free text (docs/checkout.md §8). */
export const RELEASE_KEPT = ['cleanup_off', 'not_created_here', 'unmerged_work', 'ignored_files', 'in_use', 'not_bound'] as const;
/**
 * The oldest connector that accepts each kind of item the connector learned after delivery orders (docs/connector.md,
 * "Delivery orders"). A connector refuses a whole order with a kind it does not know, so a PC that is older, or never
 * reported a version, gets no order for such an item: the notice waits for the agent's next turn.
 */
export const NOTICE_MIN_VERSION: Record<string, string> = { task_released: '1.0.4', task_question: '1.0.4', standby_stop: '1.0.6', standby_resumed: '1.0.6' };
/** A reach order (see the optional module documentation) is short: it expires this long after it was made if not fetched, and as long again if fetched with no result. */
export const REACH_TTL_MS = 60_000;
/** One reach order checks at most this many machines. */
export const REACH_MAX_TARGETS = 50;
/** A turn token issued this recently is not counted as a second binding yet: `conclave check --probe` issues one and revokes it at once. */
export const PROBE_GRACE_MS = 60_000;
/** Why a delivery order was sent (spec review step 3, change 16): a fixed list, never free text. None stored means item. */
export const DELIVER_ORDER_REASONS = ['item', 'team_start', 'write_handout', 'resume', 'reset', 'transfer_stop'] as const;
/** What a reset's result may say: a hand-opened chat the connector cannot clear (the console then shows the person's steps). */
export const RESET_RESULT_CODES = ['reset_by_hand'] as const;
/** Context bar levels (design 3c): amber from 60 %, red from 85 %. */
export const CONTEXT_AMBER = 60, CONTEXT_RED = 85;
/** Numbers older than this read as stale in the console (a PC that stopped reporting). */
export const CONTEXT_STALE_MS = 15 * 60_000;
/** One agent's context as a PC reports it on the check-in: numbers and a model id only. */
export interface ContextReport {
  agent_id: string; source: 'connector' | 'chat'; client: string; model: string; context_tokens: number; window: number | null; percent?: number | null;
  turn_tokens: number; compacted_at: number | null; compacts: number; at: number | null;
}
/**
 * A `deliver` order that is not an item (docs/connector.md, "Reason orders"): its reason says what the turn is for, from a fixed
 * list and never free text, and it carries no items.
 */
export const ORDER_REASONS = ['team_start', 'write_handout', 'resume', 'transfer_stop'] as const;
export type OrderReason = (typeof ORDER_REASONS)[number];
/** Notices that make a reason order instead of an item: a move's request asks each agent for its handout. */
const REASON_NOTICES: Record<string, OrderReason> = { checkout_requested: 'write_handout' };
/** The orders of a checkout or transfer, which wake a member on standby too: the move cannot finish without them. */
const MOVE_REASONS: readonly string[] = ['write_handout', 'resume'] satisfies OrderReason[];
/** At most one order per agent per this long from messages that agents wrote (they are L2; the operator's messages are never held back). */
export const AGENT_MESSAGE_GAP_MS = 10 * 60_000;
const DELIVER_ITEMS_MAX = 20;
const OPEN_STATES = ['queued', 'fetched'];
const DISCONNECT_OPEN = ['access_revoked', 'cleanup_pending'];
/** A disconnect order still open: no result, not expired into Needs attention, not ended by Re-enrol PC. */
const DSC_OPEN_SQL = "kind='disconnect' AND state IN ('access_revoked','cleanup_pending') AND finished_at IS NULL AND ended_at IS NULL";

/** The most folder rows one PC holds, proposed or decided: an agent's folder count, with room to spare. */
const MAX_PC_FOLDERS = 500;
/** A name as the folder slug a connector makes of it: lower case, with dashes. */
const folderSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
/** Why a path cannot be an agent's folder, or null: one absolute path (a drive path or a POSIX one), normalised, at least two folders deep. */
export function folderRefusal(p: unknown): string | null {
  if (typeof p !== 'string' || p === '' || p.length > 500) return 'bad_path';
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'bad_path';
  const win = /^[A-Za-z]:[\\/]/.test(p);
  if (!win && !p.startsWith('/')) return 'not_absolute';
  const parts = (win ? p.slice(3) : p.slice(1)).split(win ? /[\\/]/ : '/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return 'not_normalised';
  return parts.length < 2 ? 'too_wide' : null;
}
export const DISCONNECT_REMOVES =["This hub's worker and transfers, stopped first", "This hub's keys on the PC", "This hub's folder registrations", "The connector's files for this hub"];
export const DISCONNECT_KEEPS = ['Repositories and worktrees', 'Chat history', "The PC user's own settings", 'Other hubs on the PC'];

import { priceOf, EUR_PER_USD } from './prices.js';
/** List prices per million tokens, by model, as the hub's config sets them; none set: every cost is Unknown. */
export interface ModelPrice { input: number; output: number; cache_read?: number; cache_write?: number }

export interface CheckIn {
  hostname?: string;
  version: string; platform?: string | null; node?: string | null; git?: string | null;
  clients?: { client: (typeof CLIENTS)[number]; version: string | null }[];
  auto_update?: boolean | null; remote_cleanup?: boolean | null; remove_connector_with_last_hub?: boolean | null; usage_opt_in?: boolean | null;
  /** The PC user's other switches (`<word>_opt_in`, MODULE_SWITCH_RE): core keeps none, it passes them on to the loaded modules. */
  switches?: Record<string, boolean | null>;
  /**
   * `profile` is the PC user's local account-profile name of a run the connector started on that profile (never a login);
   * `profile_hidden` says such a run uses a profile whose name the PC user hid. Both absent for a chat opened by hand.
   */
  /** How the PC protects its keys: 'standard' (a key file encrypted at rest, no admin) or 'hardened' (a key service under its own account), and where the file's key is held. */
  isolation?: (typeof ISOLATION)[number] | null; key_store?: (typeof KEY_STORES)[number] | null;
  agents?: { agent_id: string; state: (typeof PC_REPORTED)[number]; profile?: string; profile_hidden?: true }[];
  /** Restore destinations the PC's user approved on the PC: an id and a label, never a path. */
  destinations?: { id: string; label: string; approval?: string; source_read?: true; source_approval?: string; repository_approval?: string; repository_project?: string }[];
  /** True while the PC still holds pieces of the old setup (rollback copies, the old CA setting). A flag only: no path, no name. */
  legacy_leftovers?: boolean | null;
  /** Which kinds: fixed words, in `LEFTOVER_KIND_WORDS`. */
  legacy_leftover_kinds?: string[] | null;
  /** The model names the PC's Hermes setup can reach (names only). Absent: the PC did not say, and what is kept stays. An empty list clears it. */
  hermes_models?: string[];
  /** How full each agent's context is (design 3c), sent only while the PC's user opted in to usage reports. */
  context?: ContextReport[];
}
/** A check-in field core does not know but takes and passes on: a PC user's switch for a module, true, false or null. */
export const MODULE_SWITCH_RE = /^[a-z][a-z0-9_]{0,39}_opt_in$/;
/** Core's own switches in the check-in: a module may not declare one. */
export const CORE_SWITCHES = ['usage_opt_in'] as const;
export const ISOLATION = ['standard', 'hardened'] as const;
export const LEFTOVER_KIND_WORDS = ['unfinished_move', 'ca_setting', 'old_keys', 'bridge_pieces'] as const;
export const KEY_STORES = ['dpapi', 'keychain', 'secret_service', 'file', 'service'] as const;
interface ReportRow {
  machine_id: string; version: string | null; platform: string | null; node: string | null; git: string | null; clients: string;
  auto_update: number | null; remote_cleanup: number | null; solo_file_jobs: number; solo_claude_jobs: number; solo_hermes_jobs: number; solo_ssh_evidence: number; remove_with_last_hub: number | null; usage_opt_in: number | null;
  agents: string; destinations: string | null; isolation: string | null; key_store: string | null; legacy_leftovers: number | null; legacy_leftover_kinds: string | null; hermes_models: string | null; first_check_in_at: number; last_check_in_at: number;
}
interface ActionRow {
  id: string; machine_id: string; kind: string; state: string; payload: string; result: string | null; created_at: number; created_by: string | null;
  agent_id: string | null; order_reason: string | null; release_at: number | null; handed_at: number | null;
  fetched_at: number | null; finished_at: number | null; expires_at: number; receipt_key_id: string | null; receipt_verifier: string | null; ended_at: number | null;
}
export interface UsageRow { agent_id: string; client: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; sessions: number; turns?: number | null }
/** Skill calls one PC counted for one agent on one UTC day (the skill name is the one the hub delivered). */
export interface SkillUsageRow { agent_id: string; skill: string; calls: number }
/** Older clients could report an empty result as a turn without measuring any tokens. */
const measuredUsage = (r: Pick<UsageRow, 'model' | 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens'>) =>
  r.model !== 'unknown' || !!(r.input_tokens || r.output_tokens || r.cache_read_tokens || r.cache_write_tokens);

const bool = (v: number | null) => (v === null ? null : v === 1);
const toInt = (v: boolean | null | undefined) => (v === undefined || v === null ? null : v ? 1 : 0);
const parse = <T>(s: string | null, d: T): T => { if (s === null) return d; try { return JSON.parse(s) as T; } catch { return d; } };
const pcActionKind = (kind: string, operation?: string) => kind === 'check' && operation &&
  ['open_console', 'work_access', 'work_grant', 'solo_start', 'solo_cleanup'].includes(operation) ? operation : kind;
const cmpVersion = (a: string, b: string) => {
  const pa = a.split('-')[0]!.split('.').map(Number), pb = b.split('-')[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return a.includes('-') === b.includes('-') ? a.localeCompare(b) : a.includes('-') ? -1 : 1; // a pre-release sorts below its release
};
const fail = (code: string, msg: string) => new KeyError(code, msg);
const who = (a: Actor) => (a.kind === 'admin' ? `operator:${a.id}` : a.kind);
const scrubDeep = (v: unknown): unknown => (typeof v === 'string' ? scrub(v) : Array.isArray(v) ? v.map(scrubDeep)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x)])) : v);

export class Connector {
  /** Text from the PC is L2: a key shape is refused (and alerted), other secrets are redacted (docs/connector.md). */
  guard: LeakGuard | null = null;
  /** Key handovers (keys/handover.ts): the check-in says how many wait for the app key it came with. */
  handovers: Handovers | null = null;
  /** The push stream and the long poll (docs/connector.md, "The push stream"). */
  readonly streams: Streams;
  /** Since when this hub could hear check-ins: right after a start, no PC has been offline longer than the hub has been up. */
  upSince: number;
  /** The loaded modules' notices, order kinds and delivery reasons (set in app.ts). */
  contrib: Contributions = NO_CONTRIBUTIONS;
  restrictsConnector: (pc: string) => boolean = () => false;
  readonly wakeBudget: WakeBudget;
  readonly soloJobs: SoloJobs;

  validateWorkDestination(target: WorkDestination): void {
    const { machine_id: pc, destination_id, approval, client } = target;
    if (this.keys.machine(pc)?.status !== 'active' || this.isLocked(pc) || this.measureOnly(pc))
      throw new KeyError('invalid_state', 'That PC cannot take temporary work.');
    const state = this.status(pc);
    if (!state.online || state.remote_cleanup !== true)
      throw new KeyError('invalid_state', 'The PC must be online with remote cleanup allowed.');
    if (!state.clients.some(info => (info as { client?: string }).client === reportedWorkClient[client]))
      throw new KeyError('invalid_state', 'The PC has not reported that coding client.');
    if (!state.destinations?.some(d => d.id === destination_id && d.approval === approval))
      throw new KeyError('invalid_state', 'The PC no longer reports that destination approval.');
  }

  constructor(private db: Db, private keys: Keys, private audit: Audit, private pepper: string, private prices: Record<string, ModelPrice> = {}, private now: () => number = Date.now) {
    this.wakeBudget = new WakeBudget(db, now);
    keys.turnLaunchGuard = (id, app, session, issuing) => {
      const launch = this.taskWakeLaunch(id);
      if (launch && launch.ended_at === null && launch.machine_id === app.machine_id && launch.agent_id === session.agent_id &&
          this.taskTeam(launch.task_id) === launch.team_id && this.teamPc(launch.team_id, launch.agent_id) === launch.machine_id &&
          this.taskRouteEpoch(launch.team_id, launch.agent_id) === launch.route_epoch) {
        if (!issuing) return;
        const held = this.heldTurn(launch.task_id, launch.agent_id);
        if (held && this.sameAssignment(launch.task_id, launch.agent_id, launch.turn_id, held) &&
            this.db.prepare('SELECT 1 FROM team_members WHERE team_id=? AND agent_id=? AND credential_id=? AND removed_at IS NULL')
              .get(launch.team_id, launch.agent_id, session.id)) return;
      }
      throw new KeyError('login_required', 'This task wake is no longer assigned to this session on this PC.');
    };
    this.streams = new Streams(now);
    this.soloJobs = new SoloJobs(db, now, pc => this.streams.signal(pc), (pc, destination, approval) =>
      this.status(pc).destinations?.some(entry => entry.id === destination && entry.approval === approval) ?? false);
    this.upSince = now();
    // A second stream from another installation or address may be a copied app key pushing the real connector off: the console alerts.
    this.streams.onReplaced = (pc, was, to) => this.audit.alert('warning', 'connector_stream_replaced', pc, { pc, was, now: to });
    // Upgrade: only the newest approved version is supported; the older approved ones already in the table are retired once.
    this.retireOlder({ kind: 'system', id: null });
  }

  /** Text from the PC through the leak guard, for reports handled outside this class (a module's connector route). */
  scrubReport<T>(machineId: string, v: T): T { return this.pcText(machineId, v); }
  private pcText<T>(machineId: string, v: T): T {
    if (this.guard?.scan(v)) {
      this.audit.alert('warning', 'connector_key_in_report', machineId, { pc: machineId });
      throw fail('contains_key', 'What the PC reported contains a Conclave key or a private key; it was refused.');
    }
    return scrubDeep(v) as T;
  }
  /** Agents whose session key is bound to this PC: the only ones it may report on (a module's connector route). */
  agentsOf(machineId: string): Set<string> { return this.ownAgents(machineId); }
  private ownAgents(machineId: string): Set<string> {
    return new Set((this.db.prepare("SELECT DISTINCT agent_id FROM credentials WHERE kind='session_key' AND bound_machine_id=? AND status<>'revoked' AND agent_id IS NOT NULL").all(machineId) as { agent_id: string }[]).map((r) => r.agent_id));
  }

  /** A compute machine's connector is measure-only (see the optional module documentation): check-in, samples, Update and Disconnect. */
  /**
   * The account profile of an agent's running relay, from the newest check-in that reports the agent: its name, `{hidden}`
   * when the PC user hid the name, or null (not running, or a chat opened by hand). The agent page shows it under State.
   */
  /** The account profile names a PC reported for its running agents (the transfer sheet, docs/checkout.md §2.1); hidden ones are left out. */
  profilesOf(machineId: string): string[] {
    const rows = parse((this.db.prepare('SELECT agents FROM connector_reports WHERE machine_id=?').get(machineId) as { agents: string } | undefined)?.agents ?? null, [] as { profile?: unknown }[]);
    return [...new Set(rows.flatMap((a) => (typeof a.profile === 'string' && a.profile ? [a.profile] : [])))].sort();
  }
  agentProfile(agentId: string): PcProfile {
    const row = this.db.prepare(`SELECT j.value v FROM connector_reports r, json_each(CASE WHEN json_valid(r.agents) THEN r.agents ELSE '[]' END) j
      WHERE json_extract(j.value, '$.agent_id')=? ORDER BY r.last_check_in_at DESC LIMIT 1`).get(agentId) as { v: string } | undefined;
    return row ? pcProfileOf(parse(row.v, {} as { profile?: string; profile_hidden?: true })) : null;
  }

  /** The oldest connector that takes an order kind: core's own, or the loaded module's that declares it. */
  private orderMin(kind: string): string | undefined { return ORDER_MIN_VERSION[kind] ?? this.contrib.orderKinds.get(kind)?.minConnector; }
  /** The order kinds this PC may be handed now: core's and the loaded modules', less those its connector is too old for. */
  private handable(machineId: string): string[] {
    return [...new Set([...CORE_ORDER_KINDS, ...this.contrib.orderKinds.keys()])].filter((k) => (k !== 'container_work' || this.acceptsContainerWork(machineId)) && !this.tooOld(machineId, k) && (!NEEDS_VERSION.has(k) || this.takes(machineId, k)));
  }
  /** Whether this PC's connector reported a version older than the one an order kind needs. A PC that never reported is not. */
  tooOld(machineId: string, kind: string): boolean {
    const min = this.orderMin(kind);
    if (!min) return false;
    const v = this.reportedVersion(machineId);
    return v !== null && cmpVersion(v, min) < 0;
  }
  /** Whether this PC's connector accepts an item of this kind (NOTICE_MIN_VERSION): a kind with a minimum needs a reported version at least that new. */
  private takesNotice(machineId: string, notice: string): boolean {
    const min = NOTICE_MIN_VERSION[notice] ?? this.contrib.notices.get(notice)?.minConnector;
    if (!min) return true;
    const v = this.reportedVersion(machineId);
    return v !== null && cmpVersion(v, min) >= 0;
  }
  private reportedVersion(machineId: string): string | null {
    return (this.db.prepare('SELECT version FROM connector_reports WHERE machine_id=?').get(machineId) as { version: string | null } | undefined)?.version ?? null;
  }
  private tooOldFail(machineId: string, kind = 'deliver') {
    const v = (this.db.prepare('SELECT version FROM connector_reports WHERE machine_id=?').get(machineId) as { version: string }).version;
    return fail('invalid_state', `This PC runs connector ${v}, which is too old for this order. Update the connector to ${this.orderMin(kind)} or newer first.`);
  }

  measureOnly(machineId: string): boolean { return this.restrictsConnector(machineId); }

  localLoginWork?: (pc:string, app:string) => unknown;
  localLoginIssue?: (pc:string, app:string, hold:number, publicKey:string) => unknown;

  // ───── the connector's report ─────
  checkIn(machineId: string, report: CheckIn, appCredentialId: string | null = null): { ok: true; orders: number; ignored_agents: number; handovers: number; measure_only?: true; short_logins?: unknown; [field: string]: unknown } {
    const r = this.pcText(machineId, report); // every string from the PC passes the leak guard
    const now = this.now(), own = this.ownAgents(machineId);
    const agents = (r.agents ?? []).filter((a) => own.has(a.agent_id));
    tx(this.db, () => {
      const had = this.db.prepare('SELECT 1 FROM connector_reports WHERE machine_id=?').get(machineId);
      const vals = [r.version, r.platform ?? null, r.node ?? null, r.git ?? null, JSON.stringify(r.clients ?? []), toInt(r.auto_update), toInt(r.remote_cleanup),
        toInt(r.remove_connector_with_last_hub), toInt(r.usage_opt_in), JSON.stringify(agents), r.destinations === undefined ? null : JSON.stringify(r.destinations), r.isolation ?? null, r.key_store ?? null, toInt(r.legacy_leftovers)];
      // The app key it checked in with is the one a key handover for this PC is bound to (a bridge key leaves it as it was).
      if (had) this.db.prepare('UPDATE connector_reports SET version=?,platform=?,node=?,git=?,clients=?,auto_update=?,remote_cleanup=?,remove_with_last_hub=?,usage_opt_in=?,agents=?,destinations=?,isolation=?,key_store=?,legacy_leftovers=?,last_check_in_at=?,app_credential_id=COALESCE(?, app_credential_id) WHERE machine_id=?').run(...vals, now, appCredentialId, machineId);
      else this.db.prepare('INSERT INTO connector_reports(version,platform,node,git,clients,auto_update,remote_cleanup,remove_with_last_hub,usage_opt_in,agents,destinations,isolation,key_store,legacy_leftovers,first_check_in_at,last_check_in_at,app_credential_id,machine_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...vals, now, now, appCredentialId, machineId);
      this.db.prepare('UPDATE connector_reports SET solo_file_jobs=?,solo_claude_jobs=?,solo_hermes_jobs=?,solo_ssh_evidence=? WHERE machine_id=?').run(
        r.switches?.solo_files_opt_in === true ? 1 : 0, r.switches?.solo_claude_opt_in === true ? 1 : 0, r.switches?.solo_hermes_opt_in === true ? 1 : 0, r.switches?.solo_ssh_evidence_opt_in === true ? 1 : 0, machineId);
      // Each loaded module keeps its own switches, as this check-in reports them (null: not reported); core keeps none.
      for (const m of this.contrib.checkInSwitches) m.report({ db: this.db, now }, machineId, Object.fromEntries(m.fields.map((f) => [f, r.switches?.[f] ?? null])));
      this.db.prepare('UPDATE connector_reports SET legacy_leftover_kinds=? WHERE machine_id=?').run(r.legacy_leftover_kinds === undefined || r.legacy_leftover_kinds === null ? null : JSON.stringify(r.legacy_leftover_kinds), machineId);
      if (r.hermes_models !== undefined) this.db.prepare('UPDATE connector_reports SET hermes_models=? WHERE machine_id=?').run(r.hermes_models.length ? JSON.stringify([...new Set(r.hermes_models)].slice(0, 200)) : null, machineId);
      if (r.hostname) this.db.prepare('UPDATE connector_reports SET hostname=? WHERE machine_id=?').run(r.hostname,machineId);
      this.closeReachedUpdates(machineId, r.version, now);
      this.audit.settle(OFFLINE_ALERT, machineId); // the PC is back
      if (this.noteReported(r.version, machineId)) this.audit.alert('info', 'connector_version_pending', r.version, { version: r.version, pc: machineId });
      // Context numbers only under the usage opt-in, and only for this PC's own agents; with the opt-in off nothing is kept from this report.
      if (r.usage_opt_in === true) for (const c of (r.context ?? []).filter((x) => own.has(x.agent_id))) this.putContext(machineId, c, now);
    });
    // The hub learns a destination only here, after the checkout was rendered: a rendered checkout waiting for this PC starts its restore now.
    if (r.destinations?.length) {
      const waiting = this.db.prepare("SELECT id FROM checkouts WHERE status='rendered' AND target_machine_id=?").all(machineId) as { id: string }[];
      for (const c of waiting) { try { this.restoreIfOneDestination(c.id, { kind: 'system', id: null }); } catch { /* the operator's Restore button stays */ } }
    }
    // An Ask made before pairing has a notice but no connector order. Recover its first delivery
    // on the selected team's PC, keeping the request attempt and existing delivery policy.
    if (!this.isLocked(machineId) && this.takes(machineId, 'deliver') && this.takesNotice(machineId, 'request')) {
      for (const agent of own) for (const request of this.pendingRequests?.(agent, true) ?? []) {
        if (this.teamPc(request.team_id, agent) === machineId) {
          this.deliver(agent, { notice: 'request', team: request.team_id, request: { id: request.id, attempt: request.reopened_at ?? 0 } });
        }
      }
    }
    const kinds = this.handable(machineId);
    const orders = this.isLocked(machineId) ? 0 : (this.db.prepare(`SELECT COUNT(*) n FROM pc_actions WHERE machine_id=? AND ((state='queued' AND COALESCE(release_at,0)<=?) OR (state='fetched' AND kind<>'disconnect' AND COALESCE(handed_at, fetched_at, 0)<=?)) AND kind IN (${kinds.map(() => '?').join(',')})`).get(machineId, now, now - REHAND_MS, ...kinds) as { n: number }).n;
    const handovers = this.isLocked(machineId) ? 0 : this.handovers?.count(appCredentialId) ?? 0;
    // The loaded modules' fields (modules/contributions.ts, `checkIn`), whether each is on or off; a measure-only PC runs no agents and gets none.
    const thisPc = { pc: machineId, agents: [...own], locked: this.isLocked(machineId) };
    const fields = this.measureOnly(machineId) ? {} : Object.fromEntries([...this.contrib.checkInFields].map(([field, f]) => [field, f(this.hub, thisPc)]));
    const local = appCredentialId && this.localLoginWork && !this.measureOnly(machineId) && !this.isLocked(machineId) ? this.localLoginWork(machineId,appCredentialId) : null;
    return { ...(local!==null ? {short_logins:local} : {}), ok: true, orders, ignored_agents: (r.agents ?? []).length - agents.length, handovers, ...(this.measureOnly(machineId) ? { measure_only: true as const } : {}), ...fields };
  }

  private putContext(machineId: string, c: ContextReport, now: number) {
    // The window is kept only when it holds the context: a window smaller than what is in it is a wrong table row, so Unknown.
    const window = c.window !== null && c.window > 0 && c.window >= c.context_tokens ? c.window : null;
    this.db.prepare(`INSERT INTO agent_context(agent_id,machine_id,source,client,model,context_tokens,window_tokens,turn_tokens,compacted_at,compacts,read_at,reported_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET machine_id=excluded.machine_id, source=excluded.source, client=excluded.client, model=excluded.model, context_tokens=excluded.context_tokens,
      window_tokens=excluded.window_tokens, turn_tokens=excluded.turn_tokens, compacted_at=excluded.compacted_at, compacts=excluded.compacts, read_at=excluded.read_at, reported_at=excluded.reported_at`)
      .run(c.agent_id, machineId, c.source, c.client, c.model, c.context_tokens, window, c.turn_tokens, c.compacted_at, c.compacts, c.at, now);
    // The history keeps one reading a minute per agent, so context fill can be drawn over time; the same opt-in gate as above (the caller).
    const last = this.db.prepare('SELECT MAX(reported_at) t FROM agent_context_history WHERE agent_id=?').get(c.agent_id) as { t: number | null };
    if (last.t === null || now - last.t >= 60_000) this.db.prepare('INSERT INTO agent_context_history(agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model,compacts) VALUES (?,?,?,?,?,?,?,?)').run(c.agent_id, machineId, now, c.context_tokens, window, c.turn_tokens, c.model, c.compacts);
  }

  /**
   * How full an agent's context is, for the console (design 3c): `{shared: false, why}` when there is nothing to show
   * (`no_pc`: no PC holds its key; `not_shared`: the PC's user has usage reports off, "Not shared by this PC" (the card then shows no numbers but keeps Reset);
   * `not_reported`: nothing reported yet), else the numbers with the percent and the bar's level worked out here.
   * `hand_opened` is true for a chat a person opened (the connector cannot reset it; the console shows the steps).
   */
  contextOf(agentId: string) {
    const pc = this.pcOfAgent(agentId);
    const row = this.db.prepare('SELECT * FROM agent_context WHERE agent_id=?').get(agentId) as { machine_id: string; source: string; client: string; model: string; context_tokens: number; window_tokens: number | null; turn_tokens: number; compacted_at: number | null; compacts: number; read_at: number | null; reported_at: number } | undefined;
    const machine = pc ?? row?.machine_id ?? null;
    const reset = this.lastReset(agentId);
    if (!machine) return { shared: false as const, why: 'no_pc' as const, reset };
    if (this.status(machine).usage_opt_in !== true) return { shared: false as const, why: 'not_shared' as const, reset };
    if (!row || row.machine_id !== machine) return { shared: false as const, why: 'not_reported' as const, reset };
    const percent = row.window_tokens ? Math.round((row.context_tokens / row.window_tokens) * 100) : null;
    return {
      shared: true as const, source: row.source, hand_opened: row.source === 'chat', client: row.client, model: row.model,
      context_tokens: row.context_tokens, window: row.window_tokens, percent,
      level: percent === null ? null : percent >= CONTEXT_RED ? 'red' as const : percent >= CONTEXT_AMBER ? 'amber' as const : 'ok' as const,
      turn_tokens: row.turn_tokens, compacted_at: row.compacted_at, compacts: row.compacts, read_at: row.read_at, reported_at: row.reported_at,
      stale: this.now() - row.reported_at > CONTEXT_STALE_MS, reset,
    };
  }
  /** Context for several agents at once (team and task views), by agent id. */
  contextOfMany(agentIds: string[]) { return Object.fromEntries([...new Set(agentIds)].slice(0, 200).map((id) => [id, this.contextOf(id)])); }

  /**
   * An agent's context readings over time, oldest first (the last N days, at most one reading a minute). Like contextOf it
   * answers shared: false while the agent's PC has usage reports off or no PC holds its key: history kept from an earlier opt-in is not shown then.
   */
  contextHistoryOf(agentId: string, days: number) {
    const pc = this.pcOfAgent(agentId);
    if (!pc) return { shared: false as const, why: 'no_pc' as const };
    if (this.status(pc).usage_opt_in !== true) return { shared: false as const, why: 'not_shared' as const };
    const since = this.now() - days * 86_400_000;
    const rows = this.db.prepare(`SELECT reported_at, context_tokens, window_tokens, turn_tokens, model, compacts,
      sample_count, fill_count, fill_sum, fill_min, fill_max, compacts_min, compacts_max
      FROM agent_context_history WHERE agent_id=? AND machine_id=? AND reported_at>=? ORDER BY reported_at DESC LIMIT 5000`).all(agentId, pc, since) as {
      reported_at: number; context_tokens: number; window_tokens: number | null; turn_tokens: number; model: string; compacts: number;
      sample_count: number; fill_count: number | null; fill_sum: number | null; fill_min: number | null; fill_max: number | null;
      compacts_min: number | null; compacts_max: number | null;
    }[];
    return { shared: true as const, days, points: rows.reverse().map((r) => ({
      at: r.reported_at, context_tokens: r.context_tokens, window: r.window_tokens,
      percent: r.window_tokens ? Math.round(100 * r.context_tokens / r.window_tokens) : null,
      turn_tokens: r.turn_tokens, model: r.model, compacts: r.compacts,
      ...(r.sample_count > 1 ? { summary: {
        samples: r.sample_count, average_percent: r.fill_count ? r.fill_sum! / r.fill_count : null,
        min_percent: r.fill_min, max_percent: r.fill_max, min_compacts: r.compacts_min, max_compacts: r.compacts_max,
      } } : {}),
    })) };
  }
  /**
   * Spend and context per agent over the last N days, for Telemetry (operator only): "not shared" while the agent's PC has usage reports
   * off or no PC holds its key, else recorded usage across its PCs, the cache read share, the current PC's average context fill
   * and compactions from the history, and the resets asked. Never a number for an agent that is not shared, not even a zero.
   */
  insightsOf(agentIds: string[], days: number) {
    const now = this.now(), since = Date.parse(this.since(days));
    const measured = new Map(this.usageOf(agentIds, days, 'agent').by.map((row) => ['agent_id' in row ? row.agent_id : undefined, row]));
    const costs = this.periodCostOf(agentIds, days);
    return Object.fromEntries([...new Set(agentIds)].map((id) => {
      const pc = this.pcOfAgent(id);
      if (!pc) return [id, { shared: false as const, why: 'no_pc' as const }];
      if (this.status(pc).usage_opt_in !== true) return [id, { shared: false as const, why: 'not_shared' as const }];
      const report = measured.get(id);
      const { input_tokens: i = 0, output_tokens: o = 0, cache_read_tokens: r = 0, cache_write_tokens: w = 0 } = report ?? {};
      const h = this.db.prepare(`SELECT COALESCE(SUM(sample_count), 0) n,
        SUM(COALESCE(fill_sum, CASE WHEN sample_count = 1 AND window_tokens > 0 THEN 100.0 * context_tokens / window_tokens END))
          / NULLIF(SUM(COALESCE(fill_count, CASE WHEN window_tokens > 0 THEN 1 ELSE 0 END)), 0) fill,
        MIN(COALESCE(compacts_min, compacts)) c0, MAX(COALESCE(compacts_max, compacts)) c1
        FROM agent_context_history WHERE agent_id=? AND machine_id=? AND reported_at>=?`).get(id, pc, since) as { n: number; fill: number | null; c0: number | null; c1: number | null };
      const d1 = this.db.prepare('SELECT COUNT(*) n, MIN(compacts) c0, MAX(compacts) c1 FROM agent_context_history WHERE agent_id=? AND machine_id=? AND reported_at>=?').get(id, pc, now - 86_400_000) as { n: number; c0: number | null; c1: number | null };
      const resets = (this.db.prepare("SELECT COUNT(*) n FROM pc_actions WHERE kind='deliver' AND agent_id=? AND order_reason='reset' AND created_at>=?").get(id, since) as { n: number }).n;
      const input = i + r + w;
      const cost = costs[id];
      return [id, { shared: true as const, reported: !!report, input_tokens: i, output_tokens: o, cache_read_tokens: r, cache_write_tokens: w, total_tokens: input + o,
        eur: cost?.shared && cost.priced ? cost.eur : null, unpriced: cost?.shared ? cost.unpriced : false,
        cache_read_pct: input ? Math.round((r / input) * 100) : null, readings: h.n, fill_pct: h.fill === null ? null : Math.round(h.fill), compacts: h.n ? Math.max(0, (h.c1 ?? 0) - (h.c0 ?? 0)) : null, compacts_24h: d1.n ? Math.max(0, (d1.c1 ?? 0) - (d1.c0 ?? 0)) : null, resets }];
    }));
  }
  contextHistoryOfMany(agentIds: string[], days: number) { return Object.fromEntries([...new Set(agentIds)].slice(0, 200).map((id) => [id, this.contextHistoryOf(id, days)])); }

  /** The latest reset asked for an agent: when, its state, and whether the PC answered that a person must clear the chat. */
  private lastReset(agentId: string) {
    const a = this.db.prepare("SELECT id, state, result, created_at, finished_at FROM pc_actions WHERE kind='deliver' AND agent_id=? AND order_reason='reset' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(agentId) as { id: string; state: string; result: string | null; created_at: number; finished_at: number | null } | undefined;
    if (!a) return null;
    const code = parse(a.result, {} as { code?: string } | null)?.code ?? null;
    return { order: a.id, state: a.state, asked_at: a.created_at, finished_at: a.finished_at, by_hand: code === 'reset_by_hand' };
  }

  /**
   * Reset (design 3c): a `deliver` order with reason "reset" to the agent's PC. A session the connector started closes when its
   * current turn ends and the next item starts fresh; a chat a person opened is answered "reset_by_hand" and the console shows
   * the steps. A reset never folds into an item order, and a second one while the first is queued is the same order.
   * Who may ask is checked by the caller (the operator any agent; a coordinator its own team's, in Teams). Audited.
   * With no PC holding the agent's key there is no session the hub can reach: the answer is `by_hand` with no order,
   * and the console shows the person's steps (/clear, or a new session).
   */
  resetAgent(agentId: string, actor: Actor): { order: string | null; already: boolean; by_hand: boolean } {
    const pc = this.pcOfAgent(agentId);
    if (!pc) {
      this.audit.event(actor, 'agent.reset', { kind: 'agent', id: agentId }, { action: null, by_hand: true });
      return { order: null, already: false, by_hand: true };
    }
    if (this.keys.machine(pc)?.status !== 'active' || this.disconnected(pc)) throw fail('invalid_state', "This agent's PC is suspended or disconnected, so the reset cannot reach it.");
    if (this.measureOnly(pc)) throw fail('invalid_state', "This agent's PC is a compute machine; it runs no sessions.");
    if (this.tooOld(pc, 'deliver')) throw this.tooOldFail(pc);
    const now = this.now();
    const r = tx(this.db, () => {
      const open = this.db.prepare("SELECT id FROM pc_actions WHERE machine_id=? AND kind='deliver' AND state='queued' AND agent_id=? AND order_reason='reset'").get(pc, agentId) as { id: string } | undefined;
      if (open) return { order: open.id, already: true, by_hand: false };
      const id = `pca_${randomToken(10)}`;
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at,agent_id,order_reason) VALUES (?,?,'deliver','queued',?,?,?,?,?,'reset')")
        .run(id, pc, JSON.stringify({ agent_id: agentId, reason: 'reset', items: [] }), now, who(actor), now + ORDER_TTL_MS, agentId);
      return { order: id, already: false, by_hand: false };
    });
    if (!r.already) {
      this.streams.signal(pc);
      this.audit.event(actor, 'agent.reset', { kind: 'agent', id: agentId }, { action: r.order, pc });
    }
    return r;
  }

  // ───── turn tokens (docs/connector.md, "Isolation levels") ─────
  /**
   * A turn token for one agent's run on this PC, asked for by the connector with the agent's session key. The token covers that agent's tools
   * only (no keys, no access, no new token) and lives 15 minutes unless the connector renews it. Every issue is audited. Two live
   * bindings are looked for at the renewal (renewTurn), not here: a probe's token is issued and revoked at once and never renewed.
   */
  issueTurn(machineId: string, sessionKey: string, runRef: string, taskLaunch?: string, access?: RunAccess): { token: string; agent_id: string; label: string | null; expires_at: number } {
    const app = this.keys.machineAppCredential(machineId);
    if (!app) throw fail('forbidden', 'This PC has no active app key.');
    const { token, credential } = this.keys.login(app, sessionKey, { turn: { runRef, ...(taskLaunch ? { taskLaunch } : {}), ...(access ? { access } : {}) } });
    const end = (reason: string) => { if (this.keys.revokeTurn(app, token, reason)) this.audit.event({ kind: 'system', id: null }, 'connector.turn_token_end', { kind: 'agent', id: credential.agent_id! }, { pc: machineId, reason }); };
    const hold = this.turnHold?.(credential.agent_id!, machineId, credential.id, false);
    if (hold) { end(hold.code); throw new KeyError(hold.code, hold.message, hold.details); }
    this.audit.event({ kind: 'system', id: null }, 'connector.turn_token', { kind: 'agent', id: credential.agent_id! }, { pc: machineId, run: runRef });
    return { token, agent_id: credential.agent_id!, label: this.keys.agent(credential.agent_id!)?.label ?? null, expires_at: Date.now() + 15 * 60_000 };
  }
  /** Set in app.ts: why an agent's run may not keep its turn token (its team is paused, or a lockdown holds it or its PC), or null. */
  turnHold: ((agentId: string, machineId: string, credential: string, renewing: boolean) =>
    { code: 'paused' | 'lockdown'; message: string; details?: { team: string; paused_at: number | null; paused_by: 'operator' | 'coordinator' | null } } | null) | null = null;
  /**
   * Renews a run's turn token for another 15 minutes. A paused team, or a lockdown of the agent or its PC, refuses the renewal and
   * ends the token at once (docs/connector.md, "Nothing is capped by length"): the connector then ends the run after its current call.
   */
  renewTurn(machineId: string, token: string) {
    const app = this.keys.machineAppCredential(machineId);
    if (!app) throw fail('forbidden', 'This PC has no active app key.');
    const credential = this.keys.turnCredential(app, token);
    const hold = credential && this.turnHold?.(credential.agent_id, machineId, credential.id, true);
    if (credential && hold) {
      if (this.keys.revokeTurn(app, token, hold.code)) this.audit.event({ kind: 'system', id: null }, 'connector.turn_token_end', { kind: 'agent', id: credential.agent_id }, { pc: machineId, reason: hold.code });
      throw new KeyError(hold.code, hold.message, hold.details);
    }
    const renewed = this.keys.renewTurn(app, token);
    this.twoBindings(machineId, app, token);
    return renewed;
  }
  /**
   * Two live bindings (docs/connector.md, "Both levels"): a renewed run's token while a token of another run of the same agent is live
   * and older than PROBE_GRACE_MS. One alert per agent, and each pair of runs joins it once (as a short hash, never a run id), so a
   * renewal every 5 minutes does not repeat it.
   */
  private twoBindings(machineId: string, app: NonNullable<ReturnType<Keys['machineAppCredential']>>, token: string) {
    const me = this.keys.turnInfo(app, token);
    if (!me?.agent) return;
    for (const other of this.keys.otherLiveRuns(me.agent, me.run, this.now() - PROBE_GRACE_MS)) {
      const pair = sha256Hex([me.run ?? '', other].sort().join('|')).slice(0, 16);
      const known = this.db.prepare("SELECT 1 FROM security_alerts s, json_each(s.details, '$.pairs') j WHERE s.type='agent_two_live_bindings' AND s.subject=? AND j.value=?").get(me.agent, pair);
      if (!known) this.audit.digest('warning', 'agent_two_live_bindings', me.agent, { agent: me.agent, pc: machineId }, 'pairs', [pair]);
    }
  }
  revokeTurn(machineId: string, token: string, reason: 'turn_ended' | 'leak_found' = 'turn_ended') {
    const app = this.keys.machineAppCredential(machineId);
    if (!app) throw fail('forbidden', 'This PC has no active app key.');
    const t = reason === 'leak_found' ? this.keys.turnInfo(app, token) : null; // read before the revoke: was it still live?
    const ended = this.keys.revokeTurn(app, token, reason);
    if (ended) this.audit.event({ kind: 'system', id: null }, 'connector.turn_token_end', { kind: 'pc', id: machineId }, { reason });
    // A leak is reported whatever the token's state: one that expired or was already ended still had a key in its transcript.
    if (reason === 'leak_found') {
      this.audit.alert('critical', 'key_in_transcript', machineId, { pc: machineId, ...(t?.agent ? { agent: t.agent } : {}), turn: t?.live ? 'ended_now' : t ? 'ended_before' : 'unknown',
        note: 'A long-lived key was found in a session transcript at the end of a turn. Rotate the key of that agent.' });
    }
    return { ended };
  }

  /** The audit entry for each agent folder of this PC that the connector allowed at the upgrade without a click. Agents that are not this PC's are ignored. */
  foldersGrandfathered(machineId: string, agentIds: string[]) {
    const own = this.ownAgents(machineId);
    // The connector knows an agent by its label on this PC (its registry has no hub id), so a name matches an id or, when only one agent of this PC has it, a label.
    const rows = this.db.prepare('SELECT id, label FROM agents WHERE id IN (' + [...own].map(() => '?').join(',') + ')').all(...own) as { id: string; label: string }[];
    const resolve = (n: string) => (own.has(n) ? n : rows.filter((r) => r.label === n).length === 1 ? rows.find((r) => r.label === n)!.id : null);
    const ok = [...new Set(agentIds.map(resolve).filter((a): a is string => a !== null))];
    for (const a of ok) this.audit.event({ kind: 'system', id: null }, 'connector.folder_grandfathered', { kind: 'agent', id: a }, { pc: machineId });
    return { audited: ok.length };
  }

  /**
   * The folders the connector registered for this PC's agents (docs/connector.md, "Folders"): each becomes a proposed `machine_folders`
   * row, the same row and the same operator approval as setup_pc's, so a transfer into the PC still needs an approved one. A path is
   * refused when it names no agent of this PC (by id, then label, then folder slug, among the agents whose session key is bound to it), is not one absolute path,
   * or is a root or a top-level folder: an agent's folder is never that wide. A row that exists is left as it is (an approved or a
   * rejected one keeps its decision), and a PC holds at most MAX_PC_FOLDERS rows.
   */
  proposeFolders(machineId: string, entries: { agent: string; agent_id?: string; path: string }[]) {
    const own = this.ownAgents(machineId);
    const rows: { id: string; label: string }[] = [];
    for (const id of own) { const a = this.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined; if (a) rows.push({ id, label: a.label }); }
    // The agent id is exact. The connector's name for an agent is its folder slug (the label lower-cased, with dashes), so a name also matches a label or, when only one agent of this PC has it, a slug.
    // The id first; when the connector sent one the hub does not know as this PC's, nothing else is tried. Without one: the exact label, then the slug of the label against the slug of the name, when exactly one agent of this PC has it (a name from the older setup is "Acme-cad_flex" for "Acme · cad_flex").
    const ownId = (e: { agent: string; agent_id?: string }): string | null => {
      if (e.agent_id !== undefined) return own.has(e.agent_id) ? e.agent_id : null;
      const byLabel = rows.find((r) => r.label === e.agent);
      if (byLabel) return byLabel.id;
      const bySlug = rows.filter((r) => folderSlug(r.label) === folderSlug(e.agent));
      return bySlug.length === 1 ? bySlug[0]!.id : null;
    };
    const now = this.now(), refused: { path: string; reason: string }[] = [];
    let proposed = 0, known = 0;
    tx(this.db, () => {
      for (const e of entries) {
        const agentId = ownId(e);
        const why = !agentId ? 'unknown_agent' : folderRefusal(e.path);
        if (why) { refused.push({ path: e.path.slice(0, 200), reason: why }); continue; }
        // A row that exists (a setup-proposed one, say) learns whose folder it is, once; its decision is kept.
        if (this.db.prepare('SELECT 1 FROM machine_folders WHERE machine_id=? AND path=?').get(machineId, e.path)) {
          this.db.prepare('UPDATE machine_folders SET agent_id=? WHERE machine_id=? AND path=? AND agent_id IS NULL').run(agentId, machineId, e.path);
          known++; continue;
        }
        const n = (this.db.prepare('SELECT COUNT(*) n FROM machine_folders WHERE machine_id=?').get(machineId) as { n: number }).n;
        if (n >= MAX_PC_FOLDERS) { refused.push({ path: e.path.slice(0, 200), reason: 'too_many_folders' }); continue; }
        this.db.prepare("INSERT INTO machine_folders(machine_id,path,status,proposed_at,agent_id) VALUES (?,?,'proposed',?,?)").run(machineId, e.path, now, agentId);
        this.audit.event({ kind: 'system', id: null }, 'connector.folder_proposed', { kind: 'pc', id: machineId }, { path: e.path, agent: e.agent, ...(e.agent_id !== undefined ? { agent_id: e.agent_id } : {}) });
        proposed++;
      }
      if (refused.length) this.audit.event({ kind: 'system', id: null }, 'connector.folder_refused', { kind: 'pc', id: machineId }, { count: refused.length, reasons: [...new Set(refused.map((r) => r.reason))] });
    });
    return { proposed, known, refused: refused.slice(0, 20) };
  }

  /** The audit entry for each folder the connector built inside a pickup or restore the PC user allowed, and so allowed without a second click. Agents that are not this PC's are ignored. */
  foldersAllowedWithPickup(machineId: string, items: { agent_id: string; ref: string }[]) {
    const own = this.ownAgents(machineId);
    let audited = 0;
    for (const it of items) {
      if (!own.has(it.agent_id)) continue;
      this.audit.event({ kind: 'system', id: null }, 'connector.folder_allowed_with_pickup', { kind: 'agent', id: it.agent_id }, { pc: machineId, pickup: it.ref });
      audited++;
    }
    return { audited };
  }

  /**
   * What the PC's user denied on the connector's screen (docs/connector.md, "The connector's screen"): one audit entry for each, and a
   * warning alert when one agent is denied three times within an hour. A folder's chat is named by the agent's label on this PC (an id
   * also matches); a name that is not one of this PC's agents is counted only in the total. A pickup is named by its request id.
   */
  foldersDenied(machineId: string, items: { what: 'folder' | 'pickup'; agent?: string; request?: string; receipt?: string }[]) {
    const rows = this.db.prepare("SELECT DISTINCT c.agent_id id, a.label label FROM credentials c JOIN agents a ON a.id=c.agent_id WHERE c.kind='session_key' AND c.bound_machine_id=? AND c.status<>'revoked'").all(machineId) as { id: string; label: string }[];
    const receipts = items.flatMap(i => i.receipt ? [i.receipt] : []);
    const prior = receipts.length ? this.db.prepare(`SELECT json_extract(details,'$.receipt') receipt FROM audit_events
      WHERE action IN ('connector.folder_denied','connector.pickup_declined') AND json_extract(details,'$.pc')=?
      AND json_extract(details,'$.receipt') IN (SELECT value FROM json_each(?))`)
      .all(machineId, JSON.stringify(receipts)) as { receipt: string }[] : [];
    const seen = new Set(prior.map(row => row.receipt));
    let audited = 0;
    for (const it of items) {
      if (it.receipt && seen.has(it.receipt)) continue;
      if (it.receipt) seen.add(it.receipt);
      const source = { pc: machineId, ...(it.receipt ? { receipt: it.receipt } : {}) };
      if (it.what === 'pickup') {
        this.audit.event({ kind: 'system', id: null }, 'connector.pickup_declined', { kind: 'pc', id: machineId }, { ...source, request: it.request ?? null, note: 'Declined on this PC' });
        audited++;
        continue;
      }
      const name = it.agent ?? '';
      const own = rows.find((r) => r.id === name) ?? (rows.filter((r) => r.label === name).length === 1 ? rows.find((r) => r.label === name) : undefined);
      this.audit.event({ kind: 'system', id: null }, 'connector.folder_denied', own ? { kind: 'agent', id: own.id } : { kind: 'pc', id: machineId }, { ...source, ...(own ? {} : { agent_name: name.slice(0, 100) }), note: 'Denied on this PC' });
      audited++;
      if (own) {
        const n = (this.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='connector.folder_denied' AND target_id=? AND created_at>?").get(own.id, Date.now() - 3600_000) as { n: number }).n;
        if (n >= 3) this.audit.alert('warning', 'connector_folder_denied_repeat', own.id, { pc: machineId, agent: own.id, denied_last_hour: n, note: 'The PC user denied this agent\'s chat again and again. Someone may be opening chats that claim this agent without being asked to.' });
      }
    }
    return { audited };

  }

  // ───── the wake (docs/connector.md, "The wake") ─────
  /** Set in app.ts: the task turns the hub keeps (who each task waits on), read-only, for the completion check. */
  turns: { held(agentId: string): { task_id: string; phase: string }[]; open(taskId: string): boolean; paused?(agentId: string, machineId: string): boolean; delivered?(taskId: string, agentId: string): boolean;
    refused?(taskId: string, agentId: string, turn: string, tool?: string, cause?: (typeof REFUSAL_CAUSES)[number], path?: string): void } | null = null;
  /** Set in app.ts: whether standby holds an agent's wakes (teams/dynamics.ts). A reset and a stop still go. */
  wakeHold: ((agentId: string) => 'stopping' | 'standby' | null) | null = null;
  /** Set in app.ts: whether a checkout or transfer of the agent, or of its team, is open. */
  moveOpen: ((agentId: string) => boolean) | null = null;
  /**
   * Set in app.ts: whether a paused or switched-off team holds this agent's wakes. A task or team reference scopes the hold.
   */
  pauseHold: ((agentId: string, task?: string, team?: string) => boolean) | null = null;
  /** Accepted operator requests still awaiting pickup, after filtering their team and workflow state. */
  pendingRequests: ((agentId: string, firstDelivery?: boolean) => { id: string; team_id: string; reopened_at: number | null }[]) | null = null;
  requests: Requests | null = null;
  /** Set by the Assistant: whether the agent holds the role. The holder's Assistant wake passes standby (docs/assistant.md#standby). */
  holdsAssistant: ((agentId: string) => boolean) | null = null;
  /** Set by the Assistant: told when a turn of an agent ended (docs/assistant.md#requests). */
  turnEnded: ((agentId: string) => void) | null = null;
  /**
   * Whether an open delivery order waits because its agent is on standby: while it writes its handout, only the order that
   * asks for it goes. The orders of a checkout or transfer (handout and resume), a reset and a stop always go, and the
   * Assistant's wake while its agent holds the role.
   */
  private standbyHolds(r: ActionRow): boolean {
    if (r.kind !== 'deliver') return false;
    const p = parse(r.payload, {} as { agent_id?: string; reason?: string; items?: { notice: string }[]; assistant?: boolean });
    if (!p.agent_id || p.reason === 'stop' || p.reason === 'reset' || (p.reason && MOVE_REASONS.includes(p.reason))) return false;
    if (p.assistant && this.holdsAssistant?.(p.agent_id)) return false;
    const hold = this.wakeHold?.(p.agent_id);
    return !!hold && (hold === 'standby' || !p.items?.some((i) => i.notice === 'standby_stop'));
  }
  /**
   * Whether a delivery order waits because its agent's key on this PC is not active: while the agent runs somewhere else (a GPU lease
   * suspends the key it left) this PC is not handed its orders, so it takes no turn for it. The order stays queued and goes out
   * when the key is active again, unless it expires first.
   */
  private keyAway(r: ActionRow): boolean {
    if (r.kind !== 'deliver' || !r.agent_id) return false;
    return !this.db.prepare("SELECT 1 FROM credentials WHERE kind='session_key' AND agent_id=? AND bound_machine_id=? AND status='active' AND COALESCE(succession,'')<>'suspended'").get(r.agent_id, r.machine_id);
  }
  /**
   * What the connector reports about a run it started for one of this PC's agents (docs/connector.md, "The wake"): its state, the task
   * and session, and when it last did anything. Numbers and fixed words only. One row per agent and PC holds its latest run, and one run is one
   * clean record: it starts once (`started_at`, one `connector.wake_running` entry), a heartbeat changes nothing but the activity time,
   * and "waiting" is a field, not a state: an item for another task queued behind the run sets `waiting_on`, the run keeps its state,
   * start and task, and nothing is audited. A pause or a needed approval is audited once when it begins; a return to running within the
   * same run is not a new start. Reports naming recently superseded run IDs cannot replace the current attempt.
   */
  wakeReport(machineId: string, b: { agent_id: string; state: (typeof WAKE_STATES)[number]; run?: string; turn?: string; task?: string; route_epoch?: number; session_id?: string; last_activity?: number; resumes_at?: number; waiting_on?: string; problem?: (typeof WAKE_PROBLEMS)[number]; denial?: { tool: string; path?: string; remote_control?: false; cause?: (typeof REFUSAL_CAUSES)[number] } }) {
    const was = this.db.prepare('SELECT * FROM wake_runs_by_pc WHERE agent_id=? AND machine_id=?').get(b.agent_id, machineId) as WakeRunRow | undefined;
    const live = !!was && WAKE_LIVE.includes(was.state);
    const bound = this.ownAgents(machineId).has(b.agent_id);
    if (!bound) {
      // The authenticated PC can close the exact run it previously started after losing the agent binding.
      if ((b.state !== 'ended' && b.state !== 'stopped') || !b.run || b.run !== was?.run_id)
        throw fail('not_found', 'Agent not found on this PC');
      if (!live) return { ok: true };
    }
    const now = this.now();
    const report: typeof b = bound ? b : { agent_id: b.agent_id, run: b.run, state: b.state };
    const r = this.pcText(machineId, report);
    if (r.run && this.db.prepare('SELECT 1 FROM retired_wake_attempts_by_pc WHERE agent_id=? AND machine_id=? AND run_id=?')
      .get(r.agent_id, machineId, r.run)) return { ok: true };
    // The same run: the same run id when both have one; otherwise the same task and, when both name one, the same session.
    const same = !!was && (r.run && was.run_id ? r.run === was.run_id
      : (r.task === undefined || r.task === was.task_id) && (r.session_id === undefined || was.session_id === null || r.session_id === was.session_id));
    // A late end of an earlier run (the hub already holds a newer one) is dropped.
    if (was && !same && (r.state === 'ended' || r.state === 'stopped' || r.state === 'needs_approval')) return { ok: true };
    if (r.run && r.run === was?.run_id && !live && WAKE_LIVE.includes(r.state)) return { ok: true };
    // Older connectors can resume the same ID. Keep the pause when the heartbeat predates known activity.
    if (r.run && r.run === was?.run_id && was.state === 'paused_usage' && r.state === 'running' &&
        r.last_activity != null && was.last_activity_at != null && r.last_activity < was.last_activity_at) return { ok: true };
    const activity = same && was?.last_activity_at != null
      ? Math.max(was.last_activity_at, r.last_activity ?? 0)
      : r.last_activity ?? null;
    const write = (row: { state: string; run: string | null; task: string | null; session: string | null; waiting_on: string | null; started_at: number | null }) => tx(this.db, () => {
      if (was?.run_id && was.run_id !== row.run) {
        this.db.prepare('INSERT OR IGNORE INTO retired_wake_attempts_by_pc(agent_id,machine_id,run_id) VALUES (?,?,?)').run(r.agent_id, machineId, was.run_id);
        this.db.prepare(`DELETE FROM retired_wake_attempts_by_pc WHERE sequence IN
          (SELECT sequence FROM retired_wake_attempts_by_pc WHERE agent_id=? AND machine_id=? ORDER BY sequence DESC LIMIT -1 OFFSET ?)`).run(r.agent_id, machineId, RETIRED_WAKE_ATTEMPTS);
      }
      this.db.prepare(`INSERT INTO wake_runs_by_pc(agent_id,machine_id,state,run_id,task_id,session_id,waiting_on,started_at,last_activity_at,resumes_at,problem,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(agent_id,machine_id) DO UPDATE SET state=excluded.state,run_id=excluded.run_id,task_id=excluded.task_id,session_id=excluded.session_id,waiting_on=excluded.waiting_on,started_at=excluded.started_at,last_activity_at=excluded.last_activity_at,resumes_at=excluded.resumes_at,problem=excluded.problem,updated_at=excluded.updated_at`)
        .run(r.agent_id, machineId, row.state, row.run, row.task, row.session, row.waiting_on, row.started_at, activity, r.resumes_at ?? null, r.problem ?? null, now);
    });
    const ref = (task: string | null, session: string | null) => ({ pc: machineId, ...(task ? { task } : {}), ...(session ? { session } : {}) });
    if (r.state === 'waiting') {
      // An item queued behind the live run: the run keeps its state, task and start; only the field changes. No audit.
      if (live) {
        this.db.prepare('UPDATE wake_runs_by_pc SET waiting_on=?, updated_at=? WHERE agent_id=? AND machine_id=?')
          .run(r.waiting_on ?? was!.task_id, now, r.agent_id, machineId);
        return { ok: true };
      }
      write({ state: 'waiting', run: r.run ?? null, task: r.task ?? null, session: r.session_id ?? null, waiting_on: r.waiting_on ?? r.task ?? null, started_at: null });
      return { ok: true };
    }
    const fresh = !live || !same || was!.started_at === null;
    const startedAt = WAKE_LIVE.includes(r.state) ? (fresh ? now : was!.started_at) : was?.started_at ?? null;
    write({ state: r.state, run: r.run ?? (fresh ? null : was!.run_id), task: r.task ?? (fresh ? null : was!.task_id), session: r.session_id ?? (fresh ? null : was!.session_id),
      waiting_on: r.waiting_on ?? null, started_at: startedAt });
    // Claude Code that is not signed in is the PC's problem: one alert per PC naming its agents, closed when a run there ends and none says so.
    if (r.problem === 'claude_signed_out') {
      this.audit.digest('warning', 'claude_signed_out', machineId, { pc: machineId, pc_name: this.keys.machine(machineId)?.name ?? 'a PC',
        message: "Claude Code is not signed in, so woken turns wait. On that PC, as the user the connector runs as, run Claude Code's auth login: the connector's log gives the exact command." }, 'agents', [this.keys.agent(r.agent_id)?.label ?? r.agent_id]);
    } else if (r.state === 'ended') this.audit.settle('claude_signed_out', machineId);
    const task = r.task ?? (fresh ? null : was!.task_id), session = r.session_id ?? (fresh ? null : was!.session_id);
    // A turn the connector started on its own (an item it had refused, offered again) has no delivery order to report: its start is the delivery, so "not delivered: chat in use" ends here.
    if (r.state === 'running' && fresh && task && this.taskPc(task, r.agent_id) === machineId &&
        (r.route_epoch ?? 0) === this.taskRouteEpoch(this.taskTeam(task), r.agent_id) && (!r.turn || this.heldTurn(task, r.agent_id)?.id === r.turn)) {
      try { this.turns?.delivered?.(task, r.agent_id); } catch { /* the console view never blocks a report */ }
    }
    // A held wake can encounter a different local blocker before it starts a run.
    let changedDenial = false;
    if (r.state === 'needs_approval' && was?.state === r.state && r.denial) {
      const previous = this.db.prepare(`SELECT details FROM audit_events WHERE action='connector.wake_needs_approval'
        AND target_kind='agent' AND target_id=? AND json_extract(details,'$.pc')=? ORDER BY id DESC LIMIT 1`).get(r.agent_id, machineId) as { details: string } | undefined;
      const denial = parse(previous?.details ?? '{}', {} as { denial?: typeof r.denial }).denial;
      changedDenial = denial?.tool !== r.denial.tool || denial?.path !== r.denial.path || denial?.remote_control !== r.denial.remote_control;
    }
    if (changedDenial || (WAKE_LIVE.includes(r.state) && fresh) || (r.state !== 'running' && was?.state !== r.state)) this.audit.event({ kind: 'system', id: null }, `connector.wake_${r.state}`, { kind: 'agent', id: r.agent_id }, {
      ...ref(task, session), ...(r.state === 'needs_approval' && r.denial ? { denial: r.denial } : {}),
    });
    if (r.state === 'needs_approval' && live && same && task && this.taskPc(task, r.agent_id) === machineId &&
        (r.route_epoch ?? 0) === this.taskRouteEpoch(this.taskTeam(task), r.agent_id)) {
      const current = this.heldTurn(task, r.agent_id);
      // Older reports omit the turn on exit. Recover the assignment open when the same run started.
      const start = !r.turn && was.started_at !== null ? this.db.prepare(`SELECT id FROM task_turns
        WHERE task_id=? AND holder_agent_id=? AND opened_at<=? AND (closed_at IS NULL OR closed_at>?)
        ORDER BY opened_at DESC LIMIT 1`).get(task, r.agent_id, was.started_at, was.started_at) as { id: string } | undefined : undefined;
      const attempt = r.turn ?? start?.id;
      if (current && attempt && this.sameAssignment(task, r.agent_id, attempt, current)) {
        this.turns?.refused?.(task, r.agent_id, current.id, r.denial?.tool, r.denial?.cause, r.denial?.path);
      }
    }
    return { ok: true };
  }
  private heldTurn(task: string, agentId: string) {
    return this.db.prepare('SELECT id, phase, opened_at, opened_by_kind, opened_by_id, access_wait_at FROM task_turns WHERE task_id=? AND holder_agent_id=? AND closed_at IS NULL')
      .get(task, agentId) as { id: string; phase: string; opened_at: number; opened_by_kind: string; opened_by_id: string | null; access_wait_at: number | null } | undefined;
  }
  private sameAssignment(task: string, agent: string, prior: string, current: NonNullable<ReturnType<Connector['heldTurn']>>): boolean {
    if (prior === current.id) return true;
    // The holder's own task_start creates a new work turn inside its existing assignment. Resuming after a usage
    // limit may continue that immediate transition. Reassignment or a different actor never qualifies.
    return current.phase === 'work' && current.opened_by_kind === 'agent' && current.opened_by_id === agent &&
      !!this.db.prepare("SELECT 1 FROM task_turns WHERE id=? AND task_id=? AND holder_agent_id=? AND phase='queued' AND close_reason='acted' AND closed_at=?")
        .get(prior, task, agent, current.opened_at);
  }
  private taskWakeLaunch(id: string) {
    return this.db.prepare('SELECT machine_id,agent_id,task_id,team_id,turn_id,route_epoch,ended_at FROM task_wake_launches WHERE id=?').get(id) as
      { machine_id: string; agent_id: string; task_id: string; team_id: string; turn_id: string; route_epoch: number; ended_at: number | null } | undefined;
  }
  /** Revalidate a queued task against the accepted turn immediately before the connector spends a model call. */
  wakeValidate(machineId: string, input: { agent_id: string; task: string; turn?: string; order?: string; route_epoch?: number }) {
    const { agent_id: agent, task, turn: prior, order, route_epoch } = input;
    const team = this.taskTeam(task);
    if ((team ? this.teamPc(team, agent) : this.pcOfAgent(agent)) !== machineId) return { state: 'stale' } as const;
    const currentEpoch = this.taskRouteEpoch(team, agent);
    if ((route_epoch ?? 0) !== currentEpoch && (!order || route_epoch !== undefined)) return { state: 'stale' } as const;
    const current = this.heldTurn(task, agent);
    if (!current) {
      // A walkthrough requested after completion is a separate metered wake, with no task turn or task-scoped key.
      const requested = !prior && order && team && this.db.prepare(`SELECT 1 FROM pc_actions o JOIN tasks k ON k.id=? JOIN teams t ON t.id=k.team_id
        WHERE t.status IN ('running','paused') AND o.id=? AND o.machine_id=? AND o.agent_id=? AND o.kind='deliver' AND o.state IN ('fetched','done','failed')
        AND k.status='done' AND k.architecture_requested=1 AND k.architecture_note IS NULL
        AND EXISTS (SELECT 1 FROM json_each(o.payload,'$.items') i WHERE json_extract(i.value,'$.task')=k.id
          AND json_extract(i.value,'$.notice')='plan_request' AND json_extract(i.value,'$.turn') IS NULL
          AND COALESCE(json_extract(i.value,'$.route_epoch'),0)=?)
        AND EXISTS (SELECT 1 FROM agent_notices n WHERE n.agent_id=o.agent_id AND n.kind='task_architecture'
          AND n.ref_id=k.id AND n.ref_state='done' AND n.created_at<=o.created_at)`).get(task, order, machineId, agent, currentEpoch);
      if (!requested) return { state: 'stale' } as const;
      if (this.wakeHold?.(agent)) return { state: 'held', reason: 'wake_held' } as const;
      if (this.pauseHold?.(agent, task, team)) return { state: 'held', reason: 'team_paused' } as const;
      return { state: 'ready', team_id: team, ...(currentEpoch ? { route_epoch: currentEpoch } : {}) } as const;
    }
    if (prior && (order ? prior !== current.id : !this.sameAssignment(task, agent, prior, current))) return { state: 'stale' } as const;
    if (order) {
      const row = this.db.prepare("SELECT payload, created_at FROM pc_actions WHERE id=? AND machine_id=? AND agent_id=? AND kind='deliver' AND state IN ('fetched','done','failed')")
        .get(order, machineId, agent) as { payload: string; created_at: number } | undefined;
      const item = row && parse(row.payload, { items: [] as DeliveryItem[] }).items.find((i) => i.task === task);
      if (!row || !item || (item.route_epoch ?? 0) !== currentEpoch || (item.turn ? item.turn !== current.id : row.created_at < current.opened_at))
        return { state: 'stale' } as const;
    }
    if (this.wakeHold?.(agent)) return { state: 'held', reason: 'wake_held' } as const;
    if (this.pauseHold?.(agent, task)) return { state: 'held', reason: 'team_paused' } as const;
    const taskRow = this.db.prepare('SELECT operator_brief FROM tasks WHERE id=?').get(task) as { operator_brief: string | null } | undefined;
    // needs_access: a run without shell or folders stepped back from this turn (Teams.blockOwn); the connector starts no such run for it.
    return { state: 'ready', turn: current.id, ...(team ? { team_id: team } : {}), ...(currentEpoch ? { route_epoch: currentEpoch } : {}),
      ...(taskRow?.operator_brief ? { operator_brief: taskRow.operator_brief } : {}), ...(current.access_wait_at !== null ? { needs_access: true } : {}) } as const;
  }

  admitWake(machine: string, b: { agent_id: string; run: string; task?: string; order?: string; turn?: string; route_epoch?: number; answer_only?: boolean }) {
    const agent = b.agent_id;
    if (!b.task && !this.ownAgents(machine).has(agent)) throw fail('not_found', 'Agent not found on this PC');
    let task: string | null = null, request: string | null = null, team: string | undefined;
    let scopedTeam = false;
    let taskScope: { turn: string; epoch: number } | undefined;
    if (b.task) {
      const ready = this.wakeValidate(machine, { agent_id: agent, task: b.task, order: b.order, turn: b.turn, route_epoch: b.route_epoch });
      if (ready.state !== 'ready') return { state: 'stale' } as const;
      const row = this.db.prepare('SELECT team_id,request_id FROM tasks WHERE id=?').get(b.task) as { team_id: string | null; request_id: string | null } | undefined;
      if (row?.team_id) {
        task = b.task; team = row.team_id; scopedTeam = true;
        if ('turn' in ready && ready.turn) {
          request = row.request_id;
          taskScope = { turn: ready.turn, epoch: ready.route_epoch ?? 0 };
        }
      }
    } else if (b.order) {
      const orderId = b.order;
      const order = this.db.prepare("SELECT payload FROM pc_actions WHERE id=? AND machine_id=? AND agent_id=? AND kind='deliver' AND state IN ('fetched','done','failed')")
        .get(orderId, machine, agent) as { payload: string } | undefined;
      if (!order) return { state: 'stale' } as const;
      if (order) {
        const payload = parse(order.payload, { items: [] as DeliveryItem[], team_scope: undefined as string | undefined });
        const refs = payload.items.flatMap(item => item.request ? [item.request] : []);
        const active = refs.flatMap(ref => {
          const scope = this.requestTeam(agent, ref);
          return scope ? [{ ref, team: scope }] : [];
        });
        if (refs.length && !active.length) return { state: 'stale' } as const;
        const teams = new Set(active.map(x => x.team));
        if (teams.size > 1) {
          // A connector may still hold a legacy order that folded asks across teams. Replace it with scoped orders.
          tx(this.db, () => {
            this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=NULL WHERE id=?").run(this.now(), orderId);
            for (const { ref, team: scope } of active) this.deliver(agent, { notice: 'request', team: scope, request: ref });
          });
          return { state: 'stale' } as const;
        }
        if (teams.size === 1) {
          team = active[0]!.team;
          if (this.teamPc(team, agent) !== machine) return { state: 'stale' } as const;
          scopedTeam = true;
          request = active.length === 1 ? active[0]!.ref.id : null;
        }
        if (!refs.length && payload.team_scope) {
          const member = this.db.prepare(`SELECT 1 FROM team_members m JOIN teams t ON t.id=m.team_id
            WHERE m.agent_id=? AND m.team_id=? AND m.removed_at IS NULL AND t.status='running'`).get(agent, payload.team_scope);
          if (!member || this.teamPc(payload.team_scope, agent) !== machine || this.pauseHold?.(agent, undefined, payload.team_scope))
            return { state: 'stale' } as const;
          team = payload.team_scope;
          scopedTeam = true;
        }
      }
    }
    if (!scopedTeam && this.pcOfAgent(agent) !== machine) throw fail('not_found', 'Agent not found on this PC');
    if (!team) {
      const rows = this.db.prepare(`SELECT DISTINCT m.team_id FROM team_members m JOIN teams t ON t.id=m.team_id
        WHERE m.agent_id=? AND m.removed_at IS NULL AND t.status='running'`).all(agent) as { team_id: string }[];
      if (rows.length === 1) team = rows[0]!.team_id;
      else if (rows.some(row => this.wakeBudget.config(row.team_id))) return { state: 'unscoped' } as const;
    }
    if (!team) return { state: 'unmetered' } as const;
    // The full wake supervises the process and can stop it at the team's turn limit.
    if (b.answer_only && this.wakeBudget.config(team)) return { state: 'standard_wake' } as const;
    const prior = this.taskWakeLaunch(b.run);
    if (prior && (!taskScope || prior.ended_at !== null || prior.machine_id !== machine || prior.agent_id !== agent || prior.team_id !== team ||
        prior.task_id !== task || prior.route_epoch !== taskScope.epoch || prior.turn_id !== taskScope.turn)) return { state: 'stale' } as const;
    const admission = this.wakeBudget.admit({ id: b.run, machine, agent, team, task, request }, this.status(machine).usage_opt_in === true);
    if (b.order) {
      if (admission.state === 'held') this.db.prepare("UPDATE pc_actions SET result=? WHERE id=? AND state='fetched'")
        .run(JSON.stringify({ wake_hold: admission.reason }), b.order);
      else this.db.prepare("UPDATE pc_actions SET result=NULL WHERE id=? AND state='fetched' AND json_extract(result,'$.wake_hold') IS NOT NULL").run(b.order);
    }
    if (taskScope && admission.state === 'admitted') {
      const now = this.now();
      if (!prior) {
        this.db.prepare(`DELETE FROM task_wake_launches AS l WHERE created_at<? AND NOT EXISTS
          (SELECT 1 FROM session_tokens t WHERE t.task_launch_id=l.id AND t.revoked_at IS NULL AND t.expires_at>?)`)
          .run(now - 86_400_000, now);
        this.db.prepare(`INSERT INTO task_wake_launches(id,machine_id,agent_id,task_id,team_id,turn_id,route_epoch,created_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(b.run, machine, agent, task, team, taskScope.turn, taskScope.epoch, now);
      }
      return { ...admission, task_token: true } as const;
    }
    return admission;
  }

  settleWake(machine: string, b: { agent_id: string; run: string; counters: WakeCounters | null; cancelled?: boolean; budget_stop?: boolean }) {
    const launch = this.taskWakeLaunch(b.run);
    const ownsLaunch = launch?.machine_id === machine && launch.agent_id === b.agent_id;
    if (!ownsLaunch && !this.ownAgents(machine).has(b.agent_id)) throw fail('not_found', 'Agent not found on this PC');
    if (ownsLaunch && launch.ended_at === null) this.db.prepare('UPDATE task_wake_launches SET ended_at=? WHERE id=?').run(this.now(), b.run);
    this.wakeBudget.settle(machine, b.agent_id, b.run, this.status(machine).usage_opt_in === true ? b.counters : null, b.cancelled === true, b.budget_stop === true);
    return { ok: true };
  }

  private answerOnlyRef(machine: string, agent: string, order: string) {
    if (!this.ownAgents(machine).has(agent) || this.wakeHold?.(agent) || this.isLocked(machine))
      return null;
    const row = this.db.prepare("SELECT payload FROM pc_actions WHERE id=? AND machine_id=? AND agent_id=? AND kind='deliver' AND state IN ('fetched','done')")
      .get(order, machine, agent) as { payload: string } | undefined;
    const items = row ? parse(row.payload, { items: [] as DeliveryItem[] }).items : [];
    const ref = items.length === 1 ? items[0]?.request : undefined;
    const team = ref && this.requestTeam(agent, ref, true);
    return team && this.teamPc(team, agent) === machine ? ref : null;
  }

  answerOnlyPlan(machine: string, agent: string, order: string) {
    const ref = this.answerOnlyRef(machine, agent, order);
    return { plan: ref ? this.requests?.answerPlan(ref.id, agent, ref.attempt) ?? null : null };
  }

  finishAnswerOnly(machine: string, b: { agent_id: string; order: string; request_id: string; attempt: number; answer: string }) {
    const ref = this.answerOnlyRef(machine, b.agent_id, b.order);
    if (!ref || ref.id !== b.request_id || ref.attempt !== b.attempt || !this.requests)
      throw fail('conflict', 'This answer no longer belongs to the delivered request.');
    const answer = this.pcText(machine, b.answer).trim();
    if (!answer) throw fail('invalid_argument', 'The answer is empty.');
    return this.requests.finishAnswer(ref.id, b.agent_id, ref.attempt, answer);
  }
  /** The completion check after a run: the open turns the agent still holds (a queued one was not acted on) and whether a task is still open. */
  wakeCheck(machineId: string, agentId: string, task?: string, routeEpoch?: number) {
    if (!this.ownAgents(machineId).has(agentId)) throw fail('not_found', 'Agent not found on this PC');
    const taskCurrent = !task || this.currentWakeCheckRoute(machineId, agentId, task, routeEpoch);
    const taskOpen = task && this.turns ? taskCurrent && this.turns.open(task) : null;
    this.turnEnded?.(agentId);
    // On standby, the wake starts nothing more for the agent, as for a paused team. While a move of it is open it is not
    // told "paused", which would drop the waiting work: a resume that could not run still waits, or is tried again.
    if (this.wakeHold?.(agentId) === 'standby') {
      if (!this.moveOpen?.(agentId)) return { held: [], pending: 0, pending_requests: 0, task_open: false, paused: true };
      return { held: [], pending: 0, pending_requests: 0, task_open: taskOpen, paused: false };
    }
    const held = (this.turns?.held(agentId) ?? []).filter((h) => (h.task_id !== task || taskCurrent) &&
      this.taskPc(h.task_id, agentId) === machineId && !this.pauseHold?.(agentId, h.task_id))
      .slice(0, 40).map((h) => ({ task: h.task_id, phase: h.phase }));
    // paused: the agent's team is paused (Stop team), so the wake starts nothing more for it; a turn already running ends as it is.
    // pending: work the agent has been sent and has not confirmed (work_ack, session_ack). The connector asks for it when an item reached a turn that was already ending: the turn may never have read it.
    const pendingTeamWork = this.db.prepare("SELECT team_id, COUNT(*) n FROM work_items WHERE agent_id=? AND acked_at IS NULL AND NOT (kind='channel_event' AND created_at<?) GROUP BY team_id")
      .all(agentId, this.now() - CHANNEL_EVENT_MS) as { team_id: string | null; n: number }[];
    const pendingRequests = this.pendingRequests?.(agentId).filter((request) => this.teamPc(request.team_id, agentId) === machineId).length ?? 0;
    const pending = pendingTeamWork.filter((w) => !w.team_id || (this.teamPc(w.team_id, agentId) === machineId && !this.pauseHold?.(agentId, undefined, w.team_id)))
      .reduce((n, w) => n + w.n, pendingRequests);
    return { held, pending, pending_requests: pendingRequests,
      task_open: taskOpen, paused: this.turns?.paused?.(agentId, machineId) ?? false };
  }

  private currentWakeCheckRoute(machine: string, agent: string, task: string, reportedEpoch?: number): boolean {
    if (this.taskPc(task, agent) !== machine) return false;
    const epoch = this.taskRouteEpoch(this.taskTeam(task), agent);
    if (reportedEpoch !== undefined || epoch === 0) return epoch === (reportedEpoch ?? 0);
    // Older connectors omit the epoch. Use the handed order for the current turn as evidence
    // so a session from before a move cannot mistake a newly queued assignment for its own.
    const turn = this.heldTurn(task, agent);
    if (!turn) return false;
    const orders = this.db.prepare(`SELECT DISTINCT json_extract(i.value,'$.turn') turn_id FROM pc_actions p, json_each(p.payload,'$.items') i
      WHERE p.machine_id=? AND p.agent_id=? AND p.kind='deliver' AND p.state IN ('fetched','done')
        AND json_extract(i.value,'$.task')=? AND json_extract(i.value,'$.route_epoch')=?`)
      .all(machine, agent, task, epoch) as { turn_id: string | null }[];
    return orders.some(order => order.turn_id && this.sameAssignment(task, agent, order.turn_id, turn));
  }
  /**
   * The model the operator chose for an agent of this PC (the console's Model row), asked by the connector before it starts a run: `chosen` is false
   * until someone chose (the folder's own model stays), `model` null is the PC default. Read only; a name, never a key.
   */
  agentModel(machineId: string, agentId: string): { chosen: boolean; model: string | null } {
    if (!this.ownAgents(machineId).has(agentId)) throw fail('not_found', 'Agent not found on this PC');
    const a = this.keys.agent(agentId);
    return { chosen: a?.model_chosen_at != null, model: a?.model_chosen_at != null ? a.model_choice ?? null : null };
  }
  /**
   * The role file's text for an agent of this PC as the hub holds it now, asked by `conclave repair`; null when the hub has
   * none for it. Read only.
   */
  agentRole(machineId: string, agentId: string, render: (agentId: string) => string | null): { instructions: string | null } {
    if (!this.ownAgents(machineId).has(agentId)) throw fail('not_found', 'Agent not found on this PC');
    return { instructions: render(agentId) };
  }
  /**
   * One agent's latest woken run, for a wake the hub decides on (docs/vault.md, "Who wakes curators"): whether it still
   * lives (reported within the quiet limit, or paused until a later time), and when it ended.
   */
  runOf(agentId: string, now = this.now()): { live: boolean; ended_at: number | null } {
    const rows = this.db.prepare('SELECT state, resumes_at, updated_at FROM wake_runs_by_pc WHERE agent_id=? ORDER BY updated_at DESC')
      .all(agentId) as { state: string; resumes_at: number | null; updated_at: number }[];
    const live = rows.some(w => WAKE_LIVE.includes(w.state) && (now - w.updated_at < WAKE_QUIET_MS || (w.resumes_at ?? 0) > now));
    const newest = rows[0];
    return { live, ended_at: !live && (newest?.state === 'ended' || newest?.state === 'stopped') ? newest.updated_at : null };
  }
  /** The runs of this PC's agents, for the console: a run with no activity for 30 minutes is flagged (nothing stops by itself). */
  wakeRuns(machineId: string) {
    return (this.db.prepare('SELECT * FROM wake_runs_by_pc WHERE machine_id=? ORDER BY updated_at DESC').all(machineId) as WakeRunRow[])
      .map(w => this.viewWakeRun(w));
  }

  private viewWakeRun(w: WakeRunRow) {
    return { agent_id: w.agent_id, state: w.state, run_id: w.run_id, task: w.task_id, session_id: w.session_id, waiting_on: w.waiting_on,
      started_at: w.started_at, last_activity_at: w.last_activity_at, resumes_at: w.resumes_at, problem: w.problem,
      no_activity: w.state === 'running' && this.now() - (w.last_activity_at ?? w.updated_at) >= WAKE_QUIET_MS };
  }

  /** One agent's latest report from each PC, with running work first on the Status card. */
  wakeRunsOf(agentId: string) {
    const rows = this.db.prepare(`SELECT w.*, m.name AS pc_name, t.title AS task_title FROM wake_runs_by_pc w
      LEFT JOIN machines m ON m.id=w.machine_id LEFT JOIN tasks t ON t.id=w.task_id
      WHERE w.agent_id=? ORDER BY (w.state IN ('running','waiting','paused_usage')) DESC, w.updated_at DESC, w.machine_id`)
      .all(agentId) as (WakeRunRow & { pc_name: string | null; task_title: string | null })[];
    return rows.map(w => ({ ...this.viewWakeRun(w), pc: w.machine_id, pc_name: w.pc_name, task_title: w.task_title }));
  }
  /**
   * The operator's Stop (docs/connector.md, "The wake"): one `deliver` order with reason `stop` and no items, to the PC the run
   * reported from, audited (`connector.wake_stop`). The connector ends the run after its current tool call and keeps its session;
   * whatever only the run held (its unsaved files, its unsent words) is lost, the hub's records and git are not. A run that is not
   * live, or a PC that is suspended or disconnected, is refused.
   */
  stopRun(agentId: string, actor: Actor, expectedRun?: string | null, expectedPc?: string): { order: string } {
    const rows = this.db.prepare('SELECT * FROM wake_runs_by_pc WHERE agent_id=?').all(agentId) as WakeRunRow[];
    const live = rows.filter(w => WAKE_LIVE.includes(w.state));
    const matching = live.filter(w => (!expectedPc || w.machine_id === expectedPc) && (expectedRun === undefined || w.run_id === expectedRun));
    if (matching.length > 1) throw fail('conflict', 'Choose the PC of the run you want to stop.');
    const w = matching[0];
    if (!w && (expectedPc || expectedRun !== undefined) && live.length)
      throw fail('conflict', 'This run has already changed. Refresh the agent status before stopping its current run.');
    if (!w) throw fail('invalid_state', 'This agent has no woken run to stop.');
    const pc = w.machine_id;
    if (this.keys.machine(pc)?.status !== 'active' || this.disconnected(pc)) throw fail('invalid_state', 'The PC of this run has no access now, so it cannot be told to stop.');
    if (this.tooOld(pc, 'deliver')) throw this.tooOldFail(pc);
    const now = this.now();
    const version = this.reportedVersion(pc);
    const attempt = version && cmpVersion(version, '1.0.19') >= 0 ? w.run_id : null;
    return tx(this.db, () => {
      const open = this.db.prepare("SELECT id FROM pc_actions WHERE machine_id=? AND kind='deliver' AND state IN ('queued','fetched') AND expires_at>? AND json_extract(payload,'$.agent_id')=? AND json_extract(payload,'$.reason')='stop' AND json_extract(payload,'$.run') IS ?")
        .get(pc, now, agentId, attempt) as { id: string } | undefined;
      if (open) return { order: open.id };
      const id = `pca_${randomToken(10)}`;
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'deliver','queued',?,?,?,?)")
        .run(id, pc, JSON.stringify({ agent_id: agentId, items: [], reason: 'stop', ...(attempt ? { run: attempt } : {}) }), now, who(actor), now + ORDER_TTL_MS);
      this.audit.event(actor, 'connector.wake_stop', { kind: 'agent', id: agentId }, { pc, order: id, ...(w.task_id ? { task: w.task_id } : {}), run_state: w.state });
      this.streams.signal(pc);
      return { order: id };
    });
  }

  /**
   * The operator's Wake again (docs/connector.md, "Wake again"): one new delivery order for work the agent already holds, so its PC
   * starts a turn now. Re-sending a task to its own holder is refused ("already with that worker"), and the connector tries an agent
   * held because Claude Code was signed out again only on new work or a restart: this order is that new work. `task` picks one held
   * task, else the first one held. Refused while a woken run lives, when the agent holds nothing (or not that task), and when its PC
   * cannot take the order. The notice is the turn's own (review, changes requested, or assigned). Audited (`connector.wake_again`).
   */
  wakeAgain(agentId: string, actor: Actor, task?: string, team?: string): { order: string; task: string | null; pc: string; pc_name: string | null } {
    const defaultPc = this.pcOfAgent(agentId);
    const currentOnPc = (pc: string | null) => this.db.prepare('SELECT * FROM wake_runs_by_pc WHERE agent_id=? AND machine_id=?')
      .get(agentId, pc) as WakeRunRow | undefined;
    const w = currentOnPc(defaultPc);
    const held = this.turns?.held(agentId) ?? [];
    const intendedTask = task ?? (!team && (w?.state === 'needs_approval' || w?.problem === 'work_scope_lost') ? w.task_id : null);
    const pick = intendedTask ? held.find((h) => h.task_id === intendedTask) : team ? undefined : held[0];
    if (intendedTask && !pick) throw fail('invalid_state', 'This agent does not hold that task now, so there is nothing to wake it for.');
    const request = pick ? undefined : this.pendingRequests?.(agentId).find((p) => !team || p.team_id === team);
    // A decision the agent asked for and has not confirmed (an access or recruit request answered) waits on it too.
    const decision = pick || request ? null : this.keys.unconfirmedNotice(agentId, DECISION_NOTICES);
    if (!pick && !request && !decision) throw fail('invalid_state', 'Nothing waits on this agent, so there is nothing to wake it for.');
    // The decision's wake goes to its request's team (as its first wake did), unless the operator named a team.
    const decisionTeam = decision ? team ?? decision.team ?? undefined : undefined;
    if (this.pauseHold?.(agentId, pick?.task_id, request?.team_id ?? decisionTeam)) throw fail('paused', "The agent's team is paused: the work is held until the team resumes, and the resume wakes the agent for it.");
    const pc = request ? this.teamPc(request.team_id, agentId) : pick ? this.taskPc(pick.task_id, agentId) : decisionTeam ? this.teamPc(decisionTeam, agentId) : defaultPc;
    const current = pc === defaultPc ? w : currentOnPc(pc);
    if (current && WAKE_LIVE.includes(current.state))
      throw fail('invalid_state', 'This agent is in a woken turn now: wait for it to end, or stop it first.');
    if (!pc) throw fail('invalid_state', "The recipient's team key is not paired to a PC.");
    if (this.keys.machine(pc)?.status !== 'active' || this.measureOnly(pc) || this.disconnected(pc)) throw fail('invalid_state', "The agent's PC has no access now, so it cannot be woken.");
    if (this.tooOld(pc, 'deliver')) throw this.tooOldFail(pc);
    const status = pick ? (this.db.prepare('SELECT status FROM tasks WHERE id=?').get(pick.task_id) as { status: string } | undefined)?.status : undefined;
    const notice = decision ? decision.kind : request ? 'request' : pick?.phase === 'review' ? 'review_requested' : status === 'changes_requested' ? 'changes_requested' : 'task_assigned';
    const r = this.deliver(agentId, { notice, task: pick?.task_id, team: request?.team_id ?? decisionTeam, from: 'operator',
      ...(request ? { request: { id: request.id, attempt: request.reopened_at ?? 0 } } : {}) });
    if (!r) throw fail('invalid_state', "The agent's PC does not take a wake for it now (the agent is on standby, or the PC is too old for this notice).");
    this.audit.event(actor, 'connector.wake_again', { kind: 'agent', id: agentId }, { pc, order: r.order, ...(pick ? { task: pick.task_id } : request ? { team: request.team_id } : decisionTeam ? { team: decisionTeam } : {}), notice, ...(r.folded ? { folded: true } : {}) });
    return { order: r.order, task: pick?.task_id ?? null, pc, pc_name: this.keys.machine(pc)?.name ?? null };
  }

  /** Recently reported open relays on an available PC. Only actual delivery confirms where work landed. */
  reportedOpenAgents(machineId: string): Set<string> | null {
    if (this.keys.machine(machineId)?.status !== 'active' || this.disconnected(machineId) || this.isLocked(machineId) || this.measureOnly(machineId)) return null;
    const r = this.db.prepare('SELECT last_check_in_at,agents FROM connector_reports WHERE machine_id=?').get(machineId) as
      { last_check_in_at: number; agents: string } | undefined;
    if (!r || this.now() - r.last_check_in_at >= ONLINE_MS) return null;
    const agents = parse(r.agents, [] as { agent_id: string; state: string }[]);
    return new Set(agents.filter(a => a.state === 'open' || a.state === 'chat_in_use').map(a => a.agent_id));
  }

  /** The PC's connector status, every field null until reported (docs/connector.md, "PC status"). */
  private runProblems(machineId: string) { return (this.db.prepare('SELECT agent_id, problem, resumes_at FROM wake_runs_by_pc WHERE machine_id=? AND problem IS NOT NULL ORDER BY updated_at DESC').all(machineId) as unknown as { agent_id: string; problem: string; resumes_at: number | null }[]); }
  status(machineId: string) {
    const r = this.db.prepare('SELECT * FROM connector_reports WHERE machine_id=?').get(machineId) as unknown as ReportRow | undefined;
    const approved = this.approvedVersions();
    const workUnavailable = this.isLocked(machineId) ? 'PC work is locked.' : this.measureOnly(machineId) ? 'This connector only reports hardware measurements.' : null;
    // Disconnected (until Re-enrol PC ends it) and Suspended come before Online: neither reads "Offline since".
    const held = this.disconnected(machineId) ? 'disconnected' as const : this.keys.machine(machineId)?.status === 'suspended' ? 'suspended' as const : null;
    if (!r) {
      return { online: false, status: held ?? 'never' as const, first_check_in_at: null, last_check_in_at: null, version: null, platform: null, node: null, git: null, clients: [],
        work_unavailable: workUnavailable,
        auto_update: null, remote_cleanup: null, solo_file_jobs: false, solo_claude_jobs: false, solo_hermes_jobs: false, solo_ssh_jobs: false, remove_connector_with_last_hub: null, usage_opt_in: null, destinations: null, isolation: null, key_store: null, legacy_leftovers: null, legacy_leftover_kinds: null, hermes_models: [], version_status: null, update_available: null, update_needed: false, can_open_console: false, run_problems: this.runProblems(machineId), last_update: this.lastUpdate(machineId) };
    }
    const online = !held && this.now() - r.last_check_in_at < ONLINE_MS;
    const vs = r.version ? (this.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(r.version) as { status: string } | undefined)?.status ?? null : null;
    const newer = r.version ? approved.filter((v) => cmpVersion(v, r.version!) > 0) : [];
    return {
      online, status: held ?? (online ? 'online' as const : 'offline' as const), first_check_in_at: r.first_check_in_at, last_check_in_at: r.last_check_in_at,
      work_unavailable: workUnavailable,
      version: r.version, platform: r.platform, node: r.node, git: r.git, clients: parse(r.clients, [] as unknown[]),
      auto_update: bool(r.auto_update), remote_cleanup: bool(r.remote_cleanup), solo_file_jobs: r.solo_file_jobs === 1, solo_claude_jobs: r.solo_claude_jobs === 1, solo_hermes_jobs: r.solo_hermes_jobs === 1, solo_ssh_jobs: r.solo_file_jobs === 1 && r.solo_ssh_evidence === 1, remove_connector_with_last_hub: bool(r.remove_with_last_hub), usage_opt_in: bool(r.usage_opt_in),
      destinations: parse(r.destinations, null as { id: string; label: string; approval?: string; source_read?: true; source_approval?: string; repository_approval?: string; repository_project?: string }[] | null), isolation: r.isolation, key_store: r.key_store, legacy_leftovers: bool(r.legacy_leftovers), legacy_leftover_kinds: parse(r.legacy_leftover_kinds, null as string[] | null), hermes_models: parse(r.hermes_models, [] as string[]),
      version_status: vs, update_available: newer.length ? newer[newer.length - 1]! : null, update_needed: vs === 'retired' || newer.length > 0,
      can_open_console: Boolean(online && r.isolation === 'standard' && r.version && cmpVersion(r.version, OPEN_CONSOLE_VERSION) >= 0
        && !this.measureOnly(machineId) && !this.isLocked(machineId)),
      // Woken runs on this PC that could not go on, in fixed words (Hermes: model credentials missing or invalid, rate limited).
      run_problems: this.runProblems(machineId),
      // The last update the connector tried: the version, whether it went through, why not, and where the files came from.
      last_update: this.lastUpdate(machineId),
    };
  }

  // ───── agents and the setup timeline ─────
  /**
   * This PC's agents (any slot of any of its requests, closed ones too) that the hub retired (archived) or that were removed
   * from every team they were in (each membership row has removed_at, none is live). Labels are the hub labels; the team is the
   * one of the agent's latest slot on this PC (null for a vault agent).
   */
  private removedAgents(machineId: string): { agent_id: string; label: string; reason: 'retired' | 'removed'; team_id: string | null; team_name: string | null }[] {
    return this.db.prepare(`SELECT x.agent_id, x.label, x.reason, x.team_id, t.name AS team_name FROM (
        SELECT a.id AS agent_id, a.label, CASE WHEN a.status='archived' THEN 'retired' ELSE 'removed' END AS reason,
          (SELECT r.team_id FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id WHERE r.machine_id=?1 AND s.agent_id=a.id ORDER BY s.created_at DESC LIMIT 1) AS team_id
        FROM agents a
        WHERE a.id IN (SELECT s.agent_id FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id WHERE r.machine_id=?1)
          AND (a.status='archived' OR (EXISTS (SELECT 1 FROM team_members m WHERE m.agent_id=a.id)
            AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.agent_id=a.id AND m.removed_at IS NULL)))) x
      LEFT JOIN teams t ON t.id=x.team_id
      ORDER BY x.label COLLATE NOCASE, x.agent_id`).all(machineId) as { agent_id: string; label: string; reason: 'retired' | 'removed'; team_id: string | null; team_name: string | null }[];
  }
  /**
   * The PC's setup timeline. `removed` lists its retired or removed agents. With `forConnector` (the connector's own route)
   * they are left out of `agents`, so the PC never shows them as Ready to open or Key refused, and each slot agent carries its
   * current hub label, its role, team role and team name. The console's PC page keeps the answer it had, plus `removed`.
   */
  timeline(machineId: string, opts: { forConnector?: boolean } = {}) {
    const pc = this.keys.machine(machineId);
    if (!pc) throw fail('not_found', 'PC not found');
    const removed = this.removedAgents(machineId);
    const gone = opts.forConnector ? new Set(removed.map((r) => r.agent_id)) : new Set<string>();
    const st = this.status(machineId);
    const reportedRows = new Map(parse((this.db.prepare('SELECT agents FROM connector_reports WHERE machine_id=?').get(machineId) as { agents: string } | undefined)?.agents ?? null, [] as { agent_id: string; state: string; profile?: string; profile_hidden?: true }[]).map((a) => [a.agent_id, a]));
    const bridge = this.db.prepare("SELECT created_at FROM bridge_keys WHERE machine_id=? AND status<>'revoked' ORDER BY created_at DESC LIMIT 1").get(machineId) as { created_at: number } | undefined;
    const reqs = this.db.prepare("SELECT id, state, body, filed_at, decided_at, collected_at, team_id FROM onboarding_requests WHERE machine_id=? AND kind<>'rotate' AND state NOT IN ('denied','withdrawn','cancelled') ORDER BY filed_at").all(machineId) as { id: string; state: string; body: string; filed_at: number; decided_at: number | null; collected_at: number | null; team_id: string | null }[];
    // live: the agent's session keys the hub still accepts. A connected agent with none is never shown as Connected.
    // retired (docs/connector.md, "Only current agents count"): archived, or the PC confirmed its keys for a team and it is in no
    // live team any more. A vault agent (no team) stays current until archived. Retired agents never count in the steps.
    const all = this.db.prepare(`SELECT s.agent_id, a.label, s.role, s.team_role, s.status, r.team_id, t.name AS team_name, a.connected_at, a.last_active_at, a.client,
        (SELECT COUNT(*) FROM credentials c WHERE c.agent_id=s.agent_id AND c.kind='session_key' AND c.status='active') AS live,
        CASE WHEN a.status='archived' THEN 1 WHEN r.team_id IS NOT NULL AND s.status='confirmed' AND NOT EXISTS (SELECT 1 FROM team_members tm JOIN teams t ON t.id=tm.team_id
          WHERE tm.agent_id=s.agent_id AND tm.removed_at IS NULL AND t.status NOT IN ('done','stopped')) THEN 1 ELSE 0 END AS retired
      FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id JOIN agents a ON a.id=s.agent_id
        LEFT JOIN teams t ON t.id=r.team_id
      WHERE r.machine_id=? AND r.kind<>'rotate' AND s.status<>'closed' ORDER BY s.created_at`).all(machineId) as { agent_id: string; label: string; role: string; team_role: string; status: string; team_id: string | null; team_name: string | null; connected_at: number | null; last_active_at: number | null; client: string | null; live: number; retired: number }[];
    const slots = all.filter((s) => !s.retired && !gone.has(s.agent_id));
    const retired = this.retiredOn(machineId, all);

    type Next = { action: string; who: 'you' | 'pc_user' | 'agent' } | null;
    type Agent = { agent_id: string | null; label: string; team_id: string | null; state: 'waiting_for_approval' | 'ready_to_open' | 'connected' | 'key_refused'; client?: string; role?: string; team_role?: string; team_name?: string | null; next: Next; connected_at: number | null; last_active_at: number | null; pc_reported: string | null; pc_profile: PcProfile };
    const agents: Agent[] = [];
    for (const q of reqs.filter((x) => x.state === 'submitted' || x.state === 'needs_changes')) {
      const roles = parse(q.body, {} as { roles?: { name?: string; count?: number }[] }).roles ?? [];
      for (const ro of roles) for (let i = 1; i <= Math.min(Math.max(ro.count ?? 1, 1), 50); i++) {
        agents.push({ agent_id: null, label: (ro.count ?? 1) > 1 ? `${ro.name ?? 'agent'} ${i}` : String(ro.name ?? 'agent'), team_id: q.team_id, state: 'waiting_for_approval', next: { action: 'Approve the team request', who: 'you' }, connected_at: null, last_active_at: null, pc_reported: null, pc_profile: null });
      }
    }
    for (const s of slots) {
      // Three states (review v2 §3): keys not collected yet is Ready to open, with the PC user's next step.
      // An agent whose keys the hub no longer accepts (revoked or suspended) is Key refused, not Connected.
      const refused = s.status !== 'waiting' && !s.live;
      const state = refused ? 'key_refused' as const : s.connected_at ? 'connected' as const : 'ready_to_open' as const;
      const next: Next = refused ? { action: 'Give the agent a new key', who: 'you' } : s.connected_at ? null : s.status === 'waiting' ? { action: 'Continue setup on the PC', who: 'pc_user' } : { action: 'Open the agent on the PC', who: 'pc_user' };
      // The agent's name as it is now, on the console and the connector's screen alike (the slot keeps the name from approval); the connector also gets its place.
      const place = opts.forConnector ? { role: s.role, team_role: s.team_role, team_name: s.team_name } : {};
      agents.push({ agent_id: s.agent_id, label: s.label, team_id: s.team_id, state, client: s.client ?? 'claude', ...place, next, connected_at: s.connected_at, last_active_at: s.last_active_at, pc_reported: reportedRows.get(s.agent_id)?.state ?? null, pc_profile: pcProfileOf(reportedRows.get(s.agent_id)) });
    }

    type Step = { step: string; state: 'done' | 'waiting' | 'failed' | 'not_yet'; at: number | null; reason: string | null; next: { action: string; who: 'you' | 'pc_user' | 'agent' } | null };
    // Paired from the moment the PC's own code was redeemed (pairing or setup.mjs enrol), else its first check-in.
    const redeemed = (this.db.prepare("SELECT MIN(used_at) AS at FROM enrolment_codes WHERE machine_id=? AND expires_at IS NULL AND used_at IS NOT NULL AND status<>'revoked'").get(machineId) as { at: number | null }).at;
    const pairedAt = redeemed ?? st.first_check_in_at ?? bridge?.created_at ?? null;
    const steps: Step[] = [{ step: 'added', state: 'done', at: pc.created_at, reason: null, next: null }];
    // A PC set up before the connector (the older helper, or by hand) works through its app key: its agents call tools through
    // it, with no pairing, no team request and no pickup. The checklist says so instead of "has not paired yet" next to the
    // agents that work (the PC page lists them from the same calls).
    if (pairedAt === null && !reqs.length && !slots.length) {
      const calls = this.db.prepare(`SELECT MIN(created_at) AS first, COUNT(DISTINCT agent_id) AS n FROM tool_invocations WHERE app_credential_id IN (SELECT id FROM credentials WHERE machine_id=? AND kind='app_key')
        AND agent_id IS NOT NULL AND tool NOT IN ('session_login','session_whoami')`).get(machineId) as { first: number | null; n: number };
      if (calls.first !== null) {
        steps.push({ step: 'app_key', state: 'done', at: calls.first, reason: "Its agents log in with this PC's app key; the connector is not paired. Re-enrol PC makes a pairing code if you want the connector.", next: null });
        steps.push({ step: 'agents_connected', state: 'done', at: calls.first, reason: `${calls.n} ${calls.n === 1 ? 'agent has' : 'agents have'} worked through this PC.`, next: null });
        return { steps, agents, retired, removed };
      }
    }
    steps.push(pairedAt !== null ? { step: 'paired', state: 'done', at: pairedAt, reason: null, next: null }
      : { step: 'paired', state: 'waiting', at: null, reason: 'The connector has not paired with this hub yet.', next: { action: 'Enter the pairing code on the PC', who: 'pc_user' } });
    const filed = reqs[0];
    steps.push(filed ? { step: 'request_filed', state: 'done', at: filed.filed_at, reason: null, next: null }
      : { step: 'request_filed', state: pairedAt !== null ? 'waiting' : 'not_yet', at: null, reason: null, next: pairedAt !== null ? { action: 'Ask for a team on the PC', who: 'pc_user' } : null });
    const pending = reqs.filter((x) => x.state === 'submitted' || x.state === 'needs_changes');
    const decided = reqs.filter((x) => x.decided_at !== null && x.state !== 'submitted' && x.state !== 'needs_changes');
    steps.push(!filed ? { step: 'approved', state: 'not_yet', at: null, reason: null, next: null }
      : pending.some((x) => x.state === 'needs_changes') ? { step: 'approved', state: 'waiting', at: null, reason: 'You asked for changes to the request.', next: { action: 'Change the request and file it again', who: 'agent' } }
      : pending.length ? { step: 'approved', state: 'waiting', at: null, reason: null, next: { action: 'Approve the team request', who: 'you' } }
      : { step: 'approved', state: 'done', at: Math.max(...decided.map((x) => x.decided_at!)) || null, reason: null, next: null });
    const uncollected = slots.filter((s) => s.status === 'waiting');
    steps.push(!slots.length ? { step: 'keys_collected', state: 'not_yet', at: null, reason: null, next: null }
      : uncollected.length ? { step: 'keys_collected', state: 'waiting', at: null, reason: `${uncollected.length} of ${slots.length} agents have no keys on the PC yet.`, next: { action: 'Collect the keys on the PC', who: 'pc_user' } }
      : { step: 'keys_collected', state: 'done', at: Math.max(0, ...reqs.map((x) => x.collected_at ?? 0)) || null, reason: null, next: null });
    const ready = agents.filter((a) => a.state === 'ready_to_open' && a.agent_id && slots.find((s) => s.agent_id === a.agent_id)?.status !== 'waiting');
    const broken = agents.filter((a) => a.pc_reported === 'repair_connection' || a.state === 'key_refused');
    const refusedN = broken.filter((a) => a.state === 'key_refused').length;
    steps.push(!slots.length || uncollected.length === slots.length ? { step: 'agents_connected', state: 'not_yet', at: null, reason: null, next: null }
      : refusedN ? { step: 'agents_connected', state: 'failed', at: null, reason: `${refusedN} ${refusedN === 1 ? "agent can't" : "agents can't"} sign in.`, next: { action: refusedN === 1 ? 'Give the agent a new key' : 'Give each agent a new key', who: 'you' } }
      : broken.length ? { step: 'agents_connected', state: 'failed', at: null, reason: `${broken.length} ${broken.length === 1 ? "agent can't" : "agents can't"} reach the hub.`, next: { action: 'Repair the connection on the PC', who: 'pc_user' } }
      : ready.length ? { step: 'agents_connected', state: 'waiting', at: null, reason: `${ready.length} of ${slots.length} agents have not made their first call yet.`, next: { action: 'Open the agent on the PC', who: 'pc_user' } }
      : { step: 'agents_connected', state: 'done', at: Math.max(0, ...agents.map((a) => a.connected_at ?? 0)) || null, reason: null, next: null });
    return { steps, agents, retired, removed };
  }

  /** The newest clean-up of retired agents on this PC: a release order whose id names no checkout (`retired_…`). */
  private lastCleanup(machineId: string) {
    const a = this.db.prepare(`SELECT * FROM pc_actions WHERE machine_id=? AND kind='release' AND substr(json_extract(payload,'$.checkout_id'),1,8)='retired_'
      ORDER BY state IN ('queued','fetched') DESC, created_at DESC, rowid DESC LIMIT 1`).get(machineId) as unknown as ActionRow | undefined;
    if (!a) return null;
    const r = parse(a.result, {} as { removed?: string[]; kept?: { agent_id: string; reason: string }[] });
    const label = this.db.prepare('SELECT label FROM agents WHERE id=?');
    const keptAgents = (r.kept ?? []).map((k) => ({ agent_id: k.agent_id, label: (label.get(k.agent_id) as { label: string } | undefined)?.label ?? k.agent_id, reason: k.reason }));
    return { id: a.id, state: a.state, finished_at: a.finished_at, removed: r.removed?.length ?? 0, kept: keptAgents.length, kept_agents: keptAgents };
  }
  /**
   * The retired agents whose folder entries may still be on this PC (docs/connector.md, "Clean up retired agents"): every
   * retired slot's agent, less those a finished release order on this PC already answered for (removed, or kept with a reason).
   */
  private retiredOn(machineId: string, all: { agent_id: string; label: string; retired: number }[]) {
    const answered = new Set<string>();
    const retained = new Map<string, string>();
    for (const o of this.db.prepare("SELECT json_extract(payload,'$.checkout_id') AS target, result FROM pc_actions WHERE machine_id=? AND kind='release' AND state='done' ORDER BY finished_at, rowid").all(machineId) as { target: string; result: string | null }[]) {
      const r = parse(o.result, {} as { removed?: string[]; kept?: { agent_id: string; reason: string }[] });
      for (const x of r.removed ?? []) { answered.add(x); retained.delete(x); }
      for (const k of r.kept ?? []) {
        answered.add(k.agent_id);
        if (o.target?.startsWith('retired_')) retained.set(k.agent_id, k.reason);
      }
    }
    const seen = new Set<string>(), agents: { agent_id: string; label: string }[] = [];
    for (const s of all) if (s.retired && !answered.has(s.agent_id) && !seen.has(s.agent_id)) { seen.add(s.agent_id); agents.push({ agent_id: s.agent_id, label: s.label }); }
    const retained_recruits = [...retained].flatMap(([agent_id, reason]) => {
      const agent = this.keys.agent(agent_id);
      return agent?.recruited_team_id && agent.status === 'archived' ? [{ agent_id, label: agent.label, reason }] : [];
    });
    const pc = this.keys.machine(machineId);
    return { agents, cleanup: this.lastCleanup(machineId), retained_recruits, can_clean_up: !!pc && pc.status !== 'retired' && !this.disconnected(machineId) && this.takes(machineId, 'release') };
  }
  /**
   * Clean up the retired agents of this PC (POST /api/pcs/:id/cleanup-retired): one release order, each agent with the key it
   * had here (its slot's, else its newest session key bound to this PC). Refused while one is open, or when there is none to do.
   */
  cleanupRetired(machineId: string, actor: Actor): { action: string; agents: number } {
    const t = this.timeline(machineId);
    if (!t.retired.can_clean_up) throw fail('invalid_state', 'This PC cannot take a clean-up: it is retired or disconnected, or its connector is too old.');
    const st = t.retired.cleanup?.state;
    if (st === 'queued' || st === 'fetched') throw fail('invalid_state', 'A clean-up of retired agents is already waiting for this PC.');
    const entries = t.retired.agents.flatMap((a) => {
      const k = (this.db.prepare(`SELECT c.id, c.key_id FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id JOIN credentials c ON c.id=s.credential_id
          WHERE s.agent_id=? AND r.machine_id=? AND s.status<>'closed' ORDER BY s.created_at DESC LIMIT 1`).get(a.agent_id, machineId)
        ?? this.db.prepare("SELECT id, key_id FROM credentials WHERE agent_id=? AND kind='session_key' AND bound_machine_id=? ORDER BY created_at DESC LIMIT 1").get(a.agent_id, machineId)) as { id: string; key_id: string | null } | undefined;
      return k?.key_id ? [{ agent_id: a.agent_id, credential_id: k.id, key_id: k.key_id }] : [];
    });
    if (!entries.length) throw fail('invalid_state', 'No retired agent of this PC has a key the connector could match.');
    const id = this.queueRelease(machineId, `retired_${randomToken(10)}`, entries);
    if (!id) throw fail('invalid_state', 'This PC cannot take a clean-up.');
    this.audit.event(actor, 'pc.cleanup_retired', { kind: 'pc', id: machineId }, { action: id, agents: entries.map((e) => e.agent_id) });
    return { action: id, agents: entries.length };
  }

  placedRecruits(teamId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT s.agent_id FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id
      JOIN agents a ON a.id=s.agent_id WHERE r.team_id=? AND a.recruited_team_id=r.team_id AND r.handover='recruit'
      AND r.state='collected' AND s.status='confirmed' AND json_extract(r.approved_body,'$.recruit.destination') IS NOT NULL`).all(teamId) as { agent_id: string }[]).map(r => r.agent_id);
  }

  retirePlacedRecruit(teamId: string, agentId: string, teams: Teams, actor: Actor) {
    return tx(this.db, () => {
      if (!this.placedRecruits(teamId).includes(agentId)) throw fail('not_found', 'Temporary recruit not found.');
      return this.finishPlacedRecruit(teamId, agentId, teams, actor, false);
    });
  }

  retireTeamPlacedRecruits(teamId: string, teams: Teams, actor: Actor): Set<string> {
    const placed = new Set(this.placedRecruits(teamId));
    for (const agentId of placed) this.finishPlacedRecruit(teamId, agentId, teams, actor, true);
    return placed;
  }

  private finishPlacedRecruit(teamId: string, agentId: string, teams: Teams, actor: Actor, teamEndingRecruitment: boolean) {
    const t = teams.mustTeam(teamId);
    const memberships = this.db.prepare(`SELECT tm.team_id FROM team_members tm JOIN teams t ON t.id=tm.team_id
      WHERE tm.agent_id=? AND tm.removed_at IS NULL AND t.status NOT IN ('done','stopped')`).all(agentId) as { team_id: string }[];
    const shared = memberships.some(m => m.team_id !== teamId);
    if (shared && !teamEndingRecruitment) throw fail('invalid_state', 'The recruit is still working in another team.');
    // An ended team keeps its historical roster and closed work. A live team uses its usual reassignment and review rules.
    if (t.status !== 'done' && t.status !== 'stopped' && memberships.some(m => m.team_id === teamId)) teams.removeMember(teamId, agentId, actor);
    if (shared) return { action: null, state: 'kept_in_other_team' };
    const member = this.db.prepare(`SELECT credential_id FROM team_members WHERE team_id=? AND agent_id=?
      ORDER BY joined_at DESC, rowid DESC LIMIT 1`).get(teamId, agentId) as { credential_id: string } | undefined;
    const slot = this.db.prepare(`SELECT s.credential_id FROM onboarding_slots s JOIN onboarding_requests r ON r.id=s.request_id
      WHERE r.team_id=? AND r.handover='recruit' AND s.agent_id=? AND s.status='confirmed'
      ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1`).get(teamId, agentId) as { credential_id: string } | undefined;
    const key = this.keys.credential(member?.credential_id ?? slot?.credential_id ?? ''), pc = key?.bound_machine_id;
    if (this.keys.agent(agentId)?.status !== 'archived') this.keys.archiveAgent(agentId, actor);
    if (!key?.key_id || !pc) return { action: null, state: 'waiting_for_pc' };
    const existing = this.db.prepare(`SELECT a.id,a.state,a.result FROM pc_actions a, json_each(a.payload,'$.entries') e
      WHERE a.machine_id=? AND a.kind='release' AND substr(json_extract(a.payload,'$.checkout_id'),1,8)='retired_'
      AND json_extract(e.value,'$.agent_id')=? AND json_extract(e.value,'$.key_id')=?
      AND (a.state IN ('queued','fetched') OR (a.state='done' AND (
        EXISTS (SELECT 1 FROM json_each(a.result,'$.removed') WHERE value=?) OR
        EXISTS (SELECT 1 FROM json_each(a.result,'$.kept') WHERE json_extract(value,'$.agent_id')=?))))
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`).get(pc, agentId, key.key_id, agentId, agentId) as { id: string; state: string; result: string | null } | undefined;
    if (existing) return { action: existing.id, state: existing.state, result: parse(existing.result, null) };
    if (this.disconnected(pc)) return { action: null, state: 'waiting_for_pc' };
    const tag = 'retired_recruit_' + sha256Hex(JSON.stringify([teamId, agentId])).slice(0, 20);
    const action = this.queueRelease(pc, tag, [{ agent_id: agentId, credential_id: key.id, key_id: key.key_id }]);
    return { action, state: action ? 'queued' : 'waiting_for_pc' };
  }

  // ───── PC actions ─────
  private view(a: ActionRow) {
    const { receipt_key_id: _k, receipt_verifier: _v, payload, result, agent_id: _a, order_reason: _r, release_at: _l, handed_at: _h, ...rest } = a;
    const body = parse(payload, {} as { operation?: string });
    const kind = pcActionKind(a.kind, body.operation);
    return { ...rest, kind, payload: body, result: parse(result, null) };
  }
  private expire(): void {
    const now = this.now();
    this.db.prepare(`UPDATE pc_actions SET state='expired', finished_at=?, result=CASE json_extract(payload,'$.operation')
      WHEN 'open_console' THEN ? ELSE ? END, payload=json_remove(payload,'$.folder') WHERE kind='check'
      AND json_extract(payload,'$.operation') IN ('open_console','work_access','work_grant') AND state IN ('queued','fetched') AND expires_at<=?`)
      .run(now, JSON.stringify({ reason: 'The PC did not confirm the browser launch in time.' }), JSON.stringify({ reason: 'The PC did not answer in time.' }), now);
    // A restore is a long order: it does not expire by the clock while its checkout is rendered or restoring, and it ends when the checkout does.
    this.db.prepare(`UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE kind='restore' AND state IN ('queued','fetched')
      AND COALESCE((SELECT status FROM checkouts WHERE id=json_extract(pc_actions.payload,'$.checkout_id')),'') NOT IN ('rendered','restoring')`)
      .run(now, JSON.stringify({ reason: 'The checkout ended (cancelled, replaced or restored), so this restore stopped.' }));
    // A transfer's key and pack orders end with their checkout (docs/checkout.md §2.2), never by the clock; the order to drop the
    // target's key goes out after the checkout ends, so it expires by the clock only.
    this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=? WHERE kind='transfer_key' AND json_extract(payload,'$.action')='drop' AND state='queued' AND expires_at<=?").run(now, now);
    this.db.prepare(`UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE kind IN ('transfer_key','pack') AND state IN ('queued','fetched')
      AND COALESCE(json_extract(pc_actions.payload,'$.action'),'')<>'drop'
      AND COALESCE((SELECT status FROM checkouts WHERE id=json_extract(pc_actions.payload,'$.checkout_id')),'') NOT IN ('collecting','ready','rendered','restoring')`)
      .run(now, JSON.stringify({ reason: 'The transfer ended, so this order stopped.' }));
    // Orders of a locked-down PC wait: they are handed out after the lockdown, so none expires by the clock meanwhile.
    const held = (this.db.prepare("SELECT DISTINCT machine_id m FROM pc_actions WHERE state='queued'").all() as { m: string }[]).map((r) => r.m).filter((m) => this.isLocked(m));
    this.db.prepare(`UPDATE pc_actions SET state='expired', finished_at=? WHERE kind NOT IN ('disconnect','restore','release','transfer_key','pack') AND state='queued'
      AND (expires_at<=? OR (kind='check' AND json_extract(payload,'$.operation') IN ('solo_start','solo_cleanup') AND created_at<=?))`
      + (held.length ? ` AND machine_id NOT IN (${held.map(() => '?').join(',')})` : '')).run(now, now, now - SOLO_ORDER_WAIT_MS, ...held);
    this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE kind NOT IN ('disconnect','restore','release','transfer_key','pack') AND state='fetched' AND fetched_at<=?")
      .run(now, JSON.stringify({ reason: 'The connector took this order but did not report a result within 24 hours.' }), now - FETCHED_TTL_MS);
    this.soloJobs.orderExpired();
    // A module's order that is worth nothing late (a check of machines): fetched with no result that long after its own expiry, it expires.
    for (const [kind, { fetched }] of this.contrib.orderKinds) {
      if (fetched) this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE kind=? AND state='fetched' AND expires_at<=?")
        .run(now, JSON.stringify({ reason: fetched.why }), kind, now - fetched.ms);
    }
    // A disconnect with no result by expires_at needs attention, and its receipt is retired with it.
    const late = this.db.prepare(`SELECT * FROM pc_actions WHERE ${DSC_OPEN_SQL} AND expires_at<=?`).all(now) as unknown as ActionRow[];
    for (const a of late) {
      const left = a.state === 'access_revoked' ? 'The connector did not fetch the cleanup within 7 days. Its keys no longer work; its files are still on the PC.'
        : 'The connector fetched the cleanup but did not report it within 7 days. Its keys no longer work; check the PC.';
      this.db.prepare("UPDATE pc_actions SET state='needs_attention', finished_at=?, result=?, receipt_verifier=NULL WHERE id=?").run(now, JSON.stringify({ left: [left] }), a.id);
    }
  }
  /** Expire what ran out now, not at the next tick (a check's console view reads it). */
  expireNow(): void { this.expire(); }
  /**
   * Why this PC cannot check other machines now (see the optional module documentation), or null when it can: it must be active and
   * online, not locked down, not a compute machine that only measures itself, and on a connector that takes `reach`.
   */
  reachBlocker(pcId: string): string | null {
    const pc = this.keys.machine(pcId);
    if (!pc || pc.status === 'retired') return 'This PC no longer exists.';
    if (pc.status !== 'active') return 'This PC is suspended. Resume it to check from it.';
    if (this.disconnected(pcId)) return 'This PC is disconnected from this hub.';
    if (this.measureOnly(pcId)) return 'This PC is a compute machine whose connector only measures it, so it cannot check others.';
    if (this.isLocked(pcId)) return 'This PC is locked down.';
    const st = this.status(pcId);
    if (!st.version) return 'This PC has no connector yet.';
    const min = this.orderMin('reach');
    if (!min) return 'This hub does not check machines.';
    if (cmpVersion(st.version, min) < 0) return 'Update the connector to check from this PC.';
    if (!st.online) return 'This PC is offline.';
    return null;
  }
  /** One `reach` order for a PC: its machines, each an id and a Check address the caller validated. One open per PC. */
  createReach(pcId: string, targets: { machine_id: string; host: string }[], actor: Actor) {
    const why = this.reachBlocker(pcId);
    if (why) throw fail('invalid_state', why);
    if (!targets.length || targets.length > REACH_MAX_TARGETS) throw fail('invalid_argument', `A check covers 1 to ${REACH_MAX_TARGETS} machines.`);
    this.expire();
    if (this.db.prepare("SELECT 1 FROM pc_actions WHERE machine_id=? AND kind='reach' AND state IN ('queued','fetched')").get(pcId)) throw fail('conflict', 'A check is already running.');
    const id = `pca_${randomToken(10)}`, now = this.now();
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'reach','queued',?,?,?,?)")
      .run(id, pcId, JSON.stringify({ targets: targets.map((t) => ({ machine_id: t.machine_id, host: t.host })) }), now, who(actor), now + REACH_TTL_MS);
    this.audit.event(actor, 'pc.action_create', { kind: 'pc', id: pcId }, { action: id, kind: 'reach', machines: targets.length });
    this.streams.signal(pcId);
    return this.view(this.db.prepare('SELECT * FROM pc_actions WHERE id=?').get(id) as unknown as ActionRow);
  }
  /** One order, by id (a reach order's console view reads its state and result). */
  action(id: string) {
    const a = this.db.prepare('SELECT * FROM pc_actions WHERE id=?').get(id) as unknown as ActionRow | undefined;
    return a ? this.view(a) : null;
  }
  actions(machineId: string) {
    const rows = this.db.prepare(`SELECT a.*,
      CASE WHEN a.state IN ('queued','fetched','expired') THEN (SELECT json_extract(e.details,'$.reason') FROM audit_events e
        WHERE e.target_kind='pc' AND e.target_id=a.machine_id AND e.action='pc.action_result_rejected'
        AND json_extract(e.details,'$.action')=a.id ORDER BY e.id DESC LIMIT 1) END AS receipt_problem
      FROM pc_actions a WHERE a.machine_id=? AND COALESCE(json_extract(a.payload,'$.operation'),'') NOT IN ('work_access','work_grant')
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 50`).all(machineId) as unknown as (ActionRow & { receipt_problem: string | null })[];
    return rows.map(({ receipt_problem, ...a }) => ({ ...this.view(a), ...(receipt_problem ? { receipt_problem } : {}) }));
  }
  /** Only report a retry problem against an existing order of this PC. Late or duplicate results are expected. */
  recordOrderResultRejection(machineId: string, id: string, reason: OrderResultRejection) {
    const a = this.db.prepare('SELECT kind, payload, state FROM pc_actions WHERE id=? AND machine_id=?')
      .get(id, machineId) as { kind: string; payload: string; state: string } | undefined;
    if (!a) return { reason: reason === 'order_unavailable' ? 'order_not_found' : reason, expected: reason === 'order_unavailable', recorded: false };
    const order_kind = pcActionKind(a.kind, parse(a.payload, {} as { operation?: string }).operation);
    const open = a.state === 'queued' || a.state === 'fetched';
    if (!open) return { reason: 'order_closed', expected: true, order_kind, recorded: false };
    const failure = reason === 'order_unavailable' ? 'order_not_fetched' : reason;
    const prior = this.db.prepare(`SELECT json_extract(details,'$.reason') reason FROM audit_events
      WHERE target_kind='pc' AND target_id=? AND action='pc.action_result_rejected' AND json_extract(details,'$.action')=?
      ORDER BY id DESC LIMIT 1`).get(machineId, id) as { reason: string } | undefined;
    const recorded = prior?.reason !== failure;
    if (recorded) this.audit.event({ kind: 'system', id: null }, 'pc.action_result_rejected', { kind: 'pc', id: machineId },
      { action: id, kind: order_kind, reason: failure });
    return { reason: failure, expected: false, order_kind, recorded };
  }
  createAction(machineId: string, b: { kind: (typeof ACTION_KINDS)[number]; checkout_id?: string; destination_id?: string; version?: string }, actor: Actor) {
    const pc = this.keys.machine(machineId);
    if (!pc) throw fail('not_found', 'PC not found');
    if (pc.status !== 'active') throw fail('invalid_state', 'This PC is suspended or retired; resume it first.');
    if (b.kind !== 'update' && this.measureOnly(machineId)) throw fail('invalid_state', 'This PC is a compute machine: its connector only measures it, so it takes Update and Disconnect and nothing else.');
    this.expire();
    let payload: Record<string, unknown> = {};
    if (b.kind === 'restore') {
      const c = b.checkout_id ? this.db.prepare('SELECT id, status, target_machine_id FROM checkouts WHERE id=?').get(b.checkout_id) as { id: string; status: string; target_machine_id: string | null } | undefined : undefined;
      if (!c) throw fail('not_found', 'Checkout not found');
      if (c.status !== 'rendered' || c.target_machine_id !== machineId) throw fail('invalid_state', 'Restore needs a checkout whose restore prompt is ready and that targets this PC.');
      // Only to a destination the PC's user approved on that PC, named by its id: the order never carries a path.
      const dest = this.status(machineId).destinations?.find((d) => d.id === b.destination_id);
      if (!dest) throw fail('invalid_state', "Restore goes only to a destination the PC's user approved on that PC. Ask them to approve one, then try again.");
      payload = { checkout_id: c.id, destination_id: dest.id };
    } else if (b.kind === 'update') {
      if (!b.version || !VERSION_RE.test(b.version)) throw fail('invalid_argument', 'version must look like 1.4.0');
      const v = this.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(b.version) as { status: string } | undefined;
      if (v?.status === 'retired') throw fail('invalid_state', 'This connector version is retired; only the newest approved version can be installed.');
      if (v?.status !== 'approved') throw fail('invalid_state', 'Only an approved connector version can be installed.');
      const { version: runs, auto_update } = this.status(machineId);
      if (auto_update === false) throw fail('invalid_state', 'Auto-update is off. On this PC, turn it on or update the connector by hand.');
      if (runs && cmpVersion(b.version, runs) <= 0) throw fail('invalid_argument', `This PC runs ${runs}; an update must be a newer version (no downgrades).`);
      payload = { version: b.version };
    }
    const id = `pca_${randomToken(10)}`, now = this.now();
    const console = b.kind === 'open_console';
    const orderKind = console ? 'check' : b.kind;
    const expires = now + (console ? OPEN_CONSOLE_TTL_MS : ORDER_TTL_MS);
    if (console) {
      if (!this.status(machineId).can_open_console) throw fail('invalid_state', 'Opening the console requires an online, updated desktop connector with access enabled.');
      payload = { operation: 'open_console', expires_at: String(expires) };
    }
    // Console launches share the existing check transport but have independent queueing and expiry.
    const openOnes = this.db.prepare(`SELECT id, payload FROM pc_actions WHERE machine_id=? AND kind=? AND state IN ('queued','fetched')
      AND (kind<>'check' OR COALESCE(json_extract(payload,'$.operation'),'')=?)`).all(machineId, orderKind, console ? 'open_console' : '') as { id: string; payload: string }[];
    if (b.kind === 'update' && openOnes.length) {
      // A newer version replaces an older open order; the same or a newer target stays, and the refusal says which and how to cancel it.
      const targets = openOnes.map((o) => ({ id: o.id, version: parse(o.payload, {} as { version?: string }).version ?? null }));
      const keep = targets.find((t) => !t.version || cmpVersion(b.version!, t.version) <= 0);
      if (keep) throw fail('conflict', `This PC already has an open update order${keep.version ? ` for ${keep.version}` : ''}. Cancel it on the PC's page to send another.`);
      for (const t of targets) {
        this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE id=?").run(now, JSON.stringify({ reason: `Replaced by a newer update order for ${b.version}.` }), t.id);
        this.audit.event(actor, 'pc.action_replace', { kind: 'pc', id: machineId }, { action: t.id, kind: 'update', replaced_by: id, target: t.version });
      }
    } else if (openOnes.length) throw fail('conflict', 'This PC already has an open order of that kind. Cancel it on the page of the PC to send another.');
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,?,'queued',?,?,?,?)").run(id, machineId, orderKind, JSON.stringify(payload), now, who(actor), expires);
    this.audit.event(actor, 'pc.action_create', { kind: 'pc', id: machineId }, { action: id, kind: b.kind, ...payload });
    this.streams.signal(machineId);
    return this.view(this.db.prepare('SELECT * FROM pc_actions WHERE id=?').get(id) as unknown as ActionRow);
  }
  /**
   * An open update order whose target the PC now runs (or has passed) is done: the PC reported the version, so nothing is left to
   * install. Without this a fetched order whose result never came stays open until it expires and blocks the next update.
   */
  private closeReachedUpdates(machineId: string, version: string, now: number): void {
    const open = this.db.prepare("SELECT id, payload FROM pc_actions WHERE machine_id=? AND kind='update' AND state IN ('queued','fetched')").all(machineId) as { id: string; payload: string }[];
    for (const a of open) {
      const target = parse(a.payload, {} as { version?: string }).version;
      if (!target || !VERSION_RE.test(target) || cmpVersion(version, target) < 0) continue;
      this.db.prepare("UPDATE pc_actions SET state='done', finished_at=?, result=? WHERE id=?").run(now, JSON.stringify({ reason: `The PC reported ${version}, which is ${target} or newer.` }), a.id);
      this.audit.event({ kind: 'system', id: null }, 'pc.action_close', { kind: 'pc', id: machineId }, { action: a.id, kind: 'update', state: 'done', target, reported: version });
    }
  }
  /** The operator cancels an open order of a PC (check, restore or update; never a disconnect or a delivery). It ends as expired, with the reason. */
  cancelAction(machineId: string, id: string, actor: Actor) {
    const a = this.db.prepare("SELECT * FROM pc_actions WHERE id=? AND machine_id=?").get(id, machineId) as unknown as ActionRow | undefined;
    if (!a || !['check', 'restore', 'update'].includes(a.kind)
        || ['solo_start', 'solo_cleanup'].includes(pcActionKind(a.kind, parse(a.payload, {} as { operation?: string }).operation))) throw fail('not_found', 'Order not found');
    if (a.state !== 'queued' && a.state !== 'fetched') throw fail('invalid_state', 'This order is not open any more.');
    this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE id=?").run(this.now(), JSON.stringify({ reason: 'Cancelled by the operator.' }), id);
    this.audit.event(actor, 'pc.action_cancel', { kind: 'pc', id: machineId }, { action: id, kind: a.kind });
    this.streams.signal(machineId);
    return this.view(this.db.prepare('SELECT * FROM pc_actions WHERE id=?').get(id) as unknown as ActionRow);
  }
  /** The connector's pinned poll: the PC's queued orders, each moved to fetched (one-time). */
  fetchOrders(machineId: string, retryUpdate = false, stopOnly = false, rehanded?: Set<string>) {
    if (this.isLocked(machineId)) return [];
    const now = this.now(), kinds = this.handable(machineId);
    return tx(this.db, () => {
      // The queued orders (a held one waits for its release_at), then the fetched ones whose result has not come: they are handed out again
      // every REHAND_MS, so an order lost in a crash on the PC is never lost for good. The connector skips what it already handled.
      const rows = this.db.prepare(`SELECT * FROM pc_actions WHERE machine_id=? AND kind<>'disconnect' AND ((state='queued' AND expires_at>? AND COALESCE(release_at,0)<=?
          AND (kind<>'check' OR COALESCE(json_extract(payload,'$.operation'),'') NOT IN ('solo_start','solo_cleanup') OR created_at>?))
        OR (state='fetched' AND ((kind='update' AND ?) OR COALESCE(handed_at, fetched_at, 0)<=?) AND (kind IN ('restore','release','pack') OR fetched_at>?)))
        AND (kind<>'check' OR COALESCE(json_extract(payload,'$.operation'),'') NOT IN ('open_console','work_access','work_grant') OR expires_at>?)
        AND (kind<>'update' OR COALESCE(json_extract(result,'$.phase'),'')<>'awaiting_check_in')
        AND (?=0 OR kind='deliver' AND json_extract(payload,'$.reason')='stop')
        AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY created_at`).all(machineId, now, now, now - SOLO_ORDER_WAIT_MS, retryUpdate ? 1 : 0, now - REHAND_MS, now - FETCHED_TTL_MS, now, stopOnly ? 1 : 0, ...kinds) as unknown as ActionRow[];
      const out = rows.filter((r) => !this.standbyHolds(r)).flatMap((r) => {
        if (r.kind !== 'deliver') {
          const p = parse(r.payload, {} as { operation?: string; agent_id?: string; team_id?: string });
          if (p.operation === 'work_grant' && (!p.team_id || !p.agent_id || this.teamPc(p.team_id, p.agent_id) !== machineId
            || this.pauseHold?.(p.agent_id, undefined, p.team_id))) {
            this.db.prepare("UPDATE pc_actions SET state='failed', finished_at=?, payload=json_remove(payload,'$.folder') WHERE id=?").run(now, r.id);
            return [];
          }
          return [r];
        }
        const payload = parse(r.payload, { items: [] as DeliveryItem[], team_scope: undefined as string | undefined });
        if (!Array.isArray(payload.items)) return this.keyAway(r) ? [] : [r];
        let changedPc = !!(payload.team_scope && r.agent_id && this.teamPc(payload.team_scope, r.agent_id) !== machineId);
        const wrongTeamPc = changedPc;
        const items = payload.items.filter(i => {
          if (i.task && r.agent_id) {
            const team = this.taskTeam(i.task);
            if (!team) return !wrongTeamPc;
            if (this.teamPc(team, r.agent_id) === machineId && (i.route_epoch ?? 0) === this.taskRouteEpoch(team, r.agent_id)) return true;
            changedPc = true;
            // Re-route an unhanded assignment, never an attempt which the old PC could already have launched.
            const current = this.heldTurn(i.task, r.agent_id);
            if (r.state === 'queued' && current && (i.turn ? i.turn === current.id : r.created_at >= current.opened_at))
              this.deliver(r.agent_id, { notice: i.notice, task: i.task, team });
            return false;
          }
          if (!i.request) return !wrongTeamPc;
          if (!r.agent_id) return false;
          const team = this.requestTeam(r.agent_id, i.request);
          if (!team) return false;
          if (this.teamPc(team, r.agent_id) === machineId) return true;
          changedPc = true;
          // A fetched order may already have started. An operator can explicitly retry it on the new PC.
          if (r.state === 'queued') this.deliver(r.agent_id, { notice: 'request', team, request: i.request });
          return false;
        });
        if (items.length === payload.items.length && !(wrongTeamPc && !items.length)) return this.keyAway(r) ? [] : [r];
        if (!items.length) {
          this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE id=?")
            .run(now, JSON.stringify(changedPc
              ? { code: payload.items.some(item => item.task) ? 'task_pc_changed' : 'request_pc_changed', reason: 'The recipient no longer uses this PC for this team.' }
              : { code: 'request_closed', reason: 'The request was closed or reopened before delivery.' }), r.id);
          return [];
        }
        // Inside the fetch's BEGIN IMMEDIATE transaction (tx above): two overlapping fetches cannot both rewrite or hand out a stale payload.
        const next = JSON.stringify({ ...payload, items });
        this.db.prepare('UPDATE pc_actions SET payload=? WHERE id=?').run(next, r.id);
        return this.keyAway(r) ? [] : [{ ...r, payload: next }];
      });
      for (const r of out) this.db.prepare("UPDATE pc_actions SET state='fetched', fetched_at=COALESCE(fetched_at,?), handed_at=? WHERE id=?").run(now, now, r.id);
      // `assistant` is the hub's own mark: a connector refuses a payload key it does not know. An agent's message goes after the
      // rest, so a task due with it starts the turn, and the running turn takes the message.
      return out.map((r) => {
        if (r.state === 'fetched') rehanded?.add(r.id);
        const payload = parse(r.payload, {} as Record<string, unknown>);
        // Request and task attempt IDs stay on the hub. Several active asks can share a single wake reminder.
        if (r.kind === 'deliver' && Array.isArray(payload.items)) {
          delete payload.assistant;
          delete payload.team_scope;
          const reminders = new Set<string>();
          payload.items = (payload.items as DeliveryItem[]).flatMap(({ notice, task, request }) => {
            if (request && reminders.has(notice)) return [];
            if (request) reminders.add(notice);
            return [{ notice, ...(task ? { task } : {}) }];
          });
        }
        return { id: r.id, kind: r.kind, payload };
      })
        .sort((a, b) => Number(!!a.payload.agent_msg) - Number(!!b.payload.agent_msg));
    });
  }
  acceptsContainerWork(machineId: string): boolean {
    return this.contrib.orderKinds.has('container_work') && this.keys.machine(machineId)?.status === 'active'
      && !this.measureOnly(machineId) && !this.disconnected(machineId) && this.takes(machineId, 'container_work');
  }

  queueContainerWork(machineId: string, payload:
    | { operation: 'start'; work_id: string; plan: string; device: string; deadline: string; cache: 'yes' | 'no' }
    | { operation: 'stop'; work_id: string }): string {
    if (!this.contrib.orderKinds.has('container_work')) throw fail('invalid_state', 'Container work is unavailable.');
    if (!this.acceptsContainerWork(machineId)) {
      throw fail('invalid_state', 'This PC needs a compatible connected runtime for container work.');
    }
    const id = 'pca_' + randomToken(10), now = this.now();
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,expires_at) VALUES (?,?,'container_work','queued',?,?,?)")
      .run(id,machineId,JSON.stringify(payload),now,now+ORDER_TTL_MS);
    this.streams.signal(machineId);
    return id;
  }
  /** Whether this PC's connector reported a version that takes this order kind (ORDER_MIN_VERSION); a PC that never reported does not. */
  takes(machineId: string, kind: string): boolean {
    const min = this.orderMin(kind);
    if (!min) return true;
    const v = this.reportedVersion(machineId);
    return v !== null && cmpVersion(v, min) >= 0;
  }
  /**
   * A transfer's own order (docs/checkout.md §2.2): `transfer_key` to the target, `pack` to a Soul and data member's PC. Ids, fixed
   * words and a public key only; it does not expire by the clock and ends with its checkout. An open one for the same checkout, kind and agent is kept.
   */
  queuePackOrder(machineId: string, kind: PackKind, payload: { checkout_id: string; agent_id?: string } & Record<string, string>): string {
    const open = this.db.prepare("SELECT id FROM pc_actions WHERE machine_id=? AND kind=? AND state IN ('queued','fetched') AND json_extract(payload,'$.checkout_id')=? AND COALESCE(agent_id,'')=?")
      .get(machineId, kind, payload.checkout_id, payload.agent_id ?? '') as { id: string } | undefined;
    if (open) return open.id;
    const id = `pca_${randomToken(10)}`, now = this.now();
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at,agent_id) VALUES (?,?,?,'queued',?,?,'hub',?,?)")
      .run(id, machineId, kind, JSON.stringify(payload), now, now + 10 * 365 * 86_400_000, payload.agent_id ?? null);
    this.audit.event({ kind: 'system', id: null }, 'pc.action_create', { kind: 'pc', id: machineId }, { action: id, kind, checkout_id: payload.checkout_id, ...(payload.agent_id ? { agent: payload.agent_id } : {}) });
    this.streams.signal(machineId);
    return id;
  }
  /** End a transfer's open orders of this kind (every one of its checkout, or one agent's): Soul only, cancel, expiry. */
  cancelPackOrders(checkoutId: string, kind: PackKind, agentId: string | null, reason: string): void {
    const rows = this.db.prepare(`SELECT id, machine_id FROM pc_actions WHERE kind=? AND state IN ('queued','fetched') AND json_extract(payload,'$.checkout_id')=?${agentId ? ' AND agent_id=?' : ''}`)
      .all(...[kind, checkoutId, ...(agentId ? [agentId] : [])]) as { id: string; machine_id: string }[];
    for (const r of rows) {
      this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE id=?").run(this.now(), JSON.stringify({ reason }), r.id);
      this.audit.event({ kind: 'system', id: null }, 'pc.action_cancel', { kind: 'pc', id: r.machine_id }, { action: r.id, kind });
      this.streams.signal(r.machine_id);
    }
  }
  /** Whether this PC holds the open (fetched) pack order of this agent in this checkout: only then may it upload chunks. */
  hasOpenPack(machineId: string, checkoutId: string, agentId: string): boolean {
    return !!this.db.prepare("SELECT 1 x FROM pc_actions WHERE machine_id=? AND kind='pack' AND state='fetched' AND agent_id=? AND json_extract(payload,'$.checkout_id')=?").get(machineId, agentId, checkoutId);
  }
  /** Set in app.ts: a transfer_key or pack order's result (docs/checkout.md §2.2), inside the result's handling. */
  onPackResult: ((kind: PackKind, machineId: string, payload: Record<string, unknown>, state: 'done' | 'failed', result: unknown) => void) | null = null;
  /**
   * The old PC of a move cleans the moved agents up (docs/checkout.md §8): the hub's own `release` order, one entry per agent
   * and the old key it held there (ids only). It waits while the PC is offline and does not expire by the clock; Remove PC
   * takes it with the PC. A PC that is retired gets none.
   */
  queueRelease(machineId: string, checkoutId: string, entries: { agent_id: string; credential_id: string; key_id: string }[]): string | null {
    const pc = this.keys.machine(machineId);
    if (!pc || pc.status === 'retired' || !entries.length) return null;
    // A transfer's members resume one by one (docs/checkout.md §2.1): while its order waits, a later member joins it.
    const waiting = this.db.prepare("SELECT id, payload FROM pc_actions WHERE machine_id=? AND kind='release' AND state='queued' AND json_extract(payload,'$.checkout_id')=? ORDER BY created_at DESC LIMIT 1").get(machineId, checkoutId) as { id: string; payload: string } | undefined;
    if (waiting) {
      const p = parse(waiting.payload, { checkout_id: checkoutId, entries: [] as { agent_id: string; credential_id: string; key_id: string }[] });
      const add = entries.filter((e) => !p.entries.some((x) => x.agent_id === e.agent_id)).map((e) => ({ agent_id: e.agent_id, credential_id: e.credential_id, key_id: e.key_id }));
      if (p.entries.length + add.length <= RELEASE_MAX) {
        if (add.length) {
          this.db.prepare('UPDATE pc_actions SET payload=? WHERE id=?').run(JSON.stringify({ ...p, entries: [...p.entries, ...add] }), waiting.id);
          this.audit.event({ kind: 'system', id: null }, 'pc.action_create', { kind: 'pc', id: machineId }, { action: waiting.id, kind: 'release', checkout_id: checkoutId, agents: add.map((e) => e.agent_id), added: true });
          this.streams.signal(machineId);
        }
        return waiting.id;
      }
    }
    const id = `pca_${randomToken(10)}`, now = this.now();
    const payload = { checkout_id: checkoutId, entries: entries.slice(0, RELEASE_MAX).map((e) => ({ agent_id: e.agent_id, credential_id: e.credential_id, key_id: e.key_id })) };
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'release','queued',?,?,'hub',?)").run(id, machineId, JSON.stringify(payload), now, now + 10 * 365 * 86_400_000);
    this.audit.event({ kind: 'system', id: null }, 'pc.action_create', { kind: 'pc', id: machineId }, { action: id, kind: 'release', checkout_id: checkoutId, agents: payload.entries.map((e) => e.agent_id) });
    this.streams.signal(machineId);
    return id;
  }
  /** A later move to this PC (render): its open release entries for these agents go, so their new folders stay; an order left empty ends. */
  cancelRelease(machineId: string, agentIds: string[]): void {
    if (!agentIds.length) return;
    const ids = new Set(agentIds), now = this.now();
    const open = this.db.prepare("SELECT id, payload FROM pc_actions WHERE machine_id=? AND kind='release' AND state IN ('queued','fetched')").all(machineId) as { id: string; payload: string }[];
    for (const o of open) {
      const p = parse(o.payload, { checkout_id: '', entries: [] as { agent_id: string }[] });
      const keep = p.entries.filter((e) => !ids.has(e.agent_id));
      if (keep.length === p.entries.length) continue;
      if (keep.length) this.db.prepare('UPDATE pc_actions SET payload=? WHERE id=?').run(JSON.stringify({ ...p, entries: keep }), o.id);
      else this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=?, result=? WHERE id=?").run(now, JSON.stringify({ reason: 'A later move to this PC took these agents back.' }), o.id);
      this.audit.event({ kind: 'system', id: null }, 'pc.action_cancel', { kind: 'pc', id: machineId }, { action: o.id, kind: 'release', agents: p.entries.filter((e) => ids.has(e.agent_id)).map((e) => e.agent_id) });
    }
  }
  /** The release orders of a checkout (the Checkout screen and the old PC's page): state and result. */
  releasesOf(checkoutId: string) {
    return (this.db.prepare("SELECT * FROM pc_actions WHERE kind='release' AND json_extract(payload,'$.checkout_id')=? ORDER BY created_at").all(checkoutId) as unknown as ActionRow[]).map((a) => this.view(a));
  }
  /** The notes a checkout's restore orders reported (an account the PC lacks, a folder still to approve): plain lines, data. */
  restoreNotesOf(checkoutId: string): string[] {
    const rows = this.db.prepare("SELECT result FROM pc_actions WHERE kind='restore' AND state='done' AND json_extract(payload,'$.checkout_id')=? ORDER BY created_at").all(checkoutId) as { result: string | null }[];
    return rows.flatMap((r) => { const n = parse(r.result, { notes: [] as unknown[] }).notes; return Array.isArray(n) ? n.filter((x): x is string => typeof x === 'string') : []; });
  }
  /** A release's result, typed: only the order's own agents, and each kept one with a reason from the fixed list. */
  private releaseResult(a: ActionRow, raw: unknown): { removed: string[]; kept: { agent_id: string; reason: string }[] } {
    const mine = new Set(parse(a.payload, { entries: [] as { agent_id: string }[] }).entries.map((e) => e.agent_id));
    const r = (raw && typeof raw === 'object' ? raw : {}) as { removed?: unknown; kept?: unknown };
    const removed = Array.isArray(r.removed) ? r.removed.filter((x): x is string => typeof x === 'string' && mine.has(x)) : [];
    const kept = Array.isArray(r.kept) ? r.kept.flatMap((k) => k && typeof k === 'object' && mine.has((k as { agent_id?: string }).agent_id ?? '') && (RELEASE_KEPT as readonly string[]).includes((k as { reason?: string }).reason ?? '')
      ? [{ agent_id: (k as { agent_id: string }).agent_id, reason: (k as { reason: string }).reason }] : []) : [];
    return { removed: [...new Set(removed)], kept };
  }
  /** The kind of one order of this PC, by id (never limited to its newest orders). */
  heldOrders(machineId: string) {
    return this.db.prepare(`SELECT a.id,a.kind,CASE WHEN a.kind='check' THEN json_extract(a.payload,'$.operation') END operation,
      a.created_at,agents.label agent FROM pc_actions a LEFT JOIN agents ON agents.id=a.agent_id
      WHERE a.machine_id=? AND a.kind<>'disconnect' AND a.state='needs_attention' AND json_extract(a.result,'$.reason')='recovery_unverified'
      ORDER BY a.created_at,a.id`).all(machineId);
  }
  recoveryPending(machineId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM pc_actions WHERE machine_id=? AND state='needs_attention' AND kind<>'disconnect' AND json_extract(result,'$.reason')='recovery_unverified' LIMIT 1").get(machineId);
  }
  recoveryReceipts(machineId: string, ids:string[]): string[] {
    const rows=this.db.prepare("SELECT id FROM pc_actions WHERE machine_id=? AND id IN (SELECT value FROM json_each(?)) AND kind<>'disconnect' AND state='needs_attention' AND json_extract(result,'$.reason')='recovery_unverified'").all(machineId,JSON.stringify(ids)) as {id:string}[];
    return rows.map(row=>row.id);
  }
  holdUncertain(machineId:string,id:string) {
    // A held order keeps no PC folder path: a work-folder check names one only until the PC answers or the hold (docs/connector.md).
    this.db.prepare("UPDATE pc_actions SET state='needs_attention', result=json_object('reason','recovery_unverified','prior',result), payload=CASE WHEN kind='check' THEN json_remove(payload,'$.folder') ELSE payload END WHERE machine_id=? AND id=? AND state='fetched' AND kind<>'disconnect'").run(machineId,id);
    return {ok:true};
  }

  orderKind(machineId: string, id: string): string | null {
    const row = this.db.prepare('SELECT kind, payload FROM pc_actions WHERE id=? AND machine_id=?').get(id, machineId) as { kind: string; payload: string } | undefined;
    return row ? pcActionKind(row.kind, parse(row.payload, {} as { operation?: string }).operation) : null;
  }
  /** An order's payload, for its own PC only (a pack's result is checked against the chunks it names). */
  orderPayload(machineId: string, id: string): Record<string, unknown> {
    return parse((this.db.prepare('SELECT payload FROM pc_actions WHERE id=? AND machine_id=?').get(id, machineId) as { payload: string } | undefined)?.payload ?? null, {} as Record<string, unknown>);
  }
  private lastTick = 0;
  /**
   * The timer's work (every 30 s, app.ts): the expiry of orders that ran out, and the stream signal for a held order whose release time came.
   * Not done on every connector request any more.
   */
  tick(): void {
    const now = this.now(), since = this.lastTick || now - 60_000;
    this.lastTick = now;
    this.expire();
    const due = this.db.prepare("SELECT DISTINCT machine_id m FROM pc_actions WHERE kind='deliver' AND state='queued' AND release_at IS NOT NULL AND release_at>? AND release_at<=?").all(since, now) as { m: string }[];
    for (const d of due) this.streams.signal(d.m);
    this.offlineWithWork(now);
  }
  /**
   * One warning for each PC offline for more than 10 minutes while its agents hold work (docs/connector.md, "A PC offline with
   * work"). Once per outage: closed by the operator, it stays closed until the PC has checked in again; closed because the work
   * went away, it returns when new work waits.
   */
  private offlineWithWork(now: number): void {
    this.audit.settle(OFFLINE_ALERT);
    if (now - this.upSince <= OFFLINE_ALERT_MS) return;
    const late = this.db.prepare(`SELECT r.machine_id pc, r.last_check_in_at since FROM connector_reports r
      WHERE r.last_check_in_at<? AND ${expected('r.machine_id')} AND EXISTS (SELECT 1 ${waitingTurns('r.machine_id')})
        AND NOT EXISTS (SELECT 1 FROM security_alerts s WHERE s.type=? AND s.subject=r.machine_id AND s.created_at>r.last_check_in_at
          AND (s.status<>'closed' OR EXISTS (SELECT 1 FROM audit_events e WHERE e.target_id=s.id AND e.action='alert.closed')))`)
      .all(now - OFFLINE_ALERT_MS, OFFLINE_ALERT) as { pc: string; since: number }[];
    for (const { pc, since } of late) {
      if (this.isLocked(pc) || this.measureOnly(pc)) continue;
      const waiting = this.db.prepare(`SELECT u.task_id task, u.holder_agent_id agent ${waitingTurns('?')}`).all(pc) as { task: string; agent: string }[];
      const name = this.keys.machine(pc)?.name ?? 'a PC';
      this.audit.alert('warning', OFFLINE_ALERT, pc, { pc, pc_name: name, since, tasks: waiting.length,
        agents: [...new Set(waiting.map((w) => w.agent))].map((a) => this.keys.agent(a)?.label ?? a),
        message: `The connector on ${name} stopped checking in, so its agents cannot be woken. On that PC, "conclave service status" says whether it runs; "conclave start" starts it.` });
    }
  }
  /** The PC this agent's session key is bound to, when its connector may be told. */
  /**
   * What the operator still has to approve on these agents' PCs (docs/connector.md, "Waiting for you"): for each PC an agent is bound to,
   * the connector version the PC runs while it waits for approval, and the folders the PC proposed while they wait. One entry per PC and kind,
   * each saying how many of the given agents sit on it, so a team page and an agent page can say what waits. A folders entry lists each waiting
   * path with the agent that proposed it, so those pages decide it in place. Derived on every read: it goes as soon as the decision is made.
   */
  waitingFor(agentIds: string[]): { kind: 'connector_version' | 'folders'; pc_id: string; pc_name: string; text: string; version?: string; folders?: number; paths?: { path: string; agent?: string }[]; agents: number }[] {
    const perPc = new Map<string, number>();
    for (const a of agentIds) { const pc = this.pcOfAgent(a); if (pc) perPc.set(pc, (perPc.get(pc) ?? 0) + 1); }
    const out: ReturnType<Connector['waitingFor']> = [];
    for (const [pc, agents] of perPc) {
      const name = this.keys.machine(pc)?.name ?? 'a PC';
      const { version, paths } = this.waitingOn(pc), n = paths.length;
      if (version) out.push({ kind: 'connector_version', pc_id: pc, pc_name: name, version, agents, text: `Waiting for you: approve the connector version ${version} on ${name}` });
      if (n) out.push({ kind: 'folders', pc_id: pc, pc_name: name, folders: n, paths, agents, text: `Waiting for you: approve the ${n === 1 ? 'folder' : `${n} folders`} proposed on ${name}` });
    }
    return out;
  }
  /** What waits for approval on one PC: the pending connector version it runs, and the folders it proposed, each with the agent it was proposed for. */
  private waitingOn(pc: string): { version: string | null; paths: { path: string; agent?: string }[] } {
    const v = this.db.prepare("SELECT r.version FROM connector_reports r JOIN connector_versions v ON v.version=r.version WHERE r.machine_id=? AND v.status='pending'").get(pc) as { version: string } | undefined;
    const paths = (this.db.prepare("SELECT path FROM machine_folders WHERE machine_id=? AND status='proposed' ORDER BY path").all(pc) as { path: string }[]).map((r) => r.path);
    const by = paths.length ? this.folderProposers(pc) : new Map<string, string>();
    return { version: v?.version ?? null, paths: paths.map((path) => (by.has(path) ? { path, agent: by.get(path)! } : { path })) };
  }
  /**
   * The same, for the operator's Needs you list: every active PC with something waiting, by name, with when each thing started to wait
   * (the oldest proposed folder; when the hub first saw the pending version).
   */
  waitingPcs(): { pc_id: string; pc_name: string; version: string | null; version_since: number | null; paths: { path: string; agent?: string }[]; paths_since: number | null }[] {
    const pcs = this.db.prepare(`SELECT m.id, m.name,
        (SELECT MIN(f.proposed_at) FROM machine_folders f WHERE f.machine_id=m.id AND f.status='proposed') AS paths_since,
        (SELECT v.first_seen_at FROM connector_reports r JOIN connector_versions v ON v.version=r.version AND v.status='pending' WHERE r.machine_id=m.id) AS version_since
      FROM machines m WHERE m.status='active' ORDER BY m.name, m.id`).all() as { id: string; name: string; paths_since: number | null; version_since: number | null }[];
    return pcs.filter((p) => p.paths_since !== null || p.version_since !== null)
      .map((p) => ({ pc_id: p.id, pc_name: p.name, ...this.waitingOn(p.id), version_since: p.version_since, paths_since: p.paths_since }));
  }
  /**
   * Which agent each of a PC's folders was proposed for, from the audit trail: the agent's label when the connector's name for it is a label or,
   * for one agent only, a label's folder slug; else the name as the connector sent it. A folder a setup proposed names no agent.
   */
  private folderProposers(machineId: string): Map<string, string> {
    const labelOf = (id: string) => (this.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined)?.label;
    const labels = [...this.ownAgents(machineId)].map(labelOf).filter((l): l is string => !!l);
    const rows = this.db.prepare("SELECT details FROM audit_events WHERE target_kind='pc' AND target_id=? AND action='connector.folder_proposed' ORDER BY created_at").all(machineId) as { details: string | null }[];
    const out = new Map<string, string>();
    for (const r of rows) {
      const d = JSON.parse(r.details ?? '{}') as { path?: string; agent?: string; agent_id?: string };
      if (!d.path || !d.agent) continue;
      // The agent id says who, whatever the PC calls that agent; only a proposal without one is matched by name.
      const byId = d.agent_id ? labelOf(d.agent_id) : undefined;
      const slugs = labels.filter((l) => folderSlug(l) === folderSlug(d.agent!));
      out.set(d.path, byId ?? (labels.includes(d.agent) || slugs.length !== 1 ? d.agent : slugs[0]!));
    }
    return out;
  }
  /** Current refusals are questions tied to the exact run, rather than a second task or a copied decision. */
  workPermissionQuestions(teamId?: string, projectId?: string, agentId?: string) {
    type Row = { agent_id: string; agent_label: string; pc: string; pc_name: string; task_id: string | null; task_title: string | null;
      team_id: string; episode: string; created_at: number; details: string };
    const rows = this.db.prepare(`SELECT w.agent_id, a.label AS agent_label, w.machine_id AS pc, m.name AS pc_name, w.task_id,
        t.title AS task_title, tm.team_id, CAST(e.id AS TEXT) AS episode, e.created_at, e.details
      FROM wake_runs_by_pc w JOIN agents a ON a.id=w.agent_id JOIN machines m ON m.id=w.machine_id
      LEFT JOIN tasks t ON t.id=w.task_id
      JOIN team_members tm ON tm.agent_id=w.agent_id AND tm.removed_at IS NULL AND (t.id IS NULL OR tm.team_id=t.team_id)
      JOIN teams g ON g.id=tm.team_id JOIN credentials c ON c.id=tm.credential_id AND c.bound_machine_id=w.machine_id
      JOIN audit_events e ON e.id=(SELECT MAX(id) FROM audit_events WHERE action='connector.wake_needs_approval'
        AND target_kind='agent' AND target_id=w.agent_id AND json_extract(details,'$.pc')=w.machine_id)
      WHERE w.state='needs_approval' AND a.status<>'archived' AND (? IS NULL OR tm.team_id=?) AND (? IS NULL OR g.project_id=?) AND (? IS NULL OR w.agent_id=?)
      AND NOT EXISTS (SELECT 1 FROM audit_events granted WHERE granted.action='connector.work_permission_granted'
        AND granted.target_id=w.agent_id AND json_extract(granted.details,'$.episode')=CAST(e.id AS TEXT))
      ORDER BY e.id DESC, tm.team_id`).all(teamId ?? null, teamId ?? null, projectId ?? null, projectId ?? null, agentId ?? null, agentId ?? null) as unknown as Row[];
    const seen = new Set<string>();
    return rows.flatMap(({ details, ...row }) => {
      const { denial } = parse(details, {} as { denial?: { tool?: string; path?: string; remote_control?: false } });
      if (!denial?.tool || denial.remote_control === false || denial.tool === 'FolderSettings' || seen.has(row.episode) || this.teamPc(row.team_id, row.agent_id) !== row.pc) return [];
      if (row.task_id && !this.heldTurn(row.task_id, row.agent_id)) return [];
      if (denial.tool !== 'Bash' && (!denial.path || denial.path.length >= 200 || denial.path.includes('[redacted]')
        || !['Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(denial.tool))) return [];
      seen.add(row.episode);
      return [{ ...row, tool: denial.tool, path: denial.path ?? null }];
    });
  }

  async answerWorkPermission(agentId: string, teamId: string, episode: string, mode: 'specific' | 'unrestricted', actor: Actor) {
    const question = this.workPermissionQuestions(teamId).find(q => q.agent_id === agentId && q.episode === episode);
    if (!question) throw fail('invalid_state', 'This permission question is no longer open.');
    const result = await this.grantWorkFolder(agentId, mode === 'specific' ? question.path ?? '' : '', teamId, actor, undefined,
      mode === 'unrestricted' ? mode : question.tool === 'Bash' ? 'commands' : 'requested_path');
    if (result.code !== 'granted') return result;
    this.audit.event(actor, 'connector.work_permission_granted', { kind: 'agent', id: agentId }, { episode, team_id: teamId, pc: question.pc, mode });
    try { this.wakeAgain(agentId, actor, question.task_id ?? undefined, question.task_id ? undefined : teamId); return { ...result, retry: 'queued' }; }
    catch (err) { if (!(err instanceof KeyError)) throw err; return { ...result, retry: 'manual' }; }
  }

  /** Ask the bound PC to apply a folder grant within its locally delegated root. */
  async grantWorkFolder(agentId: string, folder: string, teamId: string, actor: Actor, signal?: AbortSignal,
    mode?: 'requested_path' | 'commands' | 'unrestricted' | 'max_security' | 'on_demand', approver?: 'operator' | 'coordinator') {
    const absolute = /^[A-Za-z]:[\\/]/.test(folder) || /^\/(?!\/)/.test(folder);
    if ((!mode || mode === 'requested_path') && (!absolute || /[\x00-\x1f\x7f]/.test(folder) || folder.split(/[\\/]/).includes('..')))
      throw fail('invalid_argument', 'Give a full local folder path without parent segments.');
    const pc = this.teamPc(teamId, agentId);
    if (!pc || this.keys.machine(pc)?.status !== 'active' || this.disconnected(pc) || this.isLocked(pc) || this.measureOnly(pc)
      || this.pauseHold?.(agentId, undefined, teamId)) throw fail('invalid_state', 'The agent’s connector is unavailable.');
    const status = this.status(pc);
    if (!status.online || !status.version || cmpVersion(status.version, mode ? '1.0.28' : '1.0.27') < 0)
      throw fail('invalid_state', 'An online connector with delegated Work folders support is required.');
    if (signal?.aborted) throw fail('invalid_state', 'This request was cancelled.');
    const now = this.now(), expires = now + WORK_ACCESS_WAIT_MS;
    const active = this.db.prepare("SELECT id FROM pc_actions WHERE machine_id=? AND kind='check' AND json_extract(payload,'$.operation')='work_grant' AND state IN ('queued','fetched') AND expires_at>? LIMIT 10").all(pc, now);
    if (active.length >= 10) throw fail('invalid_state', 'The connector has too many folder requests waiting.');
    const id = 'pca_' + randomToken(10);
    const coordinator = actor.kind === 'agent' && cmpVersion(status.version, '1.0.28') >= 0;
    const payload = JSON.stringify({ operation: 'work_grant', agent_id: agentId, team_id: teamId, ...(folder ? { folder } : {}), ...(mode ? { mode } : {}),
      ...(approver ? { approver } : {}), ...(coordinator ? { coordinator } : {}), expires_at: expires });
    tx(this.db, () => {
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'check','queued',?,?,?,?)")
        .run(id, pc, payload, now, actor.id ?? 'hub', expires);
      this.audit.event(actor, 'pc.action_create', { kind: 'pc', id: pc }, { action: id, kind: 'work_grant', agent_id: agentId, team_id: teamId,
        ...(folder ? { folder_digest: sha256Hex(folder) } : {}), ...(mode ? { mode } : {}) });
    });
    this.streams.signal(pc);
    const get = this.db.prepare('SELECT state, result FROM pc_actions WHERE id=?');
    for (let waited = 0; waited < WORK_ACCESS_WAIT_MS && !signal?.aborted; waited += 100) {
      const row = get.get(id) as { state: string; result: string | null } | undefined;
      if (row?.state === 'done') return parse(row.result, { code: 'grant_failed' });
      if (!row || row.state === 'failed' || row.state === 'expired') return { code: 'grant_failed' };
      await delay(100, undefined, { signal }).catch(() => undefined);
    }
    return { code: 'grant_unconfirmed' };
  }

  /** Read the target PC's wake settings. Only a digest of a local path leaves the hub. */
  async checkWorkAccess(agentId: string, folder: string, teamId: string, signal?: AbortSignal) {
    const windows = /^[A-Za-z]:[\\/]/.test(folder);
    if ((!windows && !/^\/(?!\/)/.test(folder)) || /[\x00-\x1f\x7f]/.test(folder) || folder.split(/[\\/]/).includes('..')) {
      throw fail('invalid_argument', 'Give a full local folder path without parent segments.');
    }
    const unavailable = (reason: string) => ({ write: null, commands: null, reason });
    const pc = this.teamPc(teamId, agentId);
    if (!pc) return unavailable('no_connector');
    const eligible = () => this.keys.machine(pc)?.status === 'active' && !this.disconnected(pc) && !this.isLocked(pc) && !this.measureOnly(pc);
    if (!eligible()) return unavailable('pc_unavailable');
    const status = this.status(pc);
    if (!status.online) return unavailable('pc_offline');
    if (!status.version || cmpVersion(status.version, '1.0.17') < 0) return unavailable('connector_too_old');
    if (signal?.aborted) return unavailable('check_cancelled');

    const normalized = windows ? win32.normalize(folder).replace(/\\/g, '/').toLowerCase() : posix.normalize(folder);
    const payload = JSON.stringify({ operation: 'work_access', agent_id: agentId, folder_digest: sha256Hex(normalized.replace(/\/+$/, '')),
      ...(cmpVersion(status.version, '1.0.18') >= 0 ? { team_id: teamId } : {}) });
    const now = this.now(), expires = now + WORK_ACCESS_WAIT_MS;
    const pending = this.db.prepare("SELECT id, payload FROM pc_actions WHERE machine_id=? AND kind='check' AND json_extract(payload,'$.operation')='work_access' AND state IN ('queued','fetched') AND expires_at>?")
      .all(pc, now) as { id: string; payload: string }[];
    const same = pending.find(order => order.payload === payload);
    if (!same && pending.length >= 10) return unavailable('pc_busy');
    const id = same?.id ?? 'pca_' + randomToken(10);
    if (!same) {
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'check','queued',?,?,'hub',?)")
        .run(id, pc, payload, now, expires);
      this.streams.signal(pc);
    }
    const get = this.db.prepare('SELECT state, result FROM pc_actions WHERE id=? AND expires_at>?');
    for (let waited = 0; waited < WORK_ACCESS_WAIT_MS; waited += 100) {
      if (signal?.aborted) return unavailable('check_cancelled');
      const row = get.get(id, this.now()) as { state: string; result: string | null } | undefined;
      if (!row || row.state === 'expired') break;
      if (row.state === 'failed') return unavailable('check_failed');
      if (row.state === 'done') {
        if (this.teamPc(teamId, agentId) !== pc || !eligible()) return unavailable('pc_changed');
        const { code } = parse(row.result, {} as { code?: string });
        // From 1.0.20 the connector says whether the agent's runs may use the shell: files_allowed then means commands are off.
        if (code === 'files_and_commands_allowed') return { write: true, commands: true, reason: code };
        if (code === 'files_allowed') return { write: true, commands: cmpVersion(status.version, NATIVE_EDITS_VERSION) >= 0 ? false : null, reason: code };
        if (code === 'wake_disabled' || code === 'folder_missing') return { write: false, commands: false, reason: code };
        if (code === 'work_read_only' || code === 'work_storage_full') return { write: false, commands: null, reason: code };
        return unavailable(code && (WORK_ACCESS_CODES as readonly string[]).includes(code) ? code : 'check_failed');
      }
      await delay(100, undefined, { signal }).catch(() => undefined);
    }
    return unavailable('check_timed_out');
  }

  /** The route of a task notice at hand-off time. An open order does not mean the session has started. */
  taskWakeRoute(agentId: string, taskId: string): 'manual' | 'connector' | 'waiting' {
    const pc = this.taskPc(taskId, agentId);
    if (!pc) return 'manual';
    if (this.wakeHold?.(agentId) || this.pauseHold?.(agentId, taskId)) return 'waiting';
    const order = this.db.prepare(`SELECT 1 FROM pc_actions p
      WHERE p.machine_id=? AND p.agent_id=? AND p.kind='deliver' AND p.state IN ('queued','fetched') AND p.expires_at>?
      AND EXISTS (SELECT 1 FROM json_each(p.payload,'$.items') i WHERE json_extract(i.value,'$.task')=?
        AND COALESCE(json_extract(i.value,'$.route_epoch'),0)=?)
      LIMIT 1`).get(pc, agentId, this.now(), taskId, this.taskRouteEpoch(this.taskTeam(taskId), agentId));
    return order ? 'connector' : 'waiting';
  }
  private pcOfAgent(agentId: string): string | null {
    const r = this.db.prepare("SELECT bound_machine_id m FROM credentials WHERE kind='session_key' AND agent_id=? AND status='active' AND bound_machine_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(agentId) as { m: string } | undefined;
    return r?.m ?? null;
  }
  private taskTeam(task: string): string | null {
    const row = this.db.prepare('SELECT team_id FROM tasks WHERE id=?').get(task) as { team_id: string | null } | undefined;
    return row?.team_id ?? null;
  }
  private taskPc(task: string, agent: string): string | null {
    const team = this.taskTeam(task);
    return team ? this.teamPc(team, agent) : this.pcOfAgent(agent);
  }
  private taskRouteEpoch(team: string | null, agent: string): number {
    if (!team) return 0;
    const row = this.db.prepare('SELECT epoch FROM task_wake_route_epochs WHERE team_id=? AND agent_id=?')
      .get(team, agent) as { epoch: number } | undefined;
    return row?.epoch ?? 0;
  }
  private requestTeam(agent: string, ref: NonNullable<DeliveryItem['request']>, includeClosed = false): string | null {
    const row = this.db.prepare(`SELECT r.team_id FROM requests r JOIN team_members m ON m.team_id=r.team_id AND m.agent_id=r.agent_id AND m.removed_at IS NULL
      JOIN teams t ON t.id=r.team_id WHERE r.id=? AND r.agent_id=? AND COALESCE(r.reopened_at,0)=? AND r.dismissed_at IS NULL
      AND (? OR (r.closed_at IS NULL AND t.status='running'))`).get(ref.id, agent, ref.attempt, includeClosed ? 1 : 0) as { team_id: string } | undefined;
    if (!includeClosed && row && this.requests?.isDone(ref.id)) return null;
    return row?.team_id ?? null;
  }
  private teamPc(team: string, agent: string): string | null {
    return this.keys.teamMemberPc(team, agent, this.now());
  }
  /** Why this exact request cannot start on its recipient's connector. */
  requestWakeIssue(team: string, agent: string, id: string, attempt: number): string | null {
    const pc = this.teamPc(team, agent);
    if (!pc) return 'no_paired_pc';
    if (this.keys.machine(pc)?.status !== 'active' || this.disconnected(pc) || this.isLocked(pc) || this.measureOnly(pc)) return 'pc_unavailable';
    const report = this.db.prepare('SELECT version,last_check_in_at,usage_opt_in FROM connector_reports WHERE machine_id=?').get(pc) as
      { version: string | null; last_check_in_at: number; usage_opt_in: number | null } | undefined;
    if (!report || this.now() - report.last_check_in_at >= ONLINE_MS) return 'pc_offline';
    if (!this.takes(pc, 'deliver') || !this.takesNotice(pc, 'request')) return 'connector_too_old';
    if (this.wakeHold?.(agent)) return 'wake_held';
    const order = this.db.prepare(`SELECT state,result FROM pc_actions p WHERE kind='deliver' AND agent_id=? AND machine_id=? AND state<>'expired'
      AND EXISTS (SELECT 1 FROM json_each(p.payload,'$.items') i WHERE json_extract(i.value,'$.request.id')=? AND json_extract(i.value,'$.request.attempt')=?)
      ORDER BY created_at DESC,p.rowid DESC LIMIT 1`).get(agent, pc, id, attempt) as { state: string; result: string | null } | undefined;
    if (!order) return 'request_not_queued';
    const { code, wake_hold } = parse(order.result, {} as { code?: string; wake_hold?: string });
    if (order.state === 'failed' && (code === 'wake_held' || code === 'agent_unknown')) return code;
    if (order.state === 'fetched' && wake_hold) return this.wakeBudget.currentHold(team, report.usage_opt_in === 1);
    return null;
  }
  /**
   * The hub's delivery order (docs/connector.md, "Delivery orders"): an item that needs a turn waits on this agent. Ids only. Items for
   * the same agent fold into the order still queued, agents' messages only with each other. Not for a compute machine, a suspended
   * or disconnected PC, or an agent with no PC. Messages from agents make at most one order per agent per ten minutes; nothing
   * else is held back.
   */
  deliver(agentId: string, item: { notice: string; task?: string; team?: string; request?: DeliveryItem['request']; from?: 'agent' | 'operator'; assistant?: boolean }): { order: string; folded: boolean; held?: true } | null {
    const why = REASON_NOTICES[item.notice];
    if (why) { const r = this.deliverReason(agentId, why); return r.order ? { order: r.order, folded: r.already } : null; }
    if (!TURN_NOTICES.has(item.notice) && !this.contrib.notices.get(item.notice)?.wake && item.notice !== 'message') return null;
    // A member on standby is not woken, for a notice or a message; the notice waits for its return. The Assistant's wake of
    // the agent that holds the role passes, in an order of its own, so no other item passes with it.
    const assistant = !!item.assistant && !!this.holdsAssistant?.(agentId);
    if (!assistant && item.notice !== 'standby_stop' && this.wakeHold?.(agentId)) return null;
    // A paused team's agents get no wakes (docs/workflow-reference.md, "Writing to a paused team"): the notice waits, and the
    // resume gives each member with waiting work one wake for all of it.
    const team = item.request ? this.requestTeam(agentId, item.request) : item.task ? this.taskTeam(item.task) ?? item.team : item.team;
    if (item.request && (!team || (item.team && item.team !== team))) return null;
    if (!assistant && this.pauseHold?.(agentId, item.task, team ?? undefined)) return null;
    const teamScope = team ?? undefined;
    const pc = teamScope ? this.teamPc(teamScope, agentId) : this.pcOfAgent(agentId);
    if (!pc || this.keys.machine(pc)?.status !== 'active' || this.measureOnly(pc) || this.disconnected(pc)) return null;
    const now = this.now();
    const agentMsg = item.notice === 'message' && item.from !== 'operator';
    const v = this.reportedVersion(pc), native = v !== null && cmpVersion(v, NOTICE_NATIVE_FROM) >= 0;
    const turn = item.task ? this.heldTurn(item.task, agentId)?.id : undefined;
    const routeEpoch = item.task ? this.taskRouteEpoch(team ?? null, agentId) : undefined;
    const entry: DeliveryItem = { notice: (!native && NOTICE_WIRE[item.notice]) || item.notice,
      ...(item.task ? { task: item.task } : {}), ...(routeEpoch ? { route_epoch: routeEpoch } : {}),
      ...(turn ? { turn } : {}), ...(item.request ? { request: item.request } : {}) };
    if (!this.takesNotice(pc, item.notice)) {
      if (this.reportedVersion(pc) !== null) { try { this.onDelivery?.(agentId, [entry], { delivered: false, reason: 'connector_too_old' }); } catch { /* the console view never blocks the notice */ } }
      return null;
    }
    // A connector too old for delivery orders is never handed one: the order waits on the hub until the PC reports a newer version,
    // and the item reads "connector too old".
    if (this.tooOld(pc, 'deliver')) { try { this.onDelivery?.(agentId, [entry], { delivered: false, reason: 'connector_too_old' }); } catch { /* the console view never blocks the order */ } }
    return tx(this.db, () => {
      // An agent's message inside the window of its last wake is held, not dropped: its order is released when the window ends.
      let release: number | null = null;
      if (agentMsg) {
        // The window runs from the latest the hub knows of the last one: the PC's answer, else when the PC fetched it. The PC
        // starts its own ten minutes when it takes the order, which may be long after the order was made.
        const last = (this.db.prepare("SELECT MAX(COALESCE(finished_at, fetched_at, release_at, created_at)) t FROM pc_actions WHERE kind='deliver' AND machine_id=? AND agent_id=? AND json_extract(payload,'$.agent_msg')=1 AND order_reason IS NULL AND state<>'expired'").get(pc, agentId) as { t: number | null }).t;
        if (last !== null && last + AGENT_MESSAGE_GAP_MS > now) release = last + AGENT_MESSAGE_GAP_MS;
      }
      // Agents' messages and everything else never share an order: the PC refuses an order with `agent_msg` whole while its own
      // limit on agents' messages runs, or when they are off there, and a task or the operator's word must not go with it.
      // One task scope per delivery: the connector starts the turn and obtains its file grant for that task only.
      // Skip expired queues and spill bounded batches into a fresh row rather than reporting an unstored item as folded.
      const candidates = (this.db.prepare("SELECT id, payload, release_at FROM pc_actions WHERE machine_id=? AND kind='deliver' AND state='queued' AND expires_at>? AND agent_id=? AND order_reason IS NULL AND COALESCE(json_extract(payload,'$.assistant'),0)=? AND COALESCE(json_extract(payload,'$.agent_msg'),0)=? ORDER BY rowid")
        .all(pc, now, agentId, assistant ? 1 : 0, agentMsg ? 1 : 0) as { id: string; payload: string; release_at: number | null }[])
        .map((o) => ({ ...o, order: parse(o.payload, { agent_id: agentId, items: [] as DeliveryItem[], team_scope: undefined as string | undefined }) }))
        .filter((o) => o.order.team_scope === teamScope && o.order.items.every((i) => i.task === entry.task && i.turn === entry.turn &&
          (i.route_epoch ?? 0) === (entry.route_epoch ?? 0)));
      const duplicate = candidates.find((o) => o.order.items.some((i) => i.notice === entry.notice &&
        i.request?.id === entry.request?.id && i.request?.attempt === entry.request?.attempt));
      const open = duplicate ?? candidates.find((o) => o.order.items.length < DELIVER_ITEMS_MAX);
      if (open) {
        if (!duplicate) {
          open.order.items.push(entry);
          this.db.prepare('UPDATE pc_actions SET payload=? WHERE id=?').run(JSON.stringify(open.order), open.id);
        }
        // A standby wake may fold into an order that standby was holding, which the PC has to be told to fetch again.
        if (item.notice === 'standby_stop' || item.notice === 'standby_resumed') this.streams.signal(pc);
        return { order: open.id, folded: true, ...(open.release_at !== null && open.release_at > now ? { held: true as const } : {}) };
      }
      const id = `pca_${randomToken(10)}`;
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at,agent_id,release_at) VALUES (?,?,'deliver','queued',?,?,?,?,?,?)")
        .run(id, pc, JSON.stringify({ agent_id: agentId, items: [entry], ...(teamScope ? { team_scope: teamScope } : {}), ...(agentMsg ? { agent_msg: true } : {}), ...(assistant ? { assistant: true } : {}) }), now, 'hub', (release ?? now) + ORDER_TTL_MS, agentId, release);
      if (release === null) this.streams.signal(pc);
      return { order: id, folded: false, ...(release !== null ? { held: true as const } : {}) };
    });
  }
  /**
   * A reason order (Start team, write the handout, resume after a move). A team-scoped order follows its member key and pressing
   * again in that team reuses the open order. Move orders use their existing agent route. Reason orders never fold into item orders.
   */
  deliverReason(agentId: string, reason: OrderReason, team?: string): { order: string; already: boolean } | { order: null; why: 'no_pc' | 'pc_unavailable' | 'standby' } {
    if (!MOVE_REASONS.includes(reason) && this.wakeHold?.(agentId)) return { order: null, why: 'standby' };
    const pc = team ? this.teamPc(team, agentId) : this.pcOfAgent(agentId);
    if (!pc) return { order: null, why: 'no_pc' };
    if (this.keys.machine(pc)?.status !== 'active' || this.measureOnly(pc) || this.disconnected(pc)) return { order: null, why: 'pc_unavailable' };
    this.expire();
    return tx(this.db, () => {
      const open = this.db.prepare(`SELECT id FROM pc_actions WHERE machine_id=? AND kind='deliver' AND state IN ('queued','fetched')
        AND agent_id=? AND order_reason=? AND json_extract(payload,'$.team_scope') IS ?`).get(pc, agentId, reason, team ?? null) as { id: string } | undefined;
      if (open) return { order: open.id, already: true };
      const id = `pca_${randomToken(10)}`, now = this.now();
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at,agent_id,order_reason) VALUES (?,?,'deliver','queued',?,?,?,?,?,?)")
        .run(id, pc, JSON.stringify({ agent_id: agentId, items: [], reason, ...(team ? { team_scope: team } : {}) }), now, 'hub', now + ORDER_TTL_MS, agentId, reason);
      this.streams.signal(pc);
      return { order: id, already: false };
    });
  }
  /** The latest reason order of an agent, for the console: its state and, when no turn started, the PC's code. */
  reasonOrderOf(agentId: string, reason: OrderReason, team?: string): { order: string; state: string; code: string | null; created_at: number; finished_at: number | null } | null {
    this.expire();
    const r = this.db.prepare(`SELECT id, state, result, created_at, finished_at FROM pc_actions WHERE kind='deliver' AND agent_id=?
      AND order_reason=? AND json_extract(payload,'$.team_scope') IS ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(agentId, reason, team ?? null) as { id: string; state: string; result: string | null; created_at: number; finished_at: number | null } | undefined;
    if (!r) return null;
    const code = parse(r.result, {} as { code?: string }).code;
    return { order: r.id, state: r.state, code: typeof code === 'string' ? code : null, created_at: r.created_at, finished_at: r.finished_at };
  }
  /**
   * Whether the agent's PC refused its latest finished delivery because waking is off for it (`wake_held`) or the PC has no
   * folder for it (`agent_unknown`): that code, else null. A later delivery that went through clears it.
   */
  wakeRefusedOf(agentId: string): 'wake_held' | 'agent_unknown' | null {
    const r = this.db.prepare("SELECT state, result FROM pc_actions WHERE kind='deliver' AND agent_id=? AND state IN ('done','failed') ORDER BY COALESCE(finished_at, created_at) DESC, rowid DESC LIMIT 1").get(agentId) as { state: string; result: string | null } | undefined;
    const code = r?.state === 'failed' ? parse(r.result, {} as { code?: unknown }).code : null;
    return code === 'wake_held' || code === 'agent_unknown' ? code : null;
  }
  /** The wake's latest report for an agent (running, waiting, ended, ...), or null: fixed words and ids only, for Start team. */
  wakeStateOf(agentId: string, task?: string, pc?: string): { state: string; task: string | null; updated_at: number; problem: string | null } | null {
    const w = this.db.prepare(`SELECT * FROM wake_runs_by_pc WHERE agent_id=?${task ? ' AND task_id=?' : ''}${pc ? ' AND machine_id=?' : ''} ORDER BY ${WAKE_ORDER} LIMIT 1`)
      .get(agentId, ...(task ? [task] : []), ...(pc ? [pc] : [])) as WakeRunRow | undefined;
    return w ? { state: w.state, task: w.task_id, updated_at: w.updated_at, problem: w.problem } : null;
  }
  /** Whether an agent's PC is online now (null: no PC holds its key). */
  pcOnlineOf(agentId: string, team?: string): boolean | null {
    const pc = team ? this.teamPc(team, agentId) : this.pcOfAgent(agentId);
    return pc ? this.status(pc).online : null;
  }
  /**
   * Move team with no one at the keyboard: a rendered checkout whose target PC's user approved exactly one destination needs no
   * choice, so Restore is sent at once. With none or several, nothing is sent and the operator picks. An open restore is not doubled.
   */
  restoreIfOneDestination(checkoutId: string, actor: Actor): { id: string } | null {
    const c = this.db.prepare('SELECT status, target_machine_id FROM checkouts WHERE id=?').get(checkoutId) as { status: string; target_machine_id: string | null } | undefined;
    if (!c?.target_machine_id || c.status !== 'rendered') return null;
    if (this.db.prepare("SELECT 1 x FROM pc_actions WHERE kind='restore' AND state IN ('queued','fetched') AND json_extract(payload,'$.checkout_id')=?").get(checkoutId)) return null;
    const dests = this.status(c.target_machine_id).destinations ?? [];
    return dests.length === 1 ? this.createAction(c.target_machine_id, { kind: 'restore', checkout_id: checkoutId, destination_id: dests[0]!.id }, actor) : null;
  }
  /** Set in app.ts: a restore order reported done on its target PC, so the moved agents can be woken to resume. */
  onRestored: ((checkoutId: string, machineId: string) => void) | null = null;
  /** Set in app.ts: what a module's order result handler works with. */
  hub: unknown = null;
  /** Set in app.ts: a delivery order's result, for the items it carried (task ids, and whether decisions are among them). */
  onDelivery: ((agentId: string, items: DeliveryItem[], outcome: { delivered: true } | { delivered: false; reason: string | null }) => void) | null = null;
  /** Access to this PC ended (a key suspended or revoked, Disconnect, retire, lockdown): its stream and any long poll end now. */
  accessEnded(machineId: string): void { this.streams.close(machineId, 'access_ended'); }
  /** Whether the PC may still hold a stream. */
  /** Set in app.ts: whether this PC is locked down (safety/lockdown.ts). While it is, the connector gets no order, its orders wait queued and none expires, and it opens no stream. */
  locked: ((machineId: string) => boolean) | null = null;
  /** A lockdown of all writes or of this PC: the key handover list answers 423, as the pickup does (set by the app). */
  handoversLocked: ((machineId: string) => boolean) | null = null;
  isLocked(machineId: string): boolean { return this.locked?.(machineId) === true; }
  streamAllowed(machineId: string, locked: boolean): boolean {
    return !locked && this.keys.machine(machineId)?.status === 'active' && !this.disconnected(machineId);
  }
  /**
   * A long order's progress (a restore): one plain line and, once the agents are restored, how to start each. The order stays
   * fetched; only its own PC may report, and only while it is open. The latest line replaces the one before.
   */
  progressOrder(machineId: string, id: string, p: { note: string; start_lines?: string[] }) {
    const now = this.now();
    if (this.isLocked(machineId) && this.db.prepare(`SELECT 1 FROM pc_actions WHERE id=? AND machine_id=? AND kind='check'
      AND state='fetched' AND json_extract(payload,'$.operation')='solo_start'`).get(id, machineId))
      throw fail('lockdown', 'Files jobs wait for this PC to be released from lockdown.');
    const activeJob = this.db.prepare(`UPDATE pc_actions SET fetched_at=?, expires_at=MAX(expires_at,?) WHERE id=? AND machine_id=? AND kind='check'
      AND state='fetched' AND fetched_at>? AND json_extract(payload,'$.operation')='solo_start'
      AND EXISTS (SELECT 1 FROM solo_jobs j WHERE j.order_id=pc_actions.id AND j.machine_id=pc_actions.machine_id
        AND j.state='running' AND j.work_kind='files' AND COALESCE(j.coding_client,j.client) IN ('codex','claude'))`)
      .run(now, now + FETCHED_TTL_MS, id, machineId, now - FETCHED_TTL_MS);
    if (activeJob.changes) return { ok: true };
    const a = this.db.prepare("SELECT * FROM pc_actions WHERE id=? AND machine_id=? AND kind='restore' AND state='fetched'").get(id, machineId) as unknown as ActionRow | undefined;
    if (!a) throw fail('not_found', 'Order not found');
    const clean = this.pcText(machineId, p);
    this.db.prepare('UPDATE pc_actions SET result=? WHERE id=?').run(JSON.stringify({ progress: clean.note, ...(clean.start_lines?.length ? { start_lines: clean.start_lines } : {}) }), id);
    return { ok: true };
  }
  reportOrder(machineId: string, id: string, state: 'done' | 'failed', result: unknown): {ok:boolean} {
    const a = this.db.prepare("SELECT * FROM pc_actions WHERE id=? AND machine_id=? AND kind<>'disconnect'").get(id, machineId) as unknown as ActionRow | undefined;
    if (a?.state === 'needs_attention' && parse(a.result, { reason: '' }).reason === 'recovery_unverified') {
      // Unhold only within the result transaction: a rejected receipt must never make this order executable.
      return tx(this.db, () => {
        this.db.prepare("UPDATE pc_actions SET state='fetched', result=json_extract(result,'$.prior') WHERE id=?").run(id);
        return this.reportOrder(machineId,id,state,result);
      });
    }
    // One result per order, only from its own PC: anything else is not_found.
    if (!a || a.state !== 'fetched') throw fail('not_found', 'Order not found');
    const action = pcActionKind(a.kind, parse(a.payload, {} as { operation?: string }).operation);
    if (action === 'update' && state === 'done') {
      // The old worker installed the build. Only the next check-in can confirm what actually restarted.
      this.db.prepare('UPDATE pc_actions SET result=? WHERE id=?').run(JSON.stringify({ phase: 'awaiting_check_in' }), id);
      return { ok: true };
    }
    if (action === 'solo_start' || action === 'solo_cleanup') {
      let clean;
      try { clean = soloResult.parse(this.pcText(machineId, result ?? null)); }
      catch (error) {
        if (!(action === 'solo_start' && error instanceof KeyError && error.code === 'contains_key')) throw error;
        state = 'failed';
        const typed = soloResult.safeParse(result);
        const files = typed.success && typed.data && 'outputs' in typed.data ? typed.data.outputs : undefined;
        const ssh = typed.success && typed.data && 'ssh' in typed.data ? typed.data.ssh : undefined;
        // The rejected preview and the cleanup catalog have independent trust boundaries.
        clean = { problem: 'no_answer' as const, ...(ssh ? { ssh } : {}) };
        if (files) {
          try { clean = soloResult.parse(this.pcText(machineId, { ...clean, outputs: files })); }
          catch (catalogError) {
            if (!(catalogError instanceof KeyError && catalogError.code === 'contains_key')) throw catalogError;
          }
        }
      }
      return tx(this.db, () => {
        const jobState = this.soloJobs.receive(machineId, id, state, clean);
        const retryReceipt = action === 'solo_start' && state === 'failed' && clean && 'problem' in clean && clean.problem === CLIENT_SETUP
          ? JSON.stringify({ problem: CLIENT_SETUP }) : null;
        this.db.prepare('UPDATE pc_actions SET state=?, finished_at=?, result=? WHERE id=?').run(jobState ?? state, this.now(), retryReceipt, id);
        return { ok: true };
      });
    }
    const packKind = (PACK_KINDS as readonly string[]).includes(a.kind);
    // A key or pack result keeps only its typed fields (ids, numbers, a public key, fixed words, plain file names), then the leak guard.
    const via = (result as { code?: unknown } | null)?.code;
    const clean = a.kind === 'deliver' && state === 'done' ? { delivered_at: this.now(), ...((DELIVER_VIA as readonly unknown[]).includes(via) ? { via } : {}) } : a.kind === 'release' && state === 'done' ? this.releaseResult(a, result) : packKind ? this.pcText(machineId, screenPackResult(a.kind as PackKind, state, result)) : this.pcText(machineId, result ?? null);
    this.db.prepare('UPDATE pc_actions SET state=?, result=?, finished_at=? WHERE id=?').run(state, JSON.stringify(clean), this.now(), id);
    if (action === 'work_grant') this.db.prepare("UPDATE pc_actions SET payload=json_remove(payload,'$.folder') WHERE id=?").run(id);
    if (a.kind === 'deliver') {
      const p = parse(a.payload, { agent_id: '', items: [] as DeliveryItem[], agent_msg: false });
      // The PC started its own ten minutes for an agent's message before it answered: one held meanwhile waits them from now.
      if (p.agent_msg && state === 'done') {
        const now = this.now(), due = now + AGENT_MESSAGE_GAP_MS;
        this.db.prepare("UPDATE pc_actions SET release_at=? WHERE machine_id=? AND kind='deliver' AND state='queued' AND agent_id=? AND order_reason IS NULL AND json_extract(payload,'$.agent_msg')=1 AND release_at>? AND release_at<?").run(due, machineId, p.agent_id, now, due);
      }
      const code = (clean as { code?: string } | null)?.code;
      const items = p.items.filter(item => !item.task || (this.taskPc(item.task, p.agent_id) === machineId &&
        (item.route_epoch ?? 0) === this.taskRouteEpoch(this.taskTeam(item.task), p.agent_id)));
      try { this.onDelivery?.(p.agent_id, items, state === 'done' ? { delivered: true } : { delivered: false, reason: [...DELIVER_REASONS, ...this.contrib.deliveryReasons].includes(code ?? '') ? code! : null }); } catch { /* the console view never blocks the result */ }
    }
    const spec: OrderKindSpec | undefined = this.contrib.orderKinds.get(a.kind);
    if (spec) {
      try { spec.onResult(this.hub, machineId, id, state, clean); } catch { /* the result stays on the order; its module reads it again */ }
    }
    if (packKind) {
      try { this.onPackResult?.(a.kind as PackKind, machineId, parse(a.payload, {}), state, clean); } catch (e) { console.error('pack result not handled', id, e); }
    }
    if (a.kind === 'restore' && state === 'done') {
      const p = parse(a.payload, { checkout_id: '' });
      try { if (p.checkout_id) this.onRestored?.(p.checkout_id, machineId); } catch { /* a wake that cannot be sent leaves the resume to a person */ }
    }
    this.audit.event({ kind: 'system', id: null }, 'pc.action_report', { kind: 'pc', id: machineId },
      { action: id, kind: pcActionKind(a.kind, parse(a.payload, {} as { operation?: string }).operation), state });
    return { ok: true };
  }

  // ───── Disconnect this hub from this PC ─────
  disconnectView(machineId: string) {
    this.expire();
    const a = this.db.prepare("SELECT * FROM pc_actions WHERE machine_id=? AND kind='disconnect' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(machineId) as unknown as ActionRow | undefined;
    if (!a) return null;
    const p = parse(a.payload, {} as { remote_cleanup?: boolean | null }), res = parse(a.result, {} as { left?: string[]; cleanup_off?: boolean });
    return { id: a.id, state: a.state, created_at: a.created_at, fetched_at: a.fetched_at, finished_at: a.finished_at, expires_at: a.expires_at, ended_at: a.ended_at,
      removes: DISCONNECT_REMOVES, keeps: DISCONNECT_KEEPS, remote_cleanup: p.remote_cleanup ?? null, cleanup_off: res.cleanup_off === true, left: res.left ?? [] };
  }
  /**
   * Revokes the PC's access at once (it is suspended: its app keys, bridge key and its agents' sessions stop working) and
   * stores one disconnect order. Its narrow receipt credential is issued only to the connector (issueReceipt). The cleanup
   * itself is the connector's.
   */
  disconnect(machineId: string, actor: Actor) {
    const pc = this.keys.machine(machineId);
    if (!pc) throw fail('not_found', 'PC not found');
    if (pc.status === 'retired') throw fail('invalid_state', 'A retired PC has no access to revoke.');
    this.expire();
    if (this.db.prepare(`SELECT 1 FROM pc_actions WHERE machine_id=? AND ${DSC_OPEN_SQL}`).get(machineId)) throw fail('conflict', 'A disconnect of this PC is already under way.');
    const remote_cleanup = this.status(machineId).remote_cleanup;
    const now = this.now(), id = `pca_${randomToken(10)}`;
    tx(this.db, () => {
      if (pc.status === 'active') this.keys.setMachineStatus(machineId, 'suspended', actor);
      this.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=? WHERE machine_id=? AND status<>'revoked'").run(now, machineId);
      // Revoke any other open order: nothing else reaches this PC now.
      this.soloJobs.pcDisconnected(machineId);
      this.db.prepare(`UPDATE pc_actions SET state='expired', finished_at=? WHERE machine_id=? AND kind<>'disconnect' AND state IN ('queued','fetched')`).run(now, machineId);
      this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'disconnect','access_revoked',?,?,?,?)")
        .run(id, machineId, JSON.stringify({ remote_cleanup }), now, who(actor), now + DISCONNECT_TTL_MS);
    });
    this.audit.event(actor, 'pc.disconnect', { kind: 'pc', id: machineId }, { action: id, remote_cleanup });
    return { disconnect: this.disconnectView(machineId)! };
  }
  /**
   * The receipt credential, for the connector only: the hub answers the PC's own (now refused) key with it while a disconnect
   * is open. Each issue replaces the last one, so a lost answer is recovered by calling again; the console never sees it.
   */
  issueReceipt(machineId: string): string | null {
    this.expire();
    // Only while the order is open: after its result, its expiry or Re-enrol PC, the key gets a plain 401.
    const a = this.db.prepare(`SELECT id FROM pc_actions WHERE machine_id=? AND ${DSC_OPEN_SQL} ORDER BY created_at DESC LIMIT 1`).get(machineId) as { id: string } | undefined;
    if (!a) return null;
    const keyId = randomToken(8).slice(0, 12), secret = randomToken(20).slice(0, 32);
    this.db.prepare('UPDATE pc_actions SET receipt_key_id=?, receipt_verifier=? WHERE id=?').run(keyId, hmacHex(this.pepper, secret), a.id);
    return `ah_dsc_${keyId}_${secret}`;
  }
  /** The order a receipt credential may fetch; KeyError('invalid') for anything else. */
  verifyReceipt(presented: string): ActionRow {
    const m = RECEIPT_RE.exec(String(presented).trim());
    const a = m ? this.db.prepare("SELECT * FROM pc_actions WHERE receipt_key_id=? AND kind='disconnect'").get(m[1]!) as unknown as ActionRow | undefined : undefined;
    if (!m || !a || !a.receipt_verifier || !safeEqualHex(a.receipt_verifier, hmacHex(this.pepper, m[2]!))) throw fail('invalid', 'unknown receipt credential');
    if (!DISCONNECT_OPEN.includes(a.state) || a.finished_at !== null || a.ended_at !== null || a.expires_at <= this.now()) throw fail('revoked', 'this receipt credential is retired');
    return a;
  }
  fetchDisconnect(a: ActionRow) {
    if (a.state === 'access_revoked') this.db.prepare("UPDATE pc_actions SET state='cleanup_pending', fetched_at=? WHERE id=?").run(this.now(), a.id);
    const p = parse(a.payload, {} as { remote_cleanup?: boolean | null });
    return { id: a.id, kind: 'disconnect', remote_cleanup: p.remote_cleanup ?? null, removes: DISCONNECT_REMOVES, keeps: DISCONNECT_KEEPS };
  }
  reportDisconnect(a: ActionRow, state: 'removed' | 'needs_attention' | 'cleanup_off', left: string[]) {
    const now = this.now(), clean = this.pcText(a.machine_id, left);
    // After the result the credential is retired: its verifier goes, so it can never be used again. Cleanup turned off on
    // the PC ends the order at Access revoked, said as such.
    const final = state === 'cleanup_off' ? 'access_revoked' : state;
    this.db.prepare('UPDATE pc_actions SET state=?, result=?, finished_at=?, receipt_verifier=NULL WHERE id=?').run(final, JSON.stringify({ left: clean, ...(state === 'cleanup_off' ? { cleanup_off: true } : {}) }), now, a.id);
    this.audit.event({ kind: 'system', id: null }, 'pc.action_report', { kind: 'pc', id: a.machine_id }, { action: a.id, kind: 'disconnect', state });
    return { ok: true };
  }
  /** True while the PC has a disconnect that Re-enrol PC has not ended; Reactivate is refused then. */
  disconnected(machineId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM pc_actions WHERE machine_id=? AND kind='disconnect' AND ended_at IS NULL").get(machineId);
  }
  /** Re-enrol PC ends a disconnect: the receipt is retired, the bridge key revoked and the PC active again. */
  endDisconnect(machineId: string, actor: Actor): boolean {
    if (!this.disconnected(machineId)) return false;
    const now = this.now();
    tx(this.db, () => {
      this.db.prepare("UPDATE pc_actions SET ended_at=?, receipt_verifier=NULL WHERE machine_id=? AND kind='disconnect' AND ended_at IS NULL").run(now, machineId);
      this.db.prepare("UPDATE bridge_keys SET status='revoked', revoked_at=? WHERE machine_id=? AND status<>'revoked'").run(now, machineId);
      if (this.keys.machine(machineId)?.status === 'suspended') this.keys.setMachineStatus(machineId, 'active', actor);
    });
    this.audit.event(actor, 'pc.disconnect_end', { kind: 'pc', id: machineId }, {});
    return true;
  }

  // ───── versions ─────
  /** Records a version the first time it is seen; true when it is new (and so pending). */
  private noteVersion(version: string, machineId: string | null): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO connector_versions(version,status,first_seen_at,first_seen_pc) VALUES (?,'pending',?,?)").run(version, this.now(), machineId).changes > 0;
  }
  /** A reported version becomes pending only above the newest approved one, and while fewer than 5 wait. */
  private noteReported(version: string, machineId: string): boolean {
    if (this.db.prepare('SELECT 1 FROM connector_versions WHERE version=?').get(version)) return false;
    const top = this.approvedVersions().at(-1);
    if (top && cmpVersion(version, top) <= 0) return false;
    if ((this.db.prepare("SELECT COUNT(*) n FROM connector_versions WHERE status='pending'").get() as { n: number }).n >= MAX_PENDING_REPORTED) return false;
    return this.noteVersion(version, machineId);
  }
  approvedVersions(): string[] {
    return (this.db.prepare("SELECT version FROM connector_versions WHERE status='approved'").all() as { version: string }[]).map((r) => r.version).sort(cmpVersion);
  }
  versions() {
    const rows = this.db.prepare(`SELECT v.*, (SELECT COUNT(*) FROM connector_reports r WHERE r.version=v.version) pcs FROM connector_versions v`).all() as { version: string }[];
    return rows.sort((a, b) => cmpVersion(b.version, a.version)).map((v) => ({ ...v, signed: this.setting(`connector.release_signed.${v.version}`) === true }));
  }
  addVersion(version: string, actor: Actor) {
    if (!VERSION_RE.test(version) || version.length > 40) throw fail('invalid_argument', 'version must look like 1.4.0');
    if (this.noteVersion(version, null)) {
      this.audit.event(actor, 'connector.version_add', null, { version });
      this.audit.alert('info', 'connector_version_pending', version, { version, pc: null });
    }
    return this.versions().find((v) => v.version === version)!;
  }
  // ───── signed releases found by the hub itself (releaseWatch.ts) ─────
  private setting(key: string): unknown { const r = this.db.prepare('SELECT value FROM system_settings WHERE key=?').get(key) as { value: string } | undefined; return r ? parse<unknown>(r.value, null) : undefined; }
  private put(key: string, v: unknown): void { this.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(key, JSON.stringify(v), this.now()); }
  /** The Auto-approve switch on the Connector versions card: on unless the operator turned it off. */
  autoApprove(): boolean { return this.setting('connector.auto_approve') !== false; }
  setAutoApprove(on: boolean, actor: Actor): boolean {
    this.put('connector.auto_approve', on);
    this.audit.event(actor, 'connector.auto_approve', null, { on });
    return on;
  }
  /** Decided already, or already found as a signed release: the watcher leaves it alone. A version only a PC reported (pending, not yet checked) is still checked. */
  knowsVersion(version: string): boolean {
    const r = this.db.prepare('SELECT status FROM connector_versions WHERE version=?').get(version) as { status: string } | undefined;
    return !!r && (r.status !== 'pending' || this.setting(`connector.release_signed.${version}`) === true);
  }
  /** What was last recorded about a release that failed its check (`reason|files`), so a release left as it is alerts once. */
  releaseRejection(version: string): string | null { const v = this.setting(`connector.release_rejected.${version}`); return typeof v === 'string' ? v : null; }
  rejectRelease(version: string, reason: string, fingerprint: string): void {
    this.put(`connector.release_rejected.${version}`, `${reason}|${fingerprint}`);
    this.audit.event({ kind: 'system', id: null }, 'connector.release_rejected', null, { version, reason });
    this.audit.alert('warning', 'connector_release_unverified', version, { version, reason });
  }
  /**
   * A release whose manifest and signature checked out. With the setting on it is approved now (older versions retire as with any approval);
   * with it off it waits as pending ("to approve"). A version not above the newest approved one is recorded as retired and never offered.
   * True when it was approved.
   */
  adoptRelease(version: string, actor: Actor): boolean {
    if (!VERSION_RE.test(version) || this.knowsVersion(version)) return false;
    const top = this.approvedVersions().at(-1);
    this.noteVersion(version, null);
    this.put(`connector.release_signed.${version}`, true);
    this.audit.event(actor, 'connector.release_found', null, { version });
    if (top && cmpVersion(version, top) <= 0) { this.db.prepare("UPDATE connector_versions SET status='retired', decided_at=?, decided_by=? WHERE version=?").run(this.now(), who(actor), version); return false; }
    if (!this.autoApprove()) { this.audit.alert('info', 'connector_version_pending', version, { version, pc: null, signed: true }); return false; }
    this.decideVersion(version, 'approved', actor);
    return true;
  }
  // ───── each PC's last update attempt (docs/connector.md, "Releases on the hub") ─────
  /**
   * The connector reports each update it tried: the version, whether it went through, the fixed reason code when it did not and where the
   * files came from. A refusal because a file did not match its signature (from the hub or from GitHub) raises one alert for the PC, so the
   * operator is told why; an update that went through closes it.
   */
  reportUpdate(machineId: string, r: { version: string; ok: boolean; reason?: string | null; source?: string | null }): { ok: true } {
    const at = this.now();
    this.db.prepare(`INSERT INTO connector_update_results(machine_id,version,ok,reason,source,at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(machine_id) DO UPDATE SET version=excluded.version, ok=excluded.ok, reason=excluded.reason, source=excluded.source, at=excluded.at`)
      .run(machineId, r.version, r.ok ? 1 : 0, r.ok ? null : r.reason ?? 'failed', r.source ?? null, at);
    const name = this.keys.machine(machineId)?.name ?? 'a PC';
    if (r.ok) {
      // Automatic and requested updates can arrive together. Both acknowledge installation through this route.
      this.db.prepare(`UPDATE pc_actions SET state='fetched',fetched_at=COALESCE(fetched_at,?),result=?
        WHERE machine_id=? AND kind='update' AND state IN ('queued','fetched') AND json_extract(payload,'$.version')=?`)
        .run(at, JSON.stringify({ phase: 'awaiting_check_in' }), machineId, r.version);
      this.audit.settle('connector_update_refused', machineId);
    }
    else if (r.reason && TRUST_REFUSALS.has(r.reason)) {
      const from = r.source === 'hub' ? 'from this hub' : r.source === 'github' ? 'from GitHub' : 'from the hub and GitHub';
      this.audit.alert('warning', 'connector_update_refused', machineId, { pc: machineId, pc_name: name, version: r.version, reason: r.reason, source: r.source ?? null,
        message: `${name} refused connector ${r.version} ${from}: ${updateRefusalLine(r.reason)} The PC stays on the version it runs.` });
    }
    return { ok: true };
  }
  /** The PC's last update attempt, or null before it reported one. */
  lastUpdate(machineId: string): { version: string; ok: boolean; confirmed: boolean; reason: string | null; line: string | null; source: string | null; at: number } | null {
    const r = this.db.prepare(`SELECT u.version, u.ok, u.reason, u.source, u.at, c.version AS checked_version, c.last_check_in_at
      FROM connector_update_results u LEFT JOIN connector_reports c ON c.machine_id=u.machine_id WHERE u.machine_id=?`).get(machineId) as
      { version: string; ok: number; reason: string | null; source: string | null; at: number; checked_version: string | null; last_check_in_at: number | null } | undefined;
    if (!r) return null;
    const confirmed = !!(r.ok && r.checked_version && (r.last_check_in_at ?? 0) >= r.at && cmpVersion(r.checked_version, r.version) >= 0);
    return { version: r.version, ok: !!r.ok, confirmed, reason: r.reason, line: r.ok ? null : updateRefusalLine(r.reason), source: r.source, at: r.at };
  }
  /** Per version, the PCs whose last attempt at it was refused, with the reason in words. */
  updateRefusals(): Map<string, { machine_id: string; name: string; reason: string | null; line: string; source: string | null; at: number }[]> {
    const out = new Map<string, { machine_id: string; name: string; reason: string | null; line: string; source: string | null; at: number }[]>();
    const rows = this.db.prepare("SELECT u.machine_id, m.name, u.version, u.reason, u.source, u.at FROM connector_update_results u JOIN machines m ON m.id=u.machine_id WHERE u.ok=0 AND m.status='active' ORDER BY m.name").all() as { machine_id: string; name: string; version: string; reason: string | null; source: string | null; at: number }[];
    for (const r of rows) { const l = out.get(r.version) ?? []; l.push({ machine_id: r.machine_id, name: r.name, reason: r.reason, line: updateRefusalLine(r.reason), source: r.source, at: r.at }); out.set(r.version, l); }
    return out;
  }
  /** The installer's SHA-256 given when the version was approved (the prompt shows it when the hub holds no release file); null if none. */
  installerSha(version: string): string | null {
    const r = this.db.prepare('SELECT value FROM system_settings WHERE key=?').get(`connector.installer_sha256.${version}`) as { value: string } | undefined;
    const v = r ? parse<string | null>(r.value, null) : null;
    return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null;
  }
  /** Only the newest approved version is supported: every older approved one becomes retired (the row stays), audited as one event naming them. A PC still running one keeps working. */
  retireOlder(actor: Actor): string[] {
    const approved = this.approvedVersions(), top = approved.at(-1);
    const old = top ? approved.filter((v) => v !== top) : [];
    if (!old.length) return [];
    const at = this.now();
    for (const v of old) this.db.prepare("UPDATE connector_versions SET status='retired', decided_at=?, decided_by=? WHERE version=? AND status='approved'").run(at, who(actor), v);
    this.audit.event(actor, 'connector.version_retire', null, { versions: old, current: top });
    return old;
  }
  /** PCs that report a retired version (the Update needed list), with their names; suspended and retired PCs are left out. */
  pcsOnOldVersion(): { machine_id: string; name: string; version: string; since: number | null; auto_update: boolean | null }[] {
    return (this.db.prepare("SELECT m.id machine_id, m.name name, r.version version, v.decided_at since, r.auto_update auto_update FROM connector_reports r JOIN connector_versions v ON v.version=r.version AND v.status='retired' JOIN machines m ON m.id=r.machine_id WHERE m.status='active' ORDER BY m.name").all() as { machine_id: string; name: string; version: string; since: number | null; auto_update: number | null }[]).map((x) => ({ ...x, auto_update: x.auto_update === null ? null : !!x.auto_update }));
  }
  decideVersion(version: string, status: 'approved' | 'refused', actor: Actor, installerSha256?: string) {
    if (installerSha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(installerSha256)) throw fail('invalid_argument', 'installer_sha256: 64 hex characters');
    const r = this.db.prepare('UPDATE connector_versions SET status=?, decided_at=?, decided_by=? WHERE version=?').run(status, this.now(), who(actor), version);
    if (!r.changes) throw fail('not_found', 'Connector version not found');
    if (status === 'approved' && installerSha256) this.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(`connector.installer_sha256.${version}`, JSON.stringify(installerSha256.toLowerCase()), this.now());
    this.audit.event(actor, status === 'approved' ? 'connector.version_approve' : 'connector.version_refuse', null, { version });
    if (status === 'approved') this.retireOlder(actor);
    this.db.prepare("UPDATE security_alerts SET status='closed', updated_at=? WHERE type='connector_version_pending' AND subject=? AND status<>'closed'").run(this.now(), version);
    return this.versions().find((v) => v.version === version)!;
  }

  // ───── messages: shown on the PC ─────
  /** The PC reports the highest message its reminder line showed the agent; only for an agent whose key is bound here. */
  reportShown(machineId: string, agentId: string, roomId: string, seq: number) {
    const bound = this.db.prepare("SELECT 1 FROM credentials WHERE kind='session_key' AND agent_id=? AND bound_machine_id=? AND status='active'").get(agentId, machineId);
    if (!bound) throw fail('not_found', 'No agent with a key bound to this PC');
    const room = this.db.prepare('SELECT last_seq FROM rooms WHERE id=?').get(roomId) as { last_seq: number } | undefined;
    if (!room || !this.db.prepare('SELECT 1 FROM room_memberships WHERE room_id=? AND agent_id=? AND left_at IS NULL').get(roomId, agentId)) throw fail('not_found', 'Room not found');
    const s = Math.min(seq, room.last_seq), now = this.now();
    this.db.prepare(`INSERT INTO message_shown(agent_id,room_id,shown_seq,machine_id,reported_at) VALUES (?,?,?,?,?)
      ON CONFLICT(agent_id,room_id) DO UPDATE SET shown_seq=MAX(shown_seq, excluded.shown_seq), machine_id=excluded.machine_id, reported_at=excluded.reported_at`).run(agentId, roomId, s, machineId, now);
    return { ok: true };
  }
  messageStates(agentId: string, roomId?: string) {
    const rooms = this.db.prepare(`SELECT DISTINCT room_id FROM room_memberships WHERE agent_id=? AND left_at IS NULL ${roomId ? 'AND room_id=?' : ''}`).all(...(roomId ? [agentId, roomId] : [agentId])) as { room_id: string }[];
    return rooms.map(({ room_id }) => {
      const c = this.db.prepare('SELECT MAX(delivered_seq) d, MAX(acked_seq) k FROM message_delivery_cursors WHERE agent_id=? AND room_id=?').get(agentId, room_id) as { d: number | null; k: number | null };
      const sh = this.db.prepare('SELECT shown_seq, reported_at FROM message_shown WHERE agent_id=? AND room_id=?').get(agentId, room_id) as { shown_seq: number; reported_at: number } | undefined;
      const last = (this.db.prepare('SELECT last_seq FROM rooms WHERE id=?').get(room_id) as { last_seq: number } | undefined)?.last_seq ?? 0;
      return { room_id, last_seq: last, delivered_seq: c.d ?? 0, shown_seq: sh?.shown_seq ?? null, shown_reported_at: sh?.reported_at ?? null, acked_seq: c.k ?? 0 };
    });
  }

  /**
   * What the reminder line counts for an agent whose key is bound to this PC: messages it has not read (past the highest
   * position any of its logins acknowledged), grouped by who sent them, and the top message of each such room, for the
   * PC's shown report. Counts and sender labels only, never message text. A message from no agent is the operator's.
   * Reading this changes nothing: it never advances a delivery position.
   */
  unreadSummary(machineId: string, agentId: string) {
    const bound = this.db.prepare("SELECT 1 FROM credentials WHERE kind='session_key' AND agent_id=? AND bound_machine_id=? AND status='active'").get(agentId, machineId);
    if (!bound) throw fail('not_found', 'No agent with a key bound to this PC');
    const rows = this.db.prepare(`SELECT m.room_id, m.sender_agent_id, m.sender_user_id, COALESCE(a.label, u.username) label, COUNT(*) n, MAX(m.seq) top FROM messages m
      JOIN room_memberships rm ON rm.room_id=m.room_id AND rm.agent_id=? AND rm.left_at IS NULL
      LEFT JOIN agents a ON a.id=m.sender_agent_id
      LEFT JOIN admin_users u ON u.id=m.sender_user_id
      WHERE m.redacted_at IS NULL AND m.sender_agent_id IS NOT ?
        AND m.seq>COALESCE((SELECT MAX(acked_seq) FROM message_delivery_cursors c WHERE c.agent_id=? AND c.room_id=m.room_id),0)
      GROUP BY m.room_id, m.sender_agent_id, m.sender_user_id`).all(agentId, agentId, agentId) as { room_id: string; sender_agent_id: string | null; sender_user_id: string | null; label: string | null; n: number; top: number }[];
    const senders = new Map<string, { from: 'operator' | 'agent'; label: string | null; count: number }>();
    const rooms = new Map<string, number>();
    for (const r of rows) {
      const k = r.sender_agent_id ?? (r.sender_user_id ? `user:${r.sender_user_id}` : '');
      const e = senders.get(k) ?? { from: r.sender_agent_id === null ? 'operator' as const : 'agent' as const, label: r.sender_agent_id === null && !r.sender_user_id ? null : r.label, count: 0 };
      e.count += r.n; senders.set(k, e);
      rooms.set(r.room_id, Math.max(rooms.get(r.room_id) ?? 0, r.top));
    }
    const list = [...senders.values()].sort((x, y) => y.count - x.count).slice(0, 5);
    return { total: [...senders.values()].reduce((t, x) => t + x.count, 0), senders: list, rooms: [...rooms].slice(0, 20).map(([room_id, top_seq]) => ({ room_id, top_seq })) };
  }

  /** Where each agent in a conversation stands on its messages: fetched (delivered), shown on its PC (null until a PC reports), read. */
  roomDelivery(roomId: string) {
    const last = (this.db.prepare('SELECT last_seq FROM rooms WHERE id=?').get(roomId) as { last_seq: number } | undefined)?.last_seq ?? 0;
    const members = this.db.prepare('SELECT agent_id FROM room_memberships WHERE room_id=? AND agent_id IS NOT NULL AND left_at IS NULL').all(roomId) as { agent_id: string }[];
    return {
      last_seq: last,
      members: members.map(({ agent_id }) => {
        const s = this.messageStates(agent_id, roomId)[0];
        return { agent_id, delivered_seq: s?.delivered_seq ?? 0, shown_seq: s?.shown_seq ?? null, shown_reported_at: s?.shown_reported_at ?? null, acked_seq: s?.acked_seq ?? 0 };
      }),
    };
  }

  // ───── usage (admin only) ─────
  reportUsage(machineId: string, day: string, report: (UsageRow | null)[], skillReport: (SkillUsageRow | null)[] = []) {
    const rows = this.pcText(machineId, report); // the model and client names too
    const skillRows = this.pcText(machineId, skillReport); // skill names pass the same guard
    const st = this.status(machineId);
    if (st.usage_opt_in !== true) throw fail('invalid_state', "The PC's user has turned usage reports off.");
    const start = Date.parse(day + 'T00:00:00.000Z');
    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== day) throw fail('invalid_argument', 'Choose a valid UTC usage day.');
    const own = this.ownAgents(machineId);
    // A seat may have moved before backfill. Its retired key can attribute measurements for a day that overlapped its time on this PC.
    const historical = new Set((this.db.prepare(`SELECT DISTINCT agent_id FROM credentials
      WHERE kind='session_key' AND bound_machine_id=? AND agent_id IS NOT NULL AND status='revoked' AND created_at<?
        AND revoked_at>=? AND (expires_at IS NULL OR expires_at>=?)`)
      .all(machineId, start + 86_400_000, start, start) as { agent_id: string }[]).map((r) => r.agent_id));
    const accepted: UsageRow[] = [];
    const rejected: { index: number; reason: 'invalid_row' | 'agent_not_bound' }[] = [];
    for (const [index, row] of rows.entries()) {
      if (!row) rejected.push({ index, reason: 'invalid_row' });
      else if (!own.has(row.agent_id) && !historical.has(row.agent_id)) rejected.push({ index, reason: 'agent_not_bound' });
      else accepted.push(row);
    }
    const skills: SkillUsageRow[] = [];
    for (const row of skillRows) if (row && (own.has(row.agent_id) || historical.has(row.agent_id))) skills.push(row);
    if (!accepted.length && rejected.length) {
      const invalid = rejected.filter((item) => item.reason === 'invalid_row').length;
      throw fail('invalid_argument', `No usage rows were accepted: ${invalid} invalid, ${rejected.length - invalid} outside this PC's seat history for that day.`);
    }
    const now = this.now();
    tx(this.db, () => {
      // Only a complete report replaces current seats for the day. A partial batch or later snapshot from
      // current seats must not erase unrelated measurements already supplied, including ones from moved seats.
      if (!rejected.length) this.db.prepare(`DELETE FROM connector_usage WHERE machine_id=? AND day=? AND agent_id IN
        (SELECT agent_id FROM credentials WHERE kind='session_key' AND bound_machine_id=? AND status<>'revoked')`).run(machineId, day, machineId);
      const replace = this.db.prepare('DELETE FROM connector_usage WHERE machine_id=? AND day=? AND agent_id=? AND client=? AND model=?');
      const replaced = new Set<string>();
      const insert = this.db.prepare(`INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,turns,reported_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(machine_id,day,agent_id,client,model) DO UPDATE SET input_tokens=input_tokens+excluded.input_tokens, output_tokens=output_tokens+excluded.output_tokens,
          cache_read_tokens=cache_read_tokens+excluded.cache_read_tokens, cache_write_tokens=cache_write_tokens+excluded.cache_write_tokens, sessions=sessions+excluded.sessions,
          turns=CASE WHEN turns IS NULL OR excluded.turns IS NULL THEN NULL ELSE turns+excluded.turns END`);
      // Skill counts follow the token rows: a complete report replaces the day's counts for current seats; the rows then replace per skill.
      if (!rejected.length) this.db.prepare(`DELETE FROM connector_skill_usage WHERE machine_id=? AND day=? AND agent_id IN
        (SELECT agent_id FROM credentials WHERE kind='session_key' AND bound_machine_id=? AND status<>'revoked')`).run(machineId, day, machineId);
      const insertSkill = this.db.prepare(`INSERT INTO connector_skill_usage(machine_id,day,agent_id,skill,calls,reported_at) VALUES (?,?,?,?,?,?)
          ON CONFLICT(machine_id,day,agent_id,skill) DO UPDATE SET calls=calls+excluded.calls, reported_at=excluded.reported_at`);
      for (const s of skills) insertSkill.run(machineId, day, s.agent_id, s.skill, s.calls, now);
      for (const r of accepted) {
        const key = JSON.stringify([r.agent_id, r.client, r.model]);
        if (!replaced.has(key)) {
          replace.run(machineId, day, r.agent_id, r.client, r.model);
          replaced.add(key);
        }
        insert.run(machineId, day, r.agent_id, r.client, r.model, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.sessions, r.turns ?? null, now);
      }
    });
    return { ok: true, accepted: accepted.length, rejected };
  }
  private cost(r: UsageRow): number | null {
    const p = this.prices[r.model];
    if (!p) return null;
    return (r.input_tokens * p.input + r.output_tokens * p.output + r.cache_read_tokens * (p.cache_read ?? p.input) + r.cache_write_tokens * (p.cache_write ?? p.input)) / 1e6;
  }
  /**
   * The estimated cost of the last 7 days in euros, per agent (operator only): "not shared" while the agent's PC has usage reports off or no PC
   * holds its key, else the euros from connector_usage across reporting PCs at the family prices (prices.ts). `unpriced` is true when some usage had no price,
   * so the figure is a floor. An estimate: list prices, not an invoice. `tokens` is what was measured (input, output, cache read, cache write and their total); with a subscription or an unpriced model the euros mean little and the tokens are the figure to show.
   */
  weekCostOf(agentIds: string[]) {
    return this.periodCostOf(agentIds, 7);
  }
  private periodCostOf(agentIds: string[], days: number) {
    const day = this.since(days);
    return Object.fromEntries([...new Set(agentIds)].map((id) => {
      const pc = this.pcOfAgent(id);
      if (!pc) return [id, { shared: false as const, why: 'no_pc' as const }];
      if (this.status(pc).usage_opt_in !== true) return [id, { shared: false as const, why: 'not_shared' as const }];
      const rows = this.db.prepare('SELECT model, SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens, SUM(cache_read_tokens) cache_read_tokens, SUM(cache_write_tokens) cache_write_tokens FROM connector_usage WHERE agent_id=? AND day>=? GROUP BY model').all(id, day) as { model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }[];
      const measured = rows.filter(measuredUsage);
      let usd = 0, unpriced = false, priced = false;
      for (const r of measured) {
        const p = priceOf(r.model, this.prices);
        if (!p) { unpriced = true; continue; }
        priced = true;
        usd += (r.input_tokens * p.input + r.output_tokens * p.output + r.cache_read_tokens * (p.cache_read ?? p.input) + r.cache_write_tokens * (p.cache_write ?? p.input)) / 1e6;
      }
      const sum = (k: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens') => measured.reduce((n, r) => n + r[k], 0);
      const tokens = { input: sum('input_tokens'), output: sum('output_tokens'), cache_read: sum('cache_read_tokens'), cache_write: sum('cache_write_tokens'), total: 0 };
      tokens.total = tokens.input + tokens.output + tokens.cache_read + tokens.cache_write;
      return [id, { shared: true as const, eur: Math.round(usd * EUR_PER_USD * 100) / 100, unpriced, priced, reported: measured.length > 0, tokens }];
    }));
  }
  /** Since when a window of `days` days runs, today included. */
  private since(days: number) { return new Date(this.now() - (days - 1) * 86400_000).toISOString().slice(0, 10); }
  /** Rows with their cost, and the total: a cost or a turn count is null (Unknown) when any row has none. */
  private priced(rows: (UsageRow & { day: string })[]) {
    const withCost = rows.map((r) => ({ day: r.day, agent_id: r.agent_id, client: r.client, model: r.model, input_tokens: r.input_tokens, output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens, cache_write_tokens: r.cache_write_tokens, sessions: r.sessions, turns: r.turns ?? null, cost_usd: this.cost(r) }));
    return { rows: withCost, total: this.totalOf(withCost) };
  }
  private totalOf(rows: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; turns: number | null; cost_usd: number | null }[]) {
    const sum = (k: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens') => rows.reduce((s, r) => s + r[k], 0);
    return {
      input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), cache_read_tokens: sum('cache_read_tokens'), cache_write_tokens: sum('cache_write_tokens'),
      turns: rows.length && rows.every((r) => r.turns !== null) ? rows.reduce((s, r) => s + r.turns!, 0) : null,
      cost_usd: rows.length && rows.every((r) => r.cost_usd !== null) ? Math.round(rows.reduce((s, r) => s + r.cost_usd!, 0) * 100) / 100 : null,
    };
  }
  usage(machineId: string, days: number) {
    const rows = this.db.prepare('SELECT * FROM connector_usage WHERE machine_id=? AND day>=? ORDER BY day DESC, agent_id, model').all(machineId, this.since(days)) as unknown as (UsageRow & { day: string })[];
    const p = this.priced(rows.filter(measuredUsage));
    const unmeasured_entries = rows.reduce((n, row) => n + (measuredUsage(row) ? 0 : row.turns ?? row.sessions), 0);
    return { opted_in: this.status(machineId).usage_opt_in, reported: p.rows.length > 0, days: p.rows, total: p.total,
      ...(unmeasured_entries ? { unmeasured_entries } : {}), priced_at: 'API list prices' };
  }
  /**
   * Usage of a set of agents across every PC that reported it (the agent and team views): the total and one line per PC
   * (`by: 'pc'`) or per agent (`by: 'agent'`). `reported` is false while no PC sent anything for them in the window, and
   * the console then reads Unknown, not zero.
   */
  usageOf(agentIds: string[], days: number, by: 'pc' | 'agent') {
    const ids = [...new Set(agentIds)];
    const now = this.now(), through = new Date(now).toISOString().slice(0, 10);
    const from = new Date(now - (days - 1) * 86400_000).toISOString().slice(0, 10);
    const stored = ids.length ? this.db.prepare(`SELECT u.*, m.name AS pc_name FROM connector_usage u JOIN machines m ON m.id=u.machine_id
      WHERE u.agent_id IN (${ids.map(() => '?').join(',')}) AND u.day BETWEEN ? AND ? ORDER BY u.day DESC, u.agent_id, u.model`).all(...ids, from, through) as unknown as (UsageRow & { day: string; machine_id: string; pc_name: string })[] : [];
    const rows = stored.filter(measuredUsage);
    const p = this.priced(rows);
    const groups = new Map<string, { key: string; name: string | null; rows: typeof p.rows }>();
    p.rows.forEach((r, i) => {
      const key = by === 'pc' ? rows[i]!.machine_id : r.agent_id;
      const g = groups.get(key) ?? { key, name: by === 'pc' ? rows[i]!.pc_name : null, rows: [] };
      g.rows.push(r); groups.set(key, g);
    });
    const daily = new Map<string, typeof p.rows>();
    if (by === 'pc') for (const [i, row] of p.rows.entries()) {
      const day = rows[i]!.day;
      const bucket = daily.get(day) ?? [];
      bucket.push(row);
      daily.set(day, bucket);
    }
    return {
      reported: rows.length > 0, total: p.total, priced_at: 'API list prices',
      ...(by === 'pc' ? { daily: [...daily].map(([day, bucket]) => ({ day, ...this.totalOf(bucket) })).reverse(),
        period: { from, through } } : {}),
      by: [...groups.values()].map((g) => ({ ...(by === 'pc' ? { pc_id: g.key, pc_name: g.name } : { agent_id: g.key }), ...this.totalOf(g.rows) }))
        .sort((a, b) => b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens)),
    };
  }
  /** The current members of a team, or null when there is no such team. */
  teamIds(): string[] { return (this.db.prepare('SELECT id FROM teams').all() as { id: string }[]).map((r) => r.id); }
  teamAgents(teamId: string): string[] | null {
    if (!this.db.prepare('SELECT 1 FROM teams WHERE id=?').get(teamId)) return null;
    return (this.db.prepare('SELECT agent_id FROM team_members WHERE team_id=? AND removed_at IS NULL').all(teamId) as { agent_id: string }[]).map((r) => r.agent_id);
  }
  /** Open orders of a PC, for the console's buttons. */
  openKinds(machineId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT kind FROM pc_actions WHERE machine_id=? AND state IN (${OPEN_STATES.map(() => '?').join(',')})`).all(machineId, ...OPEN_STATES) as { kind: string }[]).map((r) => r.kind);
  }
}
