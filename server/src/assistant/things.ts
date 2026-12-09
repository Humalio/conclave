/**
 * What a confirmation card or a change acts on, by name and id, from the hub's own tables (docs/assistant.md, "Cards").
 * The console shows these beside what the agent wrote, so the operator never has to take an id, or the agent's word.
 */
import type { Db } from '../db/db.js';
import { paramsOf } from './changes.js';
import { auditTarget } from './undo.js';

/** `on`: the thing is acted on and gets a line of its own; without it, the name only reads an id among the values. */
export interface Thing { kind: string; id: string; name: string | null; on?: true }
export interface AssistantThing { kind: string; prefix: string; query?: string; referenced?: boolean }

type Row = { name: string | null; project_id?: string | null; team_id?: string | null; agent_id?: string | null; pc_id?: string | null; directive_id?: string | null };

/** Each kind's name, and for a request, what it acts on (not who asked). */
const ROW: Readonly<Record<string, string>> = {
  project: 'SELECT name FROM projects WHERE id=?',
  team: 'SELECT name FROM teams WHERE id=?',
  agent: 'SELECT label AS name FROM agents WHERE id=?',
  pc: 'SELECT name FROM machines WHERE id=?',
  directive: 'SELECT title AS name FROM directives WHERE id=?',
  library_item: 'SELECT title AS name FROM library_items WHERE id=?',
  user: 'SELECT COALESCE(display_name, username) AS name FROM admin_users WHERE id=?',
  share: 'SELECT name FROM shares WHERE id=?',
  feedback: 'SELECT title AS name FROM feedback_reports WHERE id=?',
  directive_report: 'SELECT title AS name, directive_id FROM directive_reports WHERE id=?',
  recruit: 'SELECT label AS name, team_id FROM recruit_requests WHERE id=?',
  access_request: 'SELECT resource AS name, agent_id, team_id, machine_id AS pc_id FROM access_requests WHERE id=?',
  onboarding: "SELECT 'from ' || m.name AS name, o.machine_id AS pc_id, o.team_id FROM onboarding_requests o LEFT JOIN machines m ON m.id=o.machine_id WHERE o.id=?",
  pairing: "SELECT 'of ' || m.name AS name, p.machine_id AS pc_id FROM connector_pairings p LEFT JOIN machines m ON m.id=p.machine_id WHERE p.id=?",
};
const RELATED = [['project', 'project_id'], ['team', 'team_id'], ['agent', 'agent_id'], ['pc', 'pc_id'], ['directive', 'directive_id']] as const;
/** The kinds a value may name by its id alone. */
const BY_ID = ['project', 'team', 'agent', 'pc', 'directive', 'user'] as const;

/** What a confirm route's address names, by how its pattern starts; the first match wins. */
const AT: readonly (readonly [string, string])[] = [
  ['/api/projects/:id', 'project'], ['/api/pcs/:id', 'pc'], ['/api/shares/:id', 'share'], ['/api/feedback/:id', 'feedback'],
  ['/api/directive-reports/:id', 'directive_report'], ['/api/onboarding/:id', 'onboarding'], ['/api/recruits/:id', 'recruit'],
  ['/api/requests/:id', 'access_request'], ['/api/pairings/:id', 'pairing'], ['/api/library/:id', 'library_item'],
];
/** Confirm routes that change a setting of the whole hub. */
const SETTINGS: Readonly<Record<string, string>> = {
  'PUT /api/agent-owners/enforcement': 'Agent owner rules',
  'PUT /api/connector/auto-approve': 'Automatic approval of connector versions',
  'POST /api/lockdown': 'Emergency lockdown',
};

const row = (db: Db, kind: string, id: string, definitions: readonly AssistantThing[]): Row | undefined => {
  const sql = ROW[kind] ?? definitions.find((entry) => entry.kind === kind)?.query;
  return sql ? db.prepare(sql).get(id) as unknown as Row | undefined : undefined;
};

/** A list that holds each thing once; one acted on stays marked as such. */
function list() {
  const all = new Map<string, Thing>();
  const add = (t: Thing) => {
    const key = `${t.kind}:${t.id || t.name}`, held = all.get(key);
    if (!held) all.set(key, t);
    else if (t.on) held.on = true;
  };
  return { add, get: () => [...all.values()] };
}

/** The thing and, for a request, what it acts on. */
function addAt(db: Db, add: (t: Thing) => void, kind: string, id: string, definitions: readonly AssistantThing[], fallback: string | null = null): void {
  const x = row(db, kind, id, definitions);
  add({ kind, id, name: x?.name || fallback, on: true });
  for (const [k, column] of RELATED) {
    const ref = x?.[column];
    if (ref) add({ kind: k, id: ref, name: row(db, k, ref, definitions)?.name ?? null, on: true });
  }
}

/** Every id of a known thing among the values, also where it is part of a longer reference ("<team>|<role>"). */
function mentioned(db: Db, value: unknown, add: (kind: string, id: string, name: string) => void, definitions: readonly AssistantThing[], seen = new Set<string>()): void {
  if (typeof value === 'string') {
    for (const id of value.split(/[|:]/)) {
      if (seen.has(id) || !/^[\w-]{4,64}$/.test(id)) continue;
      seen.add(id);
      for (const kind of [...BY_ID, ...definitions.filter((entry) => entry.referenced).map((entry) => entry.kind)]) {
        const name = row(db, kind, id, definitions)?.name;
        if (name) { add(kind, id, name); break; }
      }
    }
  } else if (value && typeof value === 'object') {
    // Who a directive reaches is a list of its own, shown as such.
    for (const [k, v] of Object.entries(value)) if (k !== 'reach') { mentioned(db, k, add, definitions, seen); mentioned(db, v, add, definitions, seen); }
  }
}

/** What a card's call acts on: what its address names, and every thing its body names. */
export function cardThings(db: Db, route: string, url: string, body: unknown, definitions: readonly AssistantThing[] = []): Thing[] {
  const out = list(), u = new URL(url, 'http://hub'), pattern = route.slice(route.indexOf(' ') + 1);
  const p = paramsOf(route, u.pathname);
  const at = [...AT, ...definitions.map(({ prefix, kind }) => [prefix, kind] as const)]
    .find(([start]) => pattern === start || pattern.startsWith(`${start}/`));
  if (at) addAt(db, out.add, at[1], p['id']!, definitions);
  if (SETTINGS[route]) out.add({ kind: 'setting', id: '', name: SETTINGS[route]!, on: true });
  // These are named by what they are: a version number or a path says which.
  if (p['version']) out.add({ kind: 'connector_version', id: '', name: p['version'], on: true });
  if (p['path']) out.add({ kind: 'folder', id: '', name: p['path'], on: true });
  const file = pattern === '/api/vault/files' ? u.searchParams.get('path') : null;
  if (file) out.add({ kind: 'file', id: '', name: file, on: true });
  mentioned(db, body, (kind, id, name) => out.add({ kind, id, name, on: true }), definitions);
  return out.get();
}

/** What a change acts on (its target), and the names behind the ids in its values. */
export function changeThings(db: Db, target: string, before: unknown, after: unknown, definitions: readonly AssistantThing[] = []): Thing[] {
  const out = list(), { kind, id } = auditTarget(target);
  const was = (before ?? {}) as Record<string, unknown>, made = (after ?? {}) as Record<string, unknown>;
  const said = [was['title'], made['title'], made['name'], was['name'], made['key']].find((v): v is string => typeof v === 'string' && v !== '') ?? null;
  if (id === 'new') out.add({ kind, id: '', name: said, on: true });
  else if (ROW[kind]) addAt(db, out.add, kind, id, definitions, said);
  if (target.startsWith('exemption:')) {
    const [, , of, ...ref] = target.split(':'), at = ref.join(':').split('|')[0]!;
    if (ROW[of!]) out.add({ kind: of!, id: at, name: row(db, of!, at, definitions)?.name ?? null, on: true });
  }
  mentioned(db, [before, after], (k, i, name) => out.add({ kind: k, id: i, name }), definitions);
  return out.get();
}

/** What is named now, with the names recorded when the card was made standing in for what is since gone. */
export function withRecorded(now: Thing[], recorded: Thing[]): Thing[] {
  const key = (t: Thing) => `${t.kind}:${t.id || t.name}`, old = new Map(recorded.map((t) => [key(t), t]));
  const out = now.map((t) => ({ ...t, name: t.name ?? old.get(key(t))?.name ?? null }));
  const held = new Set(out.map(key));
  return [...out, ...recorded.filter((t) => !held.has(key(t)))];
}
