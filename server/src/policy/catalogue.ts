/** Permission catalogue (SPECIFICATION §8). Core's lists only: a loaded module adds its own tools (modules/contributions.ts). */

/** Tools every logged-in session may use; they only reveal the session's own state. */
export const BASE_TOOLS = ['session_logout', 'session_whoami', 'session_describe', 'session_ack', 'access_list', 'access_check', 'access_request', 'access_status', 'team_info', 'work_next', 'work_ack'] as const;

/**
 * Default tools: allowed for every logged-in session without a `tool.invoke` grant, but an explicit deny rule on the
 * session key or the app key (for example `tool:feedback_*`) refuses them. Base tools cannot be denied.
 */
export const DEFAULT_TOOLS = ['feedback_find', 'feedback_file', 'feedback_read', 'feedback_add', 'directives_list', 'directives_read', 'directives_report', 'brief_read',
  // Without the channel grants it answers only for the caller's own uploads from its PC (task files, share_upload) (docs/transfers.md); any other channel needs
  // tool:channel_status and channel.use, as before.
  'challenge_setup', 'challenge_create', 'challenge_list', 'challenge_read', 'challenge_reply', 'challenge_choices', 'challenge_update',
  'channel_status'] as const;

/** Tools that need an explicit `tool.invoke` grant on `tool:<name>`. */
export const GRANTED_TOOLS = ['file_list', 'file_read', 'file_search', 'file_stat',
  'file_create', 'file_update', 'file_patch', 'file_rename', 'file_delete', 'file_history', 'file_diff', 'file_restore', 'file_conflicts',
  'agent_list', 'message_send', 'message_read', 'message_ack', 'message_history', 'room_list', 'room_create', 'room_join', 'room_leave', 'room_invite',
  'share_create', 'share_upload', 'share_list', 'share_info', 'share_read', 'share_diff', 'share_comment', 'share_suggest', 'share_feedback', 'share_resolve', 'share_download', 'share_promote', 'share_close',
  'graph_related', 'graph_impact', 'graph_query', 'graph_context', 'graph_summary', 'graph_job_submit', 'graph_upsert', 'graph_summary_write',
  'channel_open', 'channel_list', 'channel_accept', 'channel_send', 'channel_receive', 'channel_close', 'file_download'] as const;

export const ALL_ACTIONS = [
  'tool.invoke',
  'fs.list', 'fs.read', 'fs.search', 'fs.create', 'fs.update', 'fs.rename', 'fs.delete', 'fs.download', 'fs.history', 'fs.restore', 'fs.conflicts',
  'message.send', 'message.receive', 'channel.open', 'channel.accept', 'share.with',
  'room.join', 'room.post', 'room.read_history', 'room.invite', 'room.create',
  'team.member', 'task.create', 'task.assign', 'task.claim', 'task.review', 'task.complete', 'task.block', 'team.report', 'team.complete', 'team.recruit', 'team.ask',
  'share.create', 'share.upload', 'share.read', 'share.comment', 'share.suggest', 'share.promote',
  'channel.use',
  'graph.read', 'graph.write', 'graph.review',
  // Checked outside the tool layer: a team member's checkout gate, and an owner ceiling's Blueprint access (ownerScope.ts).
  'checkout.handout', 'blueprint.read', 'blueprint.write',
] as const;

export interface TemplateDef { name: string; description: string; rules: { effect: 'allow' | 'deny'; actions: string[]; resource: string }[] }

/** Built-in templates. Applying one copies its rules into the key (no inheritance). */
export function builtinTemplates(vaultAlias: string): TemplateDef[] {
  const v = `/${vaultAlias}/**`;
  return [
    {
      name: 'Reader',
      description: 'List, read and search the whole vault',
      rules: [
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' },
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:graph_context' },
        { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.search'], resource: `path:${v}` },
      ],
    },
    {
      name: 'Writer',
      description: 'Reader plus create, update and history in the vault',
      rules: [
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' },
        { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.search', 'fs.create', 'fs.update', 'fs.history'], resource: `path:${v}` },
      ],
    },
    {
      name: 'Reviewer',
      description: 'Read the vault; review tasks',
      rules: [
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' },
        { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.search', 'fs.history'], resource: `path:${v}` },
        { effect: 'allow', actions: ['task.review'], resource: 'team:*' },
      ],
    },
    {
      name: 'Coordinator',
      description: 'Read the vault; create and assign tasks',
      rules: [
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' },
        { effect: 'allow', actions: ['fs.list', 'fs.read', 'fs.search'], resource: `path:${v}` },
        { effect: 'allow', actions: ['task.create', 'task.assign', 'task.complete', 'task.block', 'team.report', 'team.complete'], resource: 'team:*' },
      ],
    },
  ];
}

/** The actions an access-request ceiling may hold: vault actions only, never admin, keys, tools or agents. */
export const CEILING_ACTIONS: string[] = ALL_ACTIONS.filter((a) => a.startsWith('fs.'));

const KNOWN = new Set<string>(ALL_ACTIONS);
const NAMESPACES = new Set<string>(ALL_ACTIONS.map((a) => a.slice(0, a.indexOf('.'))));

/** Is `a` an action some check uses: a catalogue action, a namespace wildcard that covers one (`fs.*`), or `*`. */
export function knownAction(a: string): boolean {
  if (a === '*' || KNOWN.has(a)) return true;
  return a.endsWith('.*') && NAMESPACES.has(a.slice(0, -2));
}

/** The actions in `list` that no check uses (a grant or rule holding them has no effect for them). */
export function unknownActions(list: readonly string[]): string[] { return list.filter((a) => !knownAction(a)); }

/** Words agents use for an action that has another name here. */
const ALIASES: Record<string, string> = {
  'fs.write': 'to change files ask for fs.update (and fs.create for new files)',
  'fs.edit': 'to change files ask for fs.update (and fs.create for new files)',
  'fs.modify': 'to change files ask for fs.update (and fs.create for new files)',
  'fs.change': 'to change files ask for fs.update (and fs.create for new files)',
  'fs.patch': 'to change files ask for fs.update (and fs.create for new files)',
  'fs.move': 'to move or rename files ask for fs.rename',
  'fs.remove': 'to delete files ask for fs.delete',
  'fs.get': 'to read files ask for fs.read',
  'fs.view': 'to read files ask for fs.read',
  'fs.open': 'to read files ask for fs.read',
};

/** Edit distance, for the nearest-name hint. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]!; d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length]!;
}

/** A plain refusal for an unknown action, naming the nearest real actions. */
export function unknownActionMessage(a: string): string {
  const head = `${a} is not an action`;
  if (ALIASES[a]) return `${head}; ${ALIASES[a]}.`;
  const ns = a.includes('.') ? a.slice(0, a.indexOf('.')) : a;
  if (a.endsWith('.*')) return `${head}; namespaces are ${[...NAMESPACES].join(', ')} (for example fs.*).`;
  const close = ALL_ACTIONS.filter((x) => distance(a, x) <= 2);
  if (close.length) return `${head}; did you mean ${close.slice(0, 3).join(' or ')}?`;
  const same = ALL_ACTIONS.filter((x) => x.startsWith(`${ns}.`));
  if (same.length) return `${head}; the ${ns} actions are ${same.join(', ')}.`;
  return `${head}; see access_list for the actions your rules use, or docs/authorization.md for the list.`;
}

/** Throws (via `fail`) for the first unknown action in `list`. */
export function assertKnownActions(list: readonly string[], fail: (msg: string) => Error): void {
  const bad = list.find((a) => !knownAction(a));
  if (bad !== undefined) throw fail(unknownActionMessage(bad));
}
