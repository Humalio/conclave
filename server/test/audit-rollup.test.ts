import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { AuditRollup } from '../src/audit/rollup.js';
import { summary } from '../src/audit/list.js';

describe('hourly audit counts', () => {
  it('uses the root folder dimension and discloses filters that it cannot summarize', () => {
    const db = openDb(':memory:');
    const now = Date.now(), hour = Math.floor(now / 3_600_000) * 3_600_000;
    try {
      db.prepare("INSERT INTO audit_hourly VALUES ('revisions',?,'agent','agent-a','','','write','','','vault',3)").run(hour);
      db.prepare("INSERT INTO audit_hourly VALUES ('access',?,'agent','agent-a','','','fs.read','deny','','vault',2)").run(hour);
      expect(summary(db,'files',{folder:'/vault/'}).total).toBe(5);
      expect(summary(db,'files',{folder:'vault',op:'write'}).total).toBe(3);
      expect(summary(db,'files',{folder:'/vault/nested'})).toMatchObject({unavailable:expect.any(String),bars:[]});
      expect(summary(db,'files',{q:'details'})).toMatchObject({unavailable:expect.any(String),bars:[]});
    } finally {
      db.close();
    }
  });

  it('advances only a bounded batch, does not double count, and trims expired hours', () => {
    const db = openDb(':memory:');
    const day = 86_400_000, now = 400 * day;
    try {
      db.prepare(`WITH RECURSIVE sample(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM sample WHERE n<2001
      ) INSERT INTO tool_invocations (id, tool, result, duration_ms, created_at)
      SELECT 'test-' || n, 'test_read', 'ok', 1, ? FROM sample`).run(now);
      const rollup = new AuditRollup(db);
      const total = () => db.prepare("SELECT COALESCE(SUM(count),0) n FROM audit_hourly WHERE stream='calls'").get();
      rollup.upkeep(now);
      expect(total()).toEqual({ n: 2_000 });
      rollup.upkeep(now);
      expect(total()).toEqual({ n: 2_001 });
      rollup.upkeep(now);
      expect(total()).toEqual({ n: 2_001 });
      rollup.upkeep(now + 366 * day);
      expect(total()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
