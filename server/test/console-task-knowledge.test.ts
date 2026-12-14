import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { esc, mdPlain, mdRender } from '../public/md.js';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const fn = (name: string) => js.slice(js.indexOf('function ' + name + '('), js.indexOf('\n}', js.indexOf('function ' + name + '(')) + 2);
const render = (member = false) => new Function('MU', 'mdText', 'esc', 'routeOf', 'vlLink', 'cap', 'ic', 'prose', 'pill',
  fn('taskKnowledgeAccessH') + fn('taskKnowledgeH') + '\nreturn taskKnowledgeH;')(
  { on: member }, (s: string) => esc(mdPlain(s)), esc, (view: string, arg: string) => '#' + view + '/' + encodeURIComponent(arg),
  (path: string, anchor: string, label: string) => `<a href="#vault/${encodeURIComponent(path)}#${encodeURIComponent(anchor)}">${label}</a>`,
  (s: string) => s[0].toUpperCase() + s.slice(1), () => '', mdRender, (label: string, tone: string) => `<span class="pill ${tone}">${label}</span>`);

const note = { id: 'ref-note', kind: 'note', source: '/vault/Review lesson.md', section: 'Boundary conditions', title: 'Review lesson',
  reason: 'Read the **limits**. <script>alert(1)</script>', revision: 'sha256:0123456789abcdef', current_revision: 'sha256:fedcba9876543210' };
const decision = { id: 'ref-decision', kind: 'decision', source: 'dec_fixture', title: 'Use the **exception**?', status: 'answered',
  reason: 'Use this for the next round.', revision: null, current_revision: null };

it('shows reasons, note anchors, linked revisions and decision state on the same accessible list', () => {
  const html = render()([note, decision], { canEdit: true });
  expect(html).toContain('aria-label="Relevant knowledge"');
  expect(html).toContain('#vault/%2Fvault%2FReview%20lesson.md#Boundary%20conditions');
  expect(html).toContain('Linked revision <code title="sha256:0123456789abcdef">0123456789ab</code> · Note has changed');
  expect(html).toContain('Read the <strong>limits</strong>.');
  expect(html).not.toContain('<script>');
  expect(html).toContain('href="#dec/dec_fixture"');
  expect(html).toContain('Decision · Answered');
  expect(html).toContain('data-knowledge-remove="ref-decision"');
});

it('uses the member decision route and hides mutation controls in read-only views', () => {
  const html = render(true)([decision]);
  expect(html).toContain('href="#m/dec/dec_fixture"');
  expect(html).not.toContain('data-knowledge-remove');
  expect(html).not.toContain('data-knowledge-add');
  expect(render(true)([])).toBe('');
  expect(render()([], { canEdit: true })).toBe('');
});

it('hides the card while nothing is linked, for editors and readers, and shows it from the first source', () => {
  expect(render()([])).toBe('');
  expect(render()([], { canEdit: true, showAccess: true, citationsPath: '/api/x/knowledge' })).toBe('');
  expect(render()(undefined, { canEdit: true })).toBe('');
  const one = render()([note], { canEdit: true });
  expect(one).toContain('aria-label="Relevant knowledge"');
  expect(one).toContain('Review lesson');
  expect(one).toContain('data-knowledge-add');
  expect(one).not.toContain('No sources linked');
  // Removing the last source redraws the task with an empty list: the card goes away again.
  expect(render()([note].filter((r) => r.id !== 'ref-note'), { canEdit: true })).toBe('');
});

it('keeps "Link source" in the task actions on desktop and phone while the card is hidden', () => {
  const task = js.slice(js.indexOf('const canLink = operator'), js.indexOf('// Main content and People stack'));
  expect(task).toContain('const linkFirst = canLink && !relevant_knowledge.length;');
  // Desktop: a header action next to the other task actions.
  expect(task).toContain('${linkFirst ? `<button type="button" class="btn sm" id="tkKnowledgeAdd" data-knowledge-add>${ic(\'plus\')}Link source</button>` : \'\'}');
  // Phone: the same entry in the task bar's menu, opening the same sheet.
  expect(task).toContain("linkFirst ? { label: 'Link source', icon: 'plus', fn: () => taskKnowledgeAdd(");
  // Either button opens "Link relevant knowledge" and redraws the task, so the card appears or disappears without a reload.
  expect(task).toContain("const knowledgeAdd = $('[data-knowledge-add]', box) || $('#tkKnowledgeAdd');");
  expect(task).toContain('taskKnowledgeAdd(knowledgeAdd, knowledgePath, redrawTask)');
  expect(fn('taskKnowledgeAdd')).toContain("title: 'Link relevant knowledge'");
});

it('uses that same component in task details and before the verdict in the review sheet', () => {
  const review = fn('muReview');
  expect(review).toContain("box.innerHTML = brief + notes + taskKnowledgeH(x.relevant_knowledge, { showAccess: operator, citationsPath: operator ? taskPath + '/knowledge' : '' }) + muReviewFilesH");
  expect(review.indexOf('id="muRf"')).toBeLessThan(review.indexOf('id="muRok"'));
  expect(js).toContain('${inShort}${knowledge}${taBrief}');
});

it('offers on-demand checks only for linked notes on operator surfaces', () => {
  const path = '/teams/team-fixture/tasks/task-fixture/knowledge';
  const html = render()([note, decision], { citationsPath: path });
  expect(html.match(/data-knowledge-check=/g)).toHaveLength(1);
  expect(html).toContain(`data-knowledge-check="${path}/ref-note/citations"`);
  expect(html).toContain('aria-label="Check sources cited by Review lesson"');
  expect(html).toContain('role="status" data-citation-status></p>');
  expect(render(true)([note])).not.toContain('Check sources');
});

it('offers identity repair on editable tasks and withholds the former link when the note is unavailable', () => {
  const path = '/teams/team-fixture/tasks/task-fixture/knowledge';
  const html = render()([{ ...note, status: 'missing', current_revision: null }], { canEdit: true, citationsPath: path });
  expect(html).toContain('Linked note unavailable');
  expect(html).toContain('Repair link…');
  expect(html).toContain(`data-knowledge-identity="${path}/ref-note/identity"`);
  expect(html).not.toContain('href="#vault');
  expect(html).not.toContain('data-knowledge-check');
  const review = render()([{ ...note, status: 'missing' }], { citationsPath: path });
  expect(review).toContain('Linked note unavailable');
  expect(review).not.toContain('data-knowledge-identity');
});

it('previews the note field for enable and leaves ambiguous copies unchecked', () => {
  const fields = new Function('esc', fn('taskNoteIdentityFields') + '\nreturn taskNoteIdentityFields;')(esc);
  const pending = fields({ state: 'untracked', source: '/vault/lesson.md', revision: 'sha256:fixture' });
  expect(pending.label).toBe('Enable note recovery');
  expect(pending.html).toContain('new vault revision');
  expect(pending.html).toContain('conclave_note_id: &lt;new ID&gt;');
  const present = fields({ state: 'untracked', source: '/vault/lesson.md', revision: 'sha256:fixture', portable_id: 'existing-id' });
  expect(present.html).toContain('uses the ID already in the note');
  const ambiguous = fields({ state: 'ambiguous', source: '/vault/lesson.md', candidates: [{ source: '/vault/<A>.md' }, { source: '/vault/<B>.md' }] });
  expect(ambiguous.label).toBe('Use selected note');
  expect(ambiguous.html.match(/type="radio"/g)).toHaveLength(2);
  expect(ambiguous.html).not.toContain('checked');
  expect(ambiguous.html).toContain('/vault/&lt;A&gt;.md');
  expect(fields({ state: 'missing', source: '/vault/lesson.md', candidates: [] }).label).toBe('');
});

it('checks identity first and sends only the revision selected by the operator', async () => {
  const fields = new Function('esc', fn('taskNoteIdentityFields') + '\nreturn taskNoteIdentityFields;')(esc);
  const source = '/fixture/identity';
  const candidates = [{ source: '/vault/A.md', revision: 'sha256:a' }, { source: '/vault/B.md', revision: 'sha256:b' }];
  const observed: unknown[] = [];
  let identity: Record<string, unknown> = { state: 'ambiguous', source: '/vault/Old.md', candidates };
  let choice: { value: string } | null = null;
  const open = new Function('api', 'taskNoteIdentityFields', 'openSheet', 'fbSheet', '$', 'post', 'toast', 'closeSheet',
    'async ' + fn('taskNoteIdentity') + '\nreturn taskNoteIdentity;')(
    async (url: string) => { observed.push(['GET', url]); return identity; },
    fields, () => {}, (opts: { onGo: () => Promise<string | undefined> }) => opts,
    () => choice, async (url: string, data: unknown) => observed.push(['POST', url, data]), () => {}, () => {});
  const sheet = await open({ dataset: { knowledgeIdentity: source }, isConnected: true }, () => {});
  expect(observed).toEqual([['GET', source]]);
  expect(await sheet.onGo()).toBe('Choose the note you want to use.');
  expect(observed).toHaveLength(1);
  choice = { value: '1' };
  await sheet.onGo();
  expect(observed[1]).toEqual(['POST', source + '/confirm', { source: '/vault/B.md', base_revision: 'sha256:b' }]);
  identity = { state: 'untracked', source: '/vault/Old.md', revision: 'sha256:before' };
  const enable = await open({ dataset: { knowledgeIdentity: source }, isConnected: true }, () => {});
  expect(observed.slice(2)).toEqual([['GET', source]]);
  await enable.onGo();
  expect(observed[3]).toEqual(['POST', source + '/enable', { base_revision: 'sha256:before' }]);
});

it('reports matching, changed and unknown revisions without asserting claims are correct', () => {
  const results = new Function('esc', 'pill', fn('taskCitationResults') + '\nreturn taskCitationResults;')(esc, (label: string) => label);
  const view = results({ state: 'needs_review', reason: 'One source could not be checked.', citations: [
    { key: 'FR-1', revision: 1, current_revision: 1, state: 'current' },
    { key: 'FR-2', revision: 1, current_revision: 2, state: 'needs_review' },
    { key: '<script>', revision: 3, current_revision: null, state: 'unverified' },
  ] });
  expect(view.message).toBe('Some cited revisions have changed. One source could not be checked.');
  expect(view.html).toContain('Matches cited revision');
  expect(view.html).toContain('Cited rev. 1 · Current rev. 2');
  expect(view.html).toContain('Changed');
  expect(view.html).toContain('Unknown');
  expect(view.html).not.toContain('<script>');
});

it('checks only when invoked and reports failure with a retry available', async () => {
  const status = { textContent: '' };
  const results = { innerHTML: '', replaceChildren() { this.innerHTML = ''; } };
  const endpoint = '/teams/team-fixture/tasks/task-fixture/knowledge/ref-note/citations';
  const button = { disabled: false, dataset: { knowledgeCheck: endpoint }, closest: () => ({}) };
  const paths: string[] = [];
  let reject = false;
  const check = new Function('$', 'api', 'taskCitationResults', 'async ' + fn('taskKnowledgeCheck') + '\nreturn taskKnowledgeCheck;')(
    (selector: string) => selector === '[data-citation-status]' ? status : results,
    async (path: string) => {
      paths.push(path);
      expect(button.disabled).toBe(true);
      if (reject) throw new Error('test network failure');
      return {};
    }, () => ({ message: 'Cited revisions match.', html: '<ul></ul>' }));
  expect(paths).toEqual([]);
  await check(button);
  expect(paths).toEqual([endpoint]);
  expect(status.textContent).toBe('Cited revisions match.');
  expect(results.innerHTML).toBe('<ul></ul>');
  reject = true;
  await check(button);
  expect(status.textContent).toContain('Try again.');
  expect(results.innerHTML).toBe('');
  expect(button.disabled).toBe(false);
});

it('distinguishes confirmed, denied and uncertain source access without printing agent identifiers', () => {
  const visible = {
    assignee: { state: 'allowed', agent_id: 'private-assignee' },
    reviewer: { state: 'denied', agent_id: 'private-reviewer' },
  };
  const mixed = {
    assignee: { state: 'unknown', reason: 'mixed_sessions' },
    reviewer: { state: 'unknown', reason: 'no_live_session' },
  };
  const missing = {
    assignee: { state: 'unknown', reason: 'unverified_session' },
    reviewer: { state: 'unassigned', agent_id: null },
  };
  const html = render()([{ ...note, access: visible }, { ...decision, access: mixed }, { ...note, access: missing }], { showAccess: true });
  expect(html).toContain('role="group" aria-label="Agent access"');
  expect(html).toContain('Assignee</span> <span class="pill ok">Can read');
  expect(html).toContain('Reviewer</span> <span class="pill bad">Cannot read');
  expect(html).toContain('Varies by session');
  expect(html).toContain('No active session');
  expect(html).toContain('Access unverified');
  expect(html).toContain('No agent assigned');
  expect(html).not.toContain('private-assignee');
  expect(html).not.toContain('private-reviewer');
  expect(render(true)([{ ...note, access: visible }])).not.toContain('Agent access');
  expect(render()([note], { showAccess: true })).not.toContain('Agent access');
});
