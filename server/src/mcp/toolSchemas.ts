/**
 * Tool schemas a session may hold out of date (docs/mcp.md, "When the list changes"). A client keeps the tool list it loaded at
 * the start of its session; when a deploy changes a tool's arguments, its calls follow the old schema. Three things help it:
 *
 * - each tool's schema has a fingerprint, kept in system_settings with the time it last changed, and the X-Agent-Hub-Tools digest
 *   covers the fingerprints as well as the names, so `conclave mcp` tells the client the list changed when only a schema did;
 * - an array or object argument sent as JSON text is read as that JSON when it fits (a client with a stale schema often sends one);
 * - an argument that still does not fit gets a plain error: the field and the shape it needs, or, when the tool changed after the
 *   session signed in, that its tool list is out of date.
 */
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { sha256Hex } from '../util/crypto.js';

export interface ToolSchemaMark { hash: string; changed_at: number }

const seen = new Map<string, ToolSchemaMark>();
const KEY = (name: string) => `mcp_tool_schema:${name}`;

/** A short fingerprint of a tool's arguments (their JSON schema), stable across processes. */
export function toolSchemaHash(shape: z.ZodRawShape): string {
  try { return sha256Hex(JSON.stringify(z.toJSONSchema(z.object(shape), { unrepresentable: 'any' }))).slice(0, 16); }
  catch { return sha256Hex(Object.keys(shape).sort().join(',')).slice(0, 16); }
}

/**
 * The tool's schema mark, recorded once per process: when its fingerprint differs from the stored one, it changed now (a deploy or
 * a module load). A tool seen for the first time has changed_at 0: the hub does not know when its schema last changed.
 */
export function noteToolSchema(db: Db, name: string, shape: z.ZodRawShape, now = Date.now()): ToolSchemaMark {
  const hit = seen.get(name);
  if (hit) return hit;
  const hash = toolSchemaHash(shape);
  let mark: ToolSchemaMark = { hash, changed_at: 0 };
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key=?').get(KEY(name)) as { value: string } | undefined;
    const prev = row ? JSON.parse(row.value) as Partial<ToolSchemaMark> : null;
    mark = { hash, changed_at: !prev ? 0 : prev.hash === hash ? Number(prev.changed_at) || 0 : now };
    if (!prev || prev.hash !== hash) {
      db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(KEY(name), JSON.stringify(mark), now);
    }
  } catch { /* a schema mark never stops a tool */ }
  seen.set(name, mark);
  return mark;
}
export const toolSchemaMark = (name: string): ToolSchemaMark | undefined => seen.get(name);
/** Tests only: forget the marks of this process. */
export const forgetToolSchemaMarks = (): void => { seen.clear(); };

type Def = { type?: string; innerType?: z.ZodType; in?: z.ZodType; element?: z.ZodType; entries?: Record<string, unknown>; values?: unknown[] };
const defOf = (s: unknown): Def | undefined => (s as { _zod?: { def?: Def } } | undefined)?._zod?.def;
const WRAPPERS = ['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch', 'nonoptional'];
/** The type under optional, nullable, default and similar wrappers. */
function core(s: z.ZodType): z.ZodType {
  let t = s;
  for (let i = 0; i < 10; i++) {
    const d = defOf(t);
    if (d && WRAPPERS.includes(d.type ?? '') && d.innerType) t = d.innerType;
    else if (d?.type === 'pipe' && d.in) t = d.in;
    else break;
  }
  return t;
}
const STRUCTURED = ['array', 'object', 'record', 'tuple'];

/** The argument shape of a tool's input schema (a zod object), or null. */
export function shapeOf(schema: unknown): z.ZodRawShape | null {
  const s = schema as { shape?: z.ZodRawShape; _zod?: { def?: { shape?: z.ZodRawShape } } } | undefined;
  return s?.shape ?? s?._zod?.def?.shape ?? null;
}

/**
 * Arguments with each array or object field that came as JSON text read as that JSON, when the text does not fit the field and
 * the JSON does. Every other value is left exactly as sent. Returns the same object when nothing changed.
 */
export function readJsonText(shape: z.ZodRawShape, args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  let out = args as Record<string, unknown>;
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    const f = shape[k] as z.ZodType | undefined;
    if (!f || typeof v !== 'string' || !STRUCTURED.includes(defOf(core(f))?.type ?? '')) continue;
    const t = v.trim();
    if (!/^[[{]/.test(t)) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(t); } catch { continue; }
    if (f.safeParse(v).success || !f.safeParse(parsed).success) continue;
    if (out === args) out = { ...(args as Record<string, unknown>) };
    out[k] = parsed;
  }
  return out;
}

/** What a field needs, in words: "a list of text", "an object", "one of: a, b". */
export function expected(s: z.ZodType | undefined): string {
  if (!s) return 'a value';
  const t = core(s), d = defOf(t);
  switch (d?.type) {
    case 'array': return `a list${d.element ? ` of ${expected(d.element).replace(/^an? /, '')}` : ''}`.replace(/ of value$/, '');
    case 'object': case 'record': return 'an object';
    case 'tuple': return 'a list';
    case 'string': return 'text';
    case 'number': case 'int': return 'a number';
    case 'boolean': return 'true or false';
    case 'enum': return `one of: ${Object.values(d.entries ?? {}).join(', ')}`;
    case 'literal': return `exactly ${(d.values ?? []).map((v) => JSON.stringify(v)).join(' or ')}`;
    default: return 'a value';
  }
}
const kindOf = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v === 'string' ? 'text' : typeof v === 'number' ? 'a number'
  : typeof v === 'boolean' ? 'true or false' : typeof v === 'object' ? 'an object' : typeof v;
const at = (path: PropertyKey[]) => path.map((p) => typeof p === 'number' ? `[${p}]` : `.${String(p)}`).join('').replace(/^\./, '');

/**
 * The plain refusal of a call whose arguments do not fit (no validator text). `changedAt`: when the tool changed after the session
 * signed in, so its tool list is out of date.
 */
export function argsError(tool: string, shape: z.ZodRawShape, args: unknown, issues: readonly z.core.$ZodIssue[], changedAt: number | null): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const lines = issues.slice(0, 3).map((i) => {
    const field = at(i.path), top = String(i.path[0] ?? '');
    if (!field) return 'The arguments must be an object.';
    if (i.code === 'unrecognized_keys') return `${(i as { keys?: string[] }).keys?.join(', ') ?? field} is not an argument of ${tool}.`;
    if (i.path.length === 1 && !(top in a)) return `The ${field} field is required: ${expected(shape[top] as z.ZodType)}.`;
    // Size, value and format: the limit itself, as the validator knows it (a list of at most 200 items, text of at most 100 characters).
    const lim = i as { code: string; origin?: string; maximum?: number | bigint; minimum?: number | bigint; values?: unknown[]; format?: string };
    if (lim.code === 'too_big' || lim.code === 'too_small') {
      const n = String(lim.code === 'too_big' ? lim.maximum : lim.minimum), most = lim.code === 'too_big' ? 'at most' : 'at least';
      const unit = lim.origin === 'array' || lim.origin === 'set' ? ` item${n === '1' ? '' : 's'}` : lim.origin === 'string' ? ` character${n === '1' ? '' : 's'}` : '';
      return `The ${field} field takes ${most} ${n}${unit}.`;
    }
    if (lim.code === 'invalid_value' && lim.values?.length) return `The ${field} field must be one of: ${lim.values.map((v) => typeof v === 'string' ? v : JSON.stringify(v)).join(', ')}.`;
    if (lim.code === 'invalid_format') return `The ${field} field is not in the expected format${lim.format && lim.format !== 'regex' ? ` (${lim.format})` : ''}.`;
    if (i.path.length === 1) return `The ${field} field must be ${expected(shape[top] as z.ZodType)}, not ${kindOf(a[top])}.`;
    return `The ${field} field is not in the shape ${tool} expects: ${top} must be ${expected(shape[top] as z.ZodType)}.`;
  });
  const more = issues.length > 3 ? ` (${issues.length - 3} more)` : '';
  const detail = `${lines.join(' ')}${more}`;
  if (changedAt === null) return detail;
  const when = new Date(changedAt).toISOString().slice(0, 16).replace('T', ' ');
  return `Your tool list is out of date: this tool changed at ${when} UTC. Start a new session to load it. ${detail}`;
}
