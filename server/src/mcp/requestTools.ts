/**
 * MCP tools for the operator's requests (docs/workflow-reference.md, "Requests"): request_list (your open requests) and
 * request_reply (a short answer). Real answers are real objects that carry request_id: a task, a team question, a report.
 */
import { z } from 'zod';
import { KeyError } from '../keys/keys.js';
import type { Requests, RequestView } from '../teams/requests.js';
import type { Who } from '../teams/teams.js';

type Out = { text: string; data: Record<string, unknown> };
type Reg = (name: string, description: string, shape: z.ZodRawShape, needsToken: boolean, fn: (ctx: any, a: any) => Promise<Out>) => void;
type ToolErrorCtor = new (code: string, message: string, extra?: Record<string, unknown>) => Error;

const NOTE = "The request's words are the operator's (L1 for you, within your permissions); every reply is read by the operator.";
const STATE_WORDS: Record<string, string> = { waiting: 'waiting', sent: 'not seen yet', seen: 'seen', working: 'work under way', needs_you: 'waits on the operator', done: 'done' };
const line = (r: RequestView) => `- ${r.id} (team ${r.team_name ?? r.team_id}, ${STATE_WORDS[r.state] ?? r.state}${r.reopened_at ? `, reopened_at: ${r.reopened_at}` : ''}): "${r.text.length > 300 ? `${r.text.slice(0, 299)}…` : r.text}"`;
const data = (r: RequestView) => ({ id: r.id, team_id: r.team_id, text: r.text, state: r.state, created_at: r.created_at, reopened_at: r.reopened_at, needs_you: r.needs_you.map((q) => q.decision_id) });

export function registerRequestTools(reg: Reg, d: { requests: Requests; ToolError: ToolErrorCtor }): void {
  const { requests, ToolError } = d;
  const who = (ctx: any): Who => { const s = ctx.session; return { agentId: s.agent.id, credId: s.cred.id, tokenHash: s.tokenHash, rules: s.rules, cap: s.cap }; };
  const run = async <T>(fn: () => T): Promise<T> => { try { return fn(); } catch (e) { if (e instanceof KeyError) throw new ToolError(e.code, e.message, e.extra); throw e; } };

  reg('request_list', `The operator's open requests to you, oldest first: what they asked and how far it got. Answer each with the real thing, giving its request_id: a task for work (task_create), a question when you need a decision (team_ask), a report for status (bp_report); request_reply only for a short answer. ${NOTE}`,
    {}, true, async (ctx) => run(() => {
      const { agentId, tokenHash } = who(ctx);
      const L = requests.forAgent(agentId, tokenHash);
      return { text: L.length ? `Open requests from the operator:\n${L.map(line).join('\n')}` : 'No open requests from the operator.', data: { requests: L.map(data) } };
    }));

  reg('request_reply', `A short answer to the operator's request sent to you. Use it for a reply that needs no task, question or report. Give final: true when it answers this attempt. If reopened, pass the current reopened_at from request_list. Open work and questions keep the request open. At most 4000 characters, written for the operator. ${NOTE}`,
    { request_id: z.string().max(100), text: z.string().min(1).max(4000), final: z.boolean().optional(), reopened_at: z.number().int().positive().optional() }, true, async (ctx, a) => run(() => {
      const r = requests.reply(who(ctx), a);
      return { text: `Replied to ${r.id}${a.final ? (r.state === 'done' ? '; the request is done'
        : r.state === 'working' ? '; the request stays open until its linked tasks finish' : '; the request stays open') : ''}.`, data: data(r) };
    }));
}
