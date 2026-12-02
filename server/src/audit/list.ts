import { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { KeyError } from '../keys/keys.js';
import { redact } from './audit.js';
import { auditPageAsync, InvalidLogCursor } from './page.js';
import { auditSubstring, eventField, invocationGroup, revisionGroup, accessGroup, sqlLogSource, type EventRow, type SqlCondition, type SqlStream } from './rows.js';
import type { Db } from '../db/db.js';
import { peopleOf } from '../modules/people.js';

export type Log = 'audit' | 'calls' | 'files';
export const AUDIT_CSV_COLUMNS = ['id','created_at','actor_kind','actor_id','action','target_kind','target_id','details'] as const;

/** Neutralize spreadsheet formulas and escape CSV delimiters. Keep the legacy quote style by default. */
export function auditCsvCell(value: unknown, alwaysQuote = false): string {
  let cell = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(cell)) cell = "'" + cell;
  return alwaysQuote || /[",\n\r]/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell;
}
const DAY = 86_400_000;
const HOUR = 3_600_000;
import { auditCategory, CALL_FAILURES_SQL as FAILURES, fileAccessListed, revisionProblem, securitySql as security } from './problems.js';
const schema = z.object({
  from: z.coerce.number().int().nonnegative().optional(), to: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().max(4096).optional(),
  q: z.string().trim().min(1).max(300).optional(), action: z.string().max(100).optional(),
  tool: z.string().max(100).optional(), op: z.string().max(100).optional(), actor_kind: z.string().max(20).optional(),
  agent: z.string().max(100).optional(), credential: z.string().max(100).optional(), actor_id: z.string().max(100).optional(),
  // failed: every result that is neither ok nor denied.
  result: z.enum(['ok', 'denied', 'error', 'conflict', 'rate_limited', 'incident', 'failed']).optional(),
  // Files: one kind of change, or who made it.
  change: z.enum(['create', 'edit', 'rename', 'delete', 'outside']).optional(), who: z.enum(['admin', 'outside']).optional(),
  // Audit: action families ("agent|link|team"), @member for what the other people of the hub did, and the Assistant's own acts.
  category: z.string().max(100).regex(/^(@member|[a-z_]+(\|[a-z_]+)*)$/).optional(), actor: z.string().max(100).optional(),
  run: z.string().max(300).optional(),
  problems: z.enum(['0', '1']).optional(), fold: z.enum(['0', '1']).optional(),
  folder: z.string().max(200).optional(), tz: z.string().max(100).optional(),
});

export const modernLogQuery = (query: object) =>
  ['from','to','cursor','q','action','tool','op','actor_kind','actor_id','result','problems','fold','folder','change','who','category','run'].some((key) => Object.hasOwn(query,key));
export type Enrich = (rows: EventRow[]) => EventRow[];
export interface LogScope {
  audit?: SqlCondition[];
  files?: SqlCondition[];
  access?: SqlCondition[];
  member?: boolean;
  enrich?: Enrich;
}

function request(query: unknown) {
  const opts = schema.parse(query);
  if (opts.from !== undefined && opts.to !== undefined && opts.from > opts.to) throw new KeyError('invalid_argument', 'Choose a valid time window.');
  return opts;
}

const outsideSql = (op: string, origin: string) => '(' + origin + "='external_observed' OR " + op + "='observe')";
/** The Files change and who filters. A change made outside the hub is its own kind, whatever it did to the file. */
function fileChanges(opts: z.infer<typeof schema>, op: string, origin: string): string[] {
  const outside = outsideSql(op, origin);
  const kind = opts.change === undefined ? [] : opts.change === 'outside' ? [outside]
    : [op + (opts.change === 'edit' ? " IN ('update','patch')" : "='" + opts.change + "'") + ' AND NOT ' + outside];
  return [...kind, ...(opts.who === 'outside' ? [outside] : [])];
}
function familySql(category: string, action: string): SqlCondition {
  const families = category.split('|');
  return { sql: '(' + families.map(() => action + ' GLOB ?').join(' OR ') + ')', args: families.map((family) => family + '.*') };
}

/** The columns a search reads as text, and those that hold an id the console shows by name. */
const SEARCHED: Record<Log, { text: string[]; ids: string[] }> = {
  calls: { text: ['tool','args_summary','error_code','agent_id','credential_id'], ids: ['agent_id','credential_id','app_credential_id'] },
  audit: { text: ['action','target_id','actor_id','details'], ids: ['actor_id','target_id'] },
  files: { text: ['path','path_at_revision','op','action','agent_id'], ids: ['agent_id','admin_id','user_id','credential_id'] },
};
const NAMED = [
  ['agents', 'label'], ['credentials', 'label'], ['credentials', 'app_name'], ['teams', 'name'], ['projects', 'name'],
  ['machines', 'name'], ['admin_users', 'username'], ['admin_users', 'display_name'],
] as const;
/** A literal scan that also finds a row by the name of anyone or anything it points at. A member's file rows name only
    agents and people other than the operator, so for a member nobody else's name finds a row. */
function search(db: Db, log: Log, query: string, member = false): (row: EventRow) => boolean {
  const text = auditSubstring(query, SEARCHED[log].text), part = query.trim().toLowerCase();
  const named = new Set(NAMED.flatMap(([table, column]) =>
    (db.prepare('SELECT id FROM ' + table + ' WHERE instr(lower(' + column + '),?)>0 LIMIT 500').all(part) as { id: string }[]).map((row) => row.id)));
  const ids = member ? ['agent_id', 'user_id'] : SEARCHED[log].ids;
  // An operator's writes carry their account in user_id too; any other stored author kind is a person's.
  const shown = (row: EventRow, column: string) => !member || column !== 'user_id' || (row.author_kind != null && row.author_kind !== 'operator');
  return (row) => text(row) || ids.some((column) => shown(row, column) && named.has(row[column] as string));
}

export async function readLog(db: Db, log: Log, query: unknown, scope: LogScope = {}) {
  const opts = request(query);
  const problem = opts.problems === '1';
  const condition = (sql: string): SqlCondition => ({ sql, args: [] });
  const folder = (column: string): SqlCondition[] => opts.folder === undefined ? [] : [
    { sql: "instr(ltrim(r." + column + ", '/') || '/',?)=1", args: [opts.folder.replace(/^\/+|\/+$/g,'') + '/'] },
  ];
  const files = () => [
    ...eventField('agent_id', opts.agent), ...eventField('credential_id', opts.credential),
  ];
  const streams: SqlStream[] = log === 'calls'
    ? [{ table: 'calls', group: invocationGroup, decorate: scope.enrich, conditions: [
        ...eventField('agent_id',opts.agent), ...eventField('tool',opts.tool ?? opts.action),
        ...(opts.result === 'failed' ? [condition("r.result NOT IN ('ok','denied')")] : eventField('result',opts.result)),
        ...(opts.credential ? [{ sql: 'r.credential_id=? OR r.app_credential_id=?', args: [opts.credential,opts.credential] }] : []),
        ...(problem ? [condition('r.result IN ('+FAILURES+')')] : []),
      ] }]
    : log === 'audit'
      ? [{ table: 'audit', decorate: (rows) => rows.map((row) => ({ ...row, category: auditCategory(String(row.action), String(row.details ?? '').includes('\"on_behalf_of\":\"operator\"')) })), conditions: [
          ...(scope.audit ?? []), ...eventField('actor_kind',opts.actor_kind), ...eventField('actor_id',opts.actor_id ?? opts.agent), ...eventField('action',opts.action),
          ...(opts.actor === 'assistant' ? [condition("json_extract(r.details,'$.on_behalf_of')='operator'")] : []),
          ...(opts.category === '@member' ? [condition(peopleOf(db).sql.memberEvent('r'))] : opts.category ? [familySql(opts.category,'r.action')] : []),
          ...(problem ? [condition(security('r.action',"json_extract(r.details,'$.on_behalf_of')='operator'"))] : []),
        ] }]
      : [
          { table: 'revisions', group: revisionGroup, conditions: [
            ...(scope.files ?? []), ...files(), ...eventField('op',opts.op ?? opts.action), ...folder('path_at_revision'),
            condition("r.origin <> 'initial_scan'"), ...(problem ? [condition(revisionProblem('r.op','r.origin'))] : []),
            ...fileChanges(opts,'r.op','r.origin').map(condition), ...(opts.who === 'admin' ? [condition('r.admin_id IS NOT NULL')] : []),
          ] },
          // Reads and refusals are not changes, so a change or who filter leaves them out.
          ...(!scope.member && !opts.op && !opts.change && !opts.who ? [{ table: 'access' as const, group: accessGroup, conditions: [
            ...(scope.access ?? []), ...files(), ...folder('path'), ...eventField('action',opts.action), condition("r.action GLOB 'fs.*'"), condition(fileAccessListed('r.action','r.decision')),
            ...(problem ? [condition("r.decision='deny'")] : []),
          ] }] : []),
        ];
  const lookup = opts.q ? search(db, log, opts.q, scope.member) : undefined;
  const check = log === 'calls' && problem && scope.enrich;
  try {
    return await auditPageAsync(sqlLogSource(db, streams), { ...opts, fold: opts.fold !== '0',
      filter: JSON.stringify({ ...opts, cursor: undefined, limit: undefined }),
      match: check || lookup ? (row) => (!check || row.now_allowed !== true) && (!lookup || lookup(row)) : undefined,
      search: !!lookup, run: opts.run });
  } catch (error) {
    if (error instanceof InvalidLogCursor) throw new KeyError('invalid_argument',error.message);
    throw error;
  }
}

export function summary(db: Db, log: Log, query: unknown) {
  const opts = request(query);
  const now = Date.now(), to = Math.min(now,opts.to ?? now), from = Math.max(now - 365 * DAY,opts.from ?? to - DAY);
  const folder = opts.folder?.replace(/^\/+|\/+$/g,'');
  // The tools the Calls filter offers: those with any call in the window.
  const options = log === 'calls' ? { tools: (db.prepare("SELECT DISTINCT value FROM audit_hourly_leaders WHERE stream='calls' AND hour BETWEEN ? AND ? AND kind='action' ORDER BY value LIMIT 500")
    .all(Math.floor(from/HOUR)*HOUR, Math.floor(to/HOUR)*HOUR) as { value: string }[]).map((row) => row.value) } : {};
  const unavailable = opts.q ? 'Hourly counts are unavailable for text search.' :
    opts.category === '@member' ? 'Hourly counts are unavailable for this category.' :
    log === 'files' && folder?.includes('/') ? 'Hourly counts are available for top-level folders only.' : null;
  if (unavailable) return { total:0, problems:0, denied:0, bars:[], top:[], countedFrom:null,
    from,to,archiveCutoff:now-365*DAY,estimated:true,unavailable,...options };
  const scope = log === 'files' ? (opts.op || opts.change || opts.who ? ['revisions'] : ['revisions','access']) : [log];
  const problem = log === 'audit' ? security('action',"origin='assistant'")
    : log === 'calls' ? 'result IN (' + FAILURES + ')'
    : "(stream='revisions' AND " + revisionProblem('action','origin') + ") OR (stream='access' AND result='deny')";
  const args: SQLInputValue[] = [...scope, Math.floor(from/HOUR)*HOUR, Math.floor(to/HOUR)*HOUR];
  const where = ['stream IN (' + scope.map(() => '?').join(',') + ')','hour BETWEEN ? AND ?'];
  const equal = (column: string,value: string | undefined) => { if (value !== undefined) { where.push(column+'=?'); args.push(value); } };
  if (log === 'audit') {
    equal('actor_kind',opts.actor_kind); equal('actor_id',opts.actor_id ?? opts.agent);
    equal('action',opts.action);
    if (opts.actor === 'assistant') equal('origin','assistant');
    if (opts.category) { const family = familySql(opts.category,'action'); where.push(family.sql); args.push(...family.args); }
  } else {
    equal('actor_id',opts.agent);
    if (log === 'calls') {
      equal('action',opts.tool ?? opts.action);
      if (opts.result === 'failed') where.push("result NOT IN ('ok','denied')"); else equal('result',opts.result);
    } else {
      if (opts.agent) equal('actor_kind','agent');
      equal('action',opts.op ?? opts.action); equal('folder',folder);
      where.push(...fileChanges(opts,'action','origin'));
      if (opts.who === 'admin') equal('actor_kind','admin');
      // The precomputed totals count every access record, so Files counts from the detailed hours, by the list's rule.
      where.push("(stream<>'access' OR " + fileAccessListed('action','result') + ')');
    }
    if (opts.credential) { where.push('(credential=? OR app_credential=?)'); args.push(opts.credential,opts.credential); }
  }
  const base = ' FROM audit_hourly WHERE '+where.join(' AND ');
  const bucket = to-from >= 7*DAY ? DAY : HOUR;
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat('en',{ timeZone:bucket === DAY ? 'UTC' : opts.tz ?? 'UTC', month:'short', day:'numeric', ...(bucket === HOUR ? {hour:'numeric',timeZoneName:'short'} : {}) }); }
  catch { throw new KeyError('invalid_argument','Unknown time zone.'); }
  const fast = where.length === 2;
  if (fast) {
    const time = ' WHERE stream IN ('+scope.map(()=>'?').join(',')+') AND hour BETWEEN ? AND ?';
    const bars = (db.prepare('SELECT CAST(hour / ? AS INTEGER) * ? at, SUM(total) total, SUM(problems) problems FROM audit_hourly_totals'+time+' GROUP BY at ORDER BY at')
      .all(bucket,bucket,...args) as {at:number;total:number;problems:number}[]).map((b)=>({...b,label:fmt.format(b.at)+(bucket===DAY?' UTC':'')}));
    const amount = opts.problems === '1' ? 'problems' : 'total';
    const leader = (kinds: string[]) => db.prepare('SELECT kind,value,SUM('+amount+') count FROM audit_hourly_leaders'+time+
      ' AND kind IN ('+kinds.map(()=>'?').join(',')+') GROUP BY kind,value HAVING count>0 ORDER BY count DESC,value LIMIT 5').all(...args,...kinds)
      .map((row)=>({...row,filter:row.kind === 'action' && log === 'calls' ? 'tool' : row.kind}));
    const totals = db.prepare('SELECT COALESCE(SUM(total),0) total, COALESCE(SUM(problems),0) problems, COALESCE(SUM(denied),0) denied FROM audit_hourly_totals'+time).get(...args);
    const first = db.prepare('SELECT min(hour) at FROM audit_hourly_totals WHERE stream IN ('+scope.map(()=>'?').join(',')+')').get(...scope) as {at:number|null};
    return {...totals,bars,top:[leader(['action']),leader(['agent','credential'])],countedFrom:first.at,from,to,archiveCutoff:now-365*DAY,estimated:from%HOUR!==0||to%HOUR!==HOUR-1,...options};
  }
  const bars = (db.prepare('SELECT CAST(hour / ? AS INTEGER) * ? at, SUM(count) total, SUM(CASE WHEN '+problem+' THEN count ELSE 0 END) problems'+base+' GROUP BY at ORDER BY at')
    .all(bucket,bucket,...args) as { at:number; total:number; problems:number }[]).map((b) => ({ ...b,label:fmt.format(b.at)+(bucket===DAY?' UTC':'') }));
  const selected = opts.problems === '1' ? base + ' AND ('+problem+')' : base;
  const top = (expression: string, filter: string) => db.prepare('SELECT '+expression+' value, SUM(count) count'+selected+
    ' AND ('+expression+")<>'' GROUP BY value ORDER BY count DESC,value LIMIT 5").all(...args).map((r) => ({ ...r,filter }));
  const totals = db.prepare('SELECT COALESCE(SUM(count),0) total, COALESCE(SUM(CASE WHEN '+problem+
    " THEN count ELSE 0 END),0) problems, COALESCE(SUM(CASE WHEN result IN ('denied','deny') THEN count ELSE 0 END),0) denied"+base).get(...args);
  const first = db.prepare('SELECT min(hour) at FROM audit_hourly WHERE stream IN ('+scope.map(()=>'?').join(',')+')').get(...scope) as { at:number|null };
  return { ...totals, bars, top: [top('action',log === 'calls' ? 'tool' : 'action'),
    top(log === 'files' ? 'folder' : "coalesce(nullif(actor_id,''),app_credential,credential)",log === 'files' ? 'folder' : 'agent')],
    countedFrom:first.at, from,to, archiveCutoff:now-365*DAY,
    estimated: from%HOUR !== 0 || to%HOUR !== HOUR-1, ...options };
}

export function sendLogExport(reply: FastifyReply, log: Log, format: unknown, page: Awaited<ReturnType<typeof readLog>>) {
  if (format !== undefined && format !== 'json' && format !== 'csv') throw new KeyError('invalid_argument','Choose JSON or CSV.');
  const csv = format === 'csv';
  const columns = log === 'audit' ? AUDIT_CSV_COLUMNS :
    log === 'calls' ? ['id','created_at','agent_id','credential_id','tool','result','error_code','duration_ms','args_summary'] :
      ['id','created_at','agent_id','admin_id','path','path_at_revision','action','op','origin','decision'];
  function* chunks() {
    if (csv) yield columns.join(',')+'\n';
    else yield '{"rows":[';
    for (const [index,item] of page.rows.entries()) {
      const row = redact(item.value) as Record<string,unknown>;
      if (csv) yield columns.map((c) => auditCsvCell(row[c], true)).join(',')+'\n';
      else yield (index ? ',' : '')+JSON.stringify(row);
    }
    if (!csv) yield '],"next":'+JSON.stringify(page.next)+'}';
  }
  return reply.type(csv ? 'text/csv; charset=utf-8' : 'application/json').header('content-disposition','attachment; filename="'+log+'.'+(csv?'csv':'json')+'"')
    .header('x-audit-next',page.next ?? '').send(Readable.from(chunks()));
}
