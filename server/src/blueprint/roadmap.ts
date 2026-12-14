import type { Db } from '../db/db.js';
import { z } from 'zod';

const roadmapHeading = z.strictObject({
  title: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(480),
});
const stage = z.string().trim().min(1).max(420).optional();
const waypoint = z.strictObject({
  title: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(420),
  sources: z.array(z.string().regex(/^[A-Z][A-Z0-9./-]{0,59}$/)).min(1).max(8),
});
const chartLabel = z.string().trim().min(1).max(100);
const chartNumber = z.number().min(-1e15).max(1e15);
const chart = z.strictObject({
  title: chartLabel,
  type: z.enum(['line', 'bar', 'scatter']),
  unit: z.string().trim().min(1).max(30),
  takeaway: z.string().trim().min(1).max(160).optional(),
  x_label: chartLabel.optional(),
  labels: z.array(chartLabel).min(1).max(30),
  x_values: z.array(chartNumber).min(1).max(30).optional(),
  series: z.array(z.strictObject({ label: chartLabel, values: z.array(chartNumber.nullable()).min(1).max(30) })).min(1).max(4),
  sources: z.array(z.string().regex(/^(?:[A-Z][A-Z0-9./-]{0,59}|task:task_[A-Za-z0-9_-]+)$/)).min(1).max(8),
}).superRefine((entry, ctx) => {
  if ((entry.type === 'scatter' && entry.x_values?.length !== entry.labels.length)
    || (entry.type !== 'scatter' && entry.x_values)) {
    ctx.addIssue({ code: 'custom', message: 'Scatter charts need one numeric x value per label.', path: ['x_values'] });
  }
  if (entry.series.some(({ values }) => values.length !== entry.labels.length || values.every((value) => value === null))) {
    ctx.addIssue({ code: 'custom', message: 'Each series needs one value per label, with null for missing measurements.', path: ['series'] });
  }
});
const views = z.array(z.strictObject({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(48),
  title: chartLabel,
  summary: stage,
  charts: z.array(chart).min(1).max(6),
})).max(8)
  .refine((entries) => new Set(entries.map(({ id }) => id)).size === entries.length, 'Roadmap view IDs must be unique.')
  .refine((entries) => JSON.stringify(entries).length <= 32_000, 'Roadmap views can hold up to 32,000 characters of chart data.');
export const roadmapCopySchema = (kind: string) => kind === 'summary' ? roadmapHeading.extend({ objective: stage, views: views.optional() }) : roadmapHeading.extend({
  learned: stage, open: stage, next: stage, started: stage, ended: stage,
  waypoints: z.array(waypoint).max(16).optional(),
});
export const ROADMAP_KINDS = ['summary', 'line', 'module'];

export function roadmapChartSource(db: Db, project: string, ref: string) {
  if (ref.startsWith('task:')) {
    return db.prepare(`SELECT t.id, t.title, t.team_id FROM tasks t JOIN teams g ON g.id=t.team_id
      WHERE t.id=? AND g.project_id=?`).get(ref.slice(5), project) as { id: string; title: string; team_id: string } | undefined;
  }
  return db.prepare(`SELECT key, kind, title FROM bp_items
    WHERE key=? AND project_id=? AND deleted_at IS NULL AND archived=0`).get(ref, project) as { key: string; kind: string; title: string } | undefined;
}

type RoadmapItem = {
  key: string; kind: string; parent_key: string | null; title: string; status: string | null;
  created_at: number; updated_at: number; target_at: number | null; text: string | null; team_id: string | null;
  copy: string | null;
  goal: string | null;
};
type Change = { key: string; at: number; title: string; status: string | null; note?: string };

export function projectRoadmap(db: Db, project: string) {
  const vision = db.prepare(`SELECT json_extract(fields,'$.vision') AS vision,json_extract(fields,'$.objective') AS objective,
    json_extract(fields,'$.roadmap') AS copy
    FROM bp_items WHERE project_id=? AND kind='summary' AND deleted_at IS NULL AND archived=0`)
    .get(project) as { vision: string | null; objective: string | null; copy: string | null } | undefined;
  const items = db.prepare(`
    SELECT key,kind,parent_key,title,status,team_id,created_at,updated_at,CAST(json_extract(fields,'$.target_at') AS INTEGER) AS target_at,
      json_extract(fields,'$.roadmap') AS copy,
      CASE kind WHEN 'line' THEN json_extract(fields,'$.question') WHEN 'module' THEN json_extract(fields,'$.epic') END AS goal,
      CASE WHEN kind IN ('line','module') THEN COALESCE(NULLIF(trim(body),''),json_extract(fields,'$.question'))
      ELSE substr(COALESCE(NULLIF(trim(body),''),json_extract(fields,'$.statement'),json_extract(fields,'$.exit')),1,1200) END AS text
    FROM bp_items WHERE project_id=? AND deleted_at IS NULL AND archived=0
      AND kind IN ('summary','line','module','hypothesis','finding','question','risk','issue','decision','milestone','paper','claim','release','fr')
    ORDER BY position, key`).all(project) as unknown as RoadmapItem[];
  const keys = new Set(items.map(item => item.key));
  const links = (db.prepare(`SELECT from_key,to_key,rel FROM bp_links WHERE project_id=? ORDER BY created_at,from_key,to_key`)
    .all(project) as { from_key: string; to_key: string; rel: string }[]).filter(link => keys.has(link.from_key) && keys.has(link.to_key));
  const changes = db.prepare(`
    WITH history AS (
      SELECT i.key,i.kind,r.at,r.rev,r.change_note,json_extract(r.snapshot,'$.title') AS title,json_extract(r.snapshot,'$.status') AS status
      FROM bp_revisions r JOIN bp_items i ON i.id=r.item_id
      WHERE i.project_id=? AND i.deleted_at IS NULL AND i.archived=0
        AND i.kind IN ('line','module','hypothesis','decision','milestone','paper','risk','issue','question','release')
    ), transitions AS (
      SELECT *,lag(title) OVER w AS prior_title,lag(status) OVER w AS prior_status
      FROM history WINDOW w AS (PARTITION BY key ORDER BY rev)
    )
    SELECT key,at,title,status,CASE WHEN kind IN ('line','module') THEN substr(change_note,1,420) END AS note FROM transitions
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
  const readCopy = (kind: string, value: string | null) => value === null ? null : roadmapCopySchema(kind).safeParse(JSON.parse(value)).data ?? null;
  const summaryCopy = readCopy('summary', vision?.copy ?? null);
  const refs = summaryCopy && 'views' in summaryCopy
    ? new Set(summaryCopy.views?.flatMap((view) => view.charts.flatMap((entry) => entry.sources))) : new Set<string>();
  const chartSources = Object.fromEntries([...refs].flatMap((ref) => {
    const source = roadmapChartSource(db, project, ref);
    return source ? [[ref, source]] : [];
  }));
  return { items: items.map(({ copy, ...item }) => ({ ...item, copy: readCopy(item.kind, copy) })), links, changes,
    vision: vision ? { ...vision, copy: summaryCopy } : null, directions, chartSources };
}
