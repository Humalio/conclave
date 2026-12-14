/**
 * The review diff the proposals API attaches to each proposal (task_cv534zmx4vixhio2). An open proposal is compared with the items
 * as they are now. A decided one is read against the items as they stood when it was made: its recorded revision where it has
 * one, and otherwise the latest revision made before the proposal (so removals, moves and links are read too). A proposal built on
 * an older version than the Blueprint's current one is open but stale: it is still compared with the current items, and the diff says so.
 */
import type { Db } from '../db/db.js';
import { NOT_COUNTED } from '../teams/teams.js';
import type { Blueprint, Item, Proposal } from './blueprint.js';
import { proposalDiff, type CurItem, type ProposalDiff, type RoadmapView } from './proposalDiff.js';

export interface ReviewDiff extends ProposalDiff {
  /** Compared with the items now (open) or the ones the proposal was built on (decided). */
  against: 'current' | 'base';
  /** Open, but built on an older version than the Blueprint is at now, or already marked stale. */
  stale: boolean;
  base_version: number;
  current_version: number;
  /** A person read a decided proposal: the earlier values of items they did not create are not shown (they have no History of them). */
  earlier_hidden?: boolean;
}

/**
 * Who reads the diff. The admin and agents read it all. A person (a member) reads it as the item routes show the Blueprint to them:
 * the tasks that name an item only with the `tasks` component, and earlier values (History) only of the items they created.
 */
export interface Reader { member: { tasks: boolean; owns: (key: string) => boolean } | null }

const toCur = (i: Item | undefined): CurItem | undefined => i && {
  kind: i.kind, key: i.key, title: i.title, body: i.body, status: i.status, team_id: i.team_id, parent_key: i.parent_key, fields: i.fields, rev: i.rev,
};

/** A revision snapshot as an item; the kind comes from the live item (a snapshot does not carry it). */
function fromSnapshot(kind: string, key: string, s: Record<string, unknown>): CurItem {
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    kind, key, title: str(s.title) ?? '', body: str(s.body), status: str(s.status), team_id: str(s.team_id), parent_key: str(s.parent_key),
    fields: (s.fields && typeof s.fields === 'object' ? s.fields : {}) as Record<string, unknown>,
    rev: typeof s.rev === 'number' ? s.rev : undefined,
  };
}

/** The Roadmap views a summary's roadmap copy holds, read by shape (a view has an id, a title and charts); null when it holds none. */
const viewsOf = (roadmap: unknown): RoadmapView[] | null => {
  if (!roadmap || typeof roadmap !== 'object' || !Array.isArray((roadmap as { views?: unknown }).views)) return null;
  return (roadmap as { views: unknown[] }).views.filter((v): v is RoadmapView => !!v && typeof v === 'object'
    && typeof (v as RoadmapView).id === 'string' && typeof (v as RoadmapView).title === 'string' && Array.isArray((v as RoadmapView).charts));
};

export function reviewDiff(db: Db, bp: Blueprint, pr: Proposal, reader: Reader = { member: null }): ReviewDiff {
  const pid = pr.project_id;
  const current_version = bp.project(pid)?.version ?? pr.base_version;
  const decided = pr.status !== 'open';
  const stale = pr.status === 'stale' || (pr.status === 'open' && pr.base_version < current_version);

  // The item as it stood when the proposal was made. A key the proposal recorded: its revision (null = it was new then). A key it did
  // not record (a removal, a move, a link): the latest revision made before the proposal was created.
  // A person sees no History of an item they did not create (the item route's rule): such an item is read as it is now.
  let hidden = false;
  const recorded = (key: string): CurItem | undefined => {
    const live = bp.item(pid, key, true);
    if (!live) return undefined;
    if (reader.member && !reader.member.owns(key)) { hidden = true; return toCur(live); }
    if (key in pr.revs) {
      const rev = pr.revs[key];
      if (rev === null || rev === undefined) return undefined;
      const r = bp.revisions(live.id).find((x) => x.rev === rev);
      return r ? fromSnapshot(live.kind, key, r.snapshot) : toCur(live);
    }
    const history = db.prepare('SELECT snapshot, at FROM bp_revisions WHERE item_id=? ORDER BY rev').all(live.id) as { snapshot: string; at: number }[];
    if (!history.length) return toCur(live);
    const before = history.filter((h) => h.at <= pr.created_at);
    const last = before[before.length - 1];
    return last ? fromSnapshot(live.kind, key, JSON.parse(last.snapshot) as Record<string, unknown>) : undefined;
  };
  const item = (key: string): CurItem | undefined => (decided ? recorded(key) : toCur(bp.item(pid, key)));

  // Links: now, or for a decided proposal the ones that existed when it was made (a link removed since is not kept, so it is not shown).
  const links = decided
    ? (db.prepare('SELECT from_key, to_key, rel FROM bp_links WHERE project_id=? AND created_at<=?').all(pid, pr.created_at) as { from_key: string; to_key: string; rel: string }[])
      .map((l) => ({ from: l.from_key, to: l.to_key, rel: l.rel }))
    : bp.links(pid).map((l) => ({ from: l.from_key, to: l.to_key, rel: l.rel }));
  // Items under a key: now, or for a decided proposal those whose parent was the key when it was made (an item removed since is found through its revisions).
  const childrenNow = (key: string): CurItem[] => (db.prepare(`SELECT kind,key,title,body,status,team_id,parent_key,fields,rev FROM bp_items
    WHERE project_id=? AND parent_key=? AND deleted_at IS NULL AND archived=0 ORDER BY position, key`).all(pid, key) as
    { kind: string; key: string; title: string; body: string | null; status: string | null; team_id: string | null; parent_key: string | null; fields: string; rev: number }[])
    .map((r) => ({ ...r, fields: JSON.parse(r.fields) as Record<string, unknown> }));
  const children = (key: string): CurItem[] => {
    if (!decided) return childrenNow(key);
    const candidates = db.prepare(`SELECT key FROM bp_items WHERE project_id=? AND (parent_key=? OR id IN (SELECT item_id FROM bp_revisions WHERE snapshot LIKE ?))`)
      .all(pid, key, `%"parent_key":"${key}"%`) as { key: string }[];
    return candidates.map((c) => recorded(c.key)).filter((c): c is CurItem => !!c && c.parent_key === key);
  };
  // Open tasks that name the key in their Blueprint refs (the same counted tasks the coverage rules read); none for a person without
  // the `tasks` component, as on the item page.
  const tasks = (key: string): { title: string }[] => reader.member && !reader.member.tasks ? [] : db.prepare(`SELECT k.title FROM tasks k JOIN teams t ON t.id=k.team_id,
      json_each(CASE WHEN json_valid(k.plan_refs) THEN k.plan_refs ELSE '[]' END) j
    WHERE t.project_id=? AND k.recorded_at IS NULL AND k.status NOT IN (SELECT value FROM json_each(?)) AND j.value=? ORDER BY k.created_at LIMIT 20`)
    .all(pid, JSON.stringify(NOT_COUNTED), key) as { title: string }[];
  const titleOf = (key: string) => { const i = bp.item(pid, key); return i && { title: i.title, kind: i.kind }; };
  const teamName = (id: string) => (db.prepare('SELECT name FROM teams WHERE id=?').get(id) as { name: string } | undefined)?.name;

  // The Roadmap today: the summary as it stands now, or as it was when the proposal was made once it is decided.
  const summary = db.prepare(`SELECT key FROM bp_items WHERE project_id=? AND kind='summary' AND deleted_at IS NULL AND archived=0`).get(pid) as
    { key: string } | undefined;
  const summaryNow = summary ? item(summary.key) : undefined;
  const roadmapToday = summaryNow ? viewsOf(summaryNow.fields.roadmap) : null;

  const diff = proposalDiff({
    ops: pr.ops, item, links, children, tasks, titleOf, teamName, roadmapToday,
    roadmapProposed: (op) => viewsOf(op.fields?.roadmap),
  });
  return { ...diff, against: decided ? 'base' : 'current', stale, base_version: pr.base_version, current_version, ...(hidden ? { earlier_hidden: true } : {}) };
}
