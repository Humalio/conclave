/**
 * The effective vault access of one agent (docs/vault.md, "Effective access"; idea "vault permissions", part 1). One answer
 * for every console view: for a folder, what each of the agent's active session keys can really do (None, Read or
 * Write), the operations behind it, and where it comes from: the key's own rule, a parent folder's rule, a team rule, a
 * temporary grant (with its expiry), the app key cap, an owner ceiling, a pause or the reserved folders. It decides with
 * the same engine every tool call uses (policy/engine.ts), so a deny always wins and nothing here can disagree with a save.
 * Operator only. Read = list, read, search and history. Write = Read + create + update (the Writer template).
 */
import type { FastifyInstance } from 'fastify';
import type { Keys, Credential } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Db } from '../db/db.js';
import type { Vault } from '../vault/vault.js';
import type { OwnerScope } from '../policy/ownerScope.js';
import type { VaultSync } from '../vaultsync/vaultSync.js';
import type { Teams } from '../teams/teams.js';
import { authorize, type Cap, type Decision, type Rule } from '../policy/engine.js';
import { READ_OPS, WRITE_OPS, type Level } from '../policy/vaultLevels.js';

const RANK: Record<Level, number> = { none: 0, read: 1, write: 2 };
/** The most children one answer carries; `children_truncated` says when more exist. */
export const MAX_CHILDREN = 300;

export interface Source {
  /** own_rule | parent_folder | team_rule | link | temporary_grant | deny_rule | no_rule | app_key_cap | owner_ceiling | paused | reserved */
  kind: string;
  /** The folder the rule names (without its trailing /**), when a rule decides. */
  folder: string | null;
  rule_id: string | null;
  /** Temporary grants: when it ends (epoch ms). */
  expires_at: number | null;
  /** Owner ceilings: whose grant refuses it. */
  owner: string | null;
  reason: string;
}
export interface KeyAccess {
  level: Level;
  /** What the highest level this key could ever have here is (a vault reader never writes). */
  max_level: Level;
  /** Why the level is what it is; for None, why nothing is allowed. */
  source: Source;
  /** Why the next level up is not reached (null at Write, or at the reader's ceiling). */
  blocked: Source | null;
  ops: { action: string; allowed: boolean; source: Source }[];
}

export interface VaultAccessDeps { db: Db; keys: Keys; vault: Vault; ownerScope?: OwnerScope; vaultSync?: VaultSync; teams?: Teams }

/** The folder a path pattern names: "/vault/A/**" is "/vault/A"; a pattern that is not a plain folder subtree keeps its text. */
const folderOf = (resource: string): string => {
  const p = resource.startsWith('path:') ? resource.slice(5) : resource;
  return p.endsWith('/**') ? p.slice(0, -3) || '/' : p;
};

export function registerVaultAccess(api: FastifyInstance, d: VaultAccessDeps): void {
  const { db, keys, vault } = d;
  const withCeilings = (agentId: string | null, cap: Rule[]): Cap => (d.ownerScope && agentId ? d.ownerScope.cap(agentId, cap) : cap);
  /** The app key that caps this key: the one of the PC it runs on (the client's, else the newest active), as a real call decides it. */
  const capRules = (c: Credential): Rule[] => {
    const t = keys.keyTarget(c.id);
    const app = t.pc ? db.prepare(`SELECT id FROM credentials WHERE kind='app_key' AND machine_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?)
      ORDER BY (app_name=?) DESC, created_at DESC LIMIT 1`).get(t.pc.id, Date.now(), t.client_app ?? '') as { id: string } | undefined : undefined;
    return app ? keys.rulesFor(app.id) : [];
  };

  /** Where one decision comes from, for the folder `path` the operator asked about. */
  const sourceOf = (dec: Decision, path: string, ownerLabel?: string): Source => {
    const r = dec.rule;
    const base: Source = { kind: 'no_rule', folder: null, rule_id: r?.id ?? null, expires_at: null, owner: null, reason: dec.reason };
    if (dec.source === 'app_key_cap') return { ...base, kind: 'app_key_cap', folder: r ? folderOf(r.resource) : null };
    if (dec.source === 'owner_grant') return { ...base, kind: 'owner_ceiling', owner: ownerLabel ?? dec.owner?.label ?? null };
    if (dec.source === 'paused') return { ...base, kind: 'paused' };
    if (dec.source === 'reserved') return { ...base, kind: 'reserved' };
    if (!dec.allowed) return dec.rule ? { ...base, kind: 'deny_rule', folder: folderOf(dec.rule.resource) } : base;
    const folder = r!.resource.startsWith('path:') ? folderOf(r!.resource) : null;
    const inherited = folder !== null && folder !== path;
    if (r!.id.startsWith('tmp:')) return { ...base, kind: 'temporary_grant', folder, expires_at: r!.not_after ?? null };
    if (r!.team_id) return { ...base, kind: 'team_rule', folder };
    if (r!.id.startsWith('link:')) return { ...base, kind: 'link', folder };
    return { ...base, kind: inherited ? 'parent_folder' : 'own_rule', folder };
  };

  const answer = (c: Credential, path: string, readerOnly: boolean): KeyAccess => {
    const rules = keys.rulesFor(c.id), cap = withCeilings(c.agent_id, capRules(c)), res = `path:${path}`;
    const opts = d.teams ? { isPaused: d.teams.isPaused } : undefined;
    const decide = (op: string) => authorize(rules, cap, op, res, opts);
    const ops = WRITE_OPS.map((op) => ({ op, dec: decide(op) }));
    const ok = (names: readonly string[]) => names.every((n) => ops.find((o) => o.op === n)!.dec.allowed);
    const level: Level = ok(WRITE_OPS) ? 'write' : ok(READ_OPS) ? 'read' : 'none';
    const max: Level = readerOnly ? 'read' : 'write';
    // The representative operation of a level: reading for Read, updating for Write; for None the first read operation refused.
    const first = (names: readonly string[]) => ops.find((o) => names.includes(o.op) && !o.dec.allowed)!;
    const src = (dec: Decision) => sourceOf(dec, path);
    const source = level === 'write' ? src(ops.find((o) => o.op === 'fs.update')!.dec) : level === 'read' ? src(ops.find((o) => o.op === 'fs.read')!.dec) : src(first(READ_OPS).dec);
    const blocked = level === 'write' || (readerOnly && level === 'read') ? null : src(first(level === 'read' ? WRITE_OPS : READ_OPS).dec);
    return { level, max_level: max, source, blocked, ops: ops.map((o) => ({ action: o.op, allowed: o.dec.allowed, source: src(o.dec) })) };
  };

  const sessionKeys = (agentId: string) => keys.credentials({ kind: 'session_key', agentId }).map((c) => ({
    c, status: keys.effectiveStatus(c), reader: !!d.vaultSync?.byCredential(c.id),
  }));

  api.get('/api/agents/:id/access', async (req) => {
    const agentId = (req.params as { id: string }).id;
    const agent = keys.agent(agentId);
    if (!agent) throw new KeyError('not_found', 'agent not found');
    const query = req.query as { path?: string; children?: string };
    const { path, rel } = vault.normalise(query.path ?? `/${vault.alias}`);
    if (rel.length) { try { await vault.stat(rel); } catch { throw new KeyError('not_found', 'folder not found'); } }
    const all = sessionKeys(agentId), active = all.filter((k) => k.status === 'active');
    const fold = (paths: string[]) => paths.map((p) => {
      const per = active.map((k) => ({ key: k, a: answer(k.c, p, k.reader) }));
      // The agent's answer is its best key's (a call uses whichever key logged in); with no active key nothing is reachable.
      const best = per.length ? per.reduce((m, x) => (RANK[x.a.level] > RANK[m.a.level] ? x : m)) : null;
      return { path: p, per, best };
    });
    const shape = (f: ReturnType<typeof fold>[number]) => ({
      level: (f.best?.a.level ?? 'none') as Level,
      source: f.best?.a.source ?? null,
      blocked: f.best?.a.blocked ?? null,
      max_level: (f.best ? f.best.a.max_level : 'none') as Level,
      keys: f.per.map((x) => ({ key_id: x.key.c.id, ...x.a })),
    });
    const here = shape(fold([path])[0]!);
    const out: Record<string, unknown> = {
      agent_id: agentId, label: agent.label, path,
      session_keys: all.map((k) => ({ id: k.c.id, label: k.c.label, masked_key: `ah_ses_${k.c.key_id}_…`, status: k.status, vault_reader: k.reader })),
      active_keys: active.length,
      // The one key a quick switch may change: exactly one active key that is not a vault reader's (readers never write, and are edited by no one).
      single_key_id: active.length === 1 ? active[0]!.c.id : null,
      ...here,
    };
    if (query.children === '1') {
      const folders = (await vault.list(rel)).filter((e) => e.type === 'folder');
      out.children = folders.slice(0, MAX_CHILDREN).map((e) => ({ name: e.name, path: e.path, ...shape(fold([e.path])[0]!) }));
      out.children_truncated = folders.length > MAX_CHILDREN;
    }
    return out;
  });
}
