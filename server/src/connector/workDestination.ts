import { z } from 'zod';

export const DESTINATION_RE = /^dst_[a-z0-9]{6,32}$/;
export const approvalId = z.string().regex(/^[a-f0-9]{32}$/);
export const workClient = z.enum(['codex', 'claude', 'hermes']);
export const soloClient = workClient.extract(['codex', 'claude']);
export const workDestination = z.object({
  machine_id: z.string().min(1).max(100),
  destination_id: z.string().regex(DESTINATION_RE),
  approval: approvalId,
  client: workClient,
}).strict();

export type WorkDestination = z.infer<typeof workDestination>;
export const reportedWorkClient = { claude: 'claude_code', codex: 'codex', hermes: 'hermes' } as const;
