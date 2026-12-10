/**
 * A task's Full timeline shows a progress note as formatted text (docs/dashboard-ux.md, Task page): the one-line excerpt is the note's inline
 * Markdown through the console's safe renderer (bold, code, links; no raw HTML), and a longer or multi-line note opens in place, rendered whole.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdInline } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
const note = '**Cause found.** The 3MF samples are beam lattices: see `Lattice.cs` and [the report](https://example.com/r). <img src=x onerror=alert(1)>';

describe('the timeline excerpt', () => {
  it('renders bold, a code span and a link, and lets no raw HTML through', () => {
    const h = mdInline(note, {});
    expect(h).toContain('<strong>Cause found.</strong>');
    expect(h).toMatch(/<code[^>]*>Lattice\.cs<\/code>/);
    expect(h).toMatch(/<a [^>]*href="https:\/\/example\.com\/r"[^>]*>the report<\/a>/);
    expect(h).not.toContain('<img');
    expect(h).not.toContain('**');
  });
  it('is built from the note by the timeline row: markers dropped, one line, agent ids named, long notes open whole', () => {
    const at = js.indexOf('const long = e.tool === \'task_submit\''), b = js.slice(at, at + 1800);
    expect(b).toContain('proseLine(note.replace(');
    expect(b).toContain(".trim().slice(0, 300)");
    expect(b).toContain('agLabel(id)');
    expect(b).toContain('<details class="tk-tle"><summary>${rw}</summary><div class="tk-tlf">${prose(note)}</div></details>');
    expect(b).not.toContain('noteH(trunc(e.note');
  });
  it('the opened note is laid out under the row, and the excerpt keeps the row\'s one-line ellipsis', () => {
    expect(css).toMatch(/\.tk-tle>summary\{list-style:none;cursor:pointer;color:var\(--text\)\}/);
    expect(css).toMatch(/\.tk-tlf\{padding:0 var\(--s3\) var\(--s3\) 48px/);
    expect(css).toMatch(/\.lrow-meta\{display:block;[^}]*text-overflow:ellipsis;white-space:nowrap\}/);
  });
});

describe('the timeline rows stay inside their card', () => {
  it('the fold styles its own summary only, so a row that opens inside it is neither shrunk to its text nor turned', () => {
    // As a descendant rule, `inline-flex` reached the rows' summaries: they grew to their text's width and the card cut them off.
    expect(css).not.toMatch(/\.task-brief(\[open\])? summary/);
    expect(css).toMatch(/\.task-brief>summary\{display:inline-flex;/);
    expect(css).toMatch(/\.task-brief\[open\]>summary svg\{transform:rotate\(90deg\)\}/);
  });
  it('a row that opens keeps the divider between rows, but not first in the list or under a day', () => {
    expect(css).toContain('.tk-tle>summary>.lrow:first-child{border-top:1px solid var(--line)}');
    expect(css).toContain('.event-timeline>.overline+.tk-tle>summary>.lrow{border-top:0}');
  });
  it('opens a note a phone cannot show on its line, and gives every row its title as a tooltip', () => {
    const from = js.indexOf('  const tlRows = dayTimelineRows('), to = js.indexOf('  const fold = (cls, label, body', from);
    const grouping = js.slice(js.indexOf('function dayTimelineRows('), js.indexOf('const bpRevRow = '));
    const rowsOf = new Function('events', 'row', 'raw', 'esc', 'overline', 'planDate', 'auTime', 'proseLine', 'prose', 'agLabel', 'nm', 'evActor', 'TE_LABEL', `${grouping}\n${js.slice(from, to)}\nreturn tlRows;`);
    const seen: { chev: boolean; attrs: { title: string } }[] = [];
    const ev = (note: string, actor_kind = 'agent') => ({ tool: 'task_progress', note, actor_kind, actor_id: 'agent-a', created_at: 0 });
    const same = (t: unknown) => String(t);
    const html = rowsOf([ev('x'.repeat(32)), ev('y'.repeat(33)), ev('two\nlines'), ev('', 'admin')], (o: (typeof seen)[number]) => { seen.push(o); return '<r>'; }, same, same, same, same, same, same, same,
      same, () => 'Dev & co', () => '<a>Dev</a>', { task_progress: 'Progress' }) as string;
    expect(seen.map((o) => o.chev)).toEqual([false, true, true, false]);
    expect(html.match(/<details class="tk-tle">/g)).toHaveLength(2);
    expect(seen[0].attrs.title).toBe('Progress · Dev & co'); // row() escapes it
    expect(seen[3].attrs.title).toBe('Progress · <a>Dev</a>'); // not an agent: evActor's own words (Admin or Hub)
  });
});
