import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { Db } from '../db/db.js';
import type { Position, Source, TimedEntry } from './page.js';

export type EventRow = Record<string, SQLOutputValue | boolean>;

export interface SqlCondition {
  sql: string;
  args: SQLInputValue[];
}

const tables = {
  audit: 'audit_events',
  calls: 'tool_invocations',
  revisions: 'file_revisions',
  access: 'resource_access_events',
} as const;

export interface SqlStream {
  table: keyof typeof tables;
  /** Predicates use the fixed alias r and may contain bound values. */
  conditions: SqlCondition[];
  group?: (row: EventRow) => string;
  decorate?: (rows: EventRow[]) => EventRow[];
}

const keyOrder = (a: Position, b: Position): number => b.at - a.at || b.row - a.row || b.stream - a.stream;

export const eventField = (column: string, value: string | undefined): SqlCondition[] =>
  value === undefined ? [] : [{ sql: `r.${column} = ?`, args: [value] }];

/** A reader merges separately limited index ranges for Files, keeping rowid ties on different tables distinct. */
export function sqlLogSource(db: Db, streams: SqlStream[]): Source<EventRow> {
  return {
    ceiling: () => streams.map(({ table }) => (db.prepare(`SELECT coalesce(max(rowid), 0) high FROM ${tables[table]}`).get() as { high: number }).high),
    read({ from, to, ceiling, before, limit }) {
      const rows: TimedEntry<EventRow>[] = [];
      for (const [stream, spec] of streams.entries()) {
        const clauses = ['r.created_at>=?', 'r.created_at<=?', 'r.rowid<=?'];
        const args: SQLInputValue[] = [from, to, ceiling[stream] ?? 0];
        if (before) {
          const tie = stream < before.stream ? '<=' : '<';
          clauses.push(`(r.created_at, r.rowid) ${tie} (?, ?)`);
          args.push(before.at, before.row);
        }
        for (const item of spec.conditions) {
          clauses.push(`(${item.sql})`);
          args.push(...item.args);
        }
        const raw = db.prepare(`SELECT r.*, r.rowid AS page_rowid FROM ${tables[spec.table]} r
          WHERE ${clauses.join(' AND ')} ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`).all(...args, limit);
        const decorated = spec.decorate ? spec.decorate(raw) : raw;
        for (const { page_rowid, ...value } of decorated) {
          rows.push({ at: Number(value.created_at), row: Number(page_rowid), stream, group: spec.group?.(value) ?? null, value });
        }
      }
      return rows.sort(keyOrder).slice(0, limit);
    },
  };
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** A literal scan over the already permission-filtered SQL rows. */
export function auditSubstring(query: string, columns: readonly string[]): (row: EventRow) => boolean {
  const fragment = asciiLower(query.trim());
  return (row) => columns.some((column) => typeof row[column] === 'string' && asciiLower(row[column]).includes(fragment));
}

export const invocationGroup = (row: EventRow): string => JSON.stringify([row.agent_id ?? row.credential_id, row.tool, row.result]);
export const revisionGroup = (row: EventRow): string => JSON.stringify([row.agent_id ?? row.admin_id, row.op, row.origin]);
export const accessGroup = (row: EventRow): string => JSON.stringify([row.agent_id ?? row.credential_id, row.action, row.decision]);
