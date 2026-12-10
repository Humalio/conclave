const RQ_DUR = ['15m', '1h', '4h', '1d'];
/* A pending request: who asks, for which action on which resource, why, then the duration, the narrowing and the two answers.
   An action no check uses (stored before the hub refused them) is marked as having no effect; Approve then grants only the known ones, or is not offered. */
const noEffect = (L) => (L && L.length ? `${L.join(', ')} ${L.length > 1 ? 'are not actions' : 'is not an action'}: no effect` : '');
/* Where a request was asked from: a connector turn names its PC; the task it is for, when given. */
const reqFrom = (r) => [r.asked_via === 'turn' ? `Asked from a connector turn${r.machine_name ? ` on ${r.machine_name}` : ''}` : '', r.task_ref ? `for ${r.task_ref}` : ''].filter(Boolean).join(' · ');
const reqKnown = (r) => r.actions.filter((a) => !(r.unknown_actions || []).includes(a));
export function renderPendingRequest(r, { esc, ic, ago, fmtD, trunc }) {
  return `<div class="pcard rqc" data-rq="${esc(r.id)}">
  <div class="rq-hd"><span class="rq-who">${esc(r.agent_label || trunc(r.agent_id, 12))}</span><span class="meta">${ago(r.created_at)} ago${r.requested_duration_s ? ' · for ' + fmtD(r.requested_duration_s) : ''}</span></div>
  ${reqFrom(r) ? `<p class="meta rq-from">${esc(reqFrom(r))}</p>` : ''}
  <div class="rq-what"><span class="mono">${esc(r.actions.join(', '))}</span><span class="mono rq-res">${esc(r.resource)}</span></div>
  ${r.resource_warning ? `<div class="chk w">${ic('warn')}<span>${esc(r.resource_warning)}</span></div>` : ''}
  ${r.unknown_actions?.length ? `<div class="chk n rq-noeff">${ic('warn')}<span>${esc(noEffect(r.unknown_actions))}. ${reqKnown(r).length ? `Approve grants only ${esc(reqKnown(r).join(', '))}.` : 'Nothing here can be granted; deny it and ask the agent to request a real action.'}</span></div>` : ''}
  ${r.justification ? `<p class="rq-why">${esc(r.justification)}</p>` : ''}
  <div class="fld"><span class="vlabel">Grant for (optional)</span><div class="seg" data-dur>${RQ_DUR.map((d) => `<button type="button" data-d="${d}">${d}</button>`).join('')}</div></div>
  <label class="fld"><span class="vlabel">Narrow to (optional)</span><input class="inp mono" data-narrow placeholder="${esc(r.resource)}" aria-label="Narrow the resource" maxlength="1024" autocomplete="off"></label>
  <p class="meta rq-def">Left empty, Approve grants what was asked: ${esc(reqKnown(r).join(', ') || '—')} on the whole resource, for ${r.requested_duration_s ? fmtD(Math.min(r.requested_duration_s, 7 * 86400)) : '1 hour'}.</p>
  <div class="rq-acts">${reqKnown(r).length ? `<button type="button" class="btn pri" data-rqa="ok">${ic('check')}Approve</button>` : ''}<button type="button" class="btn" data-rqa="no">${ic('x')}Deny</button></div></div>`;
}

export function createRequestsView(ui) {
  const { $, $$, api, post, toast, refresh, currentView, reopen, pendingCount, vtools, subTabs,
    ic, raw, esc, midTrunc, keyName, actionNames, left, none, row, arm, run, overline, stPill, ago, credential } = ui;
  async function decide(id, ok, body) { await post(`/requests/${id}/${ok ? 'approve' : 'deny'}`, body || {}); toast(ok ? 'Approved' : 'Denied'); await refresh(); if (currentView() === 'req') reopen(); }
  async function view(tab = 'req') {
    const seg = vtools(subTabs('data-rt', [['req', 'Pending', pendingCount() ? ' ' + pendingCount() : ''], ['grants', 'Temporary grants']], tab));
    if (tab === 'grants') {
      const G = (await api('/grants')).grants;
      return { t: `${ic('clock')}Requests <span class="n">${G.length}</span>`,
        b: seg + `<div class="pcard">${G.map((g) => { const k = credential(g.credential_id);
          return row({ lead: ic('clock'), title: raw(`<span class="mono" title="${esc(g.resource)}">${esc(midTrunc(g.resource, 40))}</span>`),
            meta: `${g.actions.map((a) => actionNames[a] || a.replace('fs.', '')).join(', ')}${g.unknown_actions?.length ? ' · ' + noEffect(g.unknown_actions) : ''}${k ? ' · ' + keyName(k) : ''} · ${left(g.not_after)} left`,
            trail: `<button type="button" class="btn sm" data-gr="${esc(g.id)}" aria-label="Revoke grant">${ic('trash')}Revoke</button>` }); }).join('') || none('clock', 'No temporary grants')}</div>`,
        after() { const byId = new Map(G.map((g) => [g.id, g]));
          $$('[data-gr]', $('#dB')).forEach((b) => arm(b, () => run(async () => { await api('/grants/' + b.dataset.gr, 'DELETE'); toast(`Grant revoked: ${midTrunc(byId.get(b.dataset.gr)?.resource || '', 40)}`); reopen(); }), 'Revoke? Access ends now')); } };
    }
    const all = (await api('/requests')).requests, P = all.filter((r) => r.status === 'pending'), D = all.filter((r) => r.status !== 'pending').slice(0, 12);
    return {
      t: `${ic('clock')}Requests <span class="n">${P.length}</span>`,
      b: seg + (P.length ? P.map((request) => renderPendingRequest(request, ui)).join('') : `<div class="pcard">${none('clock', 'No pending requests')}</div>`)
        + (D.length ? `<div class="pcard rq-recent">${overline('Recent', D.length)}${D.map((r) => row({ title: r.agent_label || '—',
          meta: raw(`<span title="${esc(r.resource)}">${esc(r.actions.join(', '))} · ${esc(r.resource)}</span>`),
          metaId: true, trail: `${stPill(r.status)}<span>${ago(r.decided_at || r.created_at)}</span>` })).join('')}</div>` : ''),
      after() {
        $$('.rqc', $('#dB')).forEach((c) => {
          const id = c.dataset.rq, dur = c.querySelector('[data-dur]');
          dur.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; const was = b.classList.contains('on'); $$('button', dur).forEach((x) => x.classList.remove('on')); if (!was) b.classList.add('on'); };
          const r = P.find((x) => x.id === id), okB = c.querySelector('[data-rqa=ok]'), part = r?.unknown_actions?.length ? { actions: reqKnown(r) } : {};
          if (okB) okB.onclick = () => run(() => { const d = dur.querySelector('.on')?.dataset.d, n = c.querySelector('[data-narrow]').value.trim(); return decide(id, true, { ...part, ...(d ? { duration: d } : {}), ...(n ? { narrowed_resource: n } : {}) }); });
          c.querySelector('[data-rqa=no]').onclick = () => run(() => decide(id, false));
        });
      },
    };
  }
  return { view, decide };
}
