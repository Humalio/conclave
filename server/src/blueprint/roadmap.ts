import type { Db } from '../db/db.js';

type RoadmapItem = {
  key: string; kind: string; parent_key: string | null; title: string; status: string | null;
  created_at: number; updated_at: number; target_at: number | null;
};
type Change = { key: string; at: number; title: string; status: string | null };

export function projectRoadmap(db: Db, project: string) {
  const vision = db.prepare(`SELECT json_extract(fields,'$.vision') AS vision,json_extract(fields,'$.objective') AS objective
    FROM bp_items WHERE project_id=? AND kind='summary' AND deleted_at IS NULL AND archived=0`)
    .get(project) as { vision: string | null; objective: string | null } | undefined;
  const items = db.prepare(`
    SELECT key,kind,parent_key,title,status,created_at,updated_at,CAST(json_extract(fields,'$.target_at') AS INTEGER) AS target_at
    FROM bp_items WHERE project_id=? AND deleted_at IS NULL AND archived=0
      AND kind IN ('summary','line','module','hypothesis','finding','question','risk','issue','decision','milestone','paper','claim','release','fr')
    ORDER BY position, key`).all(project) as unknown as RoadmapItem[];
  const keys = new Set(items.map(item => item.key));
  const links = (db.prepare(`SELECT from_key,to_key,rel FROM bp_links WHERE project_id=? ORDER BY created_at,from_key,to_key`)
    .all(project) as { from_key: string; to_key: string; rel: string }[]).filter(link => keys.has(link.from_key) && keys.has(link.to_key));
  const changes = db.prepare(`
    WITH history AS (
      SELECT i.key,i.kind,r.at,r.rev,json_extract(r.snapshot,'$.title') AS title,json_extract(r.snapshot,'$.status') AS status
      FROM bp_revisions r JOIN bp_items i ON i.id=r.item_id
      WHERE i.project_id=? AND i.deleted_at IS NULL AND i.archived=0
        AND i.kind IN ('line','module','hypothesis','decision','milestone','paper','risk','issue','question','release')
    ), transitions AS (
      SELECT *,lag(title) OVER w AS prior_title,lag(status) OVER w AS prior_status
      FROM history WINDOW w AS (PARTITION BY key ORDER BY rev)
    )
    SELECT key,at,title,status FROM transitions
    WHERE title IS NOT NULL AND (status IS NOT prior_status OR (kind IN ('line','module','decision') AND title IS NOT prior_title))
    ORDER BY at,rev`).all(project) as unknown as Change[];
  const directions = db.prepare(`
    WITH versions AS (
      SELECT r.at,r.rev,json_extract(r.snapshot,'$.fields.vision') AS vision,json_extract(r.snapshot,'$.fields.objective') AS objective
      FROM bp_revisions r JOIN bp_items i ON i.id=r.item_id WHERE i.project_id=? AND i.kind='summary' AND i.deleted_at IS NULL AND i.archived=0
    ), transitions AS (
      SELECT *,lag(vision) OVER (ORDER BY rev) AS prior_vision,lag(objective) OVER (ORDER BY rev) AS prior_objective
      FROM versions
    )
    SELECT at,vision,objective FROM transitions
    WHERE (vision IS NOT NULL OR objective IS NOT NULL) AND (vision IS NOT prior_vision OR objective IS NOT prior_objective)
    ORDER BY rev DESC LIMIT 20`).all(project);
  return { items, links, changes, vision: vision ?? null, directions };
}
