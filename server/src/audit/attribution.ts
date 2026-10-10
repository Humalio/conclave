/**
 * Who a console route's audit events belong to while the hub calls it for an agent (docs/assistant.md, "Audit"). The call
 * runs as the administrator who gave the role, so the events it records would name that administrator; inside run() they
 * name the agent, with the operator it acted for and the request. Only events of that administrator are rewritten.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Attribution {
  /** The administrator the call runs as. */
  operatorId: string;
  /** The agent that made it. */
  agentId: string;
  /** What each event gets in its details: the request, the start of its text, the card the operator confirmed. */
  details: Record<string, unknown>;
}

export const attribution = new AsyncLocalStorage<Attribution>();
