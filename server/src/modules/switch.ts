/**
 * Switching modules on and off (modules design, M2): the stored state (hub_modules, 0174), the preview, the switch with
 * its audit event and agent notices, and sub-feature settings. The admin routes (admin/modulesApi.ts) put the 2FA
 * re-check in front of every change.
 *
 * Off: the module's tools leave every agent's list on its next turn (the tools digest, docs/mcp.md "When the list
 * changes"), its routes answer 404 module_disabled, its console nav and screens go, and its jobs stop unless they protect
 * data. Its tables are not touched. On: everything comes back as it was, with the data.
 */
import type { Db } from '../db/db.js';
import { hasOtherAccounts } from '../admin/operatorSeat.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { InFlight, ModuleId, ModuleRegistry, RefusedModule, SettingSpec } from './registry.js';

/** How far back the preview looks for agents that use a module's tools. */
export const USE_WINDOW_MS = 7 * 24 * 3600_000;

interface Row { id: string; enabled: number; settings: string; updated_at: number; updated_by: string | null }

/**
 * The modules a stored state turns on: every module with enabled=1 or without a row (except one that is off by default).
 * A module whose dependency is off is left off too (a state that can't be stored through the switch, but a hand-edited or
 * older database might hold it).
 */
export function storedModules(db: Db, all: readonly { id: ModuleId; dependsOn: ModuleId[]; offByDefault?: boolean }[]): ModuleId[] {
  const stored = new Map((db.prepare('SELECT id, enabled FROM hub_modules').all() as { id: string; enabled: number }[]).map((r) => [r.id, r.enabled !== 0]));
  const on = new Set(all.filter((m) => stored.get(m.id) ?? !m.offByDefault).map((m) => m.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const m of all) if (on.has(m.id) && m.dependsOn.some((d) => !on.has(d))) { on.delete(m.id); changed = true; }
  }
  return all.map((m) => m.id).filter((id) => on.has(id));
}

export interface SettingsPreview {
  module: { id: ModuleId; name: string; on: boolean };
  changes: { key: string; label: string; from: unknown; to: unknown }[];
  tools_off: string[]; tools_on: string[]; screens_off: string[]; screens_on: string[]; routes_off: string[]; routes_on: string[];
  agents: { id: string; label: string; calls: number }[];
  data: string;
}

export interface ModulePreview {
  module: { id: ModuleId; name: string; on: boolean };
  /** What the switch would do: enable, disable, or nothing (already in that state). */
  change: 'enable' | 'disable' | 'none';
  /** Whether it may go ahead now; refusal says why not, naming the module or the work that blocks it. */
  allowed: boolean;
  refusal: string | null;
  /** The agent tools that leave (or come back to) the list. */
  tools: string[];
  /** The console's nav entries and screens that go (or come back). */
  nav: { id: string; label: string }[];
  screens: string[];
  /** Agents that called those tools in the last 7 days, most calls first: they get a notice when it goes off. */
  agents: { id: string; label: string; calls: number }[];
  /** Work in flight: switching off is refused while any count is above zero. */
  in_flight: InFlight[];
  /** The module's background jobs, and whether each keeps running while it is off (a job that protects data does). */
  jobs: { id: string; title: string; keeps_running: boolean }[];
  /** Its tables are kept as they are, either way. */
  data: string;
}

/** A module for its details panel: the state, what it adds (tools with a line each, screens), how much data it holds, and who used it. */
export interface ModuleDetail extends ModuleState {
  tools: { name: string; line: string }[];
  nav: { id: string; label: string }[];
  screens: string[];
  records: number;
  jobs: { id: string; title: string; keeps_running: boolean }[];
  /** Agents that called its tools in the last 7 days, most calls first. */
  agents: { id: string; label: string; calls: number }[];
}

export interface ModuleState { /** Only on a module loaded from the folder (docs/architecture.md, "What is shown"). */ folder?: { module_api: number; hash: string }; tool_count: number; id: ModuleId; name: string; summary: string; version: string; on: boolean; depends_on: ModuleId[]; settings: Record<string, unknown>; setting_specs: Record<string, SettingSpec>; updated_at: number | null; updated_by: string | null }

export interface ModuleSwitchDeps {
  db: Db;
  audit: Audit;
  modules: ModuleRegistry;
  /** Posts an agent notice (Keys.notify). */
  notify(agentId: string, kind: string, body: string): void;
  /** Builds one MCP server (with a stub credential: the build must never read it) so the registry knows every module's tool names, when no agent has called yet. */
  probeTools?: () => void;
  /** Runs after a module went on or off (app.ts starts or stops its jobs). */
  onSwitch?: (id: ModuleId, on: boolean) => void;
}

export class ModuleSwitch {
  constructor(private d: ModuleSwitchDeps) { this.applySettings(); }

  /** Loads every module's stored settings into the registry (at start). */
  applySettings(): void { for (const m of this.d.modules.all) this.d.modules.setValues(m.id, this.settings(m.id)); }

  private row(id: ModuleId): Row | undefined { return this.d.db.prepare('SELECT * FROM hub_modules WHERE id=?').get(id) as Row | undefined; }
  private must(id: string) {
    const m = this.d.modules.module(id);
    if (!m) throw new KeyError('not_found', `There is no module ${id}.`);
    return m;
  }
  ensureTools(): void { if (!this.d.modules.mcpTools) this.d.probeTools?.(); }
  private toolsOf(id: ModuleId): string[] {
    this.ensureTools();
    return this.d.modules.toolsOf(id);
  }

  /** Every module with its state and settings, in mount order. */
  list(): ModuleState[] { return this.d.modules.all.map((m) => this.state(m.id)); }
  /** The modules the hub would not load from the folder, each with why. */
  refused(): RefusedModule[] { return [...this.d.modules.refused]; }
  state(id: string): ModuleState {
    const m = this.must(id), r = this.row(m.id);
    const from = this.d.modules.sources.get(m.id);
    return { ...(from ? { folder: { module_api: m.moduleApi, hash: from.hash } } : {}), tool_count: this.toolsOf(m.id).length, id: m.id, name: m.name, summary: m.summary, version: m.version, on: this.d.modules.isOn(m.id), depends_on: [...m.dependsOn], settings: this.settings(m.id), setting_specs: m.settings, updated_at: r?.updated_at ?? null, updated_by: r?.updated_by ?? null };
  }
  /** One module for the details panel. */
  detail(id: string): ModuleDetail {
    const m = this.must(id), tools = this.toolsOf(m.id);
    return { ...this.state(m.id), tools: tools.map((name) => ({ name, line: this.d.modules.toolLine(name) })), nav: m.console.nav.map((n) => ({ ...n })), screens: [...m.console.screens],
      records: this.records(m.tables), jobs: m.jobs.map((j) => ({ id: j.id, title: j.title, keeps_running: !!j.protectsData })), agents: this.agentsUsing(tools) };
  }
  private agentsUsing(tools: string[]): { id: string; label: string; calls: number }[] {
    if (!tools.length) return [];
    return this.d.db.prepare(`SELECT t.agent_id id, a.label, COUNT(*) calls FROM tool_invocations t JOIN agents a ON a.id=t.agent_id
      WHERE t.created_at>? AND t.tool IN (${tools.map(() => '?').join(',')}) GROUP BY t.agent_id ORDER BY calls DESC, a.label`).all(Date.now() - USE_WINDOW_MS, ...tools) as { id: string; label: string; calls: number }[];
  }
  /** Rows in a module's tables ("prefix_*" for a family): its data, as a record count. */
  private records(tables: string[]): number {
    const have = (this.d.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    const names = new Set(tables.flatMap((t) => (t.endsWith('*') ? have.filter((n) => n.startsWith(t.slice(0, -1))) : have.includes(t) ? [t] : [])));
    let n = 0;
    for (const t of names) n += (this.d.db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get() as { n: number }).n;
    return n;
  }
  /** A module's settings: the stored values over the defaults, for the settings it declares. */
  settings(id: ModuleId): Record<string, unknown> {
    const m = this.must(id), r = this.row(id);
    let stored: Record<string, unknown> = {};
    try { stored = r ? JSON.parse(r.settings) as Record<string, unknown> : {}; } catch { /* unreadable: defaults */ }
    return Object.fromEntries(Object.entries(m.settings).map(([k, s]) => [k, typeof stored[k] === typeof s.default ? stored[k] : s.default]));
  }

  /** What switching this module to this state would do, and whether it may. Reads only. */
  preview(id: string, on: boolean): ModulePreview {
    const m = this.must(id), now = this.d.modules.isOn(m.id);
    const change = on === now ? 'none' : on ? 'enable' : 'disable';
    const tools = this.toolsOf(m.id);
    const agents = change === 'disable' ? this.agentsUsing(tools) : [];
    const inFlight = change === 'disable' ? (m.inFlight?.(this.d.db) ?? []) : [];
    const busy = inFlight.filter((f) => f.count > 0);
    // Only the account module serves accounts besides the operator's, so it stays on while the hub holds one.
    const serving = change === 'disable' && m.accounts && hasOtherAccounts(this.d.db)
      ? `${m.name} can't go off while the hub has accounts besides the operator's (members, external people or other administrators): they could no longer sign in.` : null;
    const refusal = change === 'none' ? null : this.d.modules.refusal(m.id, on) ?? serving
      ?? (busy.length ? `${m.name} has work in flight: ${busy.map((f) => `${f.count} ${f.label}`).join(', ')}. Let it finish or end it first.` : null);
    return {
      module: { id: m.id, name: m.name, on: now }, change, allowed: change !== 'none' && !refusal, refusal,
      tools, nav: m.console.nav.map((n) => ({ ...n })), screens: [...m.console.screens], agents, in_flight: inFlight,
      jobs: m.jobs.map((j) => ({ id: j.id, title: j.title, keeps_running: !!j.protectsData })),
      data: `${m.name}'s data is kept as it is: nothing is deleted, and it is all there again when the module is back on.`,
    };
  }

  /** Switches one module after the caller authorizes the change, then audits it and tells the affected agents. */
  set(id: string, on: boolean, actor: Actor): { module: ModuleState; preview: ModulePreview } {
    const pre = this.preview(id, on), m = this.must(id);
    if (pre.change === 'none') throw new KeyError('invalid_state', `${m.name} is already ${on ? 'on' : 'off'}.`);
    if (pre.refusal) throw new KeyError('invalid_state', pre.refusal);
    const now = Date.now(), by = actor.id ?? actor.kind;
    // The stored row first: if the write fails, the running registry still matches what a restart would build.
    this.d.db.prepare(`INSERT INTO hub_modules(id,enabled,settings,updated_at,updated_by) VALUES (?,?,'{}',?,?)
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at, updated_by=excluded.updated_by`).run(m.id, on ? 1 : 0, now, by);
    this.d.modules.set(m.id, on);
    try { this.d.onSwitch?.(m.id, on); } catch (e) { console.error('module switch: jobs', e); }
    this.d.audit.event(actor, on ? 'module.enable' : 'module.disable', { kind: 'module', id: m.id },
      { module: m.name, tools: pre.tools.length, screens: pre.screens, agents: pre.agents.length });
    // The tool list refreshes by itself on each agent's next turn; the notice says why tools went or came back.
    const toolText = pre.tools.length ? ` Its tools (${pre.tools.join(', ')})` : ' Its tools';
    const body = on
      ? `The administrator turned the ${m.name} module on.${toolText} are back in your list from your next turn.`
      : `The administrator turned the ${m.name} module off.${toolText} are gone from your list from your next turn; its data is kept. Don't work around it: tell your coordinator if your task needs it.`;
    const notified = on ? this.recentAgents() : pre.agents.map((a) => a.id);
    for (const a of notified) { try { this.d.notify(a, 'module_changed', body); } catch { /* a notice never blocks the switch */ } }
    return { module: this.state(m.id), preview: pre };
  }

  /** Agents that called any tool in the last 7 days: told when a module comes back. */
  private recentAgents(): string[] {
    return (this.d.db.prepare('SELECT DISTINCT agent_id FROM tool_invocations WHERE created_at>? AND agent_id IS NOT NULL').all(Date.now() - USE_WINDOW_MS) as { agent_id: string }[]).map((r) => r.agent_id);
  }

  /** What a settings change would do: each changed setting, the tools, routes and screens that leave or return, and the agents told. */
  previewSettings(id: string, values: Record<string, unknown>): SettingsPreview {
    const m = this.must(id), now = this.settings(m.id), specs = m.settings;
    const changes: SettingsPreview['changes'] = [];
    for (const [k, v] of Object.entries(values)) {
      const s = specs[k];
      if (!s) throw new KeyError('invalid_argument', Object.keys(specs).length ? `${m.name} has no setting ${k}. Its settings: ${Object.keys(specs).join(', ')}.` : `${m.name} has no settings.`);
      if (typeof v !== (s.type === 'bool' ? 'boolean' : s.type)) throw new KeyError('invalid_argument', `${m.name}'s setting ${k} is a ${s.type === 'bool' ? 'yes or no' : s.type}.`);
      if (now[k] !== v) changes.push({ key: k, label: s.label, from: now[k], to: v });
    }
    const goes = changes.filter((c) => c.to === false), comes = changes.filter((c) => c.to === true && c.from === false);
    const names = (cs: typeof changes, f: (s: SettingSpec) => string[] | undefined) => cs.flatMap((c) => f(specs[c.key]!) ?? []);
    const tools_off = names(goes, (s) => s.tools), tools_on = names(comes, (s) => s.tools);
    return { module: { id: m.id, name: m.name, on: this.d.modules.isOn(m.id) }, changes, tools_off, tools_on,
      screens_off: [...names(goes, (s) => s.screens), ...names(goes, (s) => s.nav)], screens_on: [...names(comes, (s) => s.screens), ...names(comes, (s) => s.nav)],
      routes_off: names(goes, (s) => s.routes), routes_on: names(comes, (s) => s.routes),
      agents: this.agentsUsing(tools_off), data: 'Nothing is deleted: the data stays as it is.' };
  }

  /** Changes a module's sub-feature settings (after the caller's 2FA re-check). Only declared settings of their type. */
  configure(id: string, values: Record<string, unknown>, actor: Actor): ModuleState {
    const m = this.must(id), specs = m.settings;
    const keys = Object.keys(values);
    if (!keys.length) throw new KeyError('invalid_argument', 'Name at least one setting to change.');
    for (const k of keys) {
      const s = specs[k];
      if (!s) throw new KeyError('invalid_argument', Object.keys(specs).length ? `${m.name} has no setting ${k}. Its settings: ${Object.keys(specs).join(', ')}.` : `${m.name} has no settings.`);
      const want = s.type === 'bool' ? 'boolean' : s.type;
      if (typeof values[k] !== want) throw new KeyError('invalid_argument', `${m.name}'s setting ${k} is a ${s.type === 'bool' ? 'yes or no' : s.type}.`);
    }
    const pre = this.previewSettings(m.id, values); // before anything is stored
    const before = this.settings(m.id), next = { ...before, ...values };
    const now = Date.now(), by = actor.id ?? actor.kind;
    this.d.db.prepare(`INSERT INTO hub_modules(id,enabled,settings,updated_at,updated_by) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET settings=excluded.settings, updated_at=excluded.updated_at, updated_by=excluded.updated_by`).run(m.id, this.d.modules.isOn(m.id) ? 1 : 0, JSON.stringify(next), now, by);
    this.d.modules.setValues(m.id, next);
    this.d.audit.event(actor, 'module.configure', { kind: 'module', id: m.id },
      { module: m.name, changed: Object.fromEntries(keys.filter((k) => before[k] !== next[k]).map((k) => [k, { from: before[k], to: next[k] }])) });
    // Agents that used a tool that left are told; when something comes back, recent agents are.
    const back = pre.changes.some((c) => c.to === true && c.from === false);
    const body = `The administrator changed the ${m.name} module's settings: ${pre.changes.map((c) => `${c.label} is now ${c.to === true ? 'on' : c.to === false ? 'off' : String(c.to)}`).join(', ')}.${pre.tools_off.length ? ` Tools gone from your list from your next turn: ${pre.tools_off.join(', ')}.` : ''}${pre.tools_on.length ? ` Back: ${pre.tools_on.join(', ')}.` : ''} Its data is kept.`;
    if (pre.changes.length) for (const a of new Set([...pre.agents.map((x) => x.id), ...(back ? this.recentAgents() : [])])) { try { this.d.notify(a, 'module_changed', body); } catch { /* a notice never blocks the change */ } }
    return this.state(m.id);
  }
}
