/**
 * The agent clients the hub knows, in one list (design-hermes H0). The zod enums, the checkout providers, the key prompt and
 * the console all read it, so a new client is one entry here (and one adapter in the connector, deploy/client/connector/clients/).
 * `agent: false` marks a client that only reports a version (Claude Desktop); it is never an agent's provider.
 */
export const CLIENT_LIST = [
  { id: 'claude_code', label: 'Claude Code', agent: true, app: /claude/i },
  { id: 'claude_desktop', label: 'Claude Desktop', agent: false, app: null },
  { id: 'codex', label: 'Codex', agent: true, app: /codex/i },
  { id: 'hermes', label: 'Hermes Agent', agent: true, app: /hermes/i },
] as const;

type Def = (typeof CLIENT_LIST)[number];
type AgentDef = Extract<Def, { agent: true }>;

/** Every client id the connector may report (a check-in version, a usage row). */
export const CLIENTS = CLIENT_LIST.map((c) => c.id) as unknown as readonly [Def['id'], ...Def['id'][]];
/** The clients an agent can run on: a checkout's provider. */
export const AGENT_CLIENTS = CLIENT_LIST.filter((c) => c.agent).map((c) => c.id) as unknown as readonly [AgentDef['id'], ...AgentDef['id'][]];
export type AgentClient = AgentDef['id'];

/** The client of a request's `client.app` string, in list order (the first that matches); null when none does. */
export function clientOfApp(app: string | null | undefined): AgentClient | null {
  if (!app) return null;
  // Codex is tested before Claude Code: the order matters only if a name matched both.
  const hit = [...CLIENT_LIST].reverse().find((c) => c.agent && c.app && c.app.test(app));
  return (hit?.id ?? null) as AgentClient | null;
}

/** What the console needs: id, label, and whether an agent can run on it. */
export const clientViews = () => CLIENT_LIST.map((c) => ({ id: c.id, label: c.label, agent: c.agent }));
