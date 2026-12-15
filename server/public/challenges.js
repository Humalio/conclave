export function createChallengesView({ $, $$, api, post, esc, ic, row, sec, pill, prose, dt, selField, fbSheet, openD, toast, run, link, teamName, markEdited, seatLogo = () => '', modelName = m => m || '' }) {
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
  // Take to the Conclave: four plain steps (the question, how to work, who joins, which providers), with the summary of what
  // starts beside the sheet's buttons. Every choice is a native radio or checkbox, so the keyboard works as it does elsewhere.
  const dynIcons = { brainstorm: 'bulb', challenge_direction: 'dir', prototype: 'flask' };
  const provLogos = { anthropic: ['app-claude', 'cl'], openai: ['app-codex', 'oa'], gateway: ['lock', 'no'], local: ['pc', 'no'] };
  const provLogo = key => { const [icon, tone] = provLogos[key] || ['server', 'no']; return `<span class="ap-logo ap-${tone}" aria-hidden="true">${ic(icon)}</span>`; };
  const step = (n, title, body, extra = '') => `<section class="ch-step" aria-labelledby="chStep${n}"><div class="ch-step-hd"><h3 id="chStep${n}">${n} · ${title}</h3>${extra}</div>${body}</section>`;
  const waysInput = value => `<div class="ch-ways" role="radiogroup" aria-label="How to work">${Object.entries(dynamics).map(([id, [name, outcome]]) =>
    `<label class="ch-way"><input type="radio" name="chDynamic" value="${esc(id)}"${id === value ? ' checked' : ''}><span class="ch-way-ico" aria-hidden="true">${ic(dynIcons[id] || 'chat')}</span><b>${esc(name)}</b><span class="ch-way-out">${esc(outcome)}</span></label>`).join('')}</div>`;
  const whoInput = value => `<div class="ch-seg" role="radiogroup" aria-label="Who chooses the seats">${[['chief', 'Coordinator chooses'], ['manual', 'I choose']].map(([id, name]) =>
    `<label><input type="radio" name="chSelection" value="${id}"${id === value ? ' checked' : ''}><span>${name}</span></label>`).join('')}</div>`;
  const toggles = (available, chosen) => available.length ? `<div class="ch-provs">${available.map(p =>
    `<label class="ch-pv">${provLogo(p)}<span>${esc(providerName(p))}</span><input type="checkbox" role="switch" class="ch-sw" name="chProvider" value="${esc(p)}"${chosen.includes(p) ? ' checked' : ''}></label>`).join('')}</div>`
    : '<p class="meta">No providers configured.</p>';
  const radio = (sh, name) => $(`input[name="${name}"]:checked`, sh)?.value || '';
  async function editor(team, anchor, current = null, fromTeam = team) {
    const path = teamUrl(team);
    let options = await api(path + (current ? '&host_team=' + encodeURIComponent(current.host_team) : ''));
    if (!options.host_team || !options.hosts.length) {
      return fbSheet({ title: 'Take to the Conclave', anchor, label: 'Done', fields: '<p>No team is accepting challenges from this team. Enable a host in Team settings → Challenge defaults.</p>', onGo: () => null });
    }
    let pending = false, change = 0, selected = new Set(current?.participant_ids || []);
    let lead = current?.lead_id || '';
    const optionsHtml = () => {
      const d = options.defaults, available = d.allowed_providers;
      const allowed = current ? current.allowed_providers.filter(p => available.includes(p)) : available;
      return step(current ? 1 : 2, 'How to work', waysInput(current?.dynamic || d.dynamic))
        + step(current ? 2 : 3, 'Who joins', '<div class="ch-seats" id="chSeats"></div><p class="meta" id="chLeadHelp" aria-live="polite"></p>', whoInput(current?.selection || 'chief'))
        + step(current ? 3 : 4, 'Providers allowed', toggles(available, allowed), '<span class="meta">Seats on a provider you switch off can’t join.</span>');
    };
    const hostName = () => esc(options.hosts.find(h => h.id === options.host_team)?.name || teamName(options.host_team));
    const question = current ? '' : step(1, 'The question', `<textarea class="inp" rows="3" id="chQuestion" data-req maxlength="8000" aria-label="What is the challenge?" placeholder="What should the Conclave work on?"></textarea>`
      + (options.hosts.length > 1 ? `<label class="ch-host">Hosted by ${selField('chHost', 'Host team', options.hosts.map(h => [h.id, h.name]), options.host_team)}</label>`
        : `<p class="meta ch-host">Hosted by ${hostName()}</p>`));
    const sh = fbSheet({ title: current ? 'Edit challenge setup' : 'Take to the Conclave', anchor, label: current ? 'Save setup' : 'Take to the Conclave',
      fields: question + `<div class="ch-options" id="chOptions">${optionsHtml()}</div>`,
      onGo: async s => {
        if (pending) return 'Wait for the host settings to load.';
        const allowed = checked(s, 'chProvider'), selection = radio(s, 'chSelection'), dynamic = radio(s, 'chDynamic');
        const eligible = options.participants.filter(p => allowed.includes(p.provider));
        const ids = selection === 'manual' ? eligible.filter(p => selected.has(p.agent_id)).map(p => p.agent_id) : current ? chiefPanel(eligible, current).map(p => p.agent_id) : [];
        const text = current?.question || $('#chQuestion', s).value.trim();
        if (current?.lead_id && !lead) return 'Choose a discussion lead.';
        if (!text) return ['Enter a question or goal.', 'chQuestion'];
        if (!allowed.length) return 'Choose at least one allowed provider.';
        if (selection === 'manual' && !eligible.some(p => p.side === 'host' && ids.includes(p.agent_id))) return 'Choose at least one seat from the host team.';
        if (selection === 'chief' && !eligible.some(p => p.side === 'host' && chiefSeat(p))) return 'The host coordinator needs an allowed provider. Choose specific seats or change the allowed providers.';
        try {
          const setup = { allowed_providers: allowed, selection, participant_ids: ids, dynamic };
          if (lead && lead !== current?.lead_id) setup.lead_id = lead;
          const result = current ? await api(challengePath(current.id), 'PATCH', { ...setup, revision: current.revision })
            : await post('/challenges', { ...setup, source_team: team, host_team: options.host_team, question: text });
          await openD('challenges', routeArg(fromTeam, result.challenge.id), !!current);
        } catch (e) { return e.message; }
      } });
    sh.classList.add('ch-sheet');
    // The summary sits in the footer, beside Cancel and the one orange action.
    $('.sheet-acts', sh)?.insertAdjacentHTML('afterbegin', '<span id="chPreview" class="ch-preview" aria-live="polite"></span>');
    // One seat: its app's logo, name and role, its model, and the Starts and Lead tags; a checkbox when the operator chooses.
    const seatRow = (p, { manual, on, starts, canLead, off }) => {
      const role = off ? (p.provider ? `${providerName(p.provider)} is switched off` : 'Provider unverified')
        : manual ? `${p.side === 'host' ? 'Host' : 'Requesting'} ${p.role || 'seat'}` : chiefSeat(p) ? `${p.side === 'host' ? 'Host' : 'Requesting'} coordinator` : 'May be invited';
      const model = modelName(p.model);
      const isLead = lead === p.agent_id;
      return `<div class="ch-seat${off ? ' off' : ''}">`
        + (manual ? `<input type="checkbox" name="chSeat" value="${esc(p.agent_id)}" aria-label="${esc(seatLabel(p))} joins"${on ? ' checked' : ''}${off ? ' disabled' : ''}>` : '')
        + seatLogo(p.client) + `<span class="ch-seat-who"><b>${esc(seatLabel(p))}</b><small>${esc(role)}</small></span>`
        + (model ? `<span class="ap-model${/^(Fable|Opus)$/.test(model) ? ' top' : ''}">${esc(model)}</span>` : '')
        + '<span class="ch-tags">' + (starts ? '<span class="ch-tag st">Starts</span>' : '')
        + (canLead ? `<button type="button" class="ch-lead${isLead ? ' on' : ''}" data-ch-lead="${esc(p.agent_id)}" aria-pressed="${isLead}" aria-label="${esc(seatLabel(p))} leads">Lead</button>` : '')
        + '</span></div>';
    };
    function updateSeats() {
      const allowed = checked(sh, 'chProvider'), manual = radio(sh, 'chSelection') === 'manual';
      const people = options.participants.filter(p => allowed.includes(p.provider));
      const ineligible = options.participants.filter(p => !allowed.includes(p.provider));
      const automatic = chiefPanel(people, current);
      const audience = manual ? people.filter(p => selected.has(p.agent_id)) : automatic;
      if (!audience.some(p => p.agent_id === lead)) lead = '';
      const starts = p => (lead ? lead === p.agent_id : audience.includes(p));
      const order = [...(manual ? people : [...automatic, ...people.filter(p => !automatic.includes(p))]), ...ineligible];
      $('#chSeats', sh).innerHTML = order.map(p => {
        const off = !people.includes(p);
        return seatRow(p, { manual, on: selected.has(p.agent_id), off, starts: !off && audience.includes(p) && starts(p), canLead: !off && audience.includes(p) });
      }).join('') || '<p class="meta">No seats can join from these teams.</p>';
      const existing = !!current?.lead_id;
      $('#chLeadHelp', sh).textContent = lead ? 'The lead opens the question, gathers evidence and recommends a decision for you.'
        + (existing && lead !== current.lead_id ? ' Changing the lead starts a new opening turn.' : '')
        : existing ? 'Choose a lead: tap Lead on a seat.' : 'No lead: an open discussion. Tap Lead on a seat to have one seat lead.';
      const hasHost = audience.some(p => p.side === 'host' && (manual || chiefSeat(p)));
      const missing = !allowed.length ? 'Switch on at least one provider.'
        : !hasHost ? (manual ? 'Choose at least one eligible host seat.' : 'The host coordinator needs an allowed provider. Choose the seats yourself or switch on its provider.')
        : existing && !lead ? 'Choose a discussion lead.' : '';
      const n = manual ? audience.length : people.length;
      const leadName = lead ? seatLabel(options.participants.find(p => p.agent_id === lead) || { agent_id: lead }) + ' leads' : 'Open discussion';
      $('#chPreview', sh).textContent = missing || `${n} ${n === 1 ? 'seat' : 'seats'} · ${terms(radio(sh, 'chDynamic'))[0]} · ${leadName}`;
      $('#chPreview', sh).classList.toggle('bad', !!missing);
      $('#fbGo', sh).disabled = pending || !!missing;
    }
    sh.addEventListener('click', e => {
      const b = e.target.closest?.('[data-ch-lead]');
      if (!b) return;
      const id = b.dataset.chLead;
      lead = lead === id ? '' : id; // at most one lead; tapping the lead again makes it an open discussion
      updateSeats();
      $$('[data-ch-lead]', sh).find(x => x.dataset.chLead === id)?.focus();
    });
    sh.addEventListener('change', e => {
      if (e.target.name === 'chSeat') {
        if (e.target.checked) selected.add(e.target.value); else selected.delete(e.target.value);
        updateSeats();
        const v = e.target.value;
        $$('input[name="chSeat"]', sh).find(x => x.value === v)?.focus();
      } else if (['chProvider', 'chSelection', 'chDynamic'].includes(e.target.name)) updateSeats();
    });
    const host = $('#chHost', sh);
    if (host) host.onchange = async () => {
      const seq = ++change;
      pending = true; $('#fbGo', sh).disabled = true;
      try {
        const updated = await api(path + '&host_team=' + encodeURIComponent(host.value));
        if (seq !== change) return;
        options = updated; selected = new Set(); pending = false;
        $('#chOptions', sh).innerHTML = optionsHtml(); $('#fbErr', sh).textContent = ''; updateSeats();
      } catch (e) {
        if (seq !== change) return;
        $('#fbErr', sh).textContent = e.message; host.value = options.host_team; pending = false; updateSeats();
      }
    };
    updateSeats();
  }
  async function list(team) {
    const { challenges } = await api(teamPath(team) + '/challenges');
    const start = e => run(() => editor(team, e.currentTarget));
    return { cardLayout: 'header', t: `${ic('chat')}Challenges`, here: { label: 'Challenges' },
      a: `<button type="button" class="btn sm pri" id="chStart">${ic('plus')}Take to the Conclave</button>`,
      dbar: { title: 'Challenges', act: `<button type="button" class="ibtn" data-ch-start aria-label="Take to the Conclave">${ic('plus')}</button>` },
      b: sec('Team challenges', challenges.length ? challenges.map(c => row({ title: c.question.split(/\r?\n/, 1)[0], meta: `${c.source_name} → ${c.host_name} · ${terms(c.dynamic)[0]}`, trail: pill(c.status === 'closed' ? 'Closed' : stages[c.stage] || 'Open', c.stage === 'decision' && c.status !== 'closed' ? 'warn' : c.status === 'closed' ? 'idle' : 'ok'), href: link(routeArg(team,c.id)), chev: true })).join('') : '<p class="meta">No challenges yet.</p>'),
      after() { $$('#chStart,[data-ch-start]').forEach(b => b.onclick = start); } };
  }
  // The first paragraph of a text, for a short view with the rest one click away.
  const firstPara = text => String(text || '').trim().split(/\n\s*\n/, 1)[0];
  const firstLine = text => String(text || '').trim().split(/\r?\n/, 1)[0].replace(/^[#>*\-\s]+/, '').trim();
  const initial = label => esc((String(label || '?').trim()[0] || '?').toUpperCase());
  const LONG = 600;
  // Long messages the operator opened, by challenge and message id, for as long as the page is open: every redraw (a reply,
  // the live refresh, a decision) draws them open again. shown is the challenge drawn last, so a redraw of it keeps the scroll.
  const opened = new Set(), shown = { id: null };
  const openKey = (id, msg) => id + '|' + msg;
  async function detail(team, id) {
    const { challenge: c, messages, before, linked_question: linked } = await api(challengePath(id));
    const keepY = shown.id === id ? globalThis.scrollY : null; // read once the data is in, as the screen is about to be replaced
    shown.id = id;
    let cursor = before;
    const closed = c.status === 'closed';
    const awaiting = !closed && c.stage === 'decision';
    const seat = agent => c.participants.find(p => p.agent_id === agent);
    const name = agent => seat(agent)?.label || agent || 'Unassigned';
    const teamOf = p => p?.side === 'host' ? c.host_name : p?.side === 'source' ? c.source_name : '';
    // What a message's author is in this challenge: the lead, a seat of a team in its role, or you.
    const roleOf = m => m.author_kind === 'admin' ? 'You' : m.author_id && m.author_id === c.lead_id ? 'Lead'
      : [teamOf(seat(m.author_id)), seat(m.author_id)?.role].filter(Boolean).join(' ');
    const renderMessage = m => {
      const long = String(m.text || '').length > LONG, open = long && m.id != null && opened.has(openKey(id, m.id));
      const role = roleOf(m);
      return `<li class="ch-msg"${m.id != null ? ` data-ch-msg="${esc(m.id)}"` : ''}><span class="av" aria-hidden="true">${initial(m.author_label)}</span><div class="ch-msg-body"><div class="ch-by"><b>${esc(m.author_label)}</b>${role ? pill(role, 'idle') : ''}<time>${esc(dt(m.created_at))}</time></div>`
        + `<div class="ch-text${long && !open ? ' ch-fold' : ''}">${prose(m.text)}</div>${long ? `<button type="button" class="ch-more" data-ch-more aria-expanded="${open}">${open ? 'Show less' : 'Show more'}</button>` : ''}</div></li>`;
    };
    const candidate = messages.at(-1);
    const recommendationAuthor = candidate?.author_kind === 'agent' && c.participant_ids?.includes(candidate.author_id) && (before || messages.some(m => m.author_kind === 'agent' && m.author_id !== candidate.author_id && c.participant_ids?.includes(m.author_id))) ? candidate.author_id : null;
    const refresh = () => openD('challenges', routeArg(team,id), true);
    const canEdit = !closed && c.stage !== 'decision';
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

    // ── Header: what is asked of you, the lead's recommendation in one line, where the challenge stands, and the action. ──
    const [mode, fallback] = terms(c.dynamic);
    const deliverable = c.playbook?.deliverable || fallback;
    const status = closed ? pill('Closed', 'idle') : awaiting ? pill('Waiting for your decision', 'warn') : pill('In discussion', 'info');
    const lead = c.lead_id ? name(c.lead_id) : null;
    const others = c.participants.filter(p => p.agent_id !== c.lead_id).map(seatLabel);
    const short = c.recommendation_in_short || (c.recommendation ? firstLine(firstPara(c.recommendation)) : '');
    const summary = closed
      ? (c.decision ? `<div class="ch-decided"><span class="ch-cap">Your decision</span>${prose(c.decision)}</div>` : '<p class="meta">Closed without a recorded decision.</p>')
      : short ? `<p class="ch-short">${esc(lead || name(recommendationAuthor) || 'The lead')} recommends: <b>${esc(short)}</b></p>`
      : `<p class="ch-short meta">${esc(lead ? (c.turn_agent_id ? `${name(c.turn_agent_id)} has the floor: ${stages[c.stage] || 'current turn'}.` : `${lead} leads this discussion.`) : `Open discussion with ${c.participants.length} ${c.participants.length === 1 ? 'seat' : 'seats'}.`)}</p>`;
    const order = ['opening', 'evidence', 'recommendation', 'decision'];
    const now = closed ? order.length : order.indexOf(c.stage);
    const stepLabel = { opening: `${lead} opens`, evidence: others.length ? `${others.slice(0, 2).join(', ')}${others.length > 2 ? ' and others' : ''} ${others.length === 1 ? 'answers' : 'answer'} with evidence` : 'Evidence', recommendation: `${lead} recommends`, decision: 'Your decision' };
    const strip = lead ? `<ol class="ch-steps" aria-label="Where this challenge stands">${order.map((s, i) => `<li class="${i < now ? 'done' : i === now ? 'now' : ''}"${i === now ? ' aria-current="step"' : ''}>${i < now ? ic('check') : ''}${esc(stepLabel[s])}</li>`).join('')}</ol>` : '';
    // What sending a message does now, in one line under the box.
    const decideWith = linked ? 'Answer coordinator' : 'Record decision';
    const sendHint = !lead ? 'Sends this to everyone in the discussion.'
      : awaiting ? `Sends this to the lead, ${lead}, who takes it up in a new round before you decide. To decide now, use ${decideWith} above.`
      : !c.turn_agent_id || c.turn_agent_id === c.lead_id ? `Sends this to the lead, ${lead}, who answers next.`
      : `Sends this to the lead, ${lead}. ${name(c.turn_agent_id)} keeps the floor, and the lead takes your message into the discussion.`;
    const primary = awaiting ? (linked ? '<button type="button" class="btn pri" data-ch-answer>Answer coordinator</button>' : '<button type="button" class="btn pri" data-ch-close>Record decision</button>') : '';
    const actions = closed ? '' : `<button type="button" class="btn" data-ch-follow>Ask a follow-up</button>${primary}`
      + (!awaiting ? '<button type="button" class="btn" data-ch-close>Close challenge</button>' : '');
    const linkedLine = awaiting ? `<p class="ch-linked meta">${linked ? `Answers ${esc(c.source_name)}’s question: ${esc(linked.question)}` : ''} <button type="button" class="ch-more" data-ch-question>${linked ? 'Change linked question' : 'Link coordinator question'}</button></p>` : '';
    const adopt = !c.lead_id && !closed && recommendationAuthor ? `<p class="ch-linked"><button type="button" class="btn sm" data-ch-adopt>Use ${esc(name(recommendationAuthor))}’s reply as the recommendation</button></p>` : '';
    const hero = `<section class="card ch-hero${awaiting ? ' ask' : ''}" aria-label="Challenge"><div class="ch-hero-top"><div class="ch-hero-meta">${status}<span class="meta">${esc(mode)} · ${esc(c.source_name)} → ${esc(c.host_name)}</span></div>${actions ? `<div class="ch-acts">${actions}</div>` : ''}</div>`
      + `<h2 class="ch-title">${esc(firstLine(c.question) || 'Challenge')}</h2>${summary}${strip}${linkedLine}${adopt}</section>`;

    // ── Main column: the recommendation in short, then the discussion. ──
    const points = Array.isArray(c.recommendation_points) ? c.recommendation_points.slice(0, 4) : [];
    const fullRec = c.recommendation && (points.length || firstPara(c.recommendation) !== String(c.recommendation).trim());
    const recommendation = c.recommendation ? `<section class="card ch-card"><h3 class="ch-cap">Recommendation${lead || recommendationAuthor ? ' · ' + esc(lead || name(recommendationAuthor)) : ''}</h3>`
      + (points.length ? `<ol class="ch-points">${points.map(p => `<li><b>${esc(p.label)}:</b> ${esc(p.text)}</li>`).join('')}</ol>` : prose(firstPara(c.recommendation)))
      + (fullRec ? `<details class="ch-full"><summary>Read the full recommendation</summary>${prose(c.recommendation)}</details>` : '') + '</section>' : '';
    const discussion = `<section class="card ch-card" id="chDiscussion"><div class="ch-head"><h3 class="ch-cap">Discussion</h3><span class="meta">Newest last</span></div>`
      + `${before ? '<button class="btn sm" type="button" id="chEarlier">Earlier messages</button>' : ''}${messages.length ? `<ol class="ch-thread">${messages.map(renderMessage).join('')}</ol>` : '<p class="meta">No replies yet.</p>'}`
      + (closed ? '' : `<form id="chReply" class="ch-compose"><label class="fld"><span class="vlabel">Your message</span><textarea class="inp" rows="2" maxlength="8000" required placeholder="Write a message…"></textarea></label><p class="meta ch-hint" data-ch-hint>${esc(sendHint)}</p><p class="err" role="alert"></p><button class="btn sm pri" type="submit">Send message</button></form>`)
      + '</section>';

    // ── Side column: the question asked, who is involved, the setup. ──
    const brief = String(c.question || '').trim(), briefShort = firstPara(brief);
    const question = `<section class="card ch-card"><h3 class="ch-cap">The question asked</h3>`
      + (briefShort.length > 320 || briefShort !== brief ? `<p class="ch-brief">${esc(briefShort.length > 320 ? briefShort.slice(0, 300).replace(/\s+\S*$/, '') + '…' : briefShort)}</p><details class="ch-full"><summary>Full brief</summary>${prose(brief)}</details>` : prose(brief))
      + '</section>';
    const person = (label, role, tone = '') => `<li><span class="av" aria-hidden="true">${initial(label)}</span><span class="ch-who">${esc(label)}</span>${tone ? pill(role, tone) : `<span class="meta">${esc(role)}</span>`}</li>`;
    const people = `<section class="card ch-card"><h3 class="ch-cap">People</h3><ul class="ch-people">`
      + (c.lead_id ? person(lead, c.turn_agent_id === c.lead_id && !closed ? 'Lead · has the floor' : 'Lead') : '')
      + c.participants.filter(p => p.agent_id !== c.lead_id).map(p => person(seatLabel(p), (c.lead_id ? 'Evidence' : 'Participant') + (p.agent_id === c.turn_agent_id && !closed ? ' · has the floor' : ''))).join('')
      + person('You', closed ? 'Decided' : 'Decides', closed ? '' : 'warn') + '</ul></section>';
    const setup = `<section class="card ch-card"><h3 class="ch-cap">Setup</h3><dl class="ch-kv"><dt>Mode</dt><dd>${esc(mode)}</dd><dt>Delivers</dt><dd>${esc(deliverable)}</dd><dt>Providers</dt><dd>${esc(c.allowed_providers.map(providerName).join(', '))}</dd></dl>`
      + `<details class="ch-roster"><summary>Participants (${c.participants.length}) · ${c.selection === 'chief' ? 'Host coordinator chooses' : 'Selected seats'}</summary>${renderSeats(c.participants)}</details>`
      + (canEdit ? `<button type="button" class="ch-more" data-ch-edit>${ic('sl')}Edit setup</button>` : '') + '</section>';

    return { cardLayout: 'flat', t: `${ic('chat')}Challenge${closed ? ' '+pill('Closed','idle') : ''}`, here: { label: 'Challenge' }, a: '',
      dbar: { title: 'Challenge', menu: !canEdit ? [] : [{ label: 'Edit setup', icon: 'sl', phone: true, fn: () => editor(c.source_team, $('#dbar'), c, team) }] },
      b: `<div class="ch-page">${hero}<div class="ch-grid"><div class="ch-main">${recommendation}${discussion}</div><aside class="ch-side">${question}${people}${setup}</aside></div></div>`,
      after() {
        $$('[data-ch-edit]').forEach(b => b.onclick = () => run(() => editor(c.source_team, b, c, team)));
        const adoptButton = $('[data-ch-adopt]');
        if (adoptButton) adoptButton.onclick = () => fbSheet({ anchor:adoptButton, title:'Use this recommendation?', fields:prose(candidate.text),
          label:'Request operator decision', onGo:async () => {
            try { await api(challengePath(id),'PATCH',{revision:c.revision,lead_id:recommendationAuthor,adopt_decision:true}); await refresh(); }
            catch(err) { return err.message; }
          } });
        const linkButton = $('[data-ch-question]'); if (linkButton) linkButton.onclick = () => run(()=>chooseQuestion(linkButton));
        const answerButton = $('[data-ch-answer]'); if (answerButton) answerButton.onclick = () => run(()=>answerQuestion(answerButton));
        $$('[data-ch-close]').forEach(b => b.onclick = () => close(b));
        // A long message opens in place; the thread keeps its order.
        const thread = $('#chDiscussion');
        if (thread) thread.onclick = e => {
          const more = e.target.closest?.('[data-ch-more]'); if (!more) return;
          const open = more.getAttribute('aria-expanded') !== 'true';
          more.previousElementSibling.classList.toggle('ch-fold', !open);
          more.setAttribute('aria-expanded', String(open)); more.textContent = open ? 'Show less' : 'Show more';
          const msg = more.closest?.('[data-ch-msg]')?.dataset.chMsg;
          if (msg != null) { if (open) opened.add(openKey(id, msg)); else opened.delete(openKey(id, msg)); }
        };
        // A redraw of the same challenge stays where the operator was reading.
        if (keepY != null && globalThis.scrollY !== keepY) globalThis.scrollTo?.(0, keepY);
        const form = $('#chReply');
        const follow = $('[data-ch-follow]');
        if (follow && form) follow.onclick = () => { form.scrollIntoView({ block: 'center' }); $('textarea', form).focus({ preventScroll: true }); };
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

