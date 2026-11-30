/**
 * Admin routes for checkouts (docs/checkout.md §7). Only the administrator starts, renders, approves and cancels: a
 * checkout creates keys. Pickup, confirm and status are the existing /onboard routes of the checkout's request.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import type { Checkouts } from '../checkout/checkout.js';
import type { CheckoutKeys } from '../checkout/render.js';
import { LEFTOVER_KINDS, DEFAULT_REPO_HOSTS, REPO_HOSTS_MAX } from '../checkout/fields.js';
import type { Teams } from '../teams/teams.js';
import { checkoutStep, type CheckoutStep } from '../checkout/step.js';
import type { Delegations } from '../checkout/delegate.js';
import type { StaleAgents } from '../teams/staleAgents.js';
import { KeyError } from '../keys/keys.js';
import type { TransferPacks } from '../checkout/packs.js';

export interface CheckoutApiDeps {
  checkouts: Checkouts; checkoutKeys: CheckoutKeys; packs?: TransferPacks; delegations?: Delegations; teams?: Teams; label?: (agentId: string) => string;
  /** Move team with no one at the keyboard: after a render, sends Restore when the target PC's user approved exactly one destination. */
  restoreNow?: (checkoutId: string, actor: Actor) => { id: string } | null;
  /** Transfer members (§2.1): whether a PC is online now (null: never checked in), its name, the paired PCs, the account
   *  profile names a PC reported, the profile an agent runs on now, and the old agents with no PC. */
  pcOnline?: (machineId: string) => boolean | null;
  pcName?: (machineId: string) => string | null;
  pcs?: () => { id: string; name: string; enrolled: boolean }[];
  pcProfiles?: (machineId: string) => string[];
  agentProfile?: (agentId: string) => string | null;
  agentProvider?: (agentId: string) => 'claude_code' | 'codex' | 'hermes';
  stale?: StaleAgents;
  releasesOf?: (checkoutId: string) => unknown[];
  restoreNotesOf?: (checkoutId: string) => string[];
}

/** Why a member whose key is tied to no PC moves Soul only (§2.1): its data is on a PC the hub cannot name. */
const UNKNOWN_PC = 'PC unknown: no key of this member is tied to a PC, so its data cannot be sent. Soul only moves it.';
const REPO_NEEDED = 'its work is in the team’s clone, so Soul and data needs Clone repo ticked. Tick it, or move it Soul only.';
const DATA_TO_CODEX = 'its work is in the team’s clone in Claude Code, and a Codex member works only in its own folder, so Soul and data can’t move it to Codex. Move it to Claude Code, or Soul only.';
const REPO_UNKNOWN = 'its work is in the team’s clone and the hub doesn’t know the repo’s branch to clone, so move it Soul only.';
const agentChoice = z.object({ provider: z.string().optional(), model: z.string().nullable().optional(), permissions: z.string().optional() }).strict();
const renderBody = z.object({
  target: z.string(), machine_id: z.string().nullable().optional(), new_pc_name: z.string().nullable().optional(),
  rotate_agent_keys: z.boolean().optional(), accept_unmerged_work: z.boolean().optional(), agents: z.record(z.string(), agentChoice).optional(),
}).strict();

export function registerCheckoutApi(api: FastifyInstance, d: CheckoutApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { checkouts: co, checkoutKeys: ck } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  /* The current step in one sentence, with the operator's one action or who acts next (checkout/step.ts). */
  const stepOf = (id: string): CheckoutStep => {
    const v = co.view(id);
    return checkoutStep({ status: v.status, label: (a) => d.label?.(a) ?? a,
      handouts: v.handouts.map((h) => ({ agent_id: h.agent_id, status: h.status, waiting: h.status === 'merged' ? ((h.report as { leftovers?: { approved?: boolean; refused?: unknown }[] } | null)?.leftovers ?? []).filter((l) => !l.approved && !l.refused).length : 0 })) });
  };
  const full = (id: string) => ({ checkout: { ...co.view(id), step: stepOf(id), releases: d.releasesOf?.(id) ?? [], restore_notes: d.restoreNotesOf?.(id) ?? [], packs: d.packs?.view(id) ?? [] }, ...ck.details(id) });

  // ───── Transfer members (§2.1): Soul only, to any paired PC and app ─────
  // The sheet: the members (and why one can't be ticked), the team's only coordinator, the team's PC, the paired PCs with
  // the account profiles each reported, and the repo the latest handout named.
  api.get('/api/teams/:id/transfer', async (req) => {
    const teamId = idOf(req);
    const teams = d.teams!;
    const members = teams.members(teamId);
    const src = co.teamMachine(teamId);
    const delegated = new Map(co.delegations({ teamId }).map((x) => [x.agent_id, x]));
    const coords = members.filter((m) => m.role === 'coordinator');
    return {
      checkout_open: !!co.openFor(teamId),
      team_status: teams.mustTeam(teamId).status,
      members: members.map((m) => {
        const dl = delegated.get(m.agent_id), open = co.openForAgent(m.agent_id);
        const blocked = dl ? `With ${co.personLabel(dl.delegate_user_id)} until taken back` : open ? 'In another checkout' : co.transferCredentialBlocker(m.credential_id);
        const pc = co.memberMachine(teamId, m.agent_id);
        // Why Soul and data is greyed for this member (§2.2): its PC unknown or offline, or its connector too old; the target is
        // checked at Transfer. A member whose key is tied to no PC moves Soul only: its data is on a PC the hub cannot name.
        const data = !d.packs ? 'Soul and data is not available on this hub.' : !pc ? UNKNOWN_PC : d.packs.refusal(pc, pc, (x) => d.pcName?.(x) ?? x)?.message ?? null;
        return { agent_id: m.agent_id, label: d.label?.(m.agent_id) ?? m.agent_id, role: m.role, provider: d.agentProvider?.(m.agent_id) ?? 'claude_code',
          profile: d.agentProfile?.(m.agent_id) ?? null, blocked, data, pc: pc ? { id: pc, name: d.pcName?.(pc) ?? null, online: d.pcOnline?.(pc) ?? null } : null };
      }),
      only_coordinator: coords.length === 1 ? coords[0]!.agent_id : null,
      source: src ? { id: src, name: d.pcName?.(src) ?? null, online: d.pcOnline?.(src) ?? null } : null,
      pcs: (d.pcs?.() ?? []).map((p) => ({ ...p, online: d.pcOnline?.(p.id) ?? null, same_pc: p.id === src, profiles: d.pcProfiles?.(p.id) ?? [] })),
      // Only what the POST takes back: a repo with no known branch is not offered (the operator names one in a later transfer).
      repo: ((r) => (r && r.branch ? { url: r.url, branch: r.branch } : null))(co.latestRepo(teamId)),
    };
  });
  const transferBody = z.object({
    machine_id: z.string().min(1).max(100),
    members: z.array(z.object({ agent_id: z.string().min(1).max(100), mode: z.enum(['soul', 'soul_data']),
      provider: z.enum(['claude_code', 'codex']), profile: z.string().min(1).max(40).nullable().optional() }).strict()).min(1).max(200),
    repo: z.object({ url: z.string().min(1).max(400), branch: z.string().min(1).max(200) }).strict().nullable().optional(),
  }).strict();
  api.post('/api/teams/:id/transfer', async (req) => {
    const b = body(transferBody, req), teamId = idOf(req), who = actor(req);
    // The source is the PC the ticked members run on now (§2.1): members on different PCs are refused (mixed_sources).
    const src = co.membersMachine(teamId, b.members.map((m) => m.agent_id));
    const same = !!src && b.machine_id === src;
    const members = b.members.map((m) => ({ agent_id: m.agent_id, mode: m.mode, provider: m.provider, profile: m.profile ?? null }));
    // The same PC changes the app or the account; the same app and account there would move nothing (§2.1).
    if (same) {
      const still = members.filter((m) => (d.agentProvider?.(m.agent_id) ?? 'claude_code') === m.provider && (d.agentProfile?.(m.agent_id) ?? null) === m.profile);
      if (still.length) {
        const subject = still.length === 1 ? 'One selected member already uses' : `${still.length} selected members already use`;
        throw new KeyError('same_place', `${subject} this connector and app account. For another Windows user, pair their connector as a separate PC.`, { agents: still.map((m) => m.agent_id) });
      }
    }
    // Soul and data (§2.2): the members' PC must be online now and both connectors new enough to pack and unpack.
    if (members.some((m) => m.mode === 'soul_data')) {
      if (!d.packs) throw new KeyError('invalid_state', 'Soul and data is not available on this hub.');
      const lost = members.filter((m) => m.mode === 'soul_data' && !co.memberMachine(teamId, m.agent_id));
      if (lost.length) throw new KeyError('pc_unknown', `${lost.map((m) => d.label?.(m.agent_id) ?? m.agent_id).join(', ')}: ${UNKNOWN_PC}`, { agents: lost.map((m) => m.agent_id) });
      // A Claude Code member's work is in the team's clone, and a Codex member works only in its own folder (§2.2).
      const toCodex = members.filter((m) => m.mode === 'soul_data' && m.provider === 'codex' && (d.agentProvider?.(m.agent_id) ?? 'claude_code') === 'claude_code');
      if (toCodex.length) throw new KeyError('data_to_codex', `${toCodex.map((m) => d.label?.(m.agent_id) ?? m.agent_id).join(', ')}: ${DATA_TO_CODEX}`, { agents: toCodex.map((m) => m.agent_id) });
      // A Claude Code member's git work is in the team's clone: with Clone repo unticked the new PC has no clone to put it in.
      const known = b.repo ? null : co.latestRepo(teamId);
      if (known?.clone_folder) {
        const inClone = members.filter((m) => m.mode === 'soul_data' && (d.agentProvider?.(m.agent_id) ?? 'claude_code') === 'claude_code');
        // With no branch known the sheet offers no Clone repo to tick: Soul only is the way.
        const why = known.branch ? REPO_NEEDED : REPO_UNKNOWN;
        if (inClone.length) throw new KeyError('repo_needed', `${inClone.map((m) => d.label?.(m.agent_id) ?? m.agent_id).join(', ')}: ${why}`, { agents: inClone.map((m) => m.agent_id) });
      }
      const no = d.packs.refusal(src, same ? src! : b.machine_id, (m) => d.pcName?.(m) ?? m);
      if (no) throw no;
    }
    const c = co.transfer(teamId, { members, repo: b.repo ? { url: b.repo.url, branch: b.repo.branch } : null }, who);
    // The team's own PC is the same OS user (same_user, keys rotated); any other paired PC, another OS user's too, is other_pc (§5).
    const agents = Object.fromEntries(members.map((m) => [m.agent_id, { provider: m.provider, permissions: 'default' }]));
    let r: ReturnType<typeof ck.render>;
    try { r = ck.render(c.id, same ? { target: 'same_user', rotate_agent_keys: true, accept_unmerged_work: true, agents } : { target: 'other_pc', machine_id: b.machine_id, rotate_agent_keys: true, accept_unmerged_work: true, agents }, who); }
    catch (e) { try { co.cancel(c.id, 'the transfer could not be rendered', who); } catch { /* the refusal below is what matters */ } throw e; }
    // The target makes its transfer key and each Soul and data member stops at a clean point; its pack follows (§2.2).
    try { d.packs?.begin(c.id); } catch (e) { try { co.cancel(c.id, 'the transfer could not start its packs', who); } catch { /* the refusal below is what matters */ } throw e; }
    let restore: { id: string } | null = null;
    try { restore = d.restoreNow?.(c.id, who) ?? null; } catch { /* the operator's Restore button stays */ }
    return { ...full(c.id), prompt: r.prompt, restore_sent: !!restore };
  });
  // Old agents with no PC (§2.1): listed on the team page, removed (archived) after a confirm.
  api.get('/api/teams/:id/stale-agents', async (req) => ({ agents: d.stale?.list(idOf(req), actor(req).id) ?? [] }));
  api.post('/api/teams/:id/stale-agents/remove', async (req) => {
    const b = body(z.object({ agent_ids: z.array(z.string().min(1).max(100)).min(1).max(200) }).strict(), req);
    if (!d.stale) throw new KeyError('not_found', 'not found');
    return d.stale.remove(idOf(req), b.agent_ids, actor(req));
  });

  // Go on as Soul only (§2.2, §7): a Soul and data member whose pack failed or isn't staged yet moves without its data.
  api.post('/api/checkouts/:id/members/:agent/soul-only', async (req) => {
    if (!d.packs) throw new KeyError('not_found', 'not found');
    const id = idOf(req), agent = (req.params as { agent: string }).agent;
    d.packs.soulOnly(id, agent, actor(req));
    return full(id);
  });
  // Kept for one release for scripts; the console no longer offers it (§7).
  api.post('/api/teams/:id/checkout', async (req) => full(co.start(idOf(req), actor(req)).id));
  // A team checkout lists the members delegated elsewhere: they must be taken back first (F1).
  const delegatedIn = (teamId: string) => co.delegations({ teamId }).map((c) => ({ checkout_id: c.id, agent_id: c.agent_id, agent: d.label?.(c.agent_id!) ?? c.agent_id, delegate: co.personLabel(c.delegate_user_id), status: c.status }));
  api.get('/api/teams/:id/checkout', async (req) => { const c = co.openFor(idOf(req)); return { ...(c ? full(c.id) : { checkout: null }), delegated: delegatedIn(idOf(req)) }; });
  // Attention (§7): open checkouts with the steps that wait on the operator (needs_operator); without open=1, the latest 50.
  api.get('/api/checkouts', async (req) => {
    const q = req.query as { open?: string; limit?: string };
    const open = q.open === '1' || q.open === 'true';
    const now = co.now();
    return { checkouts: co.list({ open, limit: Math.trunc(Number(q.limit)) || 50 }).map((c) => {
      const t = d.teams?.team(c.team_id);
      const H = co.handouts(c.id);
      const needs = (open || ['collecting', 'ready', 'rendered', 'restoring'].includes(c.status)) ? co.needsOperator(c, now) : [];
      return { id: c.id, team_id: c.team_id, team: t?.name ?? null, status: c.status, scope: c.scope ?? 'team', agent_id: c.agent_id ?? null, created_at: c.created_at, expires_at: c.expires_at, overdue_at: c.overdue_at,
        handouts: { total: H.length, written: H.filter((h) => h.status === 'written' || h.status === 'consumed').length }, needs_operator: needs, step: stepOf(c.id) };
    }) };
  });
  // The repo host allowlist (§8): the hosts a handout's repo URL may name, checked at checkout_handout and again at render.
  const hostsOut = () => ({ ...co.repoHosts(), default: DEFAULT_REPO_HOSTS, max: REPO_HOSTS_MAX });
  api.get('/api/settings/checkout', async () => ({ settings: hostsOut() }));
  api.put('/api/settings/checkout', async (req) => {
    const b = body(z.object({ repo_hosts: z.array(z.string().max(253)).max(REPO_HOSTS_MAX) }).strict(), req);
    co.setRepoHosts(b.repo_hosts, actor(req));
    return { settings: hostsOut() };
  });
  api.get('/api/checkouts/:id', async (req) => full(idOf(req)));
  api.post('/api/checkouts/:id/proceed', async (req) => { co.proceed(idOf(req), actor(req)); return full(idOf(req)); });
  // The leftover check (§4 step 4): the operator approves an agent's exceptions (all, or the named items), or refuses them
  // with a note so the agent cleans up and reports again. The agent gets a notice either way. report_sha256 ties the
  // decision to the report the operator saw (the view's report_sha256): a newer report is refused with conflict.
  const items = z.array(z.object({ kind: z.enum(LEFTOVER_KINDS), item: z.string().min(1).max(300) }).strict()).min(1).max(300).optional();
  const reportSha256 = z.string().regex(/^[0-9a-f]{64}$/);
  api.post('/api/checkouts/:id/leftovers/:agent/approve', async (req) => {
    const p = req.params as { id: string; agent: string };
    const b = body(z.object({ report_sha256: reportSha256, items }).strict(), req);
    co.approveLeftovers(p.id, p.agent, b.report_sha256, actor(req), b.items);
    return full(p.id);
  });
  api.post('/api/checkouts/:id/leftovers/:agent/refuse', async (req) => {
    const p = req.params as { id: string; agent: string };
    const b = body(z.object({ report_sha256: reportSha256, note: z.string().min(1).max(500), items }).strict(), req);
    co.refuseLeftovers(p.id, p.agent, b.report_sha256, b.note, actor(req), b.items);
    return full(p.id);
  });
  // The prompt appears only in this response.
  api.post('/api/checkouts/:id/render', async (req) => {
    const r = ck.render(idOf(req), body(renderBody, req), actor(req));
    // With one approved destination there is nothing left to choose, so the hub sends Restore itself; with several, the operator picks one.
    let restore: { id: string } | null = null;
    try { restore = d.restoreNow?.(idOf(req), actor(req)) ?? null; } catch { /* the operator's Restore button stays */ }
    return { ...full(idOf(req)), prompt: r.prompt, restore_sent: !!restore };
  });
  // The restore's config scan (§6 step 4): per folder, approve the findings (the restore may trust it) or leave it untrusted.
  // findings_sha256 ties the decision to the findings the operator saw: a newer report is refused with conflict.
  api.post('/api/checkouts/:id/scan/:folder', async (req) => {
    const p = req.params as { id: string; folder: string };
    const b = body(z.object({ decision: z.enum(['approve', 'leave_untrusted']), findings_sha256: reportSha256 }).strict(), req);
    ck.decideScan(p.id, p.folder, b.decision, b.findings_sha256, actor(req));
    return full(p.id);
  });
  api.post('/api/checkouts/:id/cancel', async (req) => {
    const b = body(z.object({ note: z.string().max(500).nullable().optional(), force: z.boolean().optional() }), req);
    co.cancel(idOf(req), b.note ?? null, actor(req), { force: b.force });
    return full(idOf(req));
  });
  api.post('/api/checkouts/:id/finish', async (req) => { co.finish(idOf(req), actor(req)); return full(idOf(req)); });

  // ───── Delegate one agent to a collaborator (§9 F1) ─────
  // Admin: the sheet's preview (what the agent keeps and loses with this person), Delegate, the list and Take back. The
  // prompt never appears here: the delegate opens it in their own console.
  const dl = d.delegations;
  if (!dl) return;
  const userId = (req: FastifyRequest) => (req as FastifyRequest & { admin?: { id: string } }).admin!.id;
  api.get('/api/agents/:id/delegate/preview', async (req) => {
    const q = z.object({ user_id: z.string().min(1) }).parse(req.query ?? {});
    return { preview: dl.preview(idOf(req), q.user_id) };
  });
  api.post('/api/agents/:id/delegate', async (req) => {
    const b = body(z.object({ user_id: z.string().min(1), team_id: z.string().nullable().optional(), machine_id: z.string().nullable().optional(),
      new_pc_name: z.string().max(200).nullable().optional(), drafts_folder: z.string().max(400).nullable().optional(), agents: z.record(z.string(), agentChoice).optional() }).strict(), req);
    return dl.delegate(idOf(req), b, actor(req));
  });
  api.get('/api/delegations', async (req) => {
    const q = z.object({ agent_id: z.string().optional() }).parse(req.query ?? {});
    return { delegations: dl.list({ agentId: q.agent_id }) };
  });
  api.post('/api/delegations/:id/take-back', async (req) => {
    const b = body(z.object({}).strict(), req);
    return dl.takeBack(idOf(req), b, actor(req));
  });
  // The delegate (self): their Home rows, and the prompt (rendered now, shown only in this response).
  api.get('/api/me/delegations', async (req) => ({ delegations: dl.mine(userId(req)) }));
  api.post('/api/me/delegations/:id/prompt', async (req) => dl.openPrompt(idOf(req), userId(req)));
}
