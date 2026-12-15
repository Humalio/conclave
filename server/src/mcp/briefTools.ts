/** MCP tool for the agent brief (docs/agent-library.md §8, §10): brief_read. */
import { z } from 'zod';
import { KeyError } from '../keys/keys.js';
import type { Library } from '../library/library.js';

type Out = { text: string; data: Record<string, unknown> };
type Reg = (name: string, description: string, shape: z.ZodRawShape, needsToken: boolean, fn: (ctx: any, a: any) => Promise<Out>) => void;
type ToolErrorCtor = new (code: string, message: string, extra?: Record<string, unknown>) => Error;

export function registerBriefTools(reg: Reg, library: Library, ToolError: ToolErrorCtor): void {
  const run = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof KeyError) throw new ToolError(e.code, e.message); throw e; } };
  reg('brief_read', 'Read your brief (L0: follow it): everything the operator assigned to you now (team role, roles, rules, guides, subagents, resources), the same text the connector writes to your instruction file. Read it again when a notice says your brief changed. item: one item\'s full text (a shortened one names its id); a directive read this way counts as read. ack: true records that you read this version, which also confirms every directive it shows in full.', {
    index: z.boolean().optional().describe('List assigned item IDs, titles and versions, 50 per page'),
    offset: z.number().int().min(0).optional().describe('Starting position in the index'),
    item: z.string().max(100).optional().describe('One item of your brief by id, for its full text'),
    ack: z.boolean().optional().describe('Record that you read the current version; confirms every directive it shows in full'),
  }, true, async (ctx, a) => {
    const me: string = ctx.session.agent.id;
    if (a.index) {
      if (a.item || a.ack) throw new ToolError('invalid_argument', 'Choose either an index page or a read.');
      const items = run(() => library.build(me)?.items ?? []);
      const offset = a.offset ?? 0, page = items.slice(offset, offset + 50);
      return { text: page.map((i) => i.id + ' - ' + i.title + ' v' + i.version).join('\n') || 'No more items.',
        data: { trust: 'L0', items: page, total: items.length, next_offset: offset + page.length < items.length ? offset + page.length : null } };
    }
    if (a.item) {
      // ack records a read of the whole brief; with one item it would be dropped silently (the notice would stay).
      if (a.ack) throw new ToolError('invalid_argument', 'Choose either one item or a whole-brief read with ack.');
      const i = run(() => library.readItem(me, a.item));
      return { text: '## ' + i.title + ' (' + i.id + ' v' + i.version + ')\n\n' + i.text,
        data: { trust: 'L0', item: i } };
    }
    const b = run(() => (a.ack ? library.seen(me) : library.current(me)));
    if (!b) return { text: 'You have no brief on this hub.', data: { trust: 'L0', brief: null } };
    return { text: b.text + (a.ack ? `\n\nRecorded that you read brief v${b.version}.` : ''),
      data: { trust: 'L0', version: b.version, size: b.size, text: b.text, shortened: b.shortened.map((x) => x.id), files: b.files.map((f) => ({ kind: f.kind, name: f.name, sha256: f.sha256 })), ...(a.ack ? { acked: b.version } : {}) } };
  });
}
