/**
 * The People interface (docs/modules.md, People): how core asks about the people who sign in to the console. Core alone
 * has one person, the operator, and answers with `OperatorPeople` below. An account module (the Users module) gives the
 * hub its own `People` through the manifest's `accounts` hook, and owns everything about the other people: their
 * accounts, what each may see (`PersonScope`), their routes and their records. Core never reads that module's tables.
 */
import { tx, type Db } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError, StatusError } from '../keys/keys.js';
import { hashPassword, totp } from '../util/crypto.js';
import { NO_AGENT_LINKS, type AgentLinks, type AgentLinksKit } from '../onboarding/agentLinks.js';
import { boundOperatorSeat } from '../admin/operatorSeat.js';
import type { RequestRow } from '../access/access.js';

export const COMPONENTS = ['blueprint', 'tasks', 'feed', 'messages', 'vault', 'graph', 'topology'] as const;
export type Component = (typeof COMPONENTS)[number];
/** A display-safe account and its current project permissions. */
export interface ProjectPerson {
  id: string; name: string; role: 'admin' | 'member'; components: readonly Component[];
}
/** How a person collaborates in a project (ADR-017, section 1.5): a label that chooses the write route; the saved values stay what counts. */
export type Collab = 'viewer' | 'teammate' | 'independent';
/** A person's role in the teams they work in, as the account module stores it; core reads only whether they approve (PersonScope.collab). */
export type PersonRole = string;
export interface ContributeInput { teams?: string[]; external_ok?: boolean }
export const MIN_PASSWORD = 12;
/** An account row as core stores it (admin_users). */
export interface UserRow {
  id: string; username: string; password_hash: string; totp_secret: string | null; status: 'active' | 'disabled'; created_at: number; last_login_at: number | null;
  display_name: string | null; totp_required: number;
  created_by: string | null; expired_at: number | null; password_set: number; totp_last_step: number | null; password_changed_at: number | null;
}
/** What the account module keeps about an account (core alone: an admin, not external, no organisation, no expiry). */
export interface AccountFacts { role: 'admin' | 'member'; external: number; org: string | null; expires_at: number | null }
/** An account with its account module's facts: what People.row returns. */
export type Person = UserRow & AccountFacts;
export const OPERATOR_FACTS: Readonly<AccountFacts> = Object.freeze({ role: 'admin', external: 0, org: null, expires_at: null });
/**
 * SQL for the values an account module keeps outside the core tables (docs/modules.md, People). Each takes the SQL of a
 * row's key and returns an expression core can use in a query; core alone answers with constants.
 */
export interface PeopleSql {
  role(userId: string): string;
  external(userId: string): string;
  expiresAt(userId: string): string;
  agentOwner(agentId: string): string;
  checkoutDelegate(checkoutId: string): string;
  /** The person a task came from: whose agent wrote its text. */
  taskOrigin(taskId: string): string;
  boardShared(projectId: string): string;
  readerOwner(readerId: string): string;
  /** Whether an audit row (its table alias) was written by a member. */
  memberEvent(alias: string): string;
}
export const OPERATOR_SQL: PeopleSql = Object.freeze({
  role: () => "'admin'", external: () => '0', expiresAt: () => 'NULL', agentOwner: () => 'NULL', checkoutDelegate: () => 'NULL', taskOrigin: () => 'NULL',
  boardShared: () => '0', readerOwner: () => 'NULL', memberEvent: () => '0',
});
/**
 * A grant's agent delegation (docs/authorization.md#owner-enforcement): teams of the project where the person's agents
 * may do team work, and folders of the grant where they may read or contribute. Omitted on a save: the grant keeps the
 * delegation it has. A new grant delegates nothing.
 */
/** Parse the stored `contribute` column. */
export const contributeOf = (raw: string | null | undefined): { teams: string[]; external_ok: boolean } => { const j = JSON.parse(raw || '{}') as { teams?: string[]; external_ok?: number | boolean }; return { teams: j.teams ?? [], external_ok: !!j.external_ok }; };
export interface DelegationInput { teams?: string[]; folders?: { path: string; mode: 'read' | 'contribute' }[] }
/** What the operator chose at a switch: the part the project-level items move into, and which move (none by default). */
export interface SwitchChoice { into: string | null; move: 'all' | 'none' | string[] }
export interface GrantInput { project_id: string; components?: string[]; vault_folders?: string[]; may_export?: boolean; delegation?: DelegationInput; collab?: Collab; collab_role?: PersonRole; contribute?: ContributeInput }
/** A team about to become an Independent person's workspace that already holds other people's work (see the optional module documentation). */
export interface Takeover { project_id: string; team_id: string; team_name: string; papers: number; items: number; others: number }
export interface GrantView { project_id: string; project_key: string | null; project_name: string | null; components: Component[]; vault_folders: string[]; may_export: boolean; granted_by: string | null; granted_at: number; delegation: DelegationInput; collab: Collab; collab_role: PersonRole | null; collab_tuned: boolean; contribute: { teams: string[]; external_ok: boolean }; team_text?: string[]; agents_auto?: boolean }
/** A folder grant (§1.2a): vault folders shared with a person, no project. Read by default; Contribute writes notes. */
export type FolderMode = 'read' | 'contribute';
export interface FolderGrantInput { path: string; mode?: FolderMode; may_export?: boolean; delegation?: { folders?: { path: string; mode: FolderMode }[] } }
export interface FolderGrantView { path: string; mode: FolderMode; may_export: boolean; granted_by: string | null; granted_at: number; delegation: { folders: { path: string; mode: FolderMode }[] } }
export interface ProjectGrantRecord { project_id: string; components: string; delegation: string; may_export: number; collab: Collab; contribute: string }
export interface FolderGrantRecord { path: string; mode: FolderMode; delegation: string; may_export: number }
export interface AccountAgentView {
  id: string;
  label: string;
  teams: { id: string; name: string; project_name: string | null }[];
  folders: { path: string; mode: 'read' | 'contribute' }[];
}

const err = (code: string, msg: string) => new KeyError(code, msg);
/** Folder paths are compared as "/A/B/": a leading and a trailing slash, no "..", no doubled slashes. */
export function normFolder(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((x) => x === '.' || x === '..')) throw err('invalid_argument', `"${p}" is not a vault folder.`);
  return `/${parts.join('/')}/`;
}
/** The rules for a password a user chooses (§1.4). */
export function checkNewPassword(password: string, username: string): void {
  if (password.length < MIN_PASSWORD) throw err('invalid_argument', `Choose a password of at least ${MIN_PASSWORD} characters.`);
  if (password.toLowerCase().includes(username.toLowerCase())) throw err('invalid_argument', 'The password must not contain the username.');
}

const within = (child: string, parent: string) => child.startsWith(parent);

/** Plain words for a request that needs another person's account on a hub that has only the operator. */
export const ONE_OPERATOR = 'This hub has only the operator\'s account. Install and switch on the Users module to add other people.';

/** A project a person may see, and how (see the account module's documentation). */
export interface PersonGrant { project_id: string; components: Set<Component>; folders: string[]; may_export: boolean; collab: Collab; collabRole: PersonRole | null; collabTeams: string[] }
/** A vault folder shared with a person without a project, Read or Contribute. */
export interface FolderGrant { path: string; mode: FolderMode; may_export: boolean; delegation: { folders?: { path: string; mode: FolderMode }[] } }
/**
 * Grants to read instead of the saved ones, for the grant editor's preview: the scope a save of them would give, so the
 * preview drops exactly what enforcement would drop.
 */
export interface ScopeOverride {
  grants?: { project_id: string; components: readonly string[]; vault_folders: string[]; may_export: boolean; collab?: Collab; collab_role?: PersonRole | null; contribute?: { teams: string[] } }[];
  folderGrants?: FolderGrant[];
}
/**
 * What one person other than the operator may see, built per request by the account module. Every scoped route filters
 * with it before paging, limits and counts. Vault paths are vault-relative ("Projects/X/a.md").
 */
export interface PersonScope {
  readonly userId: string;
  readonly external: boolean;
  readonly grants: ReadonlyMap<string, PersonGrant>;
  readonly folderGrants: readonly FolderGrant[];
  /** The same person's scope read again from the database, or null when it cannot be. */
  reload(): PersonScope | null;
  projects(c: Component): string[];
  has(projectId: string | null | undefined, c: Component): boolean;
  /** How the person works in a project: `approves` when they approve for their teams there (the account module's rule). */
  collab(projectId: string | null | undefined): { collab: Collab; approves: boolean; teams: string[] };
  mayExport(projectId: string | null | undefined): boolean;
  teams(c: Component): string[];
  team(teamId: string, c: Component): boolean;
  teamProject(teamId: string): string | null;
  agents(c?: Component): Set<string>;
  rooms(c?: Component): string[];
  room(roomId: string, c?: Component): string | null;
  folders(): string[];
  hiddenBy(relFolder: string): string | null;
  canSee(relPath: string, folder?: boolean): boolean;
  mayExportFile(relPath: string): boolean;
  folderGrant(key: string): FolderGrant | undefined;
  canWrite(relPath: string): boolean;
  isAncestor(relPath: string): string[];
  pathSql(column: string): { sql: string; args: string[] };
}
/** The scope of someone the hub has no grants for: sees nothing. Core alone has no one else, so this is all it hands out. */
export class NoScope implements PersonScope {
  readonly grants = new Map<string, PersonGrant>();
  readonly folderGrants: FolderGrant[] = [];
  constructor(readonly userId: string, readonly external: boolean) {}
  reload(): PersonScope | null { return null; }
  projects(): string[] { return []; }
  has(): boolean { return false; }
  collab() { return { collab: 'viewer' as const, approves: false, teams: [] }; }
  mayExport(): boolean { return false; }
  teams(): string[] { return []; }
  team(): boolean { return false; }
  teamProject(): string | null { return null; }
  agents(): Set<string> { return new Set(); }
  rooms(): string[] { return []; }
  room(): string | null { return null; }
  folders(): string[] { return []; }
  hiddenBy(): string | null { return null; }
  canSee(): boolean { return false; }
  mayExportFile(): boolean { return false; }
  folderGrant(): FolderGrant | undefined { return undefined; }
  canWrite(): boolean { return false; }
  isAncestor(): string[] { return []; }
  pathSql(): { sql: string; args: string[] } { return { sql: '0', args: [] }; }
}

/**
 * What core asks about people. `OperatorPeople` answers it for a hub with only the operator; an account module returns
 * its own (usually by extending `OperatorPeople`) from the manifest's `accounts` hook.
 */
export interface People {
  /** The account with its account module's facts, or null when it is gone. */
  row(id: string): Person | null;
  /** The account module's facts for an account (core alone: the operator's). */
  facts(id: string): AccountFacts;
  readonly sql: PeopleSql;
  /** The person who owns an agent (docs/authorization.md#agent-owners), or null. */
  agentOwner(agentId: string): string | null;
  agentsOwnedBy(userId: string): string[];
  unownedAgents(): string[];
  setAgentOwner(agentId: string, userId: string | null): void;
  /** The person an agent checkout is delegated to, or null. */
  checkoutDelegate(checkoutId: string): string | null;
  setCheckoutDelegate(checkoutId: string, userId: string | null): void;
  /** The person a task came from (docs/authorization.md#owner-enforcement): the owner of the agent that wrote its text, or null. */
  taskOrigin(taskId: string): string | null;
  setTaskOrigin(taskId: string, userId: string | null): void;
  /** Whether a project's task board is shared with the people who have its Tasks grant. */
  boardShared(projectId: string): boolean;
  setBoardShared(projectId: string, on: boolean): void;
  /** The audit action a change of the board switch is recorded with. */
  readonly boardAudit: string;
  /** The stored kind of a person other than the operator: vault revisions' author_kind, and the audit details of their Blueprint writes. */
  readonly personKind: string;
  /** Vault folders a person owns, for the folder write check. */
  folderOwners(): { path: string; owner: string }[];
  readerOwner(readerId: string): string | null;
  setReaderOwner(readerId: string, userId: string | null): void;
  /** Marks an audit row as written by a member (the Users module keeps the mark; core alone has no members). */
  markMemberEvent(eventId: number): void;
  /** The name the console shows for this account (its display name, else its username), or null when it is gone. */
  displayName(id: string): string | null;
  projectPeople(projectId: string, ids?: readonly string[]): ProjectPerson[];
  totpRequired(u: Pick<UserRow, 'totp_required'>): boolean;
  ready(u: Pick<UserRow, 'totp_required' | 'totp_secret'>): boolean;
  isExpired(u: Pick<Person, 'expires_at'>, now?: number): boolean;
  totpStep(secret: string, code: string, now?: number): number | null;
  useTotp(userId: string, secret: string, code: string, now?: number): boolean;
  vaultRoots(projectId: string): string[];
  restrictedAt(folder: string): string | null;
  setOwnPassword(u: Person, password: string, keepSessionHash: Buffer): void;
  /** Route keys a person with a filtered scope may reach (admin/scopes.ts); every other filtered route answers 403. */
  readonly readyRoutes: ReadonlySet<string>;
  /** What this person may see. */
  memberScope(id: string, external: boolean, override?: ScopeOverride): PersonScope;
  grants(id: string): GrantView[];
  folderGrants(id: string): FolderGrantView[];
  projectGrantRecords(id: string): ProjectGrantRecord[];
  ownerGrantSql(): string;
  folderGrantRecords(id: string): FolderGrantRecord[];
  storeFolderDelegation(id: string, path: string, delegation: string): void;
  clearDemoState(): void;
  recentBlueprintWrites(id: string, since: number): number;
  recordBlueprintWrite(id: string, project: string, at: number): void;
  trustedAuthors(teamId: string): string[];
  /** ADR-035: whether a collaborator's own agents' changes in their own part apply without asking (the grant's switch, on by default). Core alone: no collaborators. */
  memberAutoApply(userId: string, projectId: string): boolean;
  /** Who approves for a team (TeamApprovals below): the account module's own, made once with what it needs from the hub. */
  approvals(kit: ApprovalsKit): TeamApprovals;
  /** Where a PC joins on a link the account module made (onboarding/agentLinks.ts): made once, at the hub's start. */
  agentLinks(kit: AgentLinksKit): AgentLinks;
  accountAgents(id: string, external: boolean): AccountAgentView[];
  create(input: { username: string; role?: 'admin' | 'member'; display_name?: string | null; external?: boolean; org?: string | null; expires_at?: number | null; totp_required?: boolean }, actor: Actor): unknown;
  previewFolderGrants(id: string, grants: FolderGrantInput[]): unknown;
  setFolderGrants(id: string, grants: FolderGrantInput[], actor: Actor): unknown;
  enforceExpiry(row: Person, now?: number): void;
  sweepExpired(now?: number): number;
  /** The audit rows of one account (`account`), narrowed by the account module's own query fields; null when nothing is asked. */
  auditFilter(account: string | undefined, query: Record<string, unknown>): { where: string[]; args: string[] } | null;
  reachGuard?: <T>(agentIds: string[], fn: () => T) => T;
  onOwnerAccess: ((id: string, why: 'expired' | 'disabled' | 'enabled' | 'renewed') => void) | null;
}

/** People on a hub with only the operator: one account, no grants, nothing to delegate or decide. */
export class OperatorPeople implements People {
  constructor(protected readonly db: Db, protected readonly audit: Audit) {}

  row(id: string): Person | null {
    const u = this.db.prepare('SELECT * FROM admin_users WHERE id=?').get(id) as unknown as UserRow | undefined;
    return u ? { ...u, ...this.facts(id) } : null;
  }
  facts(_id: string): AccountFacts { return { ...OPERATOR_FACTS }; }
  readonly sql: PeopleSql = OPERATOR_SQL;
  agentOwner(_agentId: string): string | null { return null; }
  memberAutoApply(_userId: string, _projectId: string): boolean { return false; }
  agentsOwnedBy(_userId: string): string[] { return []; }
  unownedAgents(): string[] { return (this.db.prepare('SELECT id FROM agents').all() as { id: string }[]).map((r) => r.id); }
  /** Core alone stores no owner: the operator's agents and unowned ones are the same (the operator is accepted, nothing kept). */
  setAgentOwner(_agentId: string, userId: string | null): void { if (userId && userId !== boundOperatorSeat(this.db)) throw err('denied', ONE_OPERATOR); }
  checkoutDelegate(_checkoutId: string): string | null { return null; }
  setCheckoutDelegate(_checkoutId: string, userId: string | null): void { if (userId) throw err('denied', ONE_OPERATOR); }
  /** Core alone records no task origin: every agent is the operator's, so no task comes from another owner. */
  taskOrigin(_taskId: string): string | null { return null; }
  setTaskOrigin(_taskId: string, userId: string | null): void { if (userId) throw err('denied', ONE_OPERATOR); }
  boardShared(_projectId: string): boolean { return false; }
  setBoardShared(_projectId: string, on: boolean): void { if (on) throw err('denied', ONE_OPERATOR); }
  readonly boardAudit: string = 'blueprint.board_shared';
  readonly personKind: string = 'person';
  folderOwners(): { path: string; owner: string }[] { return []; }
  readerOwner(_readerId: string): string | null { return null; }
  setReaderOwner(_readerId: string, userId: string | null): void { if (userId) throw err('denied', ONE_OPERATOR); }
  markMemberEvent(_eventId: number): void { /* core alone has no members */ }
  displayName(id: string): string | null { const u = this.row(id); return u ? u.display_name || u.username : null; }
  projectPeople(_projectId: string, ids?: readonly string[]): ProjectPerson[] {
    const id = boundOperatorSeat(this.db);
    if (!id || (ids && !ids.includes(id))) return [];
    const person = this.db.prepare(`SELECT id, COALESCE(NULLIF(display_name,''),username) name FROM admin_users
      WHERE id=? AND status='active' AND password_set=1`)
      .get(id) as {id:string;name:string}|undefined;
    return person ? [{...person,role:'admin',components:COMPONENTS}] : [];
  }
  /** 2FA is required for this user only when the admin asks for it; it is off by default, external users included (§1.4). */
  totpRequired(u: Pick<UserRow, 'totp_required'>): boolean { return !!u.totp_required; }
  /** Enrolled in 2FA where it is required: until then the session reaches only /api/me, /api/totp/* and /api/logout. */
  ready(u: Pick<UserRow, 'totp_required' | 'totp_secret'>): boolean { return !this.totpRequired(u) || u.totp_secret !== null; }
  isExpired(u: Pick<Person, 'expires_at'>, now = Date.now()): boolean { return u.expires_at !== null && u.expires_at <= now; }
  /** The 30-second step a code belongs to (the current one or a neighbour, for clock drift), or null for a wrong code. */
  totpStep(secret: string, code: string, now = Date.now()): number | null {
    const c = code.trim(), at = Math.floor(now / 30_000);
    for (const o of [-1, 0, 1]) if (totp(secret, now, o) === c) return at + o;
    return null;
  }
  /** Check a user's code and use it up: a code counts only for a step after the last one accepted, so each code works once. */
  useTotp(userId: string, secret: string, code: string, now = Date.now()): boolean {
    const step = this.totpStep(secret, code, now);
    return step !== null && this.db.prepare('UPDATE admin_users SET totp_last_step=? WHERE id=? AND (totp_last_step IS NULL OR totp_last_step<?)').run(step, userId, step).changes === 1;
  }

  /** The project's vault roots (§1.2); an empty list means the default /Projects/<name>/. */
  vaultRoots(projectId: string): string[] {
    const p = this.db.prepare('SELECT name, vault_roots FROM projects WHERE id=?').get(projectId) as { name: string; vault_roots: string } | undefined;
    if (!p) throw err('not_found', 'project not found');
    const roots = JSON.parse(p.vault_roots) as string[];
    return roots.length ? roots.map(normFolder) : [normFolder(`/Projects/${p.name}/`)];
  }
  /** A restricted folder at or above this path: granting the path (or anything inside it) needs care (§1.2, §1.4). */
  restrictedAt(folder: string): string | null {
    const rows = this.db.prepare('SELECT path FROM vault_folder_flags WHERE restricted=1').all() as { path: string }[];
    return rows.map((r) => normFolder(r.path)).find((r) => within(folder, r)) ?? null;
  }
  /** The signed-in user replaces their own password (the caller checked the current one); their other sessions end. */
  setOwnPassword(u: Person, password: string, keepSessionHash: Buffer) {
    checkNewPassword(password, u.username);
    tx(this.db, () => {
      this.db.prepare('UPDATE admin_users SET password_hash=?, password_set=1, password_changed_at=? WHERE id=?').run(hashPassword(password), Date.now(), u.id);
      this.db.prepare('DELETE FROM admin_sessions WHERE admin_id=? AND id_hash<>?').run(u.id, keepSessionHash);
    });
    this.audit.event({ kind: 'admin', id: u.id, role: u.role }, 'user.password_changed', { kind: 'user', id: u.id });
  }

  grants(_id: string): GrantView[] { return []; }
  folderGrants(_id: string): FolderGrantView[] { return []; }
  projectGrantRecords(_id: string): ProjectGrantRecord[] { return []; }
  ownerGrantSql(): string { return '0'; }
  folderGrantRecords(_id: string): FolderGrantRecord[] { return []; }
  storeFolderDelegation(_id: string, _path: string, _delegation: string): void { throw err('denied', ONE_OPERATOR); }
  clearDemoState(): void {}
  recentBlueprintWrites(_id: string, _since: number): number { throw err('denied', ONE_OPERATOR); }
  recordBlueprintWrite(_id: string, _project: string, _at: number): void { throw err('denied', ONE_OPERATOR); }
  trustedAuthors(_teamId: string): string[] { return []; }
  approvals(_kit: ApprovalsKit): TeamApprovals { return OPERATOR_APPROVALS; }
  agentLinks(_kit: AgentLinksKit): AgentLinks { return NO_AGENT_LINKS; }
  readonly readyRoutes: ReadonlySet<string> = new Set();
  memberScope(id: string, external: boolean, _override?: ScopeOverride): PersonScope { return new NoScope(id, external); }
  accountAgents(_id: string, _external: boolean): AccountAgentView[] { return []; }

  create(_input: { username: string; role?: 'admin' | 'member'; display_name?: string | null; external?: boolean; org?: string | null; expires_at?: number | null; totp_required?: boolean }, _actor: Actor): unknown { throw err('denied', ONE_OPERATOR); }
  previewFolderGrants(_id: string, _grants: FolderGrantInput[]): unknown { throw err('denied', ONE_OPERATOR); }
  setFolderGrants(_id: string, _grants: FolderGrantInput[], _actor: Actor): unknown { throw err('denied', ONE_OPERATOR); }
  enforceExpiry(_row: Person, _now = Date.now()): void {}
  sweepExpired(_now = Date.now()): number { return 0; }
  auditFilter(_account: string | undefined, _query: Record<string, unknown>): { where: string[]; args: string[] } | null { return null; }
  reachGuard?: <T>(agentIds: string[], fn: () => T) => T;
  onOwnerAccess: ((id: string, why: 'expired' | 'disabled' | 'enabled' | 'renewed') => void) | null = null;
}

/** What an account module's approvals get from the hub. `enabled` is false while the module is off. */
export interface ApprovalsKit { audit: Audit; alias: string; enabled: () => boolean }
/** An access request, as far as approving it goes. */
export interface ApprovalRequest { team_id?: string | null; actions: string[]; resource: string; requested_duration_s: number | null }
/**
 * Who approves a team's items besides the operator (docs/modules.md, "Team approvals"). Core asks this for every act on a
 * team's questions, tasks, requests and Blueprint proposals, and records the actor it returns. Core alone has nobody
 * else, so the operator decides everything (`OPERATOR_APPROVALS`); an account module answers with its own people.
 */
export interface TeamApprovals {
  /** What core calls these people in the texts it writes ("an approver of your team"): the account module's own word. */
  readonly noun: string;
  /** The actor to record for an act on a team's item; a person who may not approve it gets an error. */
  act(actor: Actor, person: PersonScope | undefined, teamId: string | null, notFound?: string): Actor;
  /** The teams this person approves for now. */
  approverTeams(userId: string): string[];
  isApprover(userId: string, teamId: string): boolean;
  /** The people named to approve for a team, whether or not they can act now. */
  approversFor(teamId: string): string[];
  /** The people who can approve for a team now. */
  activeApprovers(teamId: string): string[];
  /** Whether a request lies inside its team's limits for approvers (`seconds`: the grant an approval would make). */
  withinCeiling(r: ApprovalRequest, seconds?: number): boolean;
  mayApproveRequest(userId: string, r: ApprovalRequest, seconds?: number): boolean;
  /** The access requests this person may decide, newest first. */
  requestsFor(userId: string, status: string | undefined, limit?: number): RequestRow[];
  /** Told about each new question of a team. */
  routed(decisionId: string, teamId: string): void;
  /** What the person's own account answer (GET /api/me) adds. */
  personView(userId: string): Record<string, unknown>;
  /** The error for someone who may see a team's item but not approve it (403). */
  refusal(message: string): KeyError;
}
/** The noun with its article, for texts built from TeamApprovals.noun ("an approver", "an editor"). */
export const anA = (noun: string): string => (/^[aeiou]/i.test(noun) ? 'an ' : 'a ') + noun;
export const capFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** Core alone: the operator decides everything, and a person other than the operator reaches nothing. */
export const OPERATOR_APPROVALS: TeamApprovals = Object.freeze({
  noun: 'approver',
  act(actor: Actor, person: PersonScope | undefined, _teamId: string | null, notFound = 'not found'): Actor { if (person) throw new KeyError('not_found', notFound); return actor; },
  approverTeams: () => [], isApprover: () => false, approversFor: () => [], activeApprovers: () => [],
  withinCeiling: () => false, mayApproveRequest: () => false, requestsFor: () => [], routed: () => {}, personView: () => ({}),
  refusal: (message: string) => new StatusError('operator_only', message, 403),
});
const boundApprovals = new WeakMap<Db, TeamApprovals>();
/** The hub's team approvals for this database: set once at start, like People. */
export function bindApprovals(db: Db, approvals: TeamApprovals): void { boundApprovals.set(db, approvals); }
/** The team approvals bound to this database, or the operator's answers when none is. */
export function approvalsOf(db: Db): TeamApprovals { return boundApprovals.get(db) ?? OPERATOR_APPROVALS; }

const bound = new WeakMap<Db, People>();
/** The hub's People for this database: set once at start, so code that holds only the database asks the same People. */
export function bindPeople(db: Db, people: People): void { bound.set(db, people); }
/** The People bound to this database, or the operator's answers when none is (a database opened outside a hub). */
export function peopleOf(db: Db): People {
  // Not cached: a hub binds its People at start, and an answer asked before that must not stick.
  return bound.get(db) ?? new OperatorPeople(db, null as unknown as Audit);
}
