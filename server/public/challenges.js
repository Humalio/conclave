export function createChallengesView({ $, $$, api, post, esc, ic, row, sec, pill, prose, dt, selField, fbSheet, openD, toast, run, link, teamName, markEdited }) {
  const dynamics = {
    brainstorm: ['Brainstorm', 'A shortlist of ideas and a recommendation.'],
    challenge_direction: ['Challenge the direction', 'The strongest alternative and the evidence that would change the decision.'],
    prototype: ['Prototype to decide', 'A small test with a success criterion and a decision.'],
  };
  const names = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', mistral:'Mistral', openrouter: 'OpenRouter', local:'Local', gateway:'Private gateway' };
  const providerName = key => names[key] || key;
  const terms = id => dynamics[id] || [id, ''];
  const stages = { opening:'Opening question', evidence:'Evidence', recommendation:'Recommendation', decision:'Your decision' };
  const dynamicsInput = value => selField('chDynamic', 'Way of working', Object.entries(dynamics).map(([id, [name]]) => [id, name]), value);
  const providersInput = (available, chosen) => `<fieldset class="ch-field"><legend>Allowed providers</legend><div class="ch-providers">${available.map(p => `<label><input type="checkbox" name="chProvider" value="${esc(p)}"${chosen.includes(p) ? ' checked' : ''}>${esc(providerName(p))}</label>`).join('') || '<span class="meta">No providers configured.</span>'}</div></fieldset>`;
  const checked = (sh, name) => $$(`input[name="${name}"]:checked`, sh).map(x => x.value);
  const runtime = p => [p.provider ? providerName(p.provider) : 'Provider unverified', p.model || 'Model unreported', p.effort].filter(Boolean).join(' · ');
  const seatLabel = p => p.label || p.agent_id;
  const teamPath = id => '/teams/' + encodeURIComponent(id);
  const challengePath = id => '/challenges/' + encodeURIComponent(id);
  const teamUrl = id => '/challenges/setup?source_team=' + encodeURIComponent(id);
  const routeArg = (team, id) => [team, id].filter(Boolean).join('|');
  const renderSeats = people => people.map(p => row({ as: 'div', title: seatLabel(p), meta: runtime(p) })).join('');
  const chiefSeat = p => p.role === 'coordinator';
  const chiefPanel = (eligible, current) => eligible.filter(p => chiefSeat(p) || (current?.selection === 'chief' && current.participant_ids.includes(p.agent_id)));
  const dynamicHelp = (sh, value) => { $('#chOutcome', sh).textContent = terms(value)[1]; };
  async function defaults(team, anchor) {
    const path = teamPath(team) + '/challenge-defaults';
    const { defaults: d, providers } = await api(path);
    const sh = fbSheet({ title: 'Challenge defaults', anchor, label: 'Save defaults',
      fields: `<label class="ch-check"><input id="chEnabled" type="checkbox"${d.enabled ? ' checked' : ''}>Accept challenges from other teams</label>
        ${providersInput(providers, d.allowed_providers)}${dynamicsInput(d.dynamic)}<span id="chOutcome" class="meta"></span>`,
      onGo: async s => {
        const allowed = checked(s, 'chProvider'), enabled = $('#chEnabled', s).checked;
        if (enabled && !allowed.length) return 'Choose at least one provider to accept challenges.';
        try {
          await api(path, 'PUT', { enabled, allowed_providers: allowed, dynamic: $('#chDynamic', s).value, revision: d.revision });
          toast('Challenge defaults saved');
        } catch (e) { return e.message; }
      } });
    dynamicHelp(sh, d.dynamic);
    $('#chDynamic', sh).onchange = e => dynamicHelp(sh, e.target.value);
  }
  async function editor(team, anchor, current = null, fromTeam = team) {
    const path = teamUrl(team);
    let options = await api(path + (current ? '&host_team=' + encodeURIComponent(current.host_team) : ''));
    if (!options.host_team || !options.hosts.length) {
      return fbSheet({ title: 'Bring a challenge', anchor, label: 'Done', fields: '<p>No team is accepting challenges from this team. Enable a host in Team settings → Challenge defaults.</p>', onGo: () => null });
    }
    let pending = false, change = 0, selected = new Set(current?.participant_ids || []);
    let lead = current?.lead_id || '';
    const optionsHtml = () => {
      const o = options, d = o.defaults;
      const available = d.allowed_providers;
      const allowed = current ? current.allowed_providers.filter(p => available.includes(p)) : available;
      return providersInput(available, allowed) + dynamicsInput(current?.dynamic || d.dynamic)
        + '<p class="meta" id="chOutcome"></p>'
        + selField('chSelection', 'Participants', [['chief', 'Let the host coordinator choose'], ['manual', 'Choose specific seats']], current?.selection || 'chief')
        + '<div id="chSeats"></div><div id="chLeadField"></div><div id="chPreview" class="ch-preview" aria-live="polite"></div>';
    };
    const sh = fbSheet({ title: current ? 'Edit challenge setup' : 'Bring a challenge', anchor, label: current ? 'Save setup' : 'Start challenge',
      fields: (current ? '' : `<label class="fld"><span class="vlabel">What is the challenge?</span><textarea class="inp" rows="3" id="chQuestion" data-req maxlength="8000"></textarea></label>`)
        + (!current && options.hosts.length > 1 ? selField('chHost', 'Host team', options.hosts.map(h => [h.id, h.name]), options.host_team)
          : `<p class="meta">Host team · ${esc(options.hosts.find(h => h.id === options.host_team)?.name || teamName(options.host_team))}</p>`)
        + `<div class="ch-options" id="chOptions">${optionsHtml()}</div>`,
      onGo: async s => {
        if (pending) return 'Wait for the host settings to load.';
        const allowed = checked(s, 'chProvider'), selection = $('#chSelection', s).value, dynamic = $('#chDynamic', s).value;
        const eligible = options.participants.filter(p => allowed.includes(p.provider));
        const ids = selection === 'manual' ? eligible.filter(p => selected.has(p.agent_id)).map(p => p.agent_id) : current ? chiefPanel(eligible, current).map(p => p.agent_id) : [];
        const question = current?.question || $('#chQuestion', s).value.trim();
        if (current?.lead_id && !lead) return 'Choose a discussion lead.';
        if (!question) return ['Enter a question or goal.', 'chQuestion'];
        if (!allowed.length) return 'Choose at least one allowed provider.';
        if (selection === 'manual' && !eligible.some(p => p.side === 'host' && ids.includes(p.agent_id))) return 'Choose at least one seat from the host team.';
        if (selection === 'chief' && !eligible.some(p => p.side === 'host' && chiefSeat(p))) return 'The host coordinator needs an allowed provider. Choose specific seats or change the allowed providers.';
        try {
          const setup = { allowed_providers: allowed, selection, participant_ids: ids, dynamic };
          if (lead && lead !== current?.lead_id) setup.lead_id = lead;
          const result = current ? await api(challengePath(current.id), 'PATCH', { ...setup, revision: current.revision })
            : await post('/challenges', { ...setup, source_team: team, host_team: options.host_team, question });
          await openD('challenges', routeArg(fromTeam, result.challenge.id), !!current);
        } catch (e) { return e.message; }
      } });
    function updateSeats() {
      const allowed = checked(sh, 'chProvider'), manual = $('#chSelection', sh).value === 'manual';
      const people = options.participants.filter(p => allowed.includes(p.provider));
      const ineligible = options.participants.filter(p => !allowed.includes(p.provider));
      const renderChoice = p => `<label class="ch-seat"><input type="checkbox" name="chSeat" value="${esc(p.agent_id)}"${selected.has(p.agent_id) ? ' checked' : ''}><span><b>${esc(seatLabel(p))}</b><small>${esc(runtime(p))}</small></span></label>`;
      const group = side => people.filter(p => p.side === side);
      const automatic = chiefPanel(people, current);
      $('#chSeats', sh).innerHTML = manual ? ['source','host'].filter(s => group(s).length).map(s => `<fieldset class="ch-field"><legend>${s === 'source' ? 'Requesting team' : 'Host team'}</legend>${group(s).map(renderChoice).join('')}</fieldset>`).join('')
        : `<div class="ch-field"><b>${current ? 'Participants after saving' : 'Receives the question at start'}</b>${renderSeats(automatic) || '<p class="meta">No eligible coordinator.</p>'}</div>`
          + (people.some(p => !automatic.includes(p)) ? `<details><summary>Seats the coordinator may invite</summary>${renderSeats(people.filter(p => !automatic.includes(p)))}</details>` : '');
      if (ineligible.length) $('#chSeats', sh).insertAdjacentHTML('beforeend', `<details><summary>${ineligible.length} unavailable with these providers</summary>${renderSeats(ineligible)}</details>`);
      const audience = manual ? people.filter(p => selected.has(p.agent_id)) : automatic;
      updateLead(audience);
      $('#chPreview', sh).textContent = `${current ? 'Setup' : 'Start'} with ${audience.length} ${audience.length === 1 ? 'seat' : 'seats'} · ${terms($('#chDynamic', sh).value)[0]}`;
      const hasHost = audience.some(p => p.side === 'host' && (manual || chiefSeat(p)));
      if (!hasHost) $('#chPreview', sh).textContent = manual ? 'Choose at least one eligible host seat.' : 'The host coordinator needs an allowed provider. Choose specific seats or confirm a provider in the seat’s Effective setup.';
      $('#fbGo', sh).disabled = pending || !allowed.length || !hasHost || (!!current?.lead_id && !lead);
    }
    function updateLead(audience) {
      const field = $('#chLeadField', sh);
      const seats = audience.map(p => [p.agent_id, seatLabel(p)]);
      if (!audience.some(p => p.agent_id === lead)) lead = '';
      const existing = !!current?.lead_id;
      const choices = [[ '', existing ? 'Choose a lead' : 'Open discussion' ], ...seats];
      field.innerHTML = selField('chLead', 'Discussion lead', choices, lead)
        + (lead ? '<p class="meta">The lead opens the question, gathers evidence and recommends a decision for you.</p>' : '')
        + (existing && lead !== current.lead_id ? '<p class="meta">Changing the lead starts a new opening turn.</p>' : '');
    }
    const changeOptions = () => {
      dynamicHelp(sh, $('#chDynamic', sh).value); updateSeats();
    };
    sh.addEventListener('change', e => {
      if (e.target.name === 'chSeat') {
        if (e.target.checked) selected.add(e.target.value); else selected.delete(e.target.value);
        const visible = checked(sh, 'chSeat');
        updateLead(options.participants.filter(p => visible.includes(p.agent_id)));
        const n = visible.length;
        $('#chPreview', sh).textContent = `${current ? 'Setup' : 'Start'} with ${n} ${n === 1 ? 'seat' : 'seats'} · ${terms($('#chDynamic', sh).value)[0]}`;
        $('#fbGo', sh).disabled = pending || (!!current?.lead_id && !lead) || !options.participants.some(p => p.side === 'host' && visible.includes(p.agent_id));
      } else if (e.target.id === 'chLead') { lead = e.target.value; updateSeats(); $('#chLead', sh).focus(); }
      else if (e.target.name === 'chProvider' || ['chSelection', 'chDynamic'].includes(e.target.id)) changeOptions();
    });
    const host = $('#chHost', sh);
    if (host) host.onchange = async () => {
      const seq = ++change;
      pending = true; $('#fbGo', sh).disabled = true;
      try {
        const updated = await api(path + '&host_team=' + encodeURIComponent(host.value));
        if (seq !== change) return;
        options = updated; selected = new Set(); pending = false;
        $('#chOptions', sh).innerHTML = optionsHtml(); $('#fbErr', sh).textContent = ''; changeOptions();
      } catch (e) {
        if (seq !== change) return;
        $('#fbErr', sh).textContent = e.message; host.value = options.host_team; pending = false; changeOptions();
      }
    };
    changeOptions();
  }
  async function list(team) {
    const { challenges } = await api(teamPath(team) + '/challenges');
    const start = e => run(() => editor(team, e.currentTarget));
    return { cardLayout: 'header', t: `${ic('chat')}Challenges`, here: { label: 'Challenges' },
      a: `<button type="button" class="btn sm pri" id="chStart">${ic('plus')}Bring a challenge</button>`,
      dbar: { title: 'Challenges', act: `<button type="button" class="ibtn" data-ch-start aria-label="Bring a challenge">${ic('plus')}</button>` },
      b: sec('Team challenges', challenges.length ? challenges.map(c => row({ title: c.question.split(/\r?\n/, 1)[0], meta: `${c.source_name} → ${c.host_name} · ${terms(c.dynamic)[0]}`, trail: pill(c.status === 'closed' ? 'Closed' : stages[c.stage] || 'Open', c.stage === 'decision' && c.status !== 'closed' ? 'warn' : c.status === 'closed' ? 'idle' : 'ok'), href: link(routeArg(team,c.id)), chev: true })).join('') : '<p class="meta">No challenges yet.</p>'),
      after() { $$('#chStart,[data-ch-start]').forEach(b => b.onclick = start); } };
  }
  async function detail(team, id) {
    const { challenge: c, messages, before, linked_question: linked } = await api(challengePath(id));
    let cursor = before;
    const renderMessage = m => `<li><div class="ch-by"><b>${esc(m.author_label)}${stages[m.stage] ? ' · '+esc(stages[m.stage]) : ''}</b><time>${esc(dt(m.created_at))}</time></div>${prose(m.text)}</li>`;
    const candidate = messages.at(-1);
    const recommendationAuthor = candidate?.author_kind === 'agent' && c.participant_ids?.includes(candidate.author_id) && (before || messages.some(m => m.author_kind === 'agent' && m.author_id !== candidate.author_id && c.participant_ids?.includes(m.author_id))) ? candidate.author_id : null;
    const closed = c.status === 'closed';
    const refresh = () => openD('challenges', routeArg(team,id), true);
    const canEdit = !closed && c.stage !== 'decision';
    const controls = canEdit ? `<button type="button" class="btn sm" data-ch-edit>${ic('sl')}Edit setup</button>` : '';
    const awaiting = !closed && c.stage === 'decision';
    const name = id => c.participants.find(p => p.agent_id === id)?.label || id || 'Unassigned';
    const chooseQuestion = async anchor => {
      const {questions} = await api(challengePath(id)+'/questions');
      if (!linked && !questions.length) { toast('There are no open coordinator questions for this team.'); return; }
      fbSheet({anchor,title:'Link a coordinator question',label:'Save link',
        fields:selField('chQuestion','Question from '+c.source_name,[['','No linked question'],...questions.map(q=>[q.id,q.question])],linked?.id || ''),
        onGo:async sh=>{
          try { await api(challengePath(id)+'/question','PUT',{revision:c.revision,question_id:$('#chQuestion',sh).value || null}); await refresh(); }
          catch(err){return err.message;}
        }});
    };
    const answerQuestion = async anchor => {
      const {decision:q} = await api('/decisions/'+encodeURIComponent(linked.id));
      fbSheet({anchor,title:q.question,label:'Answer and close challenge',
        fields: (q.proposed_design ? selField('chDesign','Design '+q.proposed_design.key,[['','Choose a verdict'],['accept','Accept design'],['reject','Reject design']],'') : '')
          + (q.options.length ? selField('chOption','Choose an option',[['','Write my own answer'],...q.options.map(o=>[o.key,o.label])],'') : '')
          + (q.options.some(o=>o.effect) ? '<dl>'+q.options.filter(o=>o.effect).map(o=>'<dt>'+esc(o.label)+'</dt><dd>'+esc(o.effect)+'</dd>').join('')+'</dl>' : '')
          + '<label class="fld"><span class="vlabel">Decision or additional instructions</span><textarea class="inp" rows="3" maxlength="4000" id="chNote"></textarea></label>',
        onGo:async sh=>{
          const option=$('#chOption',sh)?.value, text=$('#chNote',sh).value.trim();
          const verdict=$('#chDesign',sh)?.value;
          if (q.proposed_design && !verdict) return 'Choose whether to accept or reject the design.';
          if (verdict === 'reject' && (!text || option)) return 'To reject the design, write a reason and leave the question option blank.';
          if (!option && !text) return 'Choose an option or write an answer.';
          try { await post(challengePath(id)+'/answer',{revision:c.revision,question_id:q.id,options_version:q.options_version,...(q.proposed_design?{design:{...q.proposed_design,verdict}}:{}),...(option?{option}:{}),...(text?{text}:{})}); await refresh(); }
          catch(err){return err.message;}
        }});
    };
    const close = anchor => fbSheet({ anchor, title: awaiting ? 'Record your decision' : 'Close this challenge?',
      fields: awaiting ? '<label class="fld"><span class="vlabel">Decision and next step</span><textarea class="inp" rows="4" id="chDecision" maxlength="8000" data-req></textarea></label>' : '<p>The discussion will remain available to read.</p>',
      label: awaiting ? 'Record decision and close' : 'Close challenge',
      onGo: async sh => {
        const decision = awaiting ? $('#chDecision',sh).value.trim() : '';
        if (awaiting && !decision) return ['Enter your decision.', 'chDecision'];
        try { await api(challengePath(id), 'PATCH', { status:'closed', revision:c.revision, ...(decision ? { decision } : {}) }); await refresh(); }
        catch (err) { return err.message; }
      } });
    const turn = c.lead_id && !closed ? '<div class="ch-facts"><div><b>'+esc(stages[c.stage] || 'Current turn')+'</b><p class="meta">'+esc(awaiting ? 'Waiting for your decision' : name(c.turn_agent_id))+'</p></div><div><b>Discussion lead</b><p class="meta">'+esc(name(c.lead_id))+'</p></div></div>' : '';
    const action = awaiting ? (linked ? '<p>'+esc(linked.question)+'</p><button type="button" class="btn pri" data-ch-answer>Answer coordinator</button>' : '<button type="button" class="btn pri" data-ch-close>Record decision</button>') +
      ' <button type="button" class="btn sm" data-ch-question>'+(linked?'Change linked question':'Link coordinator question')+'</button>' : '';
    const [mode, fallback] = terms(c.dynamic);
    const deliverable = c.playbook?.deliverable || fallback;
    return { cardLayout: 'header', t: `${ic('chat')}Challenge${closed ? ' '+pill('Closed','idle') : ''}`, here: { label: 'Challenge' }, a: controls,
      dbar: { title: 'Challenge', menu: !canEdit ? [] : [{ label: 'Edit setup', icon: 'sl', phone: true, fn: () => editor(c.source_team, $('#dbar'), c, team) }] },
      b: sec('Question', `${prose(c.question)}<p class="ch-origin meta">${esc(c.source_name)} → ${esc(c.host_name)}</p>`)
        + (c.decision ? sec('Decision', prose(c.decision)) : '')
        + (turn ? sec('Turn ownership', turn) : '')
        + (c.recommendation || awaiting ? sec('Recommendation', (c.recommendation ? prose(c.recommendation) : '') + action) : '')
        + (!c.lead_id && !closed && recommendationAuthor ? sec('Latest contribution', '<button type="button" class="btn sm" data-ch-adopt>Use '+esc(name(recommendationAuthor))+'’s reply as the recommendation</button>') : '')
        + sec('Challenge setup', `<div class="ch-facts"><div><b>${esc(mode)}</b><p class="meta">${esc(deliverable)}</p></div><div><b>Allowed providers</b><p class="meta">${esc(c.allowed_providers.map(providerName).join(', '))}</p></div></div><details class="ch-roster"><summary>Participants (${c.participants.length}) · ${c.selection === 'chief' ? 'Host coordinator chooses' : 'Selected seats'}</summary>${renderSeats(c.participants)}</details>`)
        + sec('Discussion', `${before ? '<button class="btn sm" type="button" id="chEarlier">Earlier messages</button>' : ''}${messages.length ? `<ol class="ch-thread">${messages.map(renderMessage).join('')}</ol>` : '<p class="meta">No replies yet.</p>'}
          ${closed ? '' : `<form id="chReply" class="ch-compose"><label class="fld"><span class="vlabel">Your message</span><textarea class="inp" rows="3" maxlength="8000" required></textarea></label><p class="err" role="alert"></p><button class="btn sm pri" type="submit">Send message</button></form>`}`)
        + (!closed && !awaiting ? '<div class="actionbar"><button type="button" class="btn sm" data-ch-close>Close challenge</button></div>' : ''),
      after() {
        $$('[data-ch-edit]').forEach(b => b.onclick = () => run(() => editor(c.source_team, b, c, team)));
        const adopt = $('[data-ch-adopt]');
        if (adopt) adopt.onclick = () => fbSheet({ anchor:adopt, title:'Use this recommendation?', fields:prose(candidate.text),
          label:'Request operator decision', onGo:async () => {
            try { await api(challengePath(id),'PATCH',{revision:c.revision,lead_id:recommendationAuthor,adopt_decision:true}); await refresh(); }
            catch(err) { return err.message; }
          } });
        const linkButton = $('[data-ch-question]'); if (linkButton) linkButton.onclick = () => run(()=>chooseQuestion(linkButton));
        const answerButton = $('[data-ch-answer]'); if (answerButton) answerButton.onclick = () => run(()=>answerQuestion(answerButton));
        const button = $('[data-ch-close]'); if (button) button.onclick = () => close(button);
        const earlier = $('#chEarlier');
        if (earlier) earlier.onclick = () => run(async () => {
          earlier.disabled = true;
          try {
            const page = await api(challengePath(id) + '?before=' + encodeURIComponent(cursor));
            if (!earlier.isConnected) return;
            earlier.nextElementSibling.insertAdjacentHTML('afterbegin', page.messages.map(renderMessage).join(''));
            cursor = page.before;
            if (!cursor) earlier.remove();
          } finally { earlier.disabled = false; }
        });
        const form = $('#chReply');
        if (form) {
          $('textarea', form).oninput = markEdited;
          form.onsubmit = async e => {
            e.preventDefault(); const text = $('textarea', form).value.trim(), submit = $('button', form);
            if (!text || submit.disabled) return;
            submit.disabled = true;
            try { await post(challengePath(id) + '/messages', { text }); await refresh(); }
            catch (err) { $('.err', form).textContent = err.message; submit.disabled = false; }
          };
        }
      } };
  }
  function provider(agent, anchor) {
    return run(async () => {
      const path = '/agents/' + encodeURIComponent(agent) + '/challenge-provider', state = await api(path);
      const route = state.route, binding = state.binding;
      if (!route?.model) return fbSheet({ title:'Challenge provider', anchor, label:'Done',
        fields:'<p>Connect this seat on its assigned PC before confirming a provider.</p>', onGo:() => null });
      fbSheet({ title:'Challenge provider', anchor, label:'Save',
        fields:`<p class="meta">Confirm which provider receives this seat’s challenges.</p>${row({ as:'div', title:route.model, meta:[route.client,route.machine_id].filter(Boolean).join(' · ') })}`
          + selField('chBindProvider','Operator-confirmed provider',[['','Unconfirmed'], ...state.providers.map(key => [key, providerName(key)])],binding?.provider || '')
          + `<label class="fld"><span class="vlabel">Reasoning effort (optional)</span><input id="chEffort" class="inp" maxlength="32" value="${esc(binding?.effort || '')}"></label>`,
        onGo: async sh => {
          const value = $('#chBindProvider', sh).value;
          try {
            await api(path, 'PUT', { provider:value || null, route, ...(value ? { effort:$('#chEffort',sh).value.trim() || null } : {}) });
            toast('Challenge provider saved');
          } catch(e) { return e.message; }
        } });
    });
  }
  return { defaults, editor, provider, async view(arg) { const [team,id] = arg.split('|'); return id ? detail(team,id) : list(team); } };
}

