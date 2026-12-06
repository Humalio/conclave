import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const take = (name: string, next: string) => js.slice(js.indexOf(`function ${name}(`), js.indexOf(`function ${next}(`));

describe('on-demand jobs on Home', () => {
  it('keeps New job available without an active job and gives the phone overflow the same action', () => {
    expect(html).toMatch(/id="soloJobNew"[^>]*>.*New job<\/button>/);
    expect(html).toMatch(/id="soloJobsCard"[^>]* hidden>/);
    expect(js).toContain("item('new-job', 'plus', 'New job')");
    expect(js).toContain("t === 'new-job'");
    expect(take('renderSoloJobs', 'updateSoloJob')).toContain('card.hidden = !jobs.length');
  });

  it('lists only current approvals on online PCs with cleanup enabled and a text client', () => {
    const source = js.slice(js.indexOf('const WORK_CLIENTS'), js.indexOf('function renderSoloJobs('));
    const destinations = new Function(source + '\nreturn workDestinations;')();
    const pc = { id: 'pc_one', name: 'Lab PC', recruit_placement_ready: true, connector: { online: true, remote_cleanup: true,
      clients: [{ client: 'claude_code' }], destinations: [{ id: 'dst_old', label: 'Old' }, { id: 'dst_new', label: 'Jobs', approval: 'known' }] } };
    expect(destinations([pc, { ...pc, connector: { ...pc.connector, online: false } },
      { ...pc, connector: { ...pc.connector, remote_cleanup: false } },
      { ...pc, connector: { ...pc.connector, clients: [{ client: 'hermes' }] } }])).toEqual([
      { value: 'pc_one/dst_new', label: 'Lab PC · Jobs', machine_id: 'pc_one', destination_id: 'dst_new', approval: 'known', clients: [['claude', 'Claude Code', 'claude_code']] },
    ]);
    expect(destinations([{ ...pc, connector: { ...pc.connector, clients: [{ client: 'hermes' }] } }], { recruit: true })[0].clients)
      .toEqual([['hermes', 'Hermes', 'hermes']]);
    expect(destinations([{ ...pc, recruit_placement_ready: false }], { recruit: true })).toEqual([]);
    expect(take('openSoloJob', 'approveRecruitPlacement')).toContain("esc(draft?.run_as || '')");
  });

  it('keeps a declared SSH target when the selected PC cannot run it', () => {
    const form = take('openSoloJob', 'approveRecruitPlacement');
    expect(form).toContain("if (sshTarget && (!target.sshJobs || kind.value !== 'files'))");
    expect(form).toContain('...(sshTarget ? { ssh_target: sshTarget } : {})');
    expect(form).not.toContain("const sshTarget = sshField.hidden");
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
