import type { InviteRow } from './onboarding.js';

export interface InviteRecords {
  get(id: string): InviteRow | undefined;
  byMachine(pc: string, status?: 'open' | 'redeemed', except?: string): InviteRow | undefined;
  list(owner?: string): InviteRow[];
  insert(row: Pick<InviteRow, 'id' | 'team_id' | 'role' | 'team_role' | 'owner_user_id' | 'folders' | 'template_id' | 'bound' | 'relay_id' | 'created_by' | 'created_at' | 'expires_at'>): void;
  end(id: string, status: 'expired' | 'revoked', at: number, actor?: string | null): void;
  assignPc(id: string, pc: string): void;
  codeOpened(id: string, at: number): void;
  redeem(id: string, request: string, agent: string, at: number): void;
}
