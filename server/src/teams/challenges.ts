import { challengeQuestion } from './linkedChallengeQuestion.js';
import { z } from 'zod';
import { type Db, tx } from '../db/db.js';
import { Keys, KeyError } from '../keys/keys.js';
import { Audit } from '../audit/audit.js';
import { randomToken } from '../util/crypto.js';
import { CHALLENGE_PROVIDERS, challengeIdentity, matchChallengeSession } from './challengeIdentity.js';
import { l2 } from '../notices/l2.js';

const id = z.string().min(1).max(100);
const providers = z.array(id).max(32);
const dynamic = z.enum(['brainstorm', 'challenge_direction', 'prototype']);
const selection = z.enum(['manual', 'chief']);
const ids = z.array(id).max(60);
export const createChallenge = z
  .object({
    source_team: id,
    host_team: id,
    question: z.string().trim().min(1).max(8000),
    allowed_providers: providers,
    dynamic,
    selection,
    participant_ids: ids,
    lead_id: id.optional(),
  })
  .strict();
export const editChallenge = z
  .object({
    revision: z.number().int().positive(),
    status: z.literal('closed').optional(),
    dynamic: dynamic.optional(),
    selection: selection.optional(),
    allowed_providers: providers.optional(),
    participant_ids: ids.optional(),
    lead_id: id.optional(),
    adopt_decision: z.literal(true).optional(),
    decision: z.string().trim().min(1).max(8000).optional(),
  })
  .strict();
export const hostDefaults = z
  .object({ revision: z.number().int().nonnegative(), enabled: z.boolean(), allowed_providers: providers, dynamic })
  .strict();
export const challengeMessage = z.object({ text: z.string().trim().min(1).max(8000) }).strict();
/** The lead's recommendation in short: one line and up to 4 labelled points (direction, evidence, experiment, decision rule). */
export const recommendationShort = z
  .object({
    in_short: z.string().trim().min(1).max(240).optional(),
    points: z
      .array(z.object({ label: z.string().trim().min(1).max(40), text: z.string().trim().min(1).max(400) }).strict())
      .min(1)
      .max(4)
      .optional(),
  })
  .strict();
export type RecommendationShort = z.infer<typeof recommendationShort>;
type Setup = z.infer<typeof createChallenge>;
type Edit = z.infer<typeof editChallenge>;
type Defaults = z.infer<typeof hostDefaults>;
export type ChallengeAgent = { kind: 'agent'; id: string; credentialId: string; appCredentialId: string };
export type ChallengeActor = { kind: 'admin'; id: string } | ChallengeAgent;
type Stage = 'opening' | 'evidence' | 'recommendation' | 'decision';
type Stored = Omit<Setup, 'allowed_providers' | 'participant_ids' | 'lead_id'> & {
  id: string;
  allowed_providers: string;
  participant_ids: string;
  revision: number;
  status: 'open' | 'closed';
  lead_id: string | null;
  turn_agent_id: string | null;
  turn_revision: number;
  round_start_revision: number;
  stage: Stage | null;
  recommendation_message_id: number | null;
  recommendation: string | null;
  recommendation_in_short: string | null;
  recommendation_points: string | null;
  decision: string | null;
  source_name: string;
  host_name: string;
  created_at: number;
  updated_at: number;
};
type Seat = {
  agent_id: string;
  label: string;
  role: string;
  side: 'host' | 'source';
  provider: string | null;
  client: string | null;
  model: string | null;
  effort: string | null;
};
export const challengePlaybooks = {
  brainstorm: {
    goal: 'Explore competing ideas with the requesting coordinator.',
    deliverable: 'A shortlist, why each option could win and a recommendation.',
    stop: 'Return the shortlist when the coordinator has enough evidence to choose the next step.',
  },
  challenge_direction: {
    goal: 'Compare the current direction with its strongest credible alternative.',
    deliverable:
      'A comparison of both directions, supporting evidence and the assumption that would change the recommendation.',
    stop: 'Hand back the comparison and the decision for the project owner.',
  },
  prototype: {
    goal: 'Test one uncertainty with the smallest feasible experiment.',
    deliverable: 'An agreed success criterion, the observation, its limitations and the decision it supports.',
    stop: 'Stop after the agreed test and return the evidence. Seek approval for production work or additional access.',
  },
} as const;
const query =
  'SELECT c.id,c.lead_id,c.turn_agent_id,c.turn_revision,c.round_start_revision,c.stage,c.decision,c.recommendation_message_id,(SELECT text FROM challenge_messages WHERE id=c.recommendation_message_id) recommendation,(SELECT in_short FROM challenge_messages WHERE id=c.recommendation_message_id) recommendation_in_short,(SELECT points FROM challenge_messages WHERE id=c.recommendation_message_id) recommendation_points,c.question,c.source_team,c.host_team,c.allowed_providers,c.selection,c.participant_ids,c.dynamic,c.status,c.revision,c.created_at,c.updated_at,s.name source_name,h.name host_name FROM challenges c JOIN teams s ON s.id=c.source_team JOIN teams h ON h.id=c.host_team';
const err = (code: string, message: string): never => {
  throw new KeyError(code, message);
};
const hidden = (): never => err('not_found', 'Challenge not found for this session.');
/** What every challenge between the same two teams shares (see `pair`). */
type Pair = { members: Seat[]; host: Defaults; running: boolean };
const uniq = (values: string[]) => [...new Set(values)];
const parseIds = (data: string): string[] => JSON.parse(data);

export function pendingChallengeDecisions(db: Db) {
  return db
    .prepare(
      `SELECT c.id,c.question,c.source_team,c.host_team,h.name host_name,c.lead_id,c.updated_at,c.turn_revision
    FROM challenges c JOIN teams h ON h.id=c.host_team WHERE c.stage='decision' AND c.status='open' ORDER BY c.updated_at,c.id`,
    )
    .all() as {
    id: string;
    question: string;
    source_team: string;
    host_team: string;
    host_name: string;
    lead_id: string;
    updated_at: number;
    turn_revision: number;
  }[];
}

export class Challenges {
  private audit: Audit;
  constructor(
    private db: Db,
    private keys: Keys,
  ) {
    this.audit = new Audit(db);
  }

  private team(team: string) {
    return (
      (this.db.prepare('SELECT id,name,status FROM teams WHERE id=?').get(team) as
        | { id: string; name: string; status: string }
        | undefined) ?? err('not_found', 'Team not found.')
    );
  }

  defaults(team: string): Defaults {
    this.team(team);
    const row = this.db
      .prepare('SELECT enabled,allowed_providers,dynamic,revision FROM challenge_defaults WHERE team_id=?')
      .get(team) as
      | { enabled: number; allowed_providers: string; dynamic: Setup['dynamic']; revision: number }
      | undefined;
    return row
      ? { ...row, enabled: !!row.enabled, allowed_providers: parseIds(row.allowed_providers) }
      : { enabled: false, allowed_providers: [], dynamic: 'brainstorm', revision: 0 };
  }

  private providerList(values: string[], allowed: readonly string[], nonempty = true) {
    const list = uniq(values);
    if ((nonempty && !list.length) || list.some((p) => !allowed.includes(p)))
      err('invalid_argument', 'Select providers permitted by the challenge host.');
    return list;
  }

  setDefaults(team: string, input: Defaults, actor: ChallengeActor) {
    if (actor.kind !== 'admin') err('operator_only', 'Only an operator can change challenge defaults.');
    const data = hostDefaults.parse(input);
    return tx(this.db, () => {
      const was = this.defaults(team);
      if (was.revision !== data.revision) err('conflict', 'Challenge defaults changed. Reload before saving.');
      const allowed = this.providerList(data.allowed_providers, CHALLENGE_PROVIDERS, data.enabled);
      this.db
        .prepare(
          'INSERT INTO challenge_defaults(team_id,enabled,allowed_providers,dynamic,revision) VALUES(?,?,?,?,1) ON CONFLICT(team_id) DO UPDATE SET enabled=excluded.enabled,allowed_providers=excluded.allowed_providers,dynamic=excluded.dynamic,revision=revision+1',
        )
        .run(team, +data.enabled, JSON.stringify(allowed), data.dynamic);
      this.audit.event(
        actor,
        'challenge.defaults',
        { kind: 'team', id: team },
        { enabled: data.enabled, allowed_providers: allowed, dynamic: data.dynamic },
      );
      return this.defaults(team);
    });
  }

  private members(source: string, host: string): Seat[] {
    const rows = this.db
      .prepare(
        `SELECT a.id agent_id,a.label,m.role,m.credential_id,CASE WHEN m.team_id=? THEN 'host' ELSE 'source' END side FROM team_members m JOIN agents a ON a.id=m.agent_id JOIN teams t ON t.id=m.team_id
      WHERE m.removed_at IS NULL AND a.archived_at IS NULL AND a.status NOT IN ('archived','revoked') AND t.status='running'
      AND m.standby_at IS NULL AND m.standby_deadline IS NULL AND (m.team_id=? OR (m.team_id=? AND m.role='coordinator'))
      ORDER BY side,a.label,a.id`,
      )
      .all(host, host, source) as unknown as (Pick<Seat, 'agent_id' | 'label' | 'role' | 'side'> & {
      credential_id: string | null;
    })[];
    return rows.map(({ credential_id, ...seat }) => {
      const identity = challengeIdentity(this.db, seat.agent_id, credential_id ?? '');
      return { ...seat, ...identity, provider: credential_id ? identity.provider : null };
    });
  }

  setup(source: string, host?: string) {
    this.team(source);
    const hosts = this.db
      .prepare(
        "SELECT t.id,t.name FROM challenge_defaults d JOIN teams t ON t.id=d.team_id WHERE d.enabled=1 AND t.status='running' ORDER BY t.name,t.id",
      )
      .all() as { id: string; name: string }[];
    const chosen = host || hosts[0]?.id || null;
    if (host && !hosts.some((t) => t.id === host))
      err('invalid_argument', 'This team is not available to host challenges.');
    return {
      hosts,
      host_team: chosen,
      defaults: chosen ? this.defaults(chosen) : null,
      providers: [...CHALLENGE_PROVIDERS],
      participants: chosen ? this.members(source, chosen) : [],
    };
  }

  private coordinator(team: string, actor: ChallengeAgent) {
    // Bind authority to this membership credential, not just another login with the same agent label.
    return !!this.db
      .prepare(
        "SELECT 1 FROM team_members WHERE team_id=? AND agent_id=? AND credential_id=? AND role='coordinator' AND removed_at IS NULL AND standby_at IS NULL AND standby_deadline IS NULL",
      )
      .get(team, actor.id, actor.credentialId);
  }
  private session(actor: ChallengeAgent) {
    if (!matchChallengeSession(this.db, actor.id, actor.credentialId, actor.appCredentialId)) hidden();
  }
  agentSetup(actor: ChallengeAgent, source: string, host?: string) {
    this.session(actor);
    if (!this.coordinator(source, actor)) hidden();
    return this.setup(source, host);
  }

  /**
   * What every challenge between two teams shares: their seats, the host's defaults and whether both run. A list works it out
   * once per team pair (a memo), not once per challenge: the seats read every member's identity.
   */
  private pair(source: string, host: string, memo?: Map<string, Pair>): Pair {
    const key = source + '|' + host, hit = memo?.get(key);
    if (hit) return hit;
    const p: Pair = {
      members: this.members(source, host),
      host: this.defaults(host),
      running: this.team(source).status === 'running' && this.team(host).status === 'running',
    };
    memo?.set(key, p);
    return p;
  }

  private record(id: string) {
    return (this.db.prepare(query + ' WHERE c.id=?').get(id) as Stored | undefined) ?? hidden();
  }
  private describe(r: Stored, memo?: Map<string, Pair>) {
    const participant_ids = parseIds(r.participant_ids),
      allowed_providers = parseIds(r.allowed_providers);
    const pair = this.pair(r.source_team, r.host_team, memo);
    const participants = pair.members.filter((s) => participant_ids.includes(s.agent_id));
    const host = pair.host;
    return {
      ...r,
      recommendation_points: r.recommendation_points ? (JSON.parse(r.recommendation_points) as { label: string; text: string }[]) : null,
      playbook: challengePlaybooks[r.dynamic],
      participant_ids,
      allowed_providers,
      participants,
      turn_available:
        !!r.turn_agent_id &&
        host.enabled &&
        pair.running &&
        participants.some(
          (s) =>
            s.agent_id === r.turn_agent_id &&
            s.provider &&
            allowed_providers.includes(s.provider) &&
            host.allowed_providers.includes(s.provider),
        ),
    };
  }
  list(team: string) {
    this.team(team);
    const memo = new Map<string, Pair>();
    return (
      this.db
        .prepare(query + ' WHERE c.source_team=? OR c.host_team=? ORDER BY c.updated_at DESC,c.id')
        .all(team, team) as unknown as Stored[]
    ).map((r) => this.describe(r, memo));
  }
  private page(id: string, before?: number) {
    const limit = 100;
    const rows = this.db
      .prepare(
        'SELECT id,author_kind,author_id,author_label,text,created_at,stage,turn_revision FROM challenge_messages WHERE challenge_id=? AND id<? ORDER BY id DESC LIMIT ?',
      )
      .all(id, before ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const more = rows.length > limit;
    const messages = rows.slice(0, limit).reverse();
    return { messages, before: more ? Number(messages[0]!.id) : null };
  }
  view(id: string, before?: number) {
    return { challenge: this.describe(this.record(id)), ...this.page(id, before) };
  }

  private allowed(r: Stored, actor: ChallengeAgent, memo?: Map<string, Pair>, actorProvider?: string | null) {
    const pair = this.pair(r.source_team, r.host_team, memo), defaults = pair.host;
    if (!defaults.enabled || !pair.running || !parseIds(r.participant_ids).includes(actor.id)) return false;
    const provider = actorProvider !== undefined ? actorProvider : challengeIdentity(this.db, actor.id, actor.credentialId).provider;
    if (
      !provider ||
      !parseIds(r.allowed_providers).includes(provider) ||
      !defaults.allowed_providers.includes(provider)
    )
      return false;
    return !!this.db
      .prepare(
        "SELECT 1 FROM team_members WHERE team_id IN (?,?) AND agent_id=? AND credential_id=? AND removed_at IS NULL AND standby_at IS NULL AND standby_deadline IS NULL AND (team_id=? OR role='coordinator')",
      )
      .get(r.source_team, r.host_team, actor.id, actor.credentialId, r.host_team);
  }
  forAgent(actor: ChallengeAgent, id: string, before?: number) {
    this.session(actor);
    const r = this.record(id);
    if (!this.allowed(r, actor)) hidden();
    return { challenge: this.describe(r), ...this.page(id, before) };
  }
  agentList(actor: ChallengeAgent) {
    this.session(actor);
    const rows = this.db
      .prepare(
        query +
          ' WHERE EXISTS(SELECT 1 FROM json_each(c.participant_ids) WHERE value=?) ORDER BY c.updated_at DESC,c.id',
      )
      .all(actor.id) as unknown as Stored[];
    // Once per list: the caller's provider, and each team pair's seats and defaults.
    const memo = new Map<string, Pair>(), provider = challengeIdentity(this.db, actor.id, actor.credentialId).provider;
    return rows.filter((r) => this.allowed(r, actor, memo, provider)).map((r) => this.describe(r, memo));
  }
  choices(actor: ChallengeAgent, id: string) {
    const { challenge } = this.forAgent(actor, id);
    if (
      !this.coordinator(challenge.source_team, actor) &&
      !(challenge.selection === 'chief' && this.coordinator(challenge.host_team, actor))
    )
      hidden();
    const defaults = this.defaults(challenge.host_team);
    const providers = challenge.allowed_providers.filter((p) => defaults.allowed_providers.includes(p));
    const participants = this.members(challenge.source_team, challenge.host_team).filter(
      (s) => s.provider && providers.includes(s.provider),
    );
    return { challenge, providers, participants };
  }
  private seats(
    spec: Pick<Setup, 'host_team' | 'source_team' | 'allowed_providers' | 'selection'>,
    requested: string[],
    chiefAuto: boolean,
  ) {
    const members = this.members(spec.source_team, spec.host_team);
    const eligible = members.filter((s) => s.provider && spec.allowed_providers.includes(s.provider));
    const chief = eligible.find((s) => s.side === 'host' && s.role === 'coordinator');
    if (spec.selection === 'chief' && !chief)
      err('invalid_argument', 'The host coordinator has no eligible provider. Choose participants explicitly.');
    const selected =
      chiefAuto && spec.selection === 'chief'
        ? eligible.filter((s) => s.role === 'coordinator').map((s) => s.agent_id)
        : [...requested, ...(spec.selection === 'chief' && chief ? [chief.agent_id] : [])];
    if (selected.some((id) => !eligible.some((s) => s.agent_id === id)))
      err('invalid_argument', 'A selected participant is unavailable or uses a provider outside this challenge.');
    if (!eligible.some((s) => s.side === 'host' && selected.includes(s.agent_id)))
      err('invalid_argument', 'Select at least one eligible host participant.');
    return uniq(selected);
  }
  private notify(
    r: Stored,
    actor: ChallengeActor,
    recipients = parseIds(r.participant_ids),
    sourceOnly = false,
    includeActor = false,
    body = 'Challenge ' + r.id + ' has an update. Read it with challenge_read.',
  ) {
    const defaults = this.defaults(r.host_team),
      ids = new Set(recipients),
      allowed = parseIds(r.allowed_providers);
    if (!defaults.enabled) return;
    for (const seat of this.members(r.source_team, r.host_team)) {
      if (
        (!includeActor && seat.agent_id === actor.id) ||
        !ids.has(seat.agent_id) ||
        (sourceOnly && seat.side !== 'source') ||
        !seat.provider ||
        !allowed.includes(seat.provider) ||
        !defaults.allowed_providers.includes(seat.provider)
      )
        continue;
      ids.delete(seat.agent_id);
      this.keys.notify(
        seat.agent_id,
        'challenge_update',
        body,
        undefined,
        seat.side === 'source' ? r.source_team : r.host_team,
      );
    }
  }
  private setTurn(r: Stored, stage: Stage, owner: string | null, lead: string, newRound = false) {
    this.db
      .prepare(
        `UPDATE challenges SET stage=?,turn_agent_id=?,lead_id=?,turn_revision=turn_revision+1,
      round_start_revision=CASE WHEN ? THEN turn_revision+1 ELSE round_start_revision END WHERE id=?`,
      )
      .run(stage, owner, lead, +newRound, r.id);
  }

  private notifyTurn(r: Stored, actor: ChallengeActor) {
    if (r.turn_agent_id && r.status === 'open' && this.team(r.source_team).status === 'running')
      this.notify(r, actor, [r.turn_agent_id], false, true);
  }

  private nextEvidence(r: Stored, participants: string[], lead: string) {
    const submitted = new Set(
      this.db
        .prepare(
          `SELECT author_id FROM challenge_messages
      WHERE challenge_id=? AND stage='evidence' AND turn_revision>=?`,
        )
        .all(r.id, r.round_start_revision)
        .map((v) => v.author_id),
    );
    return participants.find((seat) => seat !== lead && !submitted.has(seat)) ?? null;
  }

  private adopt(r: Stored, lead: string, participants: string[]) {
    const last = this.db
      .prepare('SELECT id,author_kind,author_id FROM challenge_messages WHERE challenge_id=? ORDER BY id DESC LIMIT 1')
      .get(r.id) as { id: number; author_kind: string; author_id: string } | undefined;
    if (
      !last ||
      last.author_kind !== 'agent' ||
      last.author_id !== lead ||
      !this.db
        .prepare(
          `SELECT 1 FROM challenge_messages WHERE challenge_id=? AND id<? AND author_kind='agent'
        AND author_id<>? AND author_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
        )
        .get(r.id, last.id, lead, JSON.stringify(participants))
    )
      err(
        'invalid_state',
        'The last contribution must come from the lead after evidence from another selected participant.',
      );
    this.db.prepare('UPDATE challenges SET recommendation_message_id=? WHERE id=?').run(last!.id, r.id);
    this.setTurn(r, 'decision', null, lead);
  }

  create(input: Setup, actor: ChallengeActor) {
    const spec = createChallenge.parse(input);
    return tx(this.db, () => {
      // Who asks comes first, so an agent learns nothing about a team it does not coordinate (not even whether it exists).
      if (actor.kind === 'agent') {
        this.session(actor);
        if (!this.coordinator(spec.source_team, actor)) hidden();
      }
      const host = this.defaults(spec.host_team);
      if (
        !host.enabled ||
        this.team(spec.host_team).status !== 'running' ||
        this.team(spec.source_team).status !== 'running'
      )
        err('invalid_state', 'Select a running source and an enabled, running host team.');
      const allowed = this.providerList(spec.allowed_providers, host.allowed_providers);
      const participants = this.seats(spec, spec.participant_ids, true);
      if (actor.kind === 'agent' && !participants.includes(actor.id))
        err('invalid_argument', 'Include your coordinator seat, using an allowed provider.');
      if (spec.lead_id && !participants.includes(spec.lead_id))
        err('invalid_argument', 'Choose the lead from the eligible participants.');
      const id = 'ch_' + randomToken(10),
        now = Date.now();
      this.db
        .prepare(
          "INSERT INTO challenges(id,source_team,host_team,question,allowed_providers,selection,participant_ids,dynamic,status,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'open',1,?,?)",
        )
        .run(
          id,
          spec.source_team,
          spec.host_team,
          spec.question,
          JSON.stringify(allowed),
          spec.selection,
          JSON.stringify(participants),
          spec.dynamic,
          now,
          now,
        );
      this.audit.event(
        actor,
        'challenge.created',
        { kind: 'challenge', id },
        { source_team: spec.source_team, host_team: spec.host_team },
      );
      const r = this.record(id);
      if (spec.lead_id) {
        this.setTurn(r, 'opening', spec.lead_id, spec.lead_id, true);
        const opened = this.record(id);
        this.notifyTurn(opened, actor);
        return { challenge: this.describe(opened) };
      }
      this.notify(r, actor);
      return { challenge: this.describe(r) };
    });
  }

  update(id: string, input: Edit, actor: ChallengeActor) {
    const patch = editChallenge.parse(input);
    return tx(this.db, () => {
      const r = this.record(id);
      let sourceCoordinator = false,
        hostCoordinator = false;
      if (actor.kind === 'agent') {
        this.session(actor);
        if (!this.allowed(r, actor)) hidden();
        sourceCoordinator = this.coordinator(r.source_team, actor);
        hostCoordinator = this.coordinator(r.host_team, actor);
        if (!sourceCoordinator && !(r.selection === 'chief' && hostCoordinator)) hidden();
        if (!sourceCoordinator && Object.keys(patch).some((k) => k !== 'revision' && k !== 'participant_ids'))
          err('operator_only', 'The host coordinator may select participants for this challenge.');
      }
      if (patch.revision !== r.revision || r.status === 'closed')
        err('conflict', 'The challenge changed or closed. Reload before editing.');
      if ((patch.adopt_decision || patch.decision || (patch.status && r.lead_id)) && actor.kind !== 'admin')
        err('operator_only', 'Only the operator can adopt, decide or close a lead-led challenge.');
      if (patch.decision && !patch.status) err('invalid_argument', 'Record the decision when closing the challenge.');
      if (patch.adopt_decision && (r.lead_id || !patch.lead_id || Object.keys(patch).length !== 3))
        err('invalid_argument', 'Adopt a finished discussion by selecting its lead.');
      if (patch.status) {
        if (challengeQuestion(this.db,r.id)) err('conflict','Answer the linked coordinator question to close this challenge.');
        if (r.stage === 'decision' && !patch.decision)
          err('invalid_argument', 'Record your decision to close the challenge.');
        if (patch.decision && r.stage !== 'decision')
          err('invalid_argument', 'A lead recommendation is required before recording the decision.');
        if (Object.keys(patch).some((k) => !['status', 'revision', 'decision'].includes(k)))
          err('invalid_argument', 'Close the challenge separately from changing its setup.');
        if (patch.decision) this.writeMessage(r, patch.decision, actor, 'decision', null);
        this.db
          .prepare(
            "UPDATE challenges SET status='closed',decision=?,turn_agent_id=NULL,turn_revision=turn_revision+1,revision=revision+1,updated_at=? WHERE id=?",
          )
          .run(patch.decision ?? null, Date.now(), id);
      } else {
        const previous = this.describe(r),
          defaults = this.defaults(r.host_team);
        if (
          !defaults.enabled ||
          this.team(r.host_team).status !== 'running' ||
          this.team(r.source_team).status !== 'running'
        )
          err('invalid_state', 'The challenge needs two running teams and an enabled host.');
        if (r.stage === 'decision') err('invalid_state', 'The recommendation is ready for an operator decision.');
        const allowed = this.providerList(
          patch.allowed_providers ?? previous.allowed_providers,
          defaults.allowed_providers,
        );
        if (actor.kind === 'agent' && allowed.some((p) => !previous.allowed_providers.includes(p)))
          err('operator_only', 'Only the operator can widen provider access.');
        const spec = { ...previous, ...patch, allowed_providers: allowed };
        // The requesting (source) coordinator stays on their own challenge, as the host coordinator does under chief selection:
        // nobody else's edit removes them, or they could no longer read, update or close it.
        const keep = previous.participants
          .filter((s) => s.side === 'source' && s.role === 'coordinator' && s.provider && allowed.includes(s.provider))
          .map((s) => s.agent_id);
        const requested = uniq([...(patch.participant_ids ?? previous.participant_ids), ...keep]);
        const chosen = this.seats(spec, requested, patch.selection === 'chief' && !patch.participant_ids?.length);
        if (
          actor.kind === 'agent' &&
          r.selection === 'manual' &&
          (spec.selection !== 'manual' || chosen.some((pid) => !previous.participant_ids.includes(pid)))
        )
          err('operator_only', 'Only the operator can expand a manually selected panel.');
        const lead = patch.lead_id ?? r.lead_id;
        const changed =
          spec.dynamic !== r.dynamic ||
          spec.selection !== r.selection ||
          JSON.stringify(chosen) !== r.participant_ids ||
          allowed.length !== previous.allowed_providers.length ||
          allowed.some((p) => !previous.allowed_providers.includes(p));
        if (lead && !chosen.includes(lead)) err('invalid_argument', 'Choose the lead from the eligible participants.');
        if (patch.adopt_decision) {
          this.adopt(r, lead!, chosen);
        } else if (lead && lead !== r.lead_id) {
          this.setTurn(r, 'opening', lead, lead, true);
        } else if (lead && (r.stage === 'evidence' || r.stage === 'recommendation')) {
          const next = this.nextEvidence(r, chosen, lead),
            stage = next ? 'evidence' : 'recommendation';
          if (changed || stage !== r.stage || (next ?? lead) !== r.turn_agent_id)
            this.setTurn(r, stage, next ?? lead, lead);
        } else if (lead && changed && r.stage === 'opening') {
          this.setTurn(r, 'opening', lead, lead);
        }
        this.db
          .prepare(
            'UPDATE challenges SET allowed_providers=?,selection=?,participant_ids=?,dynamic=?,revision=revision+1,updated_at=? WHERE id=?',
          )
          .run(JSON.stringify(allowed), spec.selection, JSON.stringify(chosen), spec.dynamic, Date.now(), id);
      }
      this.audit.event(
        actor,
        'challenge.updated',
        { kind: 'challenge', id },
        { revision: r.revision + 1, status: patch.status ?? 'open' },
      );
      const updated = this.record(id);
      if (updated.status === 'open' && updated.lead_id) {
        if (updated.turn_revision !== r.turn_revision) this.notifyTurn(updated, actor);
      } else if (updated.status === 'open') {
        if (actor.kind === 'admin') {
          this.db.prepare('UPDATE challenges SET return_wake_due=1 WHERE id=?').run(id);
          this.notify(updated, actor);
        } else {
          const previousSeats = new Set(parseIds(r.participant_ids));
          this.notify(
            updated,
            actor,
            parseIds(updated.participant_ids).filter((seat) => !previousSeats.has(seat)),
          );
        }
      }
      return { challenge: this.describe(updated) };
    });
  }
  private writeMessage(r: Stored, text: string, actor: ChallengeActor, stage: Stage | null, revision: number | null, short: RecommendationShort = {}) {
    const label = actor.kind === 'agent' ? (this.keys.agent(actor.id)?.label ?? actor.id) : 'Operator';
    return this.db
      .prepare(
        `INSERT INTO challenge_messages(challenge_id,author_kind,author_id,author_label,text,created_at,stage,turn_revision,in_short,points)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(r.id, actor.kind, actor.id, label, text, Date.now(), stage, revision, short.in_short ?? null, short.points ? JSON.stringify(short.points) : null).lastInsertRowid;
  }

  postMessage(id: string, text: string, actor: ChallengeActor, turnRevision?: number, shortForm: RecommendationShort = {}) {
    const value = challengeMessage.parse({ text }).text;
    const short = recommendationShort.parse(shortForm);
    const hasShort = short.in_short !== undefined || short.points !== undefined;
    return tx(this.db, () => {
      const r = this.record(id);
      if (actor.kind === 'agent') {
        this.session(actor);
        if (!this.allowed(r, actor)) hidden();
      }
      if (r.status !== 'open' || !this.defaults(r.host_team).enabled)
        err('invalid_state', 'This challenge is closed or its host is disabled.');
      if (r.lead_id && actor.kind === 'agent') {
        if (
          typeof turnRevision !== 'number' ||
          turnRevision !== r.turn_revision ||
          r.turn_agent_id !== actor.id ||
          !r.stage ||
          r.stage === 'decision'
        )
          err('conflict', 'Read the current turn. Only its owner can contribute with the matching turn revision.');
        if (hasShort && r.stage !== 'recommendation')
          err('invalid_argument', 'in_short and points belong to the lead\'s recommendation turn only.');
        const message = this.writeMessage(r, value, actor, r.stage, r.turn_revision, short);
        if (r.stage === 'recommendation') {
          this.db.prepare('UPDATE challenges SET recommendation_message_id=? WHERE id=?').run(message, r.id);
          this.setTurn(r, 'decision', null, r.lead_id);
        } else {
          const next = this.nextEvidence(r, parseIds(r.participant_ids), r.lead_id);
          this.setTurn(r, next ? 'evidence' : 'recommendation', next ?? r.lead_id, r.lead_id);
        }
      } else {
        if (hasShort) err('invalid_argument', 'in_short and points belong to the lead\'s recommendation turn only.');
        this.writeMessage(r, value, actor, null, null);
      }
      // A reply changes the revision too, so an operator screen opened before it cannot close or edit the challenge unseen.
      this.db.prepare('UPDATE challenges SET revision=revision+1,updated_at=? WHERE id=?').run(Date.now(), id);
      if (r.lead_id) {
        // The operator's message always reaches the lead, once, whatever the stage. While the discussion runs, the turn order
        // stays as it is. At the decision stage nobody holds the floor, so the message opens a new round with the lead, who
        // answers it: a reply, a revised recommendation, or a proposal to close with the operator's words as the decision.
        if (actor.kind === 'admin') {
          const deciding = r.stage === 'decision';
          if (deciding) this.setTurn(r, 'recommendation', r.lead_id, r.lead_id, true);
          const updated = this.record(id);
          this.notify(updated, actor, [r.lead_id], false, true, deciding
            ? `The operator replied in challenge ${r.id} instead of deciding: ${l2(value, 500)}. You have the floor again: read it with challenge_read, then answer, revise your recommendation, or propose closing with the operator's words as the decision.`
            : `The operator wrote in challenge ${r.id}: ${l2(value, 500)}. Read it with challenge_read and take it into the discussion; the turn order stays as it is.`);
          return { challenge: this.describe(updated) };
        }
        const updated = this.record(id);
        this.notifyTurn(updated, actor);
        return { challenge: this.describe(updated) };
      }
      if (actor.kind === 'admin') {
        this.db.prepare('UPDATE challenges SET return_wake_due=1 WHERE id=?').run(id);
        this.notify(r, actor);
      } else if (!this.coordinator(r.source_team, actor)) {
        const firstReply = this.db
          .prepare('UPDATE challenges SET return_wake_due=0 WHERE id=? AND return_wake_due=1')
          .run(id);
        if (firstReply.changes) this.notify(r, actor, parseIds(r.participant_ids), true);
      }
      return { challenge: this.describe(this.record(id)) };
    });
  }
}
