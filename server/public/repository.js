/* A PC report describes its last check-in. Only an acknowledged Git object can be presented as saved. */
export function repositoryStatus(a, branch, enabled) {
  if (!enabled) return ['Sync paused', 'idle'];
  if (a.status === 'diverged') return ['Needs reconciliation on PC', 'warn'];
  if (a.status === 'error') return ['Sync needs attention on PC', 'bad'];
  if (a.status === 'too_large') return ['Too large to sync', 'bad'];
  if (a.resume) return ['Awaiting draft restore', 'info'];
  if (!a.observed_at) return ['Awaiting PC confirmation', 'info'];
  if (a.unselected > 0) return [`${a.unselected} ${a.unselected === 1 ? 'file' : 'files'} only on PC`, 'warn'];
  if (a.status === 'dirty') return a.checkpoint && a.checkpoint === branch?.checkpoint
    ? ['Private draft saved', 'ok'] : ['Draft awaiting confirmation', 'warn'];
  if (a.status === 'synced' && branch?.head && branch.head === a.head) return ['Commit synced', 'ok'];
  return ['Awaiting PC confirmation', 'info'];
}

export function createRepositorySheet({ $, api, esc, ic, row, kv, pill, dt, overline, selField, switchBtn, twRow, openSheet }) {
  const button = (action, label, cls = '') => `<button type="button" class="btn sm ${cls}" data-repo-action="${action}">${label}</button>`;
  const oid = value => value ? `<code title="${esc(value)}">${esc(value.slice(0, 12))}</code>` : 'None yet';
  const actions = (body) => `<div class="sheet-acts">${body}</div>`;
  const cancel = () => button('back', 'Back');
  return function repositorySheet(project, anchor) {
    const path = '/projects/' + encodeURIComponent(project.id) + '/repository';
    const sh = openSheet({ title: `Project repository · ${project.name}`, anchor, cls: 'form',
      html: '<div class="sheet-form" data-repo-body></div><p class="err" role="alert" data-repo-error></p>' });
    const body = $('[data-repo-body]', sh), err = $('[data-repo-error]', sh);
    let data, current, busy = false;
    const branchFor = name => data.branches.find(b => b.branch === name);
    const available = () => data.eligible_pcs.map(pc => ({ ...pc, destinations: pc.destinations.filter(d =>
      !data.attachments.some(a => a.destination_id === d.id && a.machine_id === pc.id)) })).filter(pc => pc.destinations.length);
    function display(html, focus = '[data-repo-action]') {
      body.innerHTML = html;
      err.textContent = '';
      $(focus, body)?.focus({ preventScroll: true });
    }
    function overview(focus) {
      const mode = data.can_manage ? twRow('Keep on hub', 'Store shared branch commits and private draft checkpoints on this hub.', switchBtn('Keep on hub', data.enabled, 'data-repo-action="toggle"'))
        : kv('Keep on hub', pill(data.enabled ? 'On' : 'Off', data.enabled ? 'ok' : 'idle'));
      const branches = data.branches.filter(b => b.head || b.checkpoint).map(b =>
        `<section>${overline(b.branch)}${kv('Shared commit', oid(b.head))}${kv('Your latest draft', oid(b.checkpoint))}</section>`).join('');
      const pcs = data.attachments.map((a, i) => row({ title: a.machine_label, meta: [a.destination_label, a.branch, a.observed_at ? dt(a.observed_at) : ''].filter(Boolean).join(' · '),
        trail: pill(...repositoryStatus(a, branchFor(a.branch), data.enabled)), chev: true,
        attrs: { 'data-repo-action': 'details', 'data-repo-index': i } })).join('');
      display(mode + branches + (data.enabled && !branches ? '<p class="meta">No commits or drafts on the hub yet.</p>' : '')
        + (pcs ? `<section>${overline('Your working folders')}${pcs}</section>` : '')
        + (data.enabled ? `<details class="task-brief"><summary>${ic('chev')}What gets saved?</summary>
          <p>Commits on the linked branch are shared. Your private draft saves staged and unstaged edits and the untracked files you select on the PC.</p>
          <p>Ignored and unselected untracked files stay on the PC. Changes to tracked credential-like files can block a draft.</p>
          <p>Select an untracked file with <code>conclave destinations include &lt;destination-id&gt; &lt;relative-file&gt; --hub &lt;hub&gt;</code>.</p>
          <p>On the PC, approve a folder for this project with <code>conclave destinations access &lt;destination-id&gt; --repository-sync --repository-project ${esc(project.id)} --hub &lt;hub&gt;</code>. Only this project can attach it.</p></details>` : '')
        + (data.can_manage && (data.candidates.length || data.repository_members.length) ? button('access', 'Repository access') : '')
        + actions(button('refresh', 'Refresh status') + (data.enabled ? button('attach', 'Work locally', 'pri') : '')), focus);
    }
    async function read(focus) {
      data = await api(path);
      if (sh.isConnected) overview(focus);
    }
    function attachment() {
      const a = current, branch = branchFor(a.branch);
      const note = { diverged: 'Review the two histories on this PC before syncing.', error: 'Check the connector on this PC and its folder permission.',
        too_large: 'This branch’s history, or the private draft, is over the 32 MB sync limit. The PC tries again only when the commit or the draft changes.' }[a.status];
      display(overline(a.machine_label) + kv('Folder', esc(a.destination_label)) + kv('Branch', esc(a.branch))
        + kv('Last PC report', esc(dt(a.observed_at))) + kv('Status', pill(...repositoryStatus(a, branch, data.enabled)))
        + kv('Reported commit', oid(a.head)) + kv('Reported draft', oid(a.checkpoint))
        + kv('Unselected untracked files', a.unselected == null ? 'Count unavailable' : esc(a.unselected))
        + '<p class="hint">Ignored files stay on this PC and are outside this count.</p>'
        + (note ? `<p class="hint">${note}</p>` : '') + '<p class="hint">Edits made after the last report may still be on this PC.</p>'
        + (data.enabled && branch?.checkpoint && !a.resume ? button('restore', 'Resume latest draft') : '')
        + actions(cancel() + button('detach', 'Disconnect folder')));
    }
    function attach() {
      const pcs = available();
      if (!pcs.length) {
        display('<p>No available folders approved for repository sync.</p><details class="task-brief"><summary>Approve a folder on your PC</summary><p>Choose an empty folder or an existing Git checkout in your connector destinations. Run <code>conclave destinations access &lt;destination-id&gt; --repository-sync --hub &lt;hub&gt;</code> on that PC, then refresh after it checks in.</p></details>' + actions(cancel() + button('refresh', 'Refresh status')));
        return;
      }
      display(selField('repoPc', 'PC', pcs.map(p => [p.id, p.label]), pcs[0].id) + '<div data-repo-folders></div>'
        + '<label class="fld"><span class="vlabel">Branch to share</span><input id="repoBranch" class="inp" value="main" maxlength="180" spellcheck="false" required><span class="meta">This branch’s commit history syncs to the project.</span></label>'
        + '<label class="ch-check" data-repo-draft hidden><input type="checkbox" id="repoDraft">Resume my latest draft on this branch</label>'
        + '<p class="hint">Use an empty folder or the root of an existing checkout.</p>'
        + actions(cancel() + button('link', 'Link working folder', 'pri')), '#repoPc');
      const folders = () => {
        const pc = pcs.find(p => p.id === $('#repoPc', sh).value);
        $('[data-repo-folders]', sh).innerHTML = selField('repoFolder', 'Approved folder', pc.destinations.map(d => [d.id, d.label]), pc.destinations[0].id);
      };
      const draft = () => {
        const visible = !!branchFor($('#repoBranch', sh).value.trim())?.checkpoint;
        $('[data-repo-draft]', sh).hidden = !visible;
        if (!visible) $('#repoDraft', sh).checked = false;
      };
      folders(); draft();
      $('#repoPc', sh).onchange = folders;
      $('#repoBranch', sh).oninput = draft;
    }
    async function handle(action, target) {
      const attachmentPath = current && path + '/attachments/' + encodeURIComponent(current.id);
      switch (action) {
        case 'back': return overview();
        case 'refresh': return read('[data-repo-action="refresh"]');
        case 'attach': return attach();
        case 'details': current = data.attachments[Number(target.dataset.repoIndex)]; return attachment();
        case 'toggle':
          if (data.enabled) return display('<p>Pause repository sync for all linked PCs? The hub keeps saved commits, drafts and folder links.</p>' + actions(cancel() + button('pause', 'Pause sync')));
          await api(path, 'PUT', { enabled: true }); break;
        case 'pause': await api(path, 'PUT', { enabled: false }); break;
        case 'link': {
          const field = $('#repoBranch', sh), branch = field.value.trim();
          if (!branch) { field.focus(); throw new Error('Enter the branch to sync.'); }
          await api(path + '/attachments', 'POST', { machine_id: $('#repoPc', sh).value, destination_id: $('#repoFolder', sh).value, branch, resume: $('#repoDraft', sh).checked });
          break;
        }
        case 'restore':
          return display('<p>Restore your latest private draft when the connector finds a clean checkout?</p>' + actions(cancel() + button('request-restore', 'Request restore', 'pri')));
        case 'request-restore': await api(attachmentPath + '/resume', 'POST', {}); break;
        case 'detach':
          return display('<p>Disconnect this working folder? Future changes will stay on the PC. If no other of your folders syncs this branch, your private draft on the hub is deleted too.</p>' + actions(cancel() + button('disconnect', 'Disconnect folder', 'bad')));
        case 'disconnect': await api(attachmentPath, 'DELETE'); break;
        case 'access':
          return display(overline('Repository access') + '<p class="hint">Selected members can read and publish shared commits.</p>'
            + data.candidates.map(c => `<label class="ch-check"><input type="checkbox" name="repoMember" value="${esc(c.id)}"${data.repository_members.includes(c.id) ? ' checked' : ''}>${esc(c.name)}</label>`).join('')
            + actions(cancel() + button('save-access', 'Save access', 'pri')));
        case 'save-access': {
          const members = [...body.querySelectorAll('input[name="repoMember"]:checked')].map(input => input.value);
          await api(path, 'PUT', { enabled: data.enabled, repository_members: members }); break;
        }
        default: return;
      }
      await read();
    }
    async function perform(task) {
      if (busy) return;
      busy = true;
      sh.setAttribute('aria-busy', 'true');
      try { await task(); }
      catch (e) { if (sh.isConnected) err.textContent = e.message; }
      finally { busy = false; sh.removeAttribute('aria-busy'); }
    }
    sh.addEventListener('click', event => {
      const target = event.target.closest('[data-repo-action]');
      if (target) void perform(() => handle(target.dataset.repoAction, target));
    });
    body.innerHTML = '<p class="meta" role="status">Loading repository…</p>' + button('refresh', 'Refresh status');
    void perform(() => read());
  };
}
