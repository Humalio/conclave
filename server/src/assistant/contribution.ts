/**
 * What the Assistant module adds to core's lists (docs/architecture.md, "What the manifest holds"): its tools, its operator
 * routes' scopes and tags, and its cards in Needs you (docs/assistant.md).
 */
import { ASSISTANT_TOOLS } from '../mcp/assistantTools.js';
import type { Contributes, NeedsKit } from '../modules/contributions.js';

/** The operator's own routes. Every one is for an administrator, and the Assistant can call none of them. */
const OPERATOR_ROUTES = [
  'GET /api/assistant',
  'PUT /api/assistant/role',
  'DELETE /api/assistant/role',
  'POST /api/assistant/role/renew',
  'GET /api/assistant/requests',
  'POST /api/assistant/requests',
  'GET /api/assistant/requests/:id/prompt',
  'GET /api/assistant/conversation',
  'POST /api/assistant/conversation/clear',
  'POST /api/assistant/changes/:id/undo',
  'POST /api/assistant/changes/:id/apply-now',
  'GET /api/assistant/cards',
  'POST /api/assistant/cards/:id/confirm',
  'POST /api/assistant/cards/:id/decline',
] as const;
const every = <T>(v: T): Record<string, T> => Object.fromEntries(OPERATOR_ROUTES.map((r) => [r, v]));

/** A card that waits on the operator. Core builds these rows whatever the module's switch says, so this reads it. */
function cardRows({ db, now, agentName }: NeedsKit) {
  if (!db.prepare("SELECT 1 FROM hub_modules WHERE id='assistant' AND enabled=1").get()) return [];
  type C = { id: string; agent_id: string; summary: string; created_at: number; asked: string };
  const rows = db.prepare(`SELECT c.id, c.agent_id, c.summary, c.created_at, q.text AS asked FROM assistant_cards c
      JOIN assistant_roles r ON r.id=c.role_id AND r.ended_at IS NULL AND r.expires_at>?
      JOIN assistant_requests q ON q.id=c.request_id
      WHERE c.status='open' AND c.expires_at>?`).all(now, now) as unknown as C[];
  return rows.map((c) => {
    const asked = c.asked.replace(/\s+/g, ' ').trim();
    return { id: `assistant:${c.id}`, kind: 'assistant_card', source: { kind: 'assistant_card', id: c.id, version: String(c.created_at) }, scope: { project_id: null, team_id: null },
      title: c.summary, reason: `${agentName(c.agent_id)} asks you to confirm this for your message "${asked.length > 120 ? `${asked.slice(0, 120)}…` : asked}"`,
      open: { kind: 'assistant', id: c.id }, actions: [], at: c.created_at, by: agentName(c.agent_id), summary: c.summary };
  });
}

export const ASSISTANT_CONTRIBUTES: Contributes = {
  // No grant: the role, checked on every call, opens them (docs/assistant.md). An explicit deny rule still refuses them.
  tools: { default: ASSISTANT_TOOLS },
  adminScopes: every('admin' as const),
  assistantTags: every('never' as const),
  needsYou: {
    source: 'assistant',
    kinds: { assistant_card: { tier: 2, quick: { open: 'Read what will be sent, then confirm' }, noReach: 'Nothing happens until you confirm' } },
    rows: cardRows,
  },
};
