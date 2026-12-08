import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { AuditRollup } from '../src/audit/rollup.js';
import { keptFor, summary } from '../src/audit/list.js';
import { streamHorizons } from '../src/safety/dbHealth.js';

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
      // Each bar carries its denied share, so the chart can stack ordinary records, other problems and denied ones.
      expect(summary(db,'files',{}).bars).toEqual([expect.objectContaining({at:hour,total:5,problems:2,denied:2})]);
    } finally {
      db.close();
    }
  });

  it('counts denied calls in each bar, from the hourly totals and from the filtered counts', () => {
    const db = openDb(':memory:');
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000, earlier = hour - 3_600_000;
    try {
      db.prepare("INSERT INTO audit_hourly_totals VALUES ('calls',?,7,3,1),('calls',?,4,0,0)").run(hour, earlier);
      expect(summary(db,'calls',{}).bars.map(({at,total,problems,denied}) => ({at,total,problems,denied})))
        .toEqual([{at:earlier,total:4,problems:0,denied:0},{at:hour,total:7,problems:3,denied:1}]);
      db.prepare("INSERT INTO audit_hourly VALUES ('calls',?,'agent','agent-a','','','vault_read','ok','','',4),('calls',?,'agent','agent-a','','','vault_read','error','','',2),('calls',?,'agent','agent-a','','','vault_read','denied','','',1)").run(hour, hour, hour);
      expect(summary(db,'calls',{agent:'agent-a'}).bars).toEqual([expect.objectContaining({at:hour,total:7,problems:3,denied:1})]);
      // A 7-day window folds the hours into days and keeps the denied share.
      expect(summary(db,'calls',{from:hour-6*86_400_000}).bars.reduce((n,bar) => n+bar.denied,0)).toBe(1);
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

describe('each stream keeps its own horizon (DB health rules)', () => {
  const day = 86_400_000;
  const rule = (db: ReturnType<typeof openDb>, key: string, value: object) =>
    db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(`retention.rule.${key}`, JSON.stringify(value), 1);

  it('reads the Audit trail and Activity log rules: audit events to the archive, calls and file access deleted, revisions kept', () => {
    const db = openDb(':memory:');
    try {
      expect(streamHorizons(db)).toEqual({ audit: null, calls: null, access: null, revisions: null });
      rule(db, 'activity', { enabled: true, days: 90 });
      rule(db, 'audit', { enabled: true, days: 400 });
      expect(streamHorizons(db)).toEqual({ audit: 400, calls: 90, access: 90, revisions: null });
      rule(db, 'activity', { enabled: true, days: 5 }); // below the rule's lowest, as the rule itself runs
      expect(streamHorizons(db).calls).toBe(30);
      expect(keptFor(db, 'audit')).toEqual({ days: 400, archive: true });
      expect(keptFor(db, 'calls')).toEqual({ days: 30, archive: false });
      expect(keptFor(db, 'files')).toEqual({ days: 30, archive: false });
      expect(summary(db, 'calls', {})).toMatchObject({ kept: { days: 30, archive: false } });
    } finally {
      db.close();
    }
  });

  it('trims and fills each stream\'s counts with its horizon, a year at most', () => {
    const db = openDb(':memory:');
    const now = 400 * day;
    try {
      const call = db.prepare("INSERT INTO tool_invocations (id, tool, result, duration_ms, created_at) VALUES (?, 'test_read', 'ok', 1, ?)");
      call.run('old', now - 40 * day); call.run('new', now - day);
      const audit = db.prepare("INSERT INTO audit_events(actor_kind,actor_id,action,target_kind,target_id,details,created_at) VALUES ('system',NULL,'x.y',NULL,NULL,'{}',?)");
      audit.run(now - 40 * day);
      const total = (stream: string) => (db.prepare('SELECT COALESCE(SUM(count),0) n FROM audit_hourly WHERE stream=?').get(stream) as { n: number }).n;
      const totals = (stream: string) => (db.prepare('SELECT COALESCE(SUM(total),0) n FROM audit_hourly_totals WHERE stream=?').get(stream) as { n: number }).n;
      // Calls are kept 30 days (the Activity log rule); audit events have no rule on, so they count a year back.
      new AuditRollup(db, () => ({ audit: null, calls: 30, access: 30, revisions: null })).upkeep(now);
      expect([total('calls'), totals('calls'), total('audit')]).toEqual([1, 1, 1]);
      // A shorter horizon trims counts already made.
      new AuditRollup(db, () => ({ audit: 30, calls: 30, access: 30, revisions: null })).upkeep(now);
      expect(total('audit')).toBe(0);
      expect(totals('audit')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('counts a year at most, even when a rule keeps rows longer', () => {
    const db = openDb(':memory:');
    const now = 800 * day;
    try {
      const audit = db.prepare("INSERT INTO audit_events(actor_kind,actor_id,action,target_kind,target_id,details,created_at) VALUES ('system',NULL,'x.y',NULL,NULL,'{}',?)");
      audit.run(now - 500 * day); audit.run(now - day);
      new AuditRollup(db, () => ({ audit: 900, calls: null, access: null, revisions: null })).upkeep(now);
      expect(db.prepare("SELECT SUM(count) n FROM audit_hourly WHERE stream='audit'").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});
