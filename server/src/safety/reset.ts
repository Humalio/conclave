/**
 * Operator data reset: wipe the hub's state by part, or all of it.
 *
 * Each part names the rows it owns. Removing them also removes every row that depends on them,
 * following the schema's own foreign keys row by row, so a partial reset never leaves dangling
 * references: resetting PCs removes those PCs' app keys and their logins, not every key.
 * A link the schema declares ON DELETE SET NULL (or SET DEFAULT) is not followed: the row that holds it stays, and the
 * database clears the link. An Inbox idea once completed against a task keeps living after that task is reset.
 * The plan names those cleared links with counts ("2 widget records lose their agent and task"), so the preview shows them before confirming.
 * The plan reports exactly what will go, including rows pulled in from other parts.
 *
 * Never touched: permission templates, the audit trail (append-only by design; each reset is recorded in it) and its horizon,
 * the database-health run history (docs/operations.md), admin accounts and sessions, schema migrations, team role defaults, knowledge-graph budgets, other system settings,
 * and the vault files on disk. For a blank hub including the audit trail, stop it and delete its data folder.
 */
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { ModuleManifest } from '../modules/registry.js';
import type { RetainedModule } from '../modules/moduleData.js';

export interface ResetPart { key: string; label: string; detail: string; seeds: { table: string; where?: string }[] }

const ALL = (tables: string[]) => tables.map((table) => ({ table }));
export const RESET_PARTS: ResetPart[] = [
  { key: 'activity', label: 'Activity logs', detail: 'Tool calls, file access log, sign-in events, alerts and rate-limit counters. The audit trail is kept.',
    seeds: [...ALL(['authentication_events', 'tool_invocations', 'resource_access_events', 'security_alerts', 'usage_counters', 'db_health_counts']), ...['audit_hourly', 'audit_hourly_cursor', 'audit_hourly_totals', 'audit_hourly_leaders'].map((table) => ({ table, where: "stream IN ('calls','access')" }))] },
  { key: 'conversations', label: 'Conversations', detail: 'Direct and group chats with their messages.',
    seeds: ALL(['rooms', 'room_memberships', 'messages', 'message_delivery_cursors', 'message_ack_snapshots']) },
  { key: 'teams', label: 'Teams and tasks', detail: 'Teams, members, roles, task boards, work queues, decisions, team rooms and project blueprints.',
    seeds: [...ALL(['teams', 'team_members', 'team_roles', 'tasks', 'task_events', 'work_items', 'decisions', 'projects', 'bp_items', 'bp_links', 'bp_revisions', 'bp_events', 'bp_proposals', 'bp_report_requests', 'team_dynamics', 'team_dynamic_models']), { table: 'rooms', where: "kind='team'" }] },
  { key: 'agents', label: 'Agents, keys and permissions', detail: 'Agents, session and app keys, logins, rules and versions, links, notices, access requests and temporary grants, and the Assistant role with its requests, changes and cards.',
    // Only key policies: their rules and versions follow through foreign keys. Permission templates are configuration and stay.
    seeds: [...ALL(['agents', 'credentials', 'key_tombstones', 'session_tokens', 'agent_links', 'agent_notices', 'access_requests', 'temporary_grants', 'directive_acks', 'directive_reports', 'assistant_roles', 'assistant_requests', 'assistant_replies', 'assistant_changes', 'assistant_cards', 'assistant_reads']), { table: 'permission_policies', where: "kind='credential'" }, { table: 'system_settings', where: "key LIKE 'chief_of_staff.%'" }] },
  { key: 'devices', label: 'PCs and bridges', detail: 'Registered PCs, bridge pairings, setup codes and approved folders, with the app keys issued to them.',
    seeds: ALL(['machines', 'machine_folders', 'bridge_keys', 'setup_keys']) },
  { key: 'shares', label: 'Shares and transfers', detail: 'Shares with their versions, recipients and feedback, promotions, and file transfer channels.',
    seeds: ALL(['shares', 'share_versions', 'share_recipients', 'share_feedback', 'share_promotions', 'data_channels']) },
  { key: 'vault', label: 'Vault history and index', detail: 'File index, revisions, conflicts, pending writes and the knowledge graph. Notes on disk stay; the hub rescans them on start.',
    seeds: [...ALL(['files', 'file_revisions', 'file_conflicts', 'write_intents']), ...['audit_hourly', 'audit_hourly_cursor', 'audit_hourly_totals', 'audit_hourly_leaders'].map((table) => ({ table, where: "stream='revisions'" })), { table: 'system_settings', where: "key LIKE 'vault.%'" }] },
  { key: 'feedback', label: 'Agent feedback', detail: 'Reports agents filed about the hub, their entries, evidence and history.',
    seeds: ALL(['feedback_reports', 'feedback_entries', 'feedback_links', 'feedback_calls', 'feedback_history', 'feedback_requests', 'feedback_hints', 'feedback_task_links']) },
  { key: 'lockdown', label: 'Lockdown switches', detail: 'Every active lockdown: paused writes, frozen vault, locked agents, PCs and teams.',
    seeds: [{ table: 'system_settings', where: "key LIKE 'emergency.%'" }] },
];
export const KEEP = new Set(['audit_events', 'audit_horizon', 'db_health_runs', 'admin_users', 'admin_sessions', 'schema_migrations', 'team_role_defaults', 'kg_budgets']);

export interface ResetPlan {
  parts: string[];
  /** Parts not selected that still lose rows because those rows depend on what is being removed. */
  implied: string[];
  byPart: { key: string; label: string; rows: number; selected: boolean }[];
  tables: Record<string, number>;
  /** The same counts with the part each table is charged to, so a preview can show what a part's number is made of. */
  byTable: { table: string; part: string; rows: number }[];
  total: number;
  /** Modules that are not loaded whose kept data this reset removes with its part, with the rows each loses. */
  retained?: { id: string; name: string; rows: number }[];
  /** Records this reset keeps but whose links to removed rows the database clears (ON DELETE SET NULL), per table. */
  cleared?: ClearedLinks[];
}

/** Kept records of one table that lose links: `links` names what they lose ("agent", "task"); `text` is the preview line. */
export interface ClearedLinks { table: string; rows: number; links: string[]; text: string }

/** What a link to a row of a core table is called in the preview; other tables use a module's resetNames, or their own name. */
const LINK_NOUNS: Record<string, string> = {
  agents: 'agent', tasks: 'task', teams: 'team', credentials: 'key', machines: 'PC', projects: 'project', rooms: 'room', messages: 'message',
  shares: 'share', files: 'file', session_tokens: 'login', decisions: 'decision', work_items: 'work item', bp_items: 'blueprint item',
};
const listing = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

/** A foreign key pointing at a table. `clears`: ON DELETE SET NULL or SET DEFAULT, so removing the parent clears the link instead of removing the child. */
export type Fk = { child: string; from: string[]; to: string[]; clears?: true };

export class Reset {
  private kgTables: string[];
  private tables: Set<string>;
  private children = new Map<string, Fk[]>();

  /** `retained`: modules that are not loaded but whose data the database keeps; their tables follow their reset part like a loaded module's. */
  constructor(private db: Db, private modules: readonly (Pick<ModuleManifest, 'resetPart' | 'tables'> & Partial<Pick<ModuleManifest, 'resetNames'>>)[] = [], private retained: readonly RetainedModule[] = []) {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
    this.tables = new Set(tables);
    this.kgTables = tables.filter((t) => t.startsWith('kg_') && !KEEP.has(t));
    for (const child of tables) {
      const rows = db.prepare(`PRAGMA foreign_key_list("${child}")`).all() as { id: number; table: string; from: string; to: string | null; on_delete: string }[];
      const byId = new Map<number, { table: string; from: string[]; to: (string | null)[]; clears: boolean }>();
      for (const r of rows) { const f = byId.get(r.id) ?? { table: r.table, from: [], to: [], clears: /^SET (NULL|DEFAULT)$/i.test(r.on_delete) }; f.from.push(r.from); f.to.push(r.to); byId.set(r.id, f); }
      for (const f of byId.values()) {
        const to = f.to.every((c) => c) ? (f.to as string[]) : this.pk(f.table);
        const list = this.children.get(f.table) ?? [];
        list.push({ child, from: f.from, to, ...(f.clears ? { clears: true as const } : {}) });
        this.children.set(f.table, list);
      }
    }
  }

  private pk(table: string): string[] {
    return (this.db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[]).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  }

  private seedsOf(part: ResetPart): { table: string; where?: string }[] {
    const extra = [...this.modules, ...this.retained].flatMap((module) => module.resetPart === part.key ? module.tables : []);
    if (part.key === 'vault') extra.push(...this.kgTables);
    return [...part.seeds, ...ALL(extra)].filter(({ table }) => this.tables.has(table) && !KEEP.has(table));
  }

  static normalize(parts: string[]): string[] {
    const keys = parts.includes('all') ? RESET_PARTS.map((p) => p.key) : parts;
    const bad = keys.filter((k) => !RESET_PARTS.some((p) => p.key === k));
    if (bad.length) throw new Error(`unknown reset part: ${bad.join(', ')}`);
    if (!keys.length) throw new Error('choose at least one part to reset');
    return RESET_PARTS.map((p) => p.key).filter((k) => keys.includes(k));
  }

  /** The foreign keys that point at a table: each child table with its columns (database-health rules guard on them). */
  childrenOf(table: string): Fk[] { return this.children.get(table) ?? []; }

  private mark(parts: string[]): Map<string, number> {
    return this.walk(RESET_PARTS.filter((p) => parts.includes(p.key)).flatMap((p) => this.seedsOf(p)));
  }

  /**
   * Mark the seed rows in temp tables, then follow foreign keys from removed rows to their dependants. Read inside a
   * transaction; `deleteMarked` then removes exactly what was counted. Also used by the database-health rules.
   */
  walk(seeds: { table: string; where?: string }[]): Map<string, number> {
    const marked = new Set<string>();
    const ensure = (t: string) => { if (!marked.has(t)) { this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS "_rs_${t}"(rid INTEGER PRIMARY KEY); DELETE FROM "_rs_${t}";`); marked.add(t); } };
    for (const s of seeds) { ensure(s.table); this.db.exec(`INSERT OR IGNORE INTO "_rs_${s.table}" SELECT rowid FROM "${s.table}"${s.where ? ` WHERE ${s.where}` : ''}`); }
    for (let grew = true; grew;) {
      grew = false;
      for (const parent of [...marked]) {
        for (const fk of this.children.get(parent) ?? []) {
          if (KEEP.has(fk.child) || fk.clears) continue; // a SET NULL link is cleared by the delete, not followed
          ensure(fk.child);
          const cols = (c: string[]) => (c.length === 1 ? `"${c[0]}"` : `(${c.map((x) => `"${x}"`).join(',')})`);
          const changes = Number(this.db.prepare(`INSERT OR IGNORE INTO "_rs_${fk.child}" SELECT rowid FROM "${fk.child}" WHERE ${cols(fk.from)} IN (SELECT ${fk.to.map((x) => `"${x}"`).join(',')} FROM "${parent}" WHERE rowid IN (SELECT rid FROM "_rs_${parent}"))`).run().changes);
          if (changes > 0) grew = true;
        }
      }
    }
    const counts = new Map<string, number>();
    for (const t of marked) counts.set(t, (this.db.prepare(`SELECT COUNT(*) n FROM "_rs_${t}"`).get() as { n: number }).n);
    return counts;
  }

  /** A table's name in the preview, singular and plural: a loaded module's resetNames, a module that is not loaded by its name, or the table's own. */
  private nameOf(table: string): readonly [string, string] {
    const named = this.modules.find((m) => m.resetNames?.[table])?.resetNames?.[table];
    if (named) return named;
    const kept = this.retained.find((m) => m.tables.includes(table));
    if (kept) return [`record of ${kept.name}`, `records of ${kept.name}`];
    const t = table.replace(/_/g, ' ');
    return [`${t} record`, `${t} records`];
  }

  /**
   * Kept rows that point at marked rows through a link the database clears (ON DELETE SET NULL or SET DEFAULT), per child
   * table, with what they lose. Read while the walk's temp tables hold the marked rows, before anything is deleted.
   */
  private clearedLinks(counts: Map<string, number>): ClearedLinks[] {
    type Link = { parent: string; from: string[]; to: string[] };
    const byChild = new Map<string, Link[]>();
    for (const [parent, n] of counts) {
      if (!n) continue;
      for (const fk of this.children.get(parent) ?? []) if (fk.clears) byChild.set(fk.child, [...(byChild.get(fk.child) ?? []), { parent, from: fk.from, to: fk.to }]);
    }
    const cols = (c: string[]) => (c.length === 1 ? `"${c[0]}"` : `(${c.map((x) => `"${x}"`).join(',')})`);
    const hit = (l: Link) => `${cols(l.from)} IN (SELECT ${l.to.map((x) => `"${x}"`).join(',')} FROM "${l.parent}" WHERE rowid IN (SELECT rid FROM "_rs_${l.parent}"))`;
    const out: ClearedLinks[] = [];
    for (const [child, links] of byChild) {
      const kept = counts.has(child) ? ` AND rowid NOT IN (SELECT rid FROM "_rs_${child}")` : '';
      const rows = (this.db.prepare(`SELECT COUNT(*) n FROM "${child}" WHERE (${links.map(hit).join(' OR ')})${kept}`).get() as { n: number }).n;
      if (!rows) continue;
      // What the records lose, in the order of the child's columns, each named once.
      const order = new Map((this.db.prepare(`PRAGMA table_info("${child}")`).all() as { cid: number; name: string }[]).map((c) => [c.name, c.cid]));
      const nouns = [...new Set(links.filter((l) => this.db.prepare(`SELECT 1 FROM "${child}" WHERE ${hit(l)}${kept} LIMIT 1`).get())
        .sort((a, b) => (order.get(a.from[0]!) ?? 0) - (order.get(b.from[0]!) ?? 0))
        .map((l) => LINK_NOUNS[l.parent] ?? this.nameOf(l.parent)[0]))];
      const [one, many] = this.nameOf(child);
      out.push({ table: child, rows, links: nouns, text: `${rows.toLocaleString('en')} ${rows === 1 ? `${one} loses its` : `${many} lose their`} ${listing(nouns)}` });
    }
    return out.sort((a, b) => b.rows - a.rows || a.table.localeCompare(b.table));
  }

  private ownerOf(table: string): string | null {
    return RESET_PARTS.find((part) => this.seedsOf(part).some((s) => s.table === table))?.key ?? null;
  }

  private summarize(parts: string[], counts: Map<string, number>, cleared: ClearedLinks[]): ResetPlan {
    const byPart = new Map<string, number>();
    const tables: Record<string, number> = {};
    const byTable: ResetPlan['byTable'] = [];
    let total = 0;
    for (const [t, n] of counts) {
      if (!n) continue;
      tables[t] = n; total += n;
      // A table seeded by a selected part counts there; otherwise it is charged to the part that owns it.
      const owner = RESET_PARTS.find((p) => parts.includes(p.key) && this.seedsOf(p).some((s) => s.table === t))?.key ?? this.ownerOf(t) ?? 'other';
      byPart.set(owner, (byPart.get(owner) ?? 0) + n);
      byTable.push({ table: t, part: owner, rows: n });
    }
    byTable.sort((a, b) => b.rows - a.rows);
    const kept = this.retained.map((m) => ({ id: m.id, name: m.name, rows: m.tables.reduce((n, t) => n + (tables[t] ?? 0), 0) })).filter((m) => m.rows);
    return {
      parts,
      implied: [...byPart.keys()].filter((k) => !parts.includes(k)),
      byPart: [...RESET_PARTS.map((p) => ({ key: p.key, label: p.label, rows: byPart.get(p.key) ?? 0, selected: parts.includes(p.key) })),
        ...(byPart.has('other') ? [{ key: 'other', label: 'Other linked records', rows: byPart.get('other')!, selected: false }] : [])],
      tables, byTable, total, ...(kept.length ? { retained: kept } : {}), ...(cleared.length ? { cleared } : {}),
    };
  }

  /** Delete the rows a walk marked; foreign keys are checked at the end, so the caller's transaction rolls back on a dangling one. */
  deleteMarked(counts: Map<string, number>, what: string): void {
    this.db.exec('PRAGMA defer_foreign_keys=ON');
    for (const [t, n] of counts) if (n) this.db.exec(`DELETE FROM "${t}" WHERE rowid IN (SELECT rid FROM "_rs_${t}")`);
    const broken = this.db.prepare('PRAGMA foreign_key_check').all();
    if (broken.length) throw new Error(`${what} would leave ${broken.length} dangling references; nothing was changed`);
  }

  /** What a reset of these parts would remove. Nothing changes. */
  plan(requested: string[]): ResetPlan {
    const parts = Reset.normalize(requested);
    return tx(this.db, () => { const counts = this.mark(parts); return this.summarize(parts, counts, this.clearedLinks(counts)); });
  }

  /** Remove the rows in one transaction; foreign keys are checked at commit. */
  run(requested: string[]): ResetPlan {
    const parts = Reset.normalize(requested);
    return tx(this.db, () => {
      this.db.exec('PRAGMA defer_foreign_keys=ON');
      const counts = this.mark(parts);
      const cleared = this.clearedLinks(counts);
      this.deleteMarked(counts, 'reset');
      return this.summarize(parts, counts, cleared);
    });
  }
}
