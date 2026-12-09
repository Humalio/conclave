import { tx, type Db } from '../db/db.js';

const HOUR = 3_600_000;
export const CONTEXT_DETAIL_HOURS = 48;

/** Leave recent readings intact. Older groups keep their last reading and their original sample statistics. */
export function summarizeContextHistory(db: Db, now: number): number {
  const cutoff = Math.floor(now / HOUR) * HOUR - CONTEXT_DETAIL_HOURS * HOUR;
  return tx(db, () => {
    db.prepare(`CREATE TEMP TABLE compact_context_history AS
      SELECT (SELECT h.rowid FROM agent_context_history h
          WHERE h.agent_id = buckets.agent_id AND h.reported_at = buckets.last_at) AS keep_row,
        buckets.*
      FROM (
      SELECT agent_id, MAX(reported_at) AS last_at, COUNT(*) AS sample_count,
        COUNT(fill) AS fill_count, SUM(fill) AS fill_sum, MIN(fill) AS fill_min, MAX(fill) AS fill_max,
        MIN(compacts) AS compacts_min, MAX(compacts) AS compacts_max
      FROM (
        SELECT agent_id, machine_id, model, window_tokens, reported_at, compacts,
          CASE WHEN window_tokens > 0 THEN 100.0 * context_tokens / window_tokens END AS fill
        FROM agent_context_history WHERE reported_at < ? AND sample_count = 1
      )
      GROUP BY agent_id, machine_id, model, window_tokens, reported_at / ${HOUR}
      ) AS buckets`).run(cutoff);
    db.exec(`CREATE UNIQUE INDEX temp.compact_context_history_keep ON compact_context_history(keep_row)`);
    const removed = db.prepare(`DELETE FROM agent_context_history
      WHERE reported_at < ? AND sample_count = 1 AND rowid NOT IN (SELECT keep_row FROM compact_context_history)`).run(cutoff).changes;
    db.exec(`UPDATE agent_context_history AS h SET
      sample_count = b.sample_count, fill_count = b.fill_count, fill_sum = b.fill_sum,
      fill_min = b.fill_min, fill_max = b.fill_max, compacts_min = b.compacts_min, compacts_max = b.compacts_max
      FROM compact_context_history AS b WHERE h.rowid = b.keep_row AND b.sample_count > 1;
      DROP TABLE compact_context_history`);
    return Number(removed);
  });
}
