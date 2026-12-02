/**
 * Agent links (docs/modules.md, "Agent links"): a PC that joins on a link an account provider made for a person other
 * than the operator. Core asks this hook where onboarding meets such a link: the pairing answer, the PC's choices, its
 * own requests and the person a checkout moves the agent for. Core alone has no links (`NO_AGENT_LINKS`): every code is
 * one the operator made with Add PC.
 */
import type { Actor, Audit } from '../audit/audit.js';
import type { Db } from '../db/db.js';
import type { Credential, Keys, Machine } from '../keys/keys.js';
import type { Rule } from '../policy/engine.js';
import type { Teams } from '../teams/teams.js';
import type { FolderIn, TeamRole } from './onboarding.js';

/** The owner's folder grants that hold each folder, or the problems that refuse them (Onboarding.ownerFolders). */
export interface OwnerFolders { problems: string[]; delegated: { grant: string; path: string; mode: 'read' | 'contribute' }[]; grants: { path: string; mode: string; delegation: string }[] }

/** One agent a link brings in. */
export interface JoinIn {
  teamId: string; role: string; teamRole: TeamRole; owner: string; folders: FolderIn[]; bound: number;
  templateId: string | null; /** From `ceiling`. */ rules: Omit<Rule, 'id'>[]; job: string; prompt: string;
}

/** What a link needs from onboarding. Call the writing parts inside the caller's transaction (`tx`). */
export interface AgentLinksKit {
  db: Db; keys: Keys; teams: Teams; audit: Audit;
  /** False while the account provider is off: the links then answer nothing. */
  enabled: () => boolean;
  now(): number;
  /** The folders as onboarding takes them; each problem goes to `bad`. */
  foldersIn(v: unknown, field: string, bad: (field: string, rule: string) => void): FolderIn[];
  /** The checked ceiling an approval gives: the template's rules, else the rules the folders give. Throws on a bad rule. */
  ceiling(folders: FolderIn[], templateId: string | null): Omit<Rule, 'id'>[];
  /** The owner's folder grants that hold each folder, or the problems that refuse them. */
  ownerFolders(owner: string, folders: FolderIn[]): OwnerFolders;
  /** Whether an open checkout holds the team: no agent may join it then. */
  teamCheckedOut(teamId: string): boolean;
  /** A new PC record, named from `base` by the PC name rule and made unique (`fallback` when nothing is left of it). */
  newPc(base: string, fallback: string, description: string, actor: Actor): Machine;
  pcKey(machineId: string): Credential | null;
  newPcKey(pc: Machine, actor: Actor): Credential;
  revokeCodes(machineId: string, statuses: string[]): number;
  /** A new pairing code for the PC and its key; the code itself is returned once. */
  newCode(machineId: string, keyId: string): string;
  /** Whether a code of this PC has paired. */
  codePaired(machineId: string): boolean;
  /** The checks every PC request passes: onboarding on for the key, no lockdown. */
  requireCapability(app: Credential, what: string): void;
  /**
   * Creates the agent (owned by `owner`, with the role), delegates its folders within the owner's grants and files its
   * approved add_agents request with one slot for the PC, which the connector picks up by itself. Returns both ids.
   */
  fileJoin(app: Credential, pc: Machine, j: JoinIn): { requestId: string; agentId: string };
  /** Adds an entry to a request's history (its action is the provider's string). */
  history(requestId: string, actor: Actor, action: string, details: unknown): void;
  /** Wakes whoever waits on the request. */
  changed(requestId: string): void;
  /** The request as the PC reads it (GET /onboard/requests/:id). */
  statusView(requestId: string): unknown;
}

/** Where onboarding asks about links. */
export interface AgentLinks {
  /** What `POST /connector/v1/pair` adds for a PC whose code came from a link (`code_kind` and what it names), or null. */
  paired(pcId: string): ({ code_kind: string } & Record<string, unknown>) | null;
  /** `GET /onboard/choices` for a linked PC, or null for a PC the operator added. */
  choices(app: Credential): ({ kind: string } & Record<string, unknown>) | null;
  /** The sentence that refuses a linked PC's own requests, or null. */
  requestRefusal(app: Credential): string | null;
  /** The person a linked PC joined for (a checkout moves their agent), or null. */
  pcOwner(pcId: string): string | null;
}

/** Core alone: no code is a link. */
export const NO_AGENT_LINKS: AgentLinks = Object.freeze({
  paired: () => null, choices: () => null, requestRefusal: () => null, pcOwner: () => null,
});
