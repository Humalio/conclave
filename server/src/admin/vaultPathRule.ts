/**
 * One folder's access on one key (docs/vault.md, "Effective access"; idea "vault permissions", part 2):
 * PUT /api/keys/:id/path-rule { path, level: none|read|write, base_version? }. It changes only this folder's allow rule and
 * leaves every other rule of the key as it is, so a one-click switch cannot undo an edit made elsewhere. It goes through
 * Keys.setRules, so the policy.update audit, the new version row and the agent's "permissions changed" notice stay as
 * they are for any rule save. Operator only. Team rules are never touched.
 *
 * None removes this folder's Read and Write operations from its allow rules and never writes a deny (a deny beats every
 * allow below it). A deny that already blocks the level, a wildcard rule that can't be narrowed here, and Write on a vault
 * reader key are refused with the reason.
 *
 * PUT /api/agents/:id/path-rule { path, level } sets the same rule on every active session key of the agent in one transaction
 * (a person's access belongs to the agent, not to one key). The checks are the key route's, run for every key first; one refusal
 * stops the whole change. A revoked, suspended or expired key is left alone, and a key added later does not inherit the rule.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Vault } from '../vault/vault.js';
import type { VaultSync } from '../vaultsync/vaultSync.js';
import type { Actor } from '../audit/audit.js';
import { authorize, describeRuleChanges, type Rule } from '../policy/engine.js';
import { READ_OPS, WRITE_OPS, opsOf, type Level } from '../policy/vaultLevels.js';

type Plain = Omit<Rule, 'id'>;
const MANAGED = new Set<string>(WRITE_OPS);
const sig = (r: Plain) => `${r.effect}|${[...r.actions].sort().join(',')}|${r.resource}|${r.note ?? ''}|${r.from_template ?? ''}`;
const strip = ({ id: _id, ...r }: Rule): Plain => r;

export interface PathRuleDeps { keys: Keys; vault: Vault; vaultSync?: VaultSync }

export function registerVaultPathRule(api: FastifyInstance, d: PathRuleDeps, actor: (r: FastifyRequest) => Actor): void {
  const { keys, vault } = d;

  type Body = { path: string; level: Level; base_version?: number | undefined };
  type Prepared = { policyId: string; next: (Plain & { id?: string })[]; note: string; own: Rule[]; version: number; done: (v: number, rules: Rule[], changed: string[]) => Record<string, unknown> } | { result: Record<string, unknown> };
  /** Every check and the new rule list for one key; nothing is written. */
  const prepare = async (c: NonNullable<ReturnType<Keys['credential']>>, b: Body): Promise<Prepared> => {
    const level: Level = b.level;
    if (level === 'write' && d.vaultSync?.byCredential(c.id)) throw new KeyError('invalid_argument', 'A vault reader only syncs the vault: it can be set to Read or None, never Write.');
    const { path, rel } = vault.normalise(b.path);
    if (path.includes('*')) throw new KeyError('invalid_argument', 'A folder name with * cannot be set here: use the key page.');
    if (rel.length) { try { await vault.stat(rel); } catch { throw new KeyError('not_found', 'folder not found'); } }
    const resource = `path:${path}/**`, plain = `path:${path}`;
    const version = keys.policyVersion(c.policy_id);
    if (b.base_version !== undefined && b.base_version !== version) {
      throw new KeyError('conflict', `These rules changed since you opened them (now version ${version}). Reload them, then make your change again.`);
    }
    const own = keys.rules(c.policy_id, false), all = keys.rules(c.policy_id);
    const here = (r: Rule) => r.effect === 'allow' && (r.resource === resource || r.resource === plain);
    const mine = own.filter(here);
    // A wildcard action (fs.*, *) on this folder cannot be narrowed by name: leave it to the key page unless it already is what was asked.
    const wild = mine.some((r) => r.actions.some((a) => a === '*' || a.endsWith('.*')));
    const opsNow = (rules: Rule[]) => (WRITE_OPS as readonly string[]).filter((op) => authorize(rules, [], op, plain).allowed);
    const levelOf = (rules: Rule[]): Level => { const ok = opsNow(rules); return WRITE_OPS.every((o) => ok.includes(o)) ? 'write' : READ_OPS.every((o) => ok.includes(o)) ? 'read' : 'none'; };
    const done = (v: number, rules: Rule[], changed: string[]) => {
      const eff = levelOf(rules), src = opsNow(rules).length ? authorize(rules, [], eff === 'write' ? 'fs.update' : 'fs.read', plain).rule : null;
      const inherited = eff !== 'none' && src && !here(src) ? { folder: src.resource.startsWith('path:') ? src.resource.slice(5).replace(/\/\*\*$/, '') : null, rule_id: src.id } : null;
      return { version: v, path, level, effective_level: eff, inherited_from: inherited, changed, unchanged: changed.length === 0 };
    };
    if (wild) {
      if (level === 'write' && levelOf(all) === 'write') return { result: done(version, all, []) };
      throw new KeyError('invalid_argument', `This folder has a rule with a wildcard action (${mine.flatMap((r) => r.actions).filter((a) => a === '*' || a.endsWith('.*')).join(', ')}) that a switch cannot narrow. Edit it on the key page.`);
    }
    // This folder's allow rules, minus the Read and Write operations; what is left of them stays.
    const next: (Plain & { id?: string })[] = [];
    let at = -1;
    for (const r of own as (Plain & { id?: string })[]) {
      if (!here(r as Rule)) { next.push(r); continue; }
      if (at < 0) at = next.length;
      const rest = r.actions.filter((a) => !MANAGED.has(a));
      if (rest.length) next.push({ ...r, actions: rest });
    }
    if (level !== 'none') {
      // Keep the folder's own rule where it was, and keep a note that says it came from the switch.
      const first = mine[0];
      next.splice(at < 0 ? next.length : at, 0,
        { effect: 'allow', actions: [...opsOf(level)], resource, from_template: null, note: first?.note ?? null });
    }
    // The result must really give this level here: a deny above (or on) the folder wins over any allow, and so do the reserved folders.
    const after = [...next.map((r, i) => ({ ...r, id: r.id ?? `new-${i}` })), ...all.filter((r) => r.team_id)] as Rule[];
    for (const op of opsOf(level)) {
      const dec = authorize(after, [], op, plain);
      if (!dec.allowed) {
        if (dec.rule && dec.rule.effect === 'deny') throw new KeyError('invalid_state', `A deny rule blocks ${level} here: deny ${dec.rule.actions.join(', ')} on ${dec.rule.resource.replace(/^path:/, '')} (rule ${dec.rule.id}). Remove or narrow that rule on the key page first.`, { rule_id: dec.rule.id });
        throw new KeyError('invalid_argument', `Cannot set ${level} on ${path}: ${dec.reason}.`);
      }
    }
    const was = own.map((r) => sig(strip(r))).join('\n'), now = next.map(sig).join('\n');
    if (was === now) return { result: done(version, all, []) };
    const note = `${path}: ${level === 'none' ? 'no access' : level === 'read' ? 'Read' : 'Write'} (folder switch)`;
    return { policyId: c.policy_id, next, note, own, version, done };
  };
  const finish = (p: Extract<Prepared, { policyId: string }>, v: number) => {
    const written = keys.rules(p.policyId);
    return p.done(v, written, describeRuleChanges(p.own, written.filter((r) => !r.team_id)));
  };
  const parse = (body: unknown) => z.object({ path: z.string().min(1).max(1024), level: z.enum(['none', 'read', 'write']), base_version: z.number().int().optional() }).parse(body ?? {}) as Body;

  api.put('/api/keys/:id/path-rule', async (req) => {
    const b = parse(req.body);
    const c = keys.credential((req.params as { id: string }).id);
    if (!c) throw new KeyError('not_found', 'key not found');
    if (c.kind !== 'session_key') throw new KeyError('invalid_argument', 'a folder rule is set on a session key');
    const p = await prepare(c, b);
    if ('result' in p) return p.result;
    return finish(p, keys.setRules(p.policyId, p.next, p.note, actor(req), { source: 'PUT /api/keys/:id/path-rule', baseVersion: p.version }));
  });

  api.put('/api/agents/:id/path-rule', async (req) => {
    const b = parse(req.body);
    if (b.base_version !== undefined) throw new KeyError('invalid_argument', 'base_version is for one key: use PUT /api/keys/:id/path-rule');
    const agentId = (req.params as { id: string }).id;
    if (!keys.agent(agentId)) throw new KeyError('not_found', 'agent not found');
    const active = keys.credentials({ kind: 'session_key', agentId }).filter((c) => keys.effectiveStatus(c) === 'active');
    if (!active.length) throw new KeyError('invalid_state', 'This agent has no active session key.');
    // Every key is checked first; one refusal (a vault reader asked for Write, a deny rule, a wildcard) changes nothing.
    const plans: { c: (typeof active)[number]; p: Prepared }[] = [];
    for (const c of active) plans.push({ c, p: await prepare(c, b) });
    const todo = plans.filter((x): x is { c: (typeof active)[number]; p: Extract<Prepared, { policyId: string }> } => !('result' in x.p));
    const versions = keys.setRulesMany(todo.map((x) => ({ policyId: x.p.policyId, rules: x.p.next, note: x.p.note, baseVersion: x.p.version })), actor(req), { source: 'PUT /api/agents/:id/path-rule' });
    const out = plans.map(({ c, p }) => ({ key_id: c.id, ...('result' in p ? p.result : finish(p, versions.get(p.policyId)!)) }));
    return { agent_id: agentId, path: vault.normalise(b.path).path, level: b.level, keys: out, changed_keys: todo.length, unchanged: todo.length === 0 };
  });
}
