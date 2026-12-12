/**
 * Deleting a project that holds nothing (docs/blueprint.md §3, "Deleting a project"). holds() lists what still holds a project:
 * its teams, Blueprint items (papers included), proposals, sub-projects, agents labelled with its name or key, task history,
 * decisions, ideas, skills, skill suggestions, restore records, active rules written for it and rules kept off it (both name it
 * by id without a database link), and files in its vault folders (its assigned folders, Projects/<name>/ and Projects/<KEY>/). remove() deletes an empty project in one
 * transaction; the rows that hang only on it (keywords, grants, rules, settings, Blueprint history) go with it through their
 * foreign keys. The caller writes the backup first and audits.
 */
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { tx, type Db } from '../db/db.js';
import type { ModuleManifest } from '../modules/registry.js';
import { KeyError } from '../keys/keys.js';

export interface ProjectHold { what: string; count: number; label: string }
export interface ProjectHolds { deletable: boolean; holds: ProjectHold[]; text: string }

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const CORE_PROJECT_REFERENCES = new Set(['teams', 'projects', 'task_events', 'decisions', 'bp_restores']);
/** "a", "a and b", "a, b and c". */
export const listText = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** What may hold a project: the count query (?1 the project's id, ?2 its name, ?3 its key) and its words. */
const HOLDERS: { what: string; sql: string; one: string; many?: string }[] = [
  { what: 'repository_versions', sql: 'SELECT COUNT(*) n FROM repository_bundles WHERE project_id=?', one: 'saved repository version' },
  { what: 'teams', sql: 'SELECT COUNT(*) n FROM teams WHERE project_id=?', one: 'team' },
  { what: 'items', sql: 'SELECT COUNT(*) n FROM bp_items WHERE project_id=?', one: 'Blueprint item' },
  { what: 'proposals', sql: 'SELECT COUNT(*) n FROM bp_proposals WHERE project_id=?', one: 'proposal' },
  { what: 'subprojects', sql: 'SELECT COUNT(*) n FROM projects WHERE parent_id=?', one: 'project in its ecosystem', many: 'projects in its ecosystem' },
  // An agent's project label names the project by name or key, ignoring case and outer spaces (as moving a team reads it).
  { what: 'agents', sql: 'SELECT COUNT(*) n FROM agents WHERE lower(trim(project)) IN (lower(trim(?2)), lower(trim(?3)))', one: 'agent' },
  { what: 'task_history', sql: 'SELECT COUNT(DISTINCT task_id) n FROM task_events WHERE project_id=?', one: 'task in its history', many: 'tasks in its history' },
  { what: 'decisions', sql: 'SELECT COUNT(*) n FROM decisions WHERE project_id=?', one: 'decision' },
  { what: 'budget_expenses', sql: "SELECT COALESCE(SUM(json_array_length(plan,'$.expenses')),0) n FROM project_budgets WHERE project_id=?", one: 'budget expense' },
  // Optional module data is checked at this same point in the hold list.
  { what: 'restores', sql: 'SELECT COUNT(*) n FROM bp_restores WHERE project_id=?', one: 'Blueprint restore', many: 'Blueprint restores' },
  { what: 'rules', sql: "SELECT COUNT(*) n FROM directives WHERE status='active' AND scope_kind='project' AND scope_ref=?", one: 'project rule' },
  { what: 'rules_kept_off', sql: "SELECT COUNT(*) n FROM directive_exemptions WHERE removed_at IS NULL AND target_kind='project' AND target_ref=?", one: 'rule kept off it', many: 'rules kept off it' },
];

/** Whether a folder holds a file anywhere below it; stops at the first one (the hold says "files", not how many). */
function hasFile(dir: string): boolean {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() || (e.isDirectory() && hasFile(join(dir, e.name)))) return true;
  }
  return false;
}

interface Row { id: string; key: string; name: string; vault_roots: string }

export class ProjectDelete {
  constructor(private readonly db: Db, private readonly vaultDir?: string, private readonly modules: readonly ModuleManifest[] = []) {}

  private retainedHolds(id: string): ProjectHold[] {
    // A constraint to the project still protects its owner’s rows even without that owner’s code.
    const relations = this.db.prepare(`SELECT s.name, fk."from" AS column_name FROM sqlite_schema s, pragma_foreign_key_list(s.name) fk
      WHERE s.type='table' AND fk."table"='projects' AND fk."to"='id' AND fk.on_delete IN ('RESTRICT','NO ACTION')
      ORDER BY s.name, fk.id`).all() as { name: string; column_name: string }[];
    const names = new Map(this.modules.flatMap((module) => Object.entries(module.projectStorage?.names ?? {})));
    const holds: ProjectHold[] = [];
    const columnsByTable = new Map<string, string[]>();
    for (const relation of relations) {
      if (CORE_PROJECT_REFERENCES.has(relation.name)) continue;
      const columns = columnsByTable.get(relation.name) ?? [];
      columns.push(relation.column_name);
      columnsByTable.set(relation.name, columns);
    }
    for (const [table, columns] of columnsByTable) {
      if (this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='source_project_id'").get(table)) columns.push('source_project_id');
      const { n } = this.db.prepare(`SELECT COUNT(*) n FROM ${ident(table)} WHERE ${columns.map((column) => ident(column) + '=?1').join(' OR ')}`).get(id) as { n: number };
      if (n) holds.push({ what: table, count: n, label: plural(n, ...(names.get(table) ?? ['retained record', 'retained records'] as const)) });
    }
    return holds;
  }

  private row(id: string): Row {
    const p = this.db.prepare('SELECT id, key, name, vault_roots FROM projects WHERE id=?').get(id) as Row | undefined;
    if (!p) throw new KeyError('not_found', 'project not found');
    return p;
  }

  /** The project's vault folders on disk: its assigned roots, Projects/<name>/ and Projects/<KEY>/ (docs/vault.md), only inside the vault. */
  private folders(p: Row): string[] {
    if (!this.vaultDir) return [];
    let roots: string[] = [];
    try { roots = JSON.parse(p.vault_roots) as string[]; } catch { roots = []; }
    roots = [...roots, `/Projects/${p.name}/`, `/Projects/${p.key}/`];
    const base = resolve(this.vaultDir);
    return [...new Set(roots.map((r) => resolve(base, '.' + '/' + r.replace(/^\/+/, ''))).filter((d) => { const rel = relative(base, d); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); }))];
  }

  holds(id: string): ProjectHolds {
    const p = this.row(id);
    const holds: ProjectHold[] = [];
    for (const h of HOLDERS) {
      if (h.what === 'restores') holds.push(...this.retainedHolds(p.id));
      const n = (this.db.prepare(h.sql).get(...[p.id, p.name, p.key].slice(0, h.sql.includes('?3') ? 3 : 1)) as { n: number }).n;
      if (n) holds.push({ what: h.what, count: n, label: plural(n, h.one, h.many) });
    }
    if (this.folders(p).some((d) => existsSync(d) && hasFile(d))) holds.push({ what: 'vault_files', count: 1, label: 'files in its vault folder' });
    return { deletable: !holds.length, holds, text: listText(holds.map((h) => h.label)) };
  }

  /** Refused unless the project holds nothing (checked again inside the transaction). */
  check(id: string): Row & ProjectHolds {
    const p = this.row(id), h = this.holds(id);
    if (!h.deletable) throw new KeyError('invalid_state', `${p.name} can't be deleted: it holds ${h.text}. Close it instead.`);
    return { ...p, ...h };
  }

  /** Deletes an empty project and what hangs only on it; refuses one that came to hold something meanwhile. */
  remove(id: string): { id: string; key: string; name: string } {
    return tx(this.db, () => {
      const p = this.check(id);
      for (const module of this.modules) module.projectStorage?.beforeDelete?.(this.db, id);
      this.db.prepare('DELETE FROM team_dynamics WHERE project_id=?').run(id);
      this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
      return { id: p.id, key: p.key, name: p.name };
    });
  }
}
