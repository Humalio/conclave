/**
 * Delivery orders on the PC (docs/connector.md, "Delivery orders"). The hub's `deliver` order says that items wait on one of
 * this PC's agents. Until the wake ships on a platform, the connector cannot start that agent's session; it keeps what
 * waits here, shows it on its local screen, and the folder's prompt hook shows one fixed line at the agent's next prompt
 * (never on Stop). A line carries fixed words, counts and, when safe to target, a validated task id.
 */
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, atomicWrite } from './paths.mjs';

/** Fixed words for each kind of item that needs a turn. */
export const NOTICE_WORDS = {
  task_assigned: ['task assigned to you', 'tasks assigned to you'],
  changes_requested: ['task sent back with changes', 'tasks sent back with changes'],
  review_requested: ['review asked of you', 'reviews asked of you'],
  decision: ['decision answered', 'decisions answered'],
  task_accepted: ['backlog task accepted', 'backlog tasks accepted'],
  task_opened: ['task opened by the operator', 'tasks opened by the operator'],
  team_resumed: ['team resumed', 'team resumed'],
  message: ['message', 'messages'],
  plan_request: ['plan or refinement asked', 'plans or refinements asked'],
  task_access_refused: ['task access issue', 'task access issues'],
  task_undelivered: ['task pickup to check', 'task pickups to check'],
  task_overdue: ['task check-in overdue', 'task check-ins overdue'],
  blueprint_clarified: ['Blueprint clarification', 'Blueprint clarifications'],
  budget_handoff: ['budget handoff', 'budget handoffs'],
  item_asked: ['Blueprint item question', 'Blueprint item questions'],
  item_answered: ['Blueprint item answer', 'Blueprint item answers'],
  access_decision: ['access request answered', 'access requests answered'],
  recruit_decision: ['recruit request answered', 'recruit requests answered'],
  replan_requested: ['re-plan to work on', 're-plans to work on'],
  bp_proposal_action: ['blueprint proposal to act on', 'blueprint proposals to act on'],
  task_approved: ['task approved', 'tasks approved'],
  task_blocked: ['task blocked', 'tasks blocked'],
  task_unblocked: ['task unblocked', 'tasks unblocked'],
  idea_comment: ['idea comment', 'idea comments'],
  idea_promoted: ['idea promoted', 'ideas promoted'],
  decision_asked: ['operator question asked', 'operator questions asked'],
  task_released: ['task released', 'tasks released'],
  task_question: ['question about a task', 'questions about tasks'],
  standby_stop: ['standby notice', 'standby notices'],
  standby_resumed: ['return from standby', 'returns from standby'],
  knowledge_jobs: ['wake for knowledge jobs', 'wakes for knowledge jobs'],
  status_request: ['update requested', 'updates requested'],
  decision_needs_info: ['request for more detail', 'requests for more detail'],
  request: ['request from the operator', 'requests from the operator'],
};
/** A kind this connector does not know yet (a newer hub's): counted in general words, never dropped. */
const OTHER_WORDS = ['other item', 'other items'];
// A full wire order can have omitted items. A full local reminder list can also have dropped old items.
export const deliveryMayBeTruncated = (items) => (items?.length ?? 0) >= 20;
const TASK_NOTICES = new Set(['task_assigned', 'changes_requested', 'review_requested', 'task_accepted',
  'task_opened', 'task_approved', 'task_blocked', 'task_unblocked', 'task_released', 'standby_stop',
  'standby_resumed', 'retry']);
const taskId = (value) => typeof value === 'string' && /^task_[A-Za-z0-9_-]{1,95}$/.test(value);
const pathOf = (home, hubKey) => join(home, 'deliveries', `${createHash('sha256').update(hubKey).digest('hex').slice(0, 24)}.json`);

/** Reads for fully described task, message and request orders, shared by both wake paths. */
export function inboxReads(items, exactTask = true) {
  if (deliveryMayBeTruncated(items)) return null;
  const tasks = [];
  let messages = false, requests = false, notices = false, partial = false;
  for (const item of items ?? []) {
    if (TASK_NOTICES.has(item?.notice)) {
      if (taskId(item.task)) tasks.push(item.task);
      else partial = true;
    } else if (item?.notice === 'message') messages = true;
    else if (item?.notice === 'request') requests = true;
    else if (['plan_request', 'task_access_refused', 'task_undelivered', 'task_overdue', 'blueprint_clarified', 'budget_handoff', 'item_asked', 'item_answered', 'access_decision', 'recruit_decision', 'replan_requested', 'bp_proposal_action'].includes(item?.notice)) {
      notices = true;
      if (taskId(item.task)) tasks.push(item.task);
    }
    else partial = true;
  }
  if (partial || !(tasks.length || messages || requests || notices)) return null;
  const oneTask = tasks.length && tasks.every(id => id === tasks[0]);
  return [
    ...(tasks.length ? [exactTask && oneTask ? `task_list {task_id: "${tasks[0]}"}` : 'task_list'] : []),
    ...(messages ? ['message_read'] : []),
    ...(requests ? ['request_list'] : []),
    ...(notices ? ['session_whoami'] : []),
  ];
}

/** Remembers the items of a delivered order for its agent. Returns how many are waiting for that agent. */
export function recordDelivery(home, hubKey, order, now = Date.now()) {
  const p = pathOf(home, hubKey), d = readJson(p, { agents: {} }) ?? { agents: {} };
  const list = Array.isArray(d.agents?.[order.payload.agent_id]) ? d.agents[order.payload.agent_id] : [];
  for (const i of order.payload.items) list.push({ notice: i.notice, ...(taskId(i.task) ? { task: i.task } : {}), at: now });
  d.agents = { ...d.agents, [order.payload.agent_id]: list.slice(-40) };
  atomicWrite(p, JSON.stringify(d) + '\n');
  return list.length;
}
/** What waits for each agent of this hub: `{agent_id: [{notice, at}]}`. */
export function waiting(home, hubKey) { return readJson(pathOf(home, hubKey), { agents: {} })?.agents ?? {}; }
/** The items for one agent, removed: the prompt hook shows them once. */
export function takeFor(home, hubKey, agentId) {
  const p = pathOf(home, hubKey), d = readJson(p, { agents: {} }) ?? { agents: {} };
  const list = Array.isArray(d.agents?.[agentId]) ? d.agents[agentId] : [];
  if (list.length) { delete d.agents[agentId]; atomicWrite(p, JSON.stringify(d) + '\n'); }
  return list;
}
/** Render an agent reminder. The local status screen may omit the exact task id. */
export function deliveryLine(items, { exactTask = true } = {}) {
  const counts = new Map();
  for (const i of items ?? []) if (typeof i?.notice === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(i.notice)) { const k = Object.hasOwn(NOTICE_WORDS, i.notice) ? i.notice : ''; counts.set(k, (counts.get(k) ?? 0) + 1); }
  if (!counts.size) return null;
  const parts = [...counts].map(([k, n]) => `${n} ${(NOTICE_WORDS[k] ?? OTHER_WORDS)[n === 1 ? 0 : 1]}`);
  const reads = inboxReads(items, exactTask) ?? ['task_list', 'message_read',
    ...(counts.has('request') || deliveryMayBeTruncated(items) ? ['request_list'] : [])];
  return `Conclave: waiting for you: ${parts.join('; ')}. Check ${reads.map(read => '\`' + read + '\`').join(' and ')}.`;
}

/** This installation's id, made once: the hub tells a second installation using the same app key from the first (docs/connector.md, "The push stream"). */
export function installationId(home) {
  const p = join(home, 'installation.json');
  const d = readJson(p, null);
  if (typeof d?.id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(d.id)) return d.id;
  const id = createHash('sha256').update(`${home}|${process.pid}|${Date.now()}|${Math.random()}`).digest('base64url').slice(0, 22);
  atomicWrite(p, JSON.stringify({ id }) + '\n');
  return id;
}
