/**
 * The share page (docs/dashboard-ux.md, "Share page"). Its code is loaded from public/app.js in vm and the screen it
 * returns checked: a task's share shows its files at once as thumbnails under one line that names the task, who handed
 * them to whom and when; the page says only what is unusual; Revoke and Delete sit in the overflow and ask first. The
 * data it is drawn from is task-attachments-console.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { mdRender } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const line = (start: string) => slice(start, '\n');

const data: Record<string, any> = {};
const ctx: Record<string, any> = { data, mdRender };
vm.createContext(ctx);
vm.runInContext(
  ["const mdCtx = () => ({});", line('function mdDoc('), line('function prose('), line('const esc = '), line('const plural = '), line('const MON = '), line('const dt = '), line('const midTrunc = '), line('const overline = '), slice('function listOverline(', '/* Search field with chips'),
    "const ic = (n) => `<svg class=\"i\"><use href=\"#i-${n}\"/></svg>`; const cap = (s) => s[0].toUpperCase() + s.slice(1); const raw = (h) => ({ h });",
    "const row = (o) => `<div class=\"lrow\">${o.title.h ?? o.title}${o.trail || ''}</div>`; const none = (i, t) => `<p>${t}</p>`; const moreBtn = () => '<button data-dbar-more></button>';",
    "const ago = () => '1 h'; const S = { teams: [], convs: [] }; const agLabel = (id) => ({ agent_r: 'Code Reviewer 2' }[id] || id);",
    "const VIEWS = {}; const DR = { type: null, arg: null }; const api = async (p) => data[p]; const run = (f) => f(); const post = async () => {}; const toast = () => {}; const reopen = () => {}; const back = () => {}; const openD = async () => {};",
    line('const stPill = '), slice('const shWho = ', '/* The share page (docs'),
    slice('const TA_IMG = ', 'VIEWS.task = async'),
    slice('/* The share page (docs', '/* ---------- agent feedback'),
    'this.lib = { VIEWS, DR, pick: (p) => { SH_PICK = p; } };'].join('\n'),
  ctx,
);
const { VIEWS, DR, pick } = ctx.lib;

const at = new Date(2026, 10, 26, 15, 54).getTime();
const png = (path: string, size: number) => ({ path, size, type: 'image/png' });
const version = (n: number, files: object[], total: number, more: object = {}) => ({ version: n, status: 'published', note: `Round ${n}`, total_bytes: total, upload_kind: 'inline', created_at: at, added_by_label: 'Developer 1', files, ...more });
const task = { id: 'task_1', team_id: 'team_1', title: 'Timeline rows stay inside their card', assignee_label: 'Developer 1', reviewer_label: 'Code Reviewer 1' };
const submission = { id: 'shr_1', name: 'Submission: Timeline rows stay inside their card', status: 'open', task_id: 'task_1', task_role: 'submission', task, author_label: 'Developer 1', recipients: [], updated_at: at };
const two = [png('timeline-after-1440.png', 75776), png('timeline-after-375.png', 51200)];
async function page(share: { id: string }, versions: object[], feedback: object[] = []) {
  const sp = `/shares/${share.id}`;
  data[sp] = { share }; data[`${sp}/versions`] = { versions }; data[`${sp}/feedback`] = { feedback };
  return VIEWS.share(share.id);
}
const sub = (h: string) => (/<p class="sh-sub">(.*?)<\/p>/.exec(h)?.[1] ?? '').replace(/<[^>]+>/g, '');

describe('a task submission', () => {
  it('drops the "Submission:" prefix and says the task, who sent it to whom, when, the version, the files and the size', async () => {
    const r = await page(submission, [version(1, two, 126976)]);
    expect(r.t).toContain('>Timeline rows stay inside their card</span>');
    expect(r.t).not.toContain('>Submission:');
    expect(r.dbar.title).toBe('Timeline rows stay inside their card');
    expect(sub(r.b)).toBe('Submission for the task · Developer 1 → Code Reviewer 1 · 26 Nov, 15:54 · v1 · 2 files, 124 KB');
    expect(r.b).toContain('<button type="button" class="lnk" data-task="team_1|task_1" title="Timeline rows stay inside their card">the task</button>');
  });
  it('shows both screenshots without a click, each name over its size, from the task\'s byte route', async () => {
    const r = await page(submission, [version(1, two, 126976)]);
    expect(r.b.match(/class="ta-th"/g)).toHaveLength(2);
    expect(r.b).toContain('src="/api/tasks/task_1/attachments/submission/file?path=timeline-after-1440.png&amp;v=1" alt="" loading="lazy"');
    expect(r.b).toContain('<em>74 KB</em>');
    expect(r.b).toContain('data-ta-view="0|0"');
    expect(r.b).not.toMatch(/\shidden[\s>]/); // nothing is folded away
    expect(r.b).toContain('<div class="overline"><span>Files</span><span aria-hidden="true">·</span><span>v1</span></div>');
    expect(r.b).not.toContain('id="shV"');
  });
  it('shows only what is unusual: no author card, no "Published", no "Through the hub", no Danger zone, no repeated note', async () => {
    const h = (await page(submission, [version(1, two, 126976)])).b;
    for (const gone of ['Recipients', 'Updated', 'Published', 'published', 'Through the hub', 'Danger zone', 'Round 1', 'id="shD"']) expect(h).not.toContain(gone);
    const odd = (await page(submission, [version(1, two, 126976, { upload_kind: 'bridge' })])).b;
    expect(sub(odd)).toContain('· Through a PC bridge');
  });
  it('puts Download all in the header, and Revoke and Delete in the overflow, each asking first', async () => {
    const r = await page(submission, [version(1, two, 126976)]);
    expect(r.a).toContain('data-sh-all>');
    expect(r.a).toContain('Download all</button>');
    expect(r.a).toContain('data-dbar-more');
    expect(r.dbar.act).toContain('aria-label="Download all"');
    const menu = r.dbar.menu.filter(Boolean);
    expect(menu.map((m: { label: string }) => m.label)).toEqual(['Revoke share', 'Delete share…']);
    for (const m of menu) expect(m.confirm).toBeTruthy();
  });
  it('renders share feedback as Markdown and keeps the file path literal', async () => {
    const r = await page(submission, [version(1, two, 126976)], [{ author_label: 'Code Reviewer 1', kind: 'comment', version: 1, status: 'open', created_at: at, path: 'report_2026.md', body: 'Looks **right**.\n\n- Check `at`' }]);
    expect(r.b).toContain('<span>Feedback</span>');
    expect(r.b).toContain('Looks <strong>right</strong>.');
    expect(r.b).toContain('<li>Check <code>at</code>');
    expect(r.b).toContain('>report_2026.md</span>');
  });
  it('names only the sender when the task has no reviewer, and the assignee for a brief', async () => {
    expect(sub((await page({ ...submission, task: { ...task, reviewer_label: null } }, [version(1, two, 126976)])).b)).toContain('Submission for the task · Developer 1 · 26 Nov');
    const brief = await page({ ...submission, name: 'Brief: Timeline rows', task_role: 'brief', author_label: 'The operator' }, [version(1, two, 126976, { added_by_label: 'The operator' })]);
    expect(brief.dbar.title).toBe('Timeline rows');
    expect(sub(brief.b)).toContain('Brief for the task · The operator → Developer 1 ·');
  });
  it('offers a version picker only with more than one version, opens the newest and keeps an older pick while it redraws', async () => {
    const V = [version(1, [png('old.png', 1024)], 1024, { added_by_label: 'Developer 3' }), version(2, two, 126976)];
    let r = await page(submission, V);
    expect(r.b).toContain('<select class="isel" id="shV" aria-label="Version"><option value="2" selected>v2</option><option value="1">v1</option></select>');
    expect(sub(r.b)).toContain('· v2 ·');
    DR.type = 'share'; DR.arg = 'shr_1'; pick({ id: 'shr_1', v: 1 });
    r = await page(submission, V);
    expect(sub(r.b)).toContain('Developer 3 → Code Reviewer 1 · 26 Nov, 15:54 · v1 · 1 file, 1 KB');
    expect(r.b).toContain('path=old.png&amp;v=1');
    // Coming to the page afresh opens the newest again.
    DR.type = 'shares'; DR.arg = undefined;
    expect(sub((await page(submission, V)).b)).toContain('· v2 ·');
  });
  it('accepts a pinned share address on refresh and rejects malformed versions', () => {
    const validate = vm.runInNewContext(line('const RID = ') + '\n(' + slice("share: (a) => {", "}, app:").slice(7) + "})");
    for (const arg of ['shr_1', 'shr_1|1', 'shr_1|23']) expect(validate(arg)).toBe(true);
    for (const arg of ['shr_1|', 'shr_1|0', 'shr_1|1.5', 'shr_1|1|2', 'shr_1|9007199254740993']) expect(validate(arg)).toBe(false);
  });
  it('opens the exact version attached to a completed task even after a newer publication', async () => {
    await page(submission, [version(1, [png('reviewed.png', 512)], 512), version(2, two, 126976)]);
    const pinned = await VIEWS.share('shr_1|1');
    expect(pinned.b).toContain('path=reviewed.png&amp;v=1');
    await expect(VIEWS.share('shr_1|3')).rejects.toThrow('attached share version is unavailable');
  });
  it('opens no file of a revoked share, and offers only Delete', async () => {
    const r = await page({ ...submission, status: 'revoked' }, [version(1, two, 126976)]);
    expect(r.b).not.toContain('<img');
    expect(r.b).not.toContain('/attachments/');
    expect(r.b).toContain('This share is revoked, so its files can no longer be opened.');
    expect(r.b).toContain('timeline-after-1440.png');
    expect(r.a).not.toContain('Download all');
    expect(r.dbar.act).toBe('');
    expect(r.dbar.menu.filter(Boolean).map((m: { label: string }) => m.label)).toEqual(['Delete share…']);
  });
});

describe('an agent\'s own share', () => {
  const own = { id: 'shr_2', name: 'Submission: notes', status: 'open', task_id: null, task: null, author_label: 'Developer 1', recipients: ['agent:agent_r'], updated_at: at };
  it('keeps its name, says who it went to and lists the files without opening them', async () => {
    const r = await page(own, [version(1, [{ path: 'notes.txt', size: 2048 }], 2048, { note: 'Read the second part', added_by_label: null, upload_kind: 'channel' })]);
    expect(r.dbar.title).toBe('Submission: notes');
    expect(sub(r.b)).toBe('Developer 1 → Code Reviewer 2 · 26 Nov, 15:54 · v1 · 1 file, 2 KB · Over a channel');
    expect(r.b).toContain('Read the second part');
    expect(r.b).toContain('notes.txt');
    expect(r.b).toContain('The console lists this share&#39;s files but does not open them.');
    expect(r.b).not.toContain('/attachments/');
    expect(r.a).not.toContain('Download all');
  });
  it('says nobody yet without a recipient', async () => {
    expect(sub((await page({ ...own, recipients: [] }, [version(1, [{ path: 'a', size: 1 }], 1, { added_by_label: null })])).b)).toMatch(/^Developer 1 → nobody yet · /);
  });
});
