/**
 * Knowledge graph explorer, hub side (design kg-explorer, revision 1). Admin console only, read-only. Three views:
 * - overview: curator communities as bubbles, from the community map kg2 builds at refresh (kg_community_members/_links);
 * - focus: one entity, its top neighbours in rings (at most 25 nodes), the rest folded per type;
 * - pair: the claims between two entities, newest first.
 * Only active entities are drawn; a merged id resolves to the entity it was merged into. Invalidated claims never count.
 * Conflicts are claims with status disputed or source_changed (never parsed from kg_flags; a flag is only looked up so the
 * console can open it). Every lookup goes through an index: kg_claims(subject_id), kg_claims(object_id), the community map.
 */
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';

type Row = Record<string, any>;
/** What the explorer needs from Graph. */
export interface ExplorerHost { db: Db; projectOf(path: string): string | null; vpath(path: string): string }

export const FOCUS_CAP = 25;            // nodes on screen around an entity
export const RING1_WITH_HOPS = 15;      // with 2 hops, ring 1 keeps up to 15 places and ring 2 fills the rest
export const RING2_CANDIDATES = 200;    // the 2-hop expansion stops at this many candidates, before ranking
export const OVERVIEW_CAP = 40;         // communities drawn; the rest fold into "Other groups"
export const PAIR_CAP = 50;             // claims per pair, with more
export const QUOTE_CAP = 400;           // characters of a quote in a pair
export const TEXT_CAP = 250;            // characters of a claim's text in a pair: with the quote cap, 50 claims stay under 50 KB
export const NAME_CAP = 120;            // characters of a subject or object name (or text object) in a pair claim
export const LABEL_CAP = 60;            // characters of a community label
export const FACTS_CAP = 20;            // claims with only object_text, listed under the entity's facts

const CONFLICT = "('disputed','source_changed')";
const WORST = ['accepted', 'proposed', 'source_changed', 'disputed'] as const;   // index = rank in the SQL below
const WORST_SQL = "MAX(CASE x.status WHEN 'disputed' THEN 3 WHEN 'source_changed' THEN 2 WHEN 'proposed' THEN 1 ELSE 0 END)";
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const notFound = (what: string) => new KeyError('not_found', `No such ${what}.`);

export interface FocusQuery { entity?: string; hops?: 1 | 2; conflicts?: boolean; type?: string; offset?: number; project?: string }
type Neighbour = { id: string; name: string; type: string | null; claims: number; conflicts: number; newest: number; worst: number };

export class KgExplorer {
  constructor(private readonly host: ExplorerHost) {}
  private get db(): Db { return this.host.db; }

  /** An active entity by id; a merged id follows merged_into (at most 10 steps), anything else is not found. */
  resolve(id: string): Row {
    const get = this.db.prepare('SELECT id, name, type, description, status, merged_into FROM kg_entities WHERE id=?');
    let row = get.get(id) as Row | undefined;
    for (let step = 0; row && row.status !== 'active' && row.merged_into && step < 10; step++) row = get.get(row.merged_into) as Row | undefined;
    if (!row || row.status !== 'active') throw notFound('entity');
    return row;
  }

  /** The vault files of one project (the same longest-root rule as Graph.projectOf), for the "claims from project X" filter. */
  private projectFiles(projectId: string): string[] {
    const p = this.db.prepare('SELECT id, key, name, vault_roots FROM projects WHERE id=?').get(projectId) as Row | undefined;
    if (!p) throw notFound('project');
    let roots: string[] = [];
    try { const v = JSON.parse(p.vault_roots) as unknown; if (Array.isArray(v)) roots = v.map(String); } catch { /* no roots */ }
    const prefixes = [...roots, `/Projects/${p.name}/`, `/Projects/${p.key}/`]
      .map((r) => r.replace(/\\/g, '/').split('/').filter(Boolean).join('/')).filter(Boolean).map((r) => `/${r}/`.toLowerCase());
    const ids: string[] = [];
    for (const f of this.db.prepare('SELECT id, path FROM files WHERE deleted_at IS NULL').all() as { id: string; path: string }[]) {
      const path = `/${f.path.replace(/\\/g, '/').split('/').filter(Boolean).join('/')}`.toLowerCase();
      if (prefixes.some((x) => path.startsWith(x)) && this.host.projectOf(f.path) === projectId) ids.push(f.id);
    }
    return ids;
  }

  /** The claim filter every view shares: never invalidated, optionally conflicts only and from one project's notes. */
  private filter(q: { conflicts?: boolean; project?: string }, alias = 'x'): { sql: string; args: string[] } {
    let sql = `${alias}.status<>'invalidated'`;
    const args: string[] = [];
    if (q.conflicts) sql += ` AND ${alias}.status IN ${CONFLICT}`;
    if (q.project) { sql += ` AND ${alias}.src_file IN (SELECT value FROM json_each(?))`; args.push(JSON.stringify(this.projectFiles(q.project))); }
    return { sql, args };
  }

  /** One entity's neighbours over claims with an object entity, ranked: conflicts, then claim count, then newest claim. */
  private neighbours(id: string, f: { sql: string; args: string[] }, limit = -1): Neighbour[] {
    return this.db.prepare(`SELECT n.id, n.name, n.type, COUNT(*) claims, SUM(x.status IN ${CONFLICT}) conflicts,
        MAX(x.recorded_at) newest, ${WORST_SQL} worst
      FROM (SELECT object_id nb, status, recorded_at, src_file FROM kg_claims WHERE subject_id=? AND object_id IS NOT NULL AND object_id<>?
            UNION ALL SELECT subject_id, status, recorded_at, src_file FROM kg_claims WHERE object_id=? AND subject_id<>?) x
      JOIN kg_entities n ON n.id=x.nb AND n.status='active'
      WHERE ${f.sql}
      GROUP BY n.id ORDER BY conflicts DESC, claims DESC, newest DESC, n.name, n.id LIMIT ?`).all(id, id, id, id, ...f.args, limit) as Neighbour[];
  }

  private communityOf(entityId: string): string | null {
    return (this.db.prepare('SELECT community_id c FROM kg_community_members WHERE entity_id=?').get(entityId) as { c: string } | undefined)?.c ?? null;
  }

  /** A community's most connected active members (by claims), for its label and the entity a bubble opens on. */
  private topMembers(communityId: string, n: number): { id: string; name: string }[] {
    return this.db.prepare(`SELECT e.id, e.name,
        (SELECT COUNT(*) FROM kg_claims c WHERE c.subject_id=e.id AND c.status<>'invalidated')
        + (SELECT COUNT(*) FROM kg_claims c WHERE c.object_id=e.id AND c.subject_id<>e.id AND c.status<>'invalidated') n
      FROM kg_community_members m JOIN kg_entities e ON e.id=m.entity_id AND e.status='active'
      WHERE m.community_id=? ORDER BY n DESC, e.name, e.id LIMIT ?`).all(communityId, n) as { id: string; name: string }[];
  }

  /** The first sentence of the community's current summary, cut at 60 characters; else its two largest entities. */
  private label(communityId: string, top: { name: string }[]): string {
    const s = this.db.prepare("SELECT text FROM kg_summaries WHERE scope='community' AND scope_ref=? AND status='current' ORDER BY created_at DESC LIMIT 1").get(communityId) as { text: string } | undefined;
    const first = s ? firstSentence(s.text) : '';
    return first ? cut(first, LABEL_CAP) : cut(top.slice(0, 2).map((e) => e.name).join(', '), LABEL_CAP);
  }

  /** Overview: the communities (at most 40, largest first), their open conflicts and the relations between them. */
  overview(): Row {
    const all = this.db.prepare(`SELECT m.community_id id, COUNT(*) size FROM kg_community_members m
      JOIN kg_entities e ON e.id=m.entity_id AND e.status='active' GROUP BY m.community_id ORDER BY size DESC, m.community_id`).all() as { id: string; size: number }[];
    const conflicts = new Map((this.db.prepare(`SELECT cid, COUNT(DISTINCT id) n FROM (
        SELECT m.community_id cid, c.id FROM kg_claims c JOIN kg_community_members m ON m.entity_id=c.subject_id WHERE c.status IN ${CONFLICT}
        UNION ALL SELECT m.community_id, c.id FROM kg_claims c JOIN kg_community_members m ON m.entity_id=c.object_id WHERE c.status IN ${CONFLICT}
      ) GROUP BY cid`).all() as { cid: string; n: number }[]).map((r) => [r.cid, r.n]));
    const shown = all.slice(0, OVERVIEW_CAP), rest = all.slice(OVERVIEW_CAP);
    const communities = shown.map((c) => {
      const top = this.topMembers(c.id, 2);
      return { id: c.id, label: this.label(c.id, top), size: c.size, conflicts: conflicts.get(c.id) ?? 0, entity: top[0]?.id ?? null };
    });
    const ids = JSON.stringify(shown.map((c) => c.id));
    const links = this.db.prepare(`SELECT a, b, weight FROM kg_community_links
      WHERE a IN (SELECT value FROM json_each(?)) AND b IN (SELECT value FROM json_each(?)) ORDER BY weight DESC, a, b`).all(ids, ids) as Row[];
    const other = rest.length ? { groups: rest.length, entities: rest.reduce((n, c) => n + c.size, 0), conflicts: rest.reduce((n, c) => n + (conflicts.get(c.id) ?? 0), 0) } : null;
    return { communities, other, links };
  }

  /** Focus: one entity in rings. Ring 1 is ranked; with hops=2 the expansion grows from the top-ranked shown ring-1 nodes
   *  until it has 200 candidates, which are ranked the same way. With a type, the next 25 neighbours of that type from offset. */
  focus(q: FocusQuery): Row {
    const id = q.entity ?? this.mostConnected();
    if (!id) return { center: null, nodes: [], folds: [], pairs: [] };
    const e = this.resolve(id);
    const f = this.filter(q);
    let ring1 = this.neighbours(e.id, f);
    const typed = q.type !== undefined;
    if (typed) ring1 = ring1.filter((n) => (n.type ?? '') === q.type);
    const offset = typed ? Math.max(0, q.offset ?? 0) : 0;
    const hops = typed ? 1 : q.hops ?? 1;
    let first = ring1.slice(offset, offset + (hops === 2 ? RING1_WITH_HOPS : FOCUS_CAP));
    let ring2: (Neighbour & { via: string })[] = [];
    if (hops === 2) {
      const seen = new Set<string>([e.id, ...ring1.map((n) => n.id)]);
      const candidates: (Neighbour & { via: string })[] = [];
      for (const via of first) {
        if (candidates.length >= RING2_CANDIDATES) break;
        for (const n of this.neighbours(via.id, f, RING2_CANDIDATES + seen.size)) {
          if (seen.has(n.id)) continue;
          seen.add(n.id); candidates.push({ ...n, via: via.id });
          if (candidates.length >= RING2_CANDIDATES) break;
        }
      }
      candidates.sort(rank);
      ring2 = candidates.slice(0, FOCUS_CAP - first.length);
      // Fewer ring-2 nodes than places: ring 1 takes the rest, up to 25 in all.
      if (first.length + ring2.length < FOCUS_CAP) first = ring1.slice(offset, offset + FOCUS_CAP - ring2.length);
    }
    const hidden = new Map<string, number>();
    for (const n of ring1.slice(offset + first.length)) hidden.set(n.type ?? '', (hidden.get(n.type ?? '') ?? 0) + 1);
    const folds = [...hidden].map(([type, count]) => ({ type: type || null, count })).sort((a, b) => b.count - a.count || String(a.type).localeCompare(String(b.type)));
    const node = (n: Neighbour, ring: 1 | 2, via: string | null) => ({ id: n.id, name: n.name, type: n.type, ring, via, claims: n.claims, conflicts: n.conflicts });
    const pair = (a: string, n: Neighbour) => ({ a, b: n.id, claims: n.claims, worst: WORST[n.worst] ?? 'accepted' });
    return {
      center: this.center(e, id !== e.id ? id : null, q.project),
      nodes: [...first.map((n) => node(n, 1, null)), ...ring2.map((n) => node(n, 2, n.via))],
      folds,
      pairs: [...first.map((n) => pair(e.id, n)), ...ring2.map((n) => pair(n.via, n))],
    };
  }

  /** The entity's facts for the side panel: counts over all its live claims, its community, and claims with only a text object. */
  private center(e: Row, resolvedFrom: string | null, project?: string): Row {
    // Its live claims, leaving out those whose other end is an entity that is no longer active (never drawn either).
    const counts = this.db.prepare(`SELECT COUNT(*) claims, COALESCE(SUM(x.status IN ${CONFLICT}), 0) conflicts FROM (
        SELECT status, object_id other FROM kg_claims WHERE subject_id=? AND status<>'invalidated'
        UNION ALL SELECT status, subject_id FROM kg_claims WHERE object_id=? AND subject_id<>? AND status<>'invalidated') x
      LEFT JOIN kg_entities o ON o.id=x.other WHERE x.other IS NULL OR x.other=? OR o.status='active'`).get(e.id, e.id, e.id, e.id) as { claims: number; conflicts: number };
    const links = (this.db.prepare(`SELECT COUNT(DISTINCT nb) n FROM (
        SELECT object_id nb FROM kg_claims WHERE subject_id=? AND object_id IS NOT NULL AND object_id<>? AND status<>'invalidated'
        UNION ALL SELECT subject_id FROM kg_claims WHERE object_id=? AND subject_id<>? AND status<>'invalidated') x
      JOIN kg_entities n ON n.id=x.nb AND n.status='active'`).get(e.id, e.id, e.id, e.id) as { n: number }).n;
    const community = this.communityOf(e.id);
    const f = this.filter({ project }, 'c');
    const facts = this.db.prepare(`SELECT c.id, c.predicate, c.text, c.object_text, c.status, c.confidence FROM kg_claims c
      WHERE c.subject_id=? AND c.object_id IS NULL AND ${f.sql} ORDER BY c.recorded_at DESC, c.id LIMIT ?`).all(e.id, ...f.args, FACTS_CAP) as Row[];
    return {
      id: e.id, name: e.name, type: e.type ?? null, description: e.description ?? null, resolved_from: resolvedFrom,
      links, claims: counts.claims, conflicts: counts.conflicts,
      communities: community ? [{ id: community, label: this.label(community, this.topMembers(community, 2)) }] : [],
      facts,
    };
  }

  private mostConnected(): string | null {
    return (this.db.prepare(`SELECT nodes.id FROM (
      SELECT subject_id AS id FROM kg_claims WHERE object_id IS NOT NULL AND object_id<>subject_id AND status<>'invalidated'
      UNION ALL SELECT object_id FROM kg_claims WHERE object_id IS NOT NULL AND object_id<>subject_id AND status<>'invalidated'
    ) nodes JOIN kg_entities e ON e.id=nodes.id AND e.status='active' GROUP BY nodes.id
      ORDER BY COUNT(*) DESC, e.name, nodes.id LIMIT 1`).get() as { id: string } | undefined)?.id ?? null;
  }

  /** Pair: the claims between two entities, either direction, newest first; at most 50 with more, quotes cut at 400.
   *  Entity mode (no b): every live claim of one entity, either end, text-object claims included, with the same fields and cap;
   *  a claim whose other end is an entity that is no longer active is left out, as it is never drawn. */
  pair(aId: string, bId?: string, project?: string): Row {
    const a = this.resolve(aId), b = bId === undefined ? null : this.resolve(bId);
    const f = this.filter({ project }, 'c');
    const which = b
      ? { sql: '((c.subject_id=? AND c.object_id=?) OR (c.subject_id=? AND c.object_id=?))', args: [a.id, b.id, b.id, a.id] }
      : { sql: `c.id IN (SELECT id FROM kg_claims WHERE subject_id=? UNION SELECT id FROM kg_claims WHERE object_id=?)
          AND s.status='active' AND (c.object_id IS NULL OR o.status='active')`, args: [a.id, a.id] };
    const rows = this.db.prepare(`SELECT c.id, c.subject_id, s.name AS subject_name, c.predicate, c.object_id, o.name AS object_name, c.object_text,
        c.text, c.quote, c.status, c.confidence, c.src_anchor, c.src_rev, f.path, c.valid_from, c.valid_to, c.recorded_at, c.model_label, ag.label AS agent_label
      FROM kg_claims c JOIN kg_entities s ON s.id=c.subject_id LEFT JOIN kg_entities o ON o.id=c.object_id
      LEFT JOIN files f ON f.id=c.src_file LEFT JOIN agents ag ON ag.id=c.extracted_by_agent
      WHERE ${which.sql} AND ${f.sql}
      ORDER BY c.recorded_at DESC, c.id LIMIT ?`).all(...which.args, ...f.args, PAIR_CAP + 1) as Row[];
    // The open flag behind a conflict, looked up only for the claims returned.
    const flagOf = this.db.prepare("SELECT id FROM kg_flags WHERE status='open' AND EXISTS (SELECT 1 FROM json_each(evidence_claims) WHERE value=?) ORDER BY id LIMIT 1");
    const claims = rows.slice(0, PAIR_CAP).map((c) => ({
      id: c.id, subject: cut(String(c.subject_name), NAME_CAP), subject_id: c.subject_id, predicate: c.predicate,
      object: c.object_name ?? c.object_text ? cut(String(c.object_name ?? c.object_text), NAME_CAP) : null, object_id: c.object_id ?? null,
      text: cut(String(c.text), TEXT_CAP), quote: cut(String(c.quote), QUOTE_CAP), status: c.status, confidence: c.confidence,
      src: { path: c.path ? this.host.vpath(c.path) : null, anchor: c.src_anchor, rev: c.src_rev },
      valid_from: c.valid_from ?? null, valid_to: c.valid_to ?? null, by: c.agent_label ?? c.model_label ?? null, at: c.recorded_at,
      flag: c.status === 'disputed' || c.status === 'source_changed' ? ((flagOf.get(c.id) as { id: string } | undefined)?.id ?? null) : null,
    }));
    const ref = (e: Row) => ({ id: e.id, name: e.name, type: e.type ?? null });
    return { a: ref(a), b: b ? ref(b) : null, claims, more: rows.length > PAIR_CAP };
  }
}

const rank = (x: Neighbour, y: Neighbour) => y.conflicts - x.conflicts || y.claims - x.claims || y.newest - x.newest || x.name.localeCompare(y.name) || (x.id < y.id ? -1 : 1);

/** The first sentence of a summary, without a leading heading mark or list bullet. */
export function firstSentence(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.replace(/^\s*(#+|[-*>])\s*/, '').trim()).find(Boolean) ?? '';
  const m = /^(.+?[.!?])(\s|$)/.exec(line);
  return (m ? m[1]! : line).trim();
}
