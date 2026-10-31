/**
 * Remove PC in the console (docs/operations.md, "Remove a PC"): the PC page's Danger zone and the phone ⋯ menu offer it only to
 * an admin and only when the PC is not active; its sheet shows the preview, or why it is refused, and asks for the PC's name,
 * the password and the code; the Database page's run history names the PC. Read from the source files.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (...p: string[]) => readFileSync(join(process.cwd(), '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const js = read('server', 'public', 'app.js');
const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); return js.slice(i, js.indexOf('\n}\n', i) + 3); };

describe('Remove PC', () => {
  it('is offered to an admin only when the PC is not active, in the Danger zone and the phone menu', () => {
    expect(js).toContain('canRm = adm && (!on || dscGone)');
    expect(js).toContain("canRm ? dz('trash', 'Remove PC',");
    expect(js).toContain("canRm ? { label: 'Remove PC…', icon: 'trash', bad: true, fn: () => run(() => pcRemoveSheet(p)) } : null");
  });
  it('previews first, lists the refusals with nothing to run, else asks for the name, password and code', () => {
    const f = fn('pcRemoveSheet');
    expect(f).toContain('api(`/pcs/${encodeURIComponent(p.id)}/remove`)');
    expect(f).toMatch(/if \(v\.refusals\.length\) \{[^]*?can't be removed yet[^]*?Close<\/button>[^]*?return;/);
    expect(f).toContain("confirm: v.pc.name");
    expect(f).toContain("goLabel: 'Back up and remove'");
    expect(f).toContain('preview_total: v.total');
    const sheet = fn('dbhSheet');
    expect(sheet).toContain("Type the PC's name to confirm");
    expect(sheet).toContain("(!confirm || $('#dbhName', sh).value.trim() === confirm)");
  });
  it('shows each agent\'s outcome, and the run history names the PC', () => {
    expect(js).toContain("const RPC_OUT = { removed: ['Removed', 'bad'], kept: ['Archived, kept', 'info'], detached: ['Detached', 'idle'] };");
    expect(js).toContain("r.kind === 'remove_pc' ? (r.ok ? `Removed PC ${d.pc || ''}");
  });
});
