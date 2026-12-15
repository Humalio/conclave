/**
 * Console wording around blocked and withdrawn tasks (docs/dashboard-ux.md, task screen and Alerts): an alert that quotes a
 * reason ends the sentence once, and a withdrawn proposal reads "Withdrawn and discarded" on its task screen, as on Home.
 * The lines are cut from public/app.js and run here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain, esc } from '../public/md.js';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };

describe('console: the blocked and withdrawn alerts end their sentence once', () => {
  const alerts = (reason?: string) => {
    const src = `${line('const alWhy = ')}\nreturn { ${line('    task_blocked: [')}\n${line('    task_withdrawn: [')} };`;
    const d = { task: 'Tidy the list', team: 'Orchard', agent: 'Dev', reason };
    const m = new Function('mdPlain', 'd', 'teamName', 'openTask', src)(mdPlain, d, d.team, []) as Record<string, [string, string]>;
    return { blocked: m.task_blocked![1], withdrawn: m.task_withdrawn![1] };
  };
  const blocked = '"Tidy the list" in Orchard is blocked';
  const withdrawn = 'Dev withdrew "Tidy the list" from the backlog of Orchard';
  const kept = ' It is discarded and stays in the history.';

  it('adds no stop after a reason that ends with . ! or ?, also inside Markdown marks', () => {
    for (const r of ['It is part of another task.', 'Stop!', 'Who owns this?', '**Done elsewhere.**', 'It is part of another task.\n']) {
      expect(alerts(r)).toEqual({ blocked: `${blocked}: ${r.trim()}`, withdrawn: `${withdrawn}: ${r.trim()}${kept}` });
    }
  });
  it('adds the stop after any other reason, and when there is none', () => {
    expect(alerts('It is part of another task')).toEqual({ blocked: `${blocked}: It is part of another task.`, withdrawn: `${withdrawn}: It is part of another task.${kept}` });
    for (const r of [undefined, '', '  ']) expect(alerts(r)).toEqual({ blocked: `${blocked}.`, withdrawn: `${withdrawn}.${kept}` });
  });
});

describe('console: the task timeline names a withdrawn proposal', () => {
  const from = js.indexOf('  const tlRows = dayTimelineRows('), to = js.indexOf('  const fold = (cls, label, body', from);
  const days = js.slice(js.indexOf('function dayTimelineRows('), js.indexOf('\n}\n', js.indexOf('function dayTimelineRows(')) + 3);
  const labels = /^const TE_LABEL = {.*};/m.exec(js)![0];
  const titles = (events: Record<string, unknown>[]) => {
    const rowsOf = new Function('events', 'row', 'raw', 'esc', 'overline', 'planDate', 'auTime', 'proseLine', 'prose', 'agLabel', 'nm', 'evActor', `${labels}\n${days}\n${js.slice(from, to)}\nreturn tlRows;`);
    const seen: string[] = [], same = (t: unknown) => String(t);
    rowsOf(events.map((e) => ({ actor_kind: 'agent', actor_id: 'agent-a', created_at: 0, ...e })), (o: { attrs: { title: string } }) => { seen.push(o.attrs.title); return ''; },
      same, same, same, same, same, same, same, same, () => 'Dev', () => 'Dev');
    return seen;
  };

  it('reads "Withdrawn and discarded", while a cancelled task still reads "Cancelled"', () => {
    expect(titles([
      { tool: 'task_cancel', from_status: 'backlog', to_status: 'discarded' },
      { tool: 'task_cancel', from_status: 'in_progress', to_status: 'cancelled' },
    ])).toEqual(['Withdrawn and discarded · Dev', 'Cancelled · Dev']);
    expect(js).toContain("case 'discarded': return ['Withdrawn and discarded'"); // Home's activity feed, the same words
  });
});

describe('console: the note atop a discarded task', () => {
  const from = js.indexOf('const tkGoneNote = '), to = js.indexOf('\n};\n', from);
  const note = (events: Record<string, unknown>[]) => {
    expect(from).toBeGreaterThan(-1);
    const f = new Function('vnote', 'esc', 'dt', 'tkReason', `${js.slice(from, to + 3)}\nreturn tkGoneNote;`)(
      (h: string) => h, esc, () => '27 Nov, 10:20', mdPlain) as (e: unknown[]) => string;
    return f(events.map((e) => ({ created_at: 1, ...e })));
  };
  const withdrawn = { tool: 'task_cancel', from_status: 'backlog', to_status: 'discarded' };

  it('says a withdrawn proposal was withdrawn, with the date and the reason', () => {
    expect(note([{ tool: 'task_create', to_status: 'backlog' }, { ...withdrawn, note: '**Part of** another <task>.' }]))
      .toBe('<b>Withdrawn and discarded on 27 Nov, 10:20</b>: Part of another &lt;task&gt;.');
    expect(note([withdrawn])).toBe('<b>Withdrawn and discarded on 27 Nov, 10:20</b>');
  });
  it('keeps the operator\'s own words for one the operator discarded', () => {
    expect(note([{ tool: 'admin_discard', to_status: 'discarded', note: 'Not now' }]))
      .toBe('<b>Discarded 27 Nov, 10:20.</b> Nobody works on it; it stays in the history. Your note: Not now');
    expect(note([])).toBe('<b>Discarded.</b> Nobody works on it; it stays in the history.');
    expect(js).toContain("gone ? tkGoneNote(events) : ''");
  });
});
