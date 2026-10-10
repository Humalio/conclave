/**
 * `directives_explain` (docs/assistant.md, "Tools"): the directives of an agent, a team or a project as facts only.
 * Directives are text, so the hub says which rules are in force, their order, reach and exemptions, and which share a
 * title or a text at two scopes. Whether two rules contradict each other is the reader's own reading, not the hub's.
 */
import type { Db } from '../db/db.js';
import { normTitle, SCOPE_RANK, type Directives, type ScopeKind } from '../directives/directives.js';
import { KeyError } from '../keys/keys.js';

export interface ExplainKit { db: Db; directives: Directives }
export type ExplainOf = { agent: string } | { team: string } | { project: string };

const PRECEDENCE = 'When two directives disagree, the more specific one wins: agent, then role, then team, then project, then all agents (precedence 1 is the most specific). The hub orders them; it does not compare their texts.';

interface Found { id: string; exempted_here?: string }

export function explainDirectives(k: ExplainKit, a: { agent?: string; team?: string; project?: string }) {
  const given = (['agent', 'team', 'project'] as const).filter((x) => (a[x] ?? '').trim());
  if (given.length !== 1) throw new KeyError('invalid_argument', 'Name one of agent, team or project.');
  const kind = given[0]!, ref = a[kind]!.trim();
  const found: Found[] = [];
  const exempted: Record<string, unknown>[] = [];
  let subject: { kind: string; id: string; label: string };
  let agents: string[] = [];

  if (kind === 'agent') {
    const row = k.db.prepare('SELECT id, label FROM agents WHERE id=?').get(ref) as { id: string; label: string } | undefined;
    if (!row) throw new KeyError('not_found', 'No such agent.');
    subject = { kind, id: row.id, label: row.label };
    agents = [row.id];
    // The same list, in the same order, as the agent's "This agent" tab.
    const v = k.directives.agentView(row.id);
    found.push(...v.directives.map((d) => ({ id: d.id })));
    exempted.push(...v.exempted);
  } else if (kind === 'team') {
    const row = k.db.prepare('SELECT id, name FROM teams WHERE id=?').get(ref) as { id: string; name: string } | undefined;
    if (!row) throw new KeyError('not_found', 'No such team.');
    subject = { kind, id: row.id, label: row.name };
    agents = k.directives.teamAgents(row.id);
    for (const d of k.directives.teamView(row.id).directives) {
      if (d.exempt_here) exempted.push({ id: d.id, title: d.title, scope_label: d.scope_label, exemption: d.exempt_here });
      else found.push({ id: d.id });
    }
  } else {
    const p = k.directives.projectRef(ref);
    if (!p) throw new KeyError('not_found', 'No such project.');
    subject = { kind, id: p.id, label: p.name };
    agents = k.directives.projects().find((x) => x.id === p.id)?.agent_ids ?? [];
    const ids = new Set<string>();
    for (const id of agents) for (const d of k.directives.forAgent(id)) ids.add(d.id);
    for (const d of k.directives.list('active')) if (d.scope_kind === 'project' && d.scope_ref === p.id) ids.add(d.id);
    found.push(...[...ids].map((id) => ({ id })));
  }

  const all = new Map(k.directives.list('active').map((d) => [d.id, d]));
  const held = new Set((k.db.prepare("SELECT target FROM assistant_changes WHERE status='held'").all() as { target: string }[])
    .map((x) => x.target.split(':')).filter((x) => x[0] === 'directive' || x[0] === 'exemption').map((x) => x[1]!));
  const rows = found.flatMap((f) => {
    const d = all.get(f.id);
    if (!d) return [];
    const detail = k.directives.detail(d.id);
    const reach = k.directives.reach(d);
    return [{ id: d.id, title: d.title, body: d.body, version: d.version, scope_kind: d.scope_kind, scope_label: d.scope_label, precedence: SCOPE_RANK[d.scope_kind as ScopeKind] + 1,
      reach: { agents: reach.length, here: reach.filter((x) => agents.includes(x.id)).map((x) => ({ id: x.id, label: x.label })), label: d.reach_label },
      exemptions: detail.exemptions.map((e) => ({ id: e.id, kind: e.target_kind, ref: e.target_ref, label: e.label, note: e.note })), change_held: held.has(d.id) }];
  });
  if (kind !== 'agent') rows.sort((x, y) => x.precedence - y.precedence);

  // Two rules say they are about the same thing when they share a title or the same text, at two different scopes.
  const overlaps: { directives: string[]; same: ('title' | 'text')[] }[] = [];
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  rows.forEach((x, i) => {
    for (const y of rows.slice(i + 1)) {
      if (x.scope_label === y.scope_label) continue;
      const same: ('title' | 'text')[] = [];
      if (normTitle(x.title) === normTitle(y.title)) same.push('title');
      if (squash(x.body) === squash(y.body)) same.push('text');
      if (same.length) overlaps.push({ directives: [x.id, y.id], same });
    }
  });

  return { subject, precedence_rule: PRECEDENCE, directives: rows, exempted, overlaps,
    note: 'These are the hub\'s facts. Anything you say about what the texts mean, or whether they contradict each other, is your own reading: say so.' };
}
