/**
 * `assistant_onboarding` (docs/assistant.md, "A new PC"): the Assistant adds a PC, and the prompt the hub renders for it
 * goes to the operator's panel only, with the one-time code the new PC asks for. Both are kept in memory until the code
 * expires, are never stored, and are never part of what the agent reads.
 */
import { KeyError } from '../keys/keys.js';
import type { Assistant, RequestRow, RoleRow } from './assistant.js';
import type { Changes } from './changes.js';

const ADD = 'POST /api/pcs/add';

export interface PcPrompt { change_id: string; pc: { id: string; name: string }; prompt: string; code: string; expires_at: number }

interface Added { pc: { id: string; name: string }; code: string; connector_prompt: string | null; pairing: { code_expires_at: number } | null }

export class Onboarding {
  private readonly prompts = new Map<string, PcPrompt[]>();
  constructor(private readonly a: Assistant, private readonly changes: Changes) {
    a.onEnd((r) => this.drop(r.id));
  }

  async addPc(r: RoleRow, q: RequestRow, o: { name: string; description?: string; relay_id?: string }): Promise<{ change_id: string; pc: { id: string; name: string }; note: string }> {
    const name = o.name.trim();
    if (!name) throw new KeyError('invalid_argument', 'Name the PC.');
    // require_prompt: when the hub cannot render a prompt, nothing is created and the refusal says what to fix.
    const body = { name, ...(o.description ? { description: o.description } : {}), ...(o.relay_id ? { relay_id: o.relay_id } : {}), require_prompt: true };
    const made = await this.changes.make(r, q, { key: ADD, url: '/api/pcs/add', pathname: '/api/pcs/add' }, body, `Add the PC "${name.slice(0, 80)}"`);
    const x = made.answer as Added;
    const pc = { id: x.pc.id, name: x.pc.name };
    if (x.connector_prompt && x.pairing) {
      const list = this.prompts.get(q.id) ?? [];
      list.push({ change_id: made.change.id, pc, prompt: x.connector_prompt, code: x.code, expires_at: x.pairing.code_expires_at });
      this.prompts.set(q.id, list);
    }
    return { change_id: made.change.id, pc,
      note: x.connector_prompt ? 'The PC was added. Its prompt is in the operator\'s Assistant panel, under this request; you do not see it. Tell the operator to copy it from there, and to approve the PC once it has paired.'
        : 'The PC was added, but the hub made no prompt. The operator makes one with New prompt on the PC in the console.' };
  }

  /** The prompts a request made that still work, for the operator's panel. */
  forRequest(requestId: string): PcPrompt[] { this.purge(); return this.prompts.get(requestId) ?? []; }
  /** Forget prompts whose code expired, and those of changes that were undone. */
  purge(): void {
    const now = this.a.clock();
    for (const [id, list] of this.prompts) {
      const live = list.filter((p) => p.expires_at > now && this.changes.get(p.change_id)?.status === 'applied');
      if (live.length) this.prompts.set(id, live); else this.prompts.delete(id);
    }
  }
  private drop(roleId: string): void {
    for (const id of this.prompts.keys()) if (this.a.request(id)?.role_id === roleId) this.prompts.delete(id);
  }
}
