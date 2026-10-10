/** Bounded, descending keyset pages for the operator's event streams. */
import { createHash } from 'node:crypto';

const DAY = 86_400_000;
const MAX_WINDOW = 365 * DAY;
const MAX_READ = 2_000;
const MAX_SEARCH = 50_000;
const READ_BATCH = 200;
const TEN_MINUTES = 600_000;

export interface Position {
  at: number;
  row: number;
  stream: number;
}

export interface TimedEntry<Row> extends Position {
  value: Row;
  group: string | null;
}

export interface Slice {
  from: number;
  to: number;
  ceiling: number[];
  before: Position | null;
  limit: number;
}

export interface Source<Row> {
  /** Freeze the high-water rowid of each stream on the first request. */
  ceiling(): number[];
  /** Return at most limit entries, ordered by at, then row, then stream, all descending. */
  read(slice: Slice): TimedEntry<Row>[];
}

export interface SeriesEntry<Row> {
  value: Row;
  count: number;
  from: number;
  to: number;
  continues: boolean;
  more: boolean;
  first: Position;
  last: Position;
  /** On a folded entry: names exactly the rows it holds, for options.run. */
  run?: string;
}

interface Cursor {
  version: 1;
  signature: string;
  from: number;
  to: number;
  ceiling: number[];
  before: Position;
  previousGroup: string | null;
  previousAt: number | null;
}

interface Options<Row> {
  from?: number;
  to?: number;
  limit?: number;
  cursor?: string;
  filter: string;
  match?: (row: Row) => boolean;
  fold?: boolean;
  search?: boolean;
  /** An entry's run: answer only the rows folded into it, from its first position to its last. */
  run?: string;
  now?: number;
}

export class InvalidLogCursor extends Error {}

const positiveInt = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const validPosition = (p: Position | null | undefined): p is Position =>
  !!p && positiveInt(p.at) && positiveInt(p.row) && positiveInt(p.stream);
const position = ({ at, row, stream }: Position): Position => ({ at, row, stream });

function decode(value: string, signature: string): Cursor {
  try {
    if (value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (cursor.version !== 1 || cursor.signature !== signature ||
        !positiveInt(cursor.from) || !positiveInt(cursor.to) || cursor.from > cursor.to ||
        !validPosition(cursor.before) || cursor.before.at < cursor.from || cursor.before.at > cursor.to ||
        !Array.isArray(cursor.ceiling) || !cursor.ceiling.length || cursor.ceiling.length > 8 ||
        !cursor.ceiling.every(positiveInt) || cursor.before.stream >= cursor.ceiling.length ||
        cursor.before.row > cursor.ceiling[cursor.before.stream]! ||
        (cursor.previousGroup === null ? cursor.previousAt !== null :
          typeof cursor.previousGroup !== 'string' || cursor.previousGroup.length > 128 ||
          !positiveInt(cursor.previousAt) || cursor.previousAt < cursor.before.at || cursor.previousAt > cursor.to)) throw new Error();
    return cursor as Cursor;
  } catch {
    throw new InvalidLogCursor('Choose a window or start again to read a new page.');
  }
}

const digest = (s: string): string => createHash('sha256').update(s).digest('base64url');
/** Whether a comes after b in the descending order of a page. */
const older = (a: Position, b: Position): boolean => (a.at - b.at || a.row - b.row || a.stream - b.stream) < 0;

interface Run {
  group: string;
  first: Position;
  last: Position;
}

const runToken = ({ group, first, last }: Run): string =>
  Buffer.from(JSON.stringify([group, first.at, first.row, first.stream, last.at, last.row, last.stream])).toString('base64url');

/** A run token only narrows what the filters already allow, so it is checked for shape and not signed. */
function readRun(value: string): Run {
  try {
    const [group, ...n] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as [string, ...number[]];
    const first = { at: n[0]!, row: n[1]!, stream: n[2]! }, last = { at: n[3]!, row: n[4]!, stream: n[5]! };
    if (typeof group !== 'string' || group.length > 128 || n.length !== 6 || !validPosition(first) || !validPosition(last) || older(first, last)) throw new Error();
    return { group, first, last };
  } catch {
    throw new InvalidLogCursor('Choose a window or start again to read a new page.');
  }
}

interface AuditPage<Row> {
  rows: SeriesEntry<Row>[];
  from: number;
  to: number;
  next: string | null;
  searchedBackTo: number | null;
  archiveCutoff: number;
}

function* walkPage<Row>(source: Source<Row>, o: Options<Row>): Generator<void, AuditPage<Row>> {
  const now = o.now ?? Date.now();
  const archiveCutoff = Math.max(0, now - MAX_WINDOW);
  const signature = digest(JSON.stringify([o.filter, o.from ?? null, o.to ?? null, !!o.match, o.fold !== false, o.run ?? null]));
  if ((o.from !== undefined && !positiveInt(o.from)) || (o.to !== undefined && !positiveInt(o.to)) ||
      (o.from !== undefined && o.to !== undefined && o.from > o.to)) throw new InvalidLogCursor('Choose a valid time window.');
  const cursor = o.cursor ? decode(o.cursor, signature) : null;
  const run = o.run ? readRun(o.run) : null;
  const to = cursor?.to ?? Math.min(now, o.to ?? now);
  const from = cursor?.from ?? Math.min(to, Math.max(archiveCutoff, o.from ?? to - DAY));
  const ceiling = cursor?.ceiling ?? source.ceiling();
  const limit = Math.min(100, Math.max(1, Math.trunc(o.limit ?? 50)));
  const searching = o.search ?? !!o.match;
  const cap = searching ? MAX_SEARCH : MAX_READ;
  const rows: SeriesEntry<Row>[] = [];
  const groups: (string | null)[] = [];
  let inspected = 0, matched = 0, more = false, complete = false;
  // A run starts just before its first row: the next stream rank at the same time and row.
  let lastRead = cursor?.before ?? (run ? { ...run.first, stream: run.first.stream + 1 } : null);
  let previous: { group: string; at: number } | null =
    cursor?.previousGroup && cursor.previousAt !== null ? { group: cursor.previousGroup, at: cursor.previousAt } : null;

  while (inspected < cap && matched < MAX_READ) {
    const input = source.read({ from, to, ceiling, before: lastRead, limit: Math.min(cap - inspected, READ_BATCH) });
    if (!input.length) { complete = true; break; }
    for (const entry of input) {
      if (run && older(entry, run.last)) { complete = true; break; }
      inspected++;
      if ((run && (entry.group === null || digest(entry.group) !== run.group)) || (o.match && !o.match(entry.value))) {
        lastRead = position(entry);
        continue;
      }
      const group = o.fold === false || entry.group === null ? null : digest(entry.group);
      const same = group !== null && previous?.group === group && previous.at - entry.at <= TEN_MINUTES;
      if ((!same && rows.length === limit) || matched >= MAX_READ) {
        more = true;
        if (same && rows.length) rows[rows.length - 1]!.more = true;
        break;
      }
      const anchor = position(entry);
      if (same && rows.length) {
        const tail = rows[rows.length - 1]!;
        tail.count++;
        tail.from = entry.at;
        tail.last = anchor;
      } else {
        rows.push({ value: entry.value, count: 1, from: entry.at, to: entry.at, continues: same, more: false, first: anchor, last: anchor });
        groups.push(group);
      }
      matched++;
      lastRead = anchor;
      previous = group === null ? null : { group, at: entry.at };
    }
    if (more || complete) break;
    yield;
  }

  if (!complete && !more && lastRead) {
    const [peek] = source.read({ from, to, ceiling, before: lastRead, limit: 1 });
    if (peek && !(run && older(peek, run.last))) {
      more = true;
      const tail = rows.at(-1);
      if (tail && previous && peek.group !== null && digest(peek.group) === previous.group &&
          previous.at - peek.at <= TEN_MINUTES && (!o.match || o.match(peek.value))) tail.more = true;
    }
  }
  rows.forEach((entry, i) => {
    const group = groups[i];
    if (group && entry.count > 1) entry.run = runToken({ group, first: entry.first, last: entry.last });
  });
  const state: Cursor | null = more && lastRead
    ? { version: 1, signature, from, to, ceiling, before: lastRead, previousGroup: previous?.group ?? null, previousAt: previous?.at ?? null }
    : null;
  return {
    rows, from, to,
    next: state ? Buffer.from(JSON.stringify(state)).toString('base64url') : null,
    searchedBackTo: searching && state && inspected >= cap ? state.before.at : null,
    archiveCutoff,
  };
}

export function auditPage<Row>(source: Source<Row>, options: Options<Row>): AuditPage<Row> {
  const walk = walkPage(source,options);
  for (;;) { const next = walk.next(); if (next.done) return next.value; }
}

export async function auditPageAsync<Row>(source: Source<Row>, options: Options<Row>): Promise<AuditPage<Row>> {
  const walk = walkPage(source,options);
  for (;;) {
    const next = walk.next();
    if (next.done) return next.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
