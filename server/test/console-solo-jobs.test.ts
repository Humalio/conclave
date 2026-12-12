import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const take = (name: string, next: string) => js.slice(js.indexOf(`function ${name}(`), js.indexOf(`function ${next}(`));

describe('on-demand jobs on Home', () => {
  it('keeps on-demand creation available without an active job', () => {
    expect(html).toMatch(/data-add [^>]*aria-haspopup="dialog"/);
    expect(html).toMatch(/id="soloJobsCard"[^>]* hidden>/);
    expect(js).toContain("['New on-demand task', 'Ask an agent or start a temporary worker.', 'pc', () => openOnDemandTask(anchor)]");
    expect(js).toContain("t === 'new-job'");
    expect(take('renderSoloJobs', 'updateSoloJob')).toContain('card.hidden = !jobs.length');
  });

  it('offers both routes before starting a job', async () => {
    const buttons = new Map<string, { onclick?: () => unknown }>();
    const select = (s: string) => {
      const b = {};
      buttons.set(s, b);
      return b;
    };
    const visits: string[] = [];
    const open = new Function('S', 'openSheet', 'ic', '$', 'openExistingTaskAgent', 'run', 'openSoloJob',
      take('openOnDemandTask', 'openExistingTaskAgent').replace(/async $/, '') + '\nreturn openOnDemandTask;')(
        { me: { role: 'admin' } }, () => ({}), () => '', select,
        () => visits.push('ask'), (action: () => unknown) => action(), () => visits.push('temporary'));
    open();
    expect(visits).toEqual([]);
    await buttons.get('[data-task-existing]')?.onclick?.();
    await buttons.get('[data-task-temporary]')?.onclick?.();
    expect(visits).toEqual(['ask', 'temporary']);
  });

  it('lists only current approvals on online PCs with cleanup enabled and a text client', () => {
    const source = js.slice(js.indexOf('const WORK_CLIENTS'), js.indexOf('function renderSoloJobs('));
    const placement = new Function(source + '\nreturn workPlacement;')();
    const pc = { id: 'pc_one', name: 'Lab PC', recruit_placement_ready: true, connector: { online: true, remote_cleanup: true,
      clients: [{ client: 'claude_code' }], destinations: [{ id: 'dst_old', label: 'Old' }, { id: 'dst_new', label: 'Jobs', approval: 'known' }] } };
    const result = placement([pc, { ...pc, connector: { ...pc.connector, online: false } },
      { ...pc, connector: { ...pc.connector, remote_cleanup: false } },
      { ...pc, connector: { ...pc.connector, clients: [{ client: 'hermes' }] } }]);
    expect(result.choices).toEqual([
      { value: 'pc_one/dst_new', label: 'Lab PC · Jobs', machine_id: 'pc_one', destination_id: 'dst_new', approval: 'known', clients: [['claude', 'Claude Code', 'claude_code']] },
    ]);
    expect(result.unavailable.map((x: { reason: string }) => x.reason)).toEqual([
      'Connector is offline.', 'Enable remote cleanup in the PC connector settings.', 'No compatible coding client is reported.',
    ]);
    expect(placement([{ ...pc, connector: { ...pc.connector, clients: [{ client: 'hermes' }] } }], { recruit: true }).choices[0].clients)
      .toEqual([['hermes', 'Hermes', 'hermes']]);
    expect(placement([{ ...pc, recruit_placement_ready: false }], { recruit: true }).choices).toEqual([]);
    expect(take('openSoloJob', 'approveRecruitPlacement')).toContain("esc(draft?.run_as || 'agent')");
  });

  it('uses the sole destination and keeps an unavailable remembered PC from silently switching', () => {
    const source = take('soloDefaultDestination', 'openSoloJob').replace(/async $/, '');
    const pick = new Function(source + '\nreturn soloDefaultDestination;')();
    const a = { value: 'pc_one/dst_jobs' }, b = { value: 'pc_two/dst_jobs' };
    expect(pick([a], '')).toBe(a.value);
    expect(pick([a, b], '')).toBe('');
    expect(pick([a, b], b.value)).toBe(b.value);
    expect(pick([b], a.value)).toBe('');
  });

  it('filters both destinations and clients once Files or SSH is required', () => {
    const source = js.slice(js.indexOf('const WORK_CLIENTS'), js.indexOf('function renderSoloJobs('));
    const placement = new Function(source + '\nreturn workPlacement;')();
    const connector = { online: true, remote_cleanup: true, solo_file_jobs: true,
      clients: [{ client: 'codex' }, { client: 'claude_code' }, { client: 'hermes' }],
      destinations: [{ id: 'dst_jobs', label: 'Jobs', approval: 'known' }] };
    const pc = { id: 'pc_one', name: 'Lab PC', connector };
    const ids = (choice: { clients: string[][] }) => choice.clients.map(([id]) => id);
    expect(ids(placement([pc], { workKind: 'answer' }).choices[0])).toEqual(['codex', 'claude']);
    expect(ids(placement([pc], { workKind: 'files' }).choices[0])).toEqual(['codex']);
    const second = { id: 'pc_two', name: 'Test PC', connector: { ...connector, solo_ssh_jobs: true, solo_hermes_jobs: true } };
    const ssh = placement([pc, second], { workKind: 'files', ssh: true });
    expect(ssh.choices.map((choice: { machine_id: string }) => choice.machine_id)).toEqual(['pc_two']);
    expect(ids(ssh.choices[0])).toEqual(['codex', 'hermes']);
    expect(ssh.unavailable).toEqual([{ name: 'Lab PC', reason: 'This connector does not support SSH jobs.' }]);
  });

  it('makes SSH an explicit option and chooses Files for SSH and temporary teams before placement', () => {
    const form = take('openSoloJob', 'approveRecruitPlacement');
    expect(form).toContain('Use SSH on a remote server');
    expect(form).toContain("needsFiles = () => useSsh.checked || runAs() === 'team'");
    expect(form).toContain("workKind = () => needsFiles() ? 'files' : kind.value");
    expect(form).toContain('...(sshTarget ? { ssh_target: sshTarget } : {})');
    const review = js.slice(js.indexOf('async function reviewSoloJob('), js.indexOf("document.addEventListener", js.indexOf("async function reviewSoloJob(")));
    expect(review).toContain("fetch('/connector/v1/hub'");
    expect(review).toContain('--hub ${hub.hub_id}');
    expect(review).toContain("pc?.name || 'the assigned PC'");
  });

  it('opens queued and running jobs and offers abandonment through the existing job sheet', () => {
    expect(take('renderSoloJobs', 'updateSoloJob')).toContain('job.state !== \'cleanup_pending\' || job.problem');
    expect(take('bindSoloAbandon', 'openSoloJob')).toContain('/solo-jobs/${encodeURIComponent(job.id)}/abandon');
    expect(js).toContain('Work already started can still continue on the PC');
  });

  it('offers a read-only second source and opens the current job after a stale decision', async () => {
    const form: { onsubmit?: (e: { preventDefault: () => void }) => Promise<void> } = {};
    const select: { value: string; onchange?: () => void } = { value: '' };
    const allow = { disabled: true };
    const deny: { onclick?: () => Promise<void> } = {};
    const options = { source_approval: 'current', source_read: true };
    const state = { me: 'operator', pcs: [{ id: 'pc_one', name: 'Lab PC', connector: { destinations: [
      { ...options, id: 'dst_first', label: 'First source' },
      { ...options, id: 'dst_second', label: 'Second source' },
      { ...options, id: 'dst_placement', label: 'Outputs', source_read: false },
    ] } }] };
    const buttons = new Map<string, unknown>([
      ['form', form], ['[data-solo-source]', select], ['[data-solo-allow]', allow], ['[data-solo-deny]', deny],
    ]);
    let rendered = { title: '', html: '' };
    const grants: unknown[] = [];
    const view = { sh: {} };
    const currentJob = { id: 'job_one', state: 'queued' };
    const reopened: string[] = [];
    let updated: unknown;
    let changed = false;
    const folderSheet = js.slice(js.indexOf('async function reviewSoloFolder('), js.indexOf('async function reviewSoloJob('));
    const review = new Function('S', 'readCatalog', 'openSheet', 'esc', '$', 'SOLO_PROBLEMS', 'post', 'SHEET', 'updateSoloJob', 'refresh',
      'api', 'reviewSoloJob', 'closeSheet', folderSheet + '\nreturn reviewSoloFolder;')(
      state, async () => {}, (sheet: typeof rendered) => { rendered = sheet; return view.sh; },
      String, (selector: string) => buttons.get(selector), {}, async (_path: string, grant: unknown) => {
        if (changed) throw Object.assign(new Error('This folder request has already changed.'), { status: 409 });
        grants.push(grant);
        return {};
      }, view, (job: unknown) => { updated = job; }, async () => {}, async () => ({ jobs: [currentJob] }),
      (id: string) => { reopened.push(id); }, () => {});
    await review({ id: 'job_one', machine_id: 'pc_one', folder_request: {
      path: '/second', prior_path: '/first', prior_destination: 'dst_first', mode: 'edit', order: 'order_two',
    } });
    expect(rendered.title).toBe('Second folder access');
    expect(rendered.html).toContain('/first');
    expect(rendered.html).toContain('value="dst_second"');
    expect(rendered.html).not.toMatch(/dst_first|dst_placement|data-solo-access/);
    select.value = 'dst_second';
    select.onchange!();
    await form.onsubmit!({ preventDefault() {} });
    expect(grants).toEqual([{ order: 'order_two', grant: { destination_id: 'dst_second', approval: 'current', mode: 'read' } }]);
    changed = true;
    await deny.onclick!();
    expect(updated).toEqual(currentJob);
    expect(reopened).toEqual(['job_one']);
  });

  it('keeps the active row during cleanup and removes it only with a removal receipt', () => {
    const state = { jobs: [{ id: 'job_one', state: 'ready' }], read: 0 };
    const source = js.slice(js.indexOf('function updateSoloJob('), js.indexOf('const soloText'));
    const update = new Function('SOLO_UI', 'drawnOn', 'renderSoloJobs', source + '\nreturn updateSoloJob;')(state, () => false, () => {});
    update({ id: 'job_one', state: 'cleanup_pending' });
    expect(state.jobs).toEqual([{ id: 'job_one', state: 'cleanup_pending' }]);
    update({ id: 'job_one', state: 'removed' });
    expect(state.jobs).toEqual([]);
    expect(state.read).toBe(2);
  });
});
