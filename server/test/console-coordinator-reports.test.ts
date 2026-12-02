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
    expect(js).toContain("label: 'Coordinator reports', detail: 'Read reports already submitted', icon: 'note', fn: () => openD('tstatus', id)");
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

  it('shows the question first with how far it got, never an endless Waiting', () => {
    const line = js.slice(js.indexOf('function tsDeliveryLine'), i);
    expect(line).toContain('to pick it up.');
    expect(line).toContain('has it');
    expect(line).toContain('Not delivered: ');
    expect(line).toContain('No reply after 30 min: ');
    expect(line).toContain('is connected but has not picked up the request.');
    expect(line).toContain("d.problem === 'rate_limited'");
    expect(line).toContain('RUN_PROBLEM[d.problem]');
    expect(view).toContain('<b>You asked ${esc(ago(st.requested_at))} ago');
    expect(view).toContain("Ask again</button>");
    expect(view).toContain("post(`${tp}/status-request`, { note: st.request_note || undefined })");
    expect(view).not.toContain('Update requested ${');
  });

  it('puts the answer under the question, folds earlier questions, and checks every 30 s while one is open', () => {
    expect(view).toContain('answered · ${esc(dt(a.answered_at))}');
    expect(view).toContain('without a reply to the question.');
    expect(view).toContain('Earlier questions (${olderQ.length})');
    expect(view).toContain('}, 30000);');
    expect(view).toContain("if (DR.type !== 'tstatus' || DR.arg !== teamId) { clearInterval(tsLiveT); return; }");
  });

  it('leaves the old name nowhere in the console', () => {
    expect(js).not.toContain('Team status');
  });
});
