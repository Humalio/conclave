import { logProblem } from './problems.js';
import type { Db } from '../db/db.js';
import { streamHorizons, type StreamHorizons } from '../safety/dbHealth.js';

const HOUR = 3_600_000;
/** The longest the hourly counts reach back: the Auditing window is a year at most. */
export const COUNTED_DAYS = 365;
const BATCH = 2_000;

const dimensions = {
  audit: { table: 'audit_events', actor: 'actor_kind', who: 'actor_id', credential: "''", app: "''",
    action: 'action', result: "''", origin: "CASE WHEN json_extract(details, '$.on_behalf_of')='operator' THEN 'assistant' ELSE '' END", path: "''", include: '1' },
  calls: { table: 'tool_invocations', actor: "'agent'", who: 'agent_id', credential: 'credential_id', app: 'app_credential_id',
    action: 'tool', result: 'result', origin: "''", path: "''", include: '1' },
  revisions: { table: 'file_revisions', actor: "CASE WHEN agent_id IS NOT NULL THEN 'agent' WHEN admin_id IS NOT NULL THEN 'admin' ELSE 'system' END",
    who: 'coalesce(agent_id, admin_id)', credential: 'credential_id', app: "''",
    action: 'op', result: "''", origin: 'origin', path: 'path_at_revision', include: "origin <> 'initial_scan'" },
  access: { table: 'resource_access_events', actor: "'agent'", who: 'agent_id', credential: 'credential_id', app: "''",
    action: 'action', result: 'decision', origin: "''", path: 'path', include: "action GLOB 'fs.*'" },
} as const;

export type AuditStream = keyof typeof dimensions;

interface Row {
  _row: number;
  created_at: number;
  included: number;
  actor_kind: string;
  actor_id: string | null;
  credential: string | null;
  app_credential: string | null;
  action: string;
  result: string;
  origin: string;
  path: string;
}

const rootFolder = (path: string): string => path.replace(/^\/+/, '').split('/', 1)[0] ?? '';

/** The lack of a checkpoint signals that a stream needs a backfill. The aggregate and checkpoint always move together. */
export class AuditRollup {
  /** horizons: days each stream keeps its rows (the DB health rules); its counts are trimmed with it, a year at most. */
  constructor(private readonly db: Db, private readonly horizons: () => StreamHorizons = () => streamHorizons(db)) {}

  upkeep(now = Date.now()): boolean {
    let more = false;
    const db = this.db;
    const kept = this.horizons();
    const cursor = db.prepare('SELECT last_row FROM audit_hourly_cursor WHERE stream=?');
    const advance = db.prepare(`INSERT INTO audit_hourly_cursor(stream,last_row) VALUES (?,?)
      ON CONFLICT(stream) DO UPDATE SET last_row=excluded.last_row`);
    const aggregate = db.prepare(`INSERT INTO audit_hourly
      (stream,hour,actor_kind,actor_id,credential,app_credential,action,result,origin,folder,count)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(stream,hour,actor_kind,actor_id,credential,app_credential,action,result,origin,folder)
      DO UPDATE SET count=count+excluded.count`);
    const totalUpsert = db.prepare('INSERT INTO audit_hourly_totals VALUES (?,?,?,?,?) ON CONFLICT(stream,hour) DO UPDATE SET total=total+excluded.total, problems=problems+excluded.problems, denied=denied+excluded.denied');
    const leaderUpsert = db.prepare('INSERT INTO audit_hourly_leaders VALUES (?,?,?,?,?,?) ON CONFLICT(stream,hour,kind,value) DO UPDATE SET total=total+excluded.total, problems=problems+excluded.problems');
    for (const [stream, columns] of Object.entries(dimensions)) {
      const cutoff = Math.max(0, now - Math.min(kept[stream as AuditStream] ?? COUNTED_DAYS, COUNTED_DAYS) * 24 * HOUR);
      const horizon = Math.floor(cutoff / HOUR) * HOUR;
      for (const table of ['audit_hourly_totals','audit_hourly_leaders']) db.prepare('DELETE FROM '+table+' WHERE rowid IN (SELECT rowid FROM '+table+' WHERE stream=? AND hour<? LIMIT ?)').run(stream,horizon,BATCH);
      db.prepare(`DELETE FROM audit_hourly
        WHERE (stream,hour,actor_kind,actor_id,credential,app_credential,action,result,origin,folder) IN (
          SELECT stream,hour,actor_kind,actor_id,credential,app_credential,action,result,origin,folder
          FROM audit_hourly WHERE stream=? AND hour<? ORDER BY hour LIMIT ?
        )`).run(stream, horizon, BATCH);
      const last = (cursor.get(stream) as { last_row: number } | undefined)?.last_row ?? 0;
      const batch = db.prepare(`SELECT rowid _row, created_at, (${columns.include}) included,
        ${columns.actor} actor_kind, ${columns.who} actor_id, ${columns.credential} credential,
        ${columns.app} app_credential, ${columns.action} action, ${columns.result} result, ${columns.origin} origin, ${columns.path} path
        FROM ${columns.table} WHERE rowid>? ORDER BY rowid LIMIT ?`).all(last, BATCH) as unknown as Row[];
      more ||= batch.length === BATCH;
      if (!batch.length) continue;
      const counts = new Map<string, { fields: [string, number, string, string, string, string, string, string, string, string]; count: number }>();
      for (const row of batch) {
        if (!row.included || row.created_at < cutoff) continue;
        const hour = Math.floor(row.created_at / HOUR) * HOUR;
        const fields = [stream, hour, row.actor_kind, row.actor_id ?? '', row.credential ?? '', row.app_credential ?? '',
          row.action, row.result, row.origin, rootFolder(row.path)] as const;
        const key = JSON.stringify(fields);
        const prior = counts.get(key);
        if (prior) prior.count++;
        else counts.set(key, { fields: [...fields], count: 1 });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const totals = new Map<number, [number, number, number]>();
        const leaders = new Map<string, { hour:number; kind:string; value:string; total:number; problems:number }>();
        for (const { fields, count } of counts.values()) {
          aggregate.run(...fields, count);
          const [,hour,,actor,credential,app,action,result,origin,folder] = fields;
          const issues = logProblem(stream,action,result,origin) ? count : 0;
          const sums = totals.get(hour) ?? [0,0,0];
          sums[0] += count; sums[1] += issues; if (result === 'denied' || result === 'deny') sums[2] += count;
          totals.set(hour,sums);
          const owner = actor || app || credential;
          for (const [kind,value] of [['action',action], [actor ? 'agent' : 'credential',owner], ['folder',folder]] as const) {
            if (!value || (kind === 'folder' && stream !== 'access' && stream !== 'revisions')) continue;
            const id = JSON.stringify([hour,kind,value]);
            const entry = leaders.get(id) ?? {hour,kind,value,total:0,problems:0};
            entry.total += count; entry.problems += issues; leaders.set(id,entry);
          }
        }
        for (const [hour,sums] of totals) totalUpsert.run(stream,hour,...sums);
        for (const entry of leaders.values()) leaderUpsert.run(stream,entry.hour,entry.kind,entry.value,entry.total,entry.problems);
        advance.run(stream, batch[batch.length - 1]!._row);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    return more;
  }
}
