/**
 * Operator console: the screen with a team coordinator's status reports is called "Coordinator reports" everywhere it is named:
 * the team's Team popup, the screen's title, breadcrumb and phone bar, its empty state and the demo guide.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const i = js.indexOf('VIEWS.tstatus = async');
const view = js.slice(i, js.indexOf('\nVIEWS.tbuild', i));

describe('console: Coordinator reports', () => {
  it('names the row in the Team popup, the breadcrumb and the demo guide', () => {
    expect(js).toContain("label: 'Coordinator reports', icon: 'note', fn: () => openD('tstatus', id)");
    expect(js).toContain("attrs: { 'data-tstatus': id } }");
    expect(js).toContain("tstatus: navUnder(teamUp, 'Coordinator reports')");
    expect(js).toContain("['Coordinator reports', 'tstatus']");
  });

  it('heads the screen the same way, on a desktop and on a phone, and says when there is none yet', () => {
    expect(view).toContain('${esc(t.name)} · Coordinator reports</span>');
    expect(view).toContain("here: { label: 'Coordinator reports' }");
    expect(view).toContain("dbar: { title: 'Coordinator reports' }");
    expect(view).toContain("none('note', 'No coordinator reports yet')");
  });

  it('leaves the old name nowhere in the console', () => {
    expect(js).not.toContain('Team status');
  });
});
