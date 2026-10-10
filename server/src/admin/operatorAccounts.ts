import { tx, type Db } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import { hashPassword, totp } from '../util/crypto.js';
import { MemberScope, type ScopeOverride } from './memberScope.js';
import type { InviteRecords } from '../onboarding/inviteRecords.js';
import { boundOperatorSeat } from './operatorSeat.js';

export const COMPONENTS = ['blueprint', 'tasks', 'feed', 'messages', 'vault', 'graph', 'topology'] as const;
export type Component = (typeof COMPONENTS)[number];
/** A display-safe account and its current project permissions. */
export interface ProjectPerson {
  id: string; name: string; role: 'admin' | 'member'; components: readonly Component[];
}
/** How a person collaborates in a project (ADR-017, section 1.5): a label that chooses the write route; the saved values stay what counts. */
export type Collab = 'viewer' | 'teammate' | 'independent';
export type CollabRole = 'contributor' | 'decider';
export interface ContributeInput { teams?: string[]; external_ok?: boolean }
export const MIN_PASSWORD = 12;
export interface UserRow {
  id: string; username: string; password_hash: string; totp_secret: string | null; status: 'active' | 'disabled'; created_at: number; last_login_at: number | null;
  role: 'admin' | 'member'; display_name: string | null; external: number; org: string | null; expires_at: number | null; totp_required: number;
  created_by: string | null; expired_at: number | null; password_set: number; totp_last_step: number | null; password_changed_at: number | null;
}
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
export interface GrantInput { project_id: string; components?: string[]; vault_folders?: string[]; may_export?: boolean; delegation?: DelegationInput; collab?: Collab; collab_role?: CollabRole; contribute?: ContributeInput }
/** A team about to become an Independent person's workspace that already holds other people's work (see the optional module documentation). */
export interface Takeover { project_id: string; team_id: string; team_name: string; papers: number; items: number; others: number }
export interface GrantView { project_id: string; project_key: string | null; project_name: string | null; components: Component[]; vault_folders: string[]; may_export: boolean; granted_by: string | null; granted_at: number; delegation: DelegationInput; collab: Collab; collab_role: CollabRole | null; collab_tuned: boolean; contribute: { teams: string[]; external_ok: boolean }; team_text?: string[] }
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

export class OperatorAccounts {
  constructor(protected readonly db: Db, protected readonly audit: Audit) {}

  row(id: string): UserRow | null { return (this.db.prepare('SELECT * FROM admin_users WHERE id=?').get(id) as unknown as UserRow) ?? null; }
  projectPeople(_projectId: string, ids?: readonly string[]): ProjectPerson[] {
    const id = boundOperatorSeat(this.db);
    if (!id || (ids && !ids.includes(id))) return [];
    const person = this.db.prepare(`SELECT id, COALESCE(NULLIF(display_name,''),username) name FROM admin_users
      WHERE id=? AND role='admin' AND external=0 AND status='active' AND password_set=1 AND expires_at IS NULL`)
      .get(id) as {id:string;name:string}|undefined;
    return person ? [{...person,role:'admin',components:COMPONENTS}] : [];
  }
  /** 2FA is required for this user only when the admin asks for it; it is off by default, external users included (§1.4). */
  totpRequired(u: Pick<UserRow, 'totp_required'>): boolean { return !!u.totp_required; }
  /** Enrolled in 2FA where it is required: until then the session reaches only /api/me, /api/totp/* and /api/logout. */
  ready(u: Pick<UserRow, 'totp_required' | 'totp_secret'>): boolean { return !this.totpRequired(u) || u.totp_secret !== null; }
  isExpired(u: Pick<UserRow, 'expires_at'>, now = Date.now()): boolean { return u.expires_at !== null && u.expires_at <= now; }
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
  setOwnPassword(u: UserRow, password: string, keepSessionHash: Buffer) {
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
  storeFolderDelegation(_id: string, _path: string, _delegation: string): void { throw err('denied', 'The optional account provider is unavailable.'); }
  deciderTeams(_id: string): string[] { return []; }
  invites(): InviteRecords | null { return null; }
  clearDemoState(): void {}
  recentBlueprintWrites(_id: string, _since: number): number { throw err('denied', 'The optional account provider is unavailable.'); }
  recordBlueprintWrite(_id: string, _project: string, _at: number): void { throw err('denied', 'The optional account provider is unavailable.'); }
  trustedAuthors(_teamId: string): string[] { return []; }
  teamDeciders(_teamId: string): string[] { return []; }
  activeTeamDeciders(_teamId: string): string[] { return []; }
  teamsWithDeciders(): string[] { return []; }
  hasProjectGrant(_id: string, _projectId: string): boolean { return false; }
  replaceTeamDeciders(_teamId: string, _ids: string[], _actor: Actor, _now: number): void { throw err('denied', 'The optional account provider is unavailable.'); }
  memberScope(id: string, external: boolean, override?: ScopeOverride): MemberScope { return new MemberScope(this.db, id, external, override); }
  accountAgents(_id: string, _external: boolean): AccountAgentView[] { return []; }

  create(_input: { username: string; role?: 'admin' | 'member'; display_name?: string | null; external?: boolean; org?: string | null; expires_at?: number | null; totp_required?: boolean }, _actor: Actor): unknown { throw err('denied', 'This hub has one operator account.'); }
  previewFolderGrants(_id: string, _grants: FolderGrantInput[]): unknown { throw err('denied', 'Additional accounts are unavailable.'); }
  setFolderGrants(_id: string, _grants: FolderGrantInput[], _actor: Actor): unknown { throw err('denied', 'Additional accounts are unavailable.'); }
  enforceExpiry(_row: UserRow, _now = Date.now()): void {}
  sweepExpired(_now = Date.now()): number { return 0; }
  mayRedeem(_machineId: string, _invitation: { id: string; machine_id: string | null; owner_user_id: string }): boolean { return false; }
  auditFilter(_account: string | undefined, _decisionsOnly: boolean): { where: string[]; args: string[] } | null { return null; }
  reachGuard?: <T>(agentIds: string[], fn: () => T) => T;
  onOwnerAccess: ((id: string, why: 'expired' | 'disabled' | 'enabled' | 'renewed') => void) | null = null;
}
