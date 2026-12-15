import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../public/challenges.js', import.meta.url), 'utf8');
const createView = new Function(source.replace('export function ', 'function ') + '\nreturn createChallengesView;')();
const esc = (value: string) => String(value).replaceAll('<', '&lt;');
const detail = {
  id: 'q1', question: 'Which idea should we test?', source_name: 'Research', host_name: 'Strategy',
  dynamic: 'prototype', playbook: { deliverable: 'A measured comparison.' }, allowed_providers: ['gateway'],
  selection: 'manual', participants: [{ label: 'Designer', provider: 'gateway', model: 'Model', effort: 'medium' }],
  status: 'open',
};
const helpers = {
  esc, prose: esc, dt: String, ic: () => '', pill: (v: string) => v,
  sec: (s: string, value: string) => s + value,
  row: (r: { title: string; meta: string; href?: string }) => r.title + ' ' + r.meta + ' ' + (r.href ?? ''),
};

it('renders the server deliverable, effective participant settings and a way to read older replies', async () => {
  const api = vi.fn().mockResolvedValue({ challenge: detail, before: 12, messages: [{ author_label:'Operator', text:'<example>', created_at:1 }] });
  const result = await createView({ ...helpers, api }).view('research|q1');
  expect(api).toHaveBeenCalledWith('/challenges/q1');
  expect(result.b).toContain('A measured comparison.');
  expect(result.b).toContain('Designer Private gateway · Model · medium');
  expect(result.b).toContain('Earlier messages');
  expect(result.b).toContain('&lt;example>');
  expect(result.b).toContain('id="chReply"');
});

it('keeps a closed discussion readable and removes editing and posting controls', async () => {
  const api = vi.fn().mockResolvedValue({ challenge: { ...detail, status:'closed' }, messages:[] });
  const result = await createView({ ...helpers, api }).view('research|q1');
  expect(result.t).toContain('Closed');
  expect(result.a).toBe('');
  expect(result.b).not.toContain('chReply');
  expect(result.b).not.toContain('data-ch-close');
  expect(result.b).not.toContain('Earlier messages');
});

it('opens a listed challenge in the team from which it was accessed', async () => {
  const api = vi.fn().mockResolvedValue({ challenges:[detail] });
  const result = await createView({ ...helpers, api, link: (id: string) => '#challenges/' + id }).view('strategy');
  expect(api).toHaveBeenCalledWith('/teams/strategy/challenges');
  expect(result.b).toContain('#challenges/strategy|q1');
  expect(result.a).toContain('Take to the Conclave');
});


it('says under Your message what sending does at each stage of a led challenge, and in an open discussion', async () => {
  const challenge = { ...detail, lead_id:'designer', participants:[
    {agent_id:'designer',label:'Solution Designer'}, {agent_id:'evidence',label:'Researcher'}] };
  const hint = async (extra: object, more: object = {}) => {
    const b = (await createView({ ...helpers, api: async () => ({challenge:{...challenge,...extra},messages:[],...more}) }).view('research|q1')).b;
    return b.match(/<p class="meta ch-hint" data-ch-hint>([^<]*)<\/p>/)?.[1];
  };
  // The lead has the floor at the opening and the recommendation: they answer next.
  for (const stage of ['opening', 'recommendation'])
    expect(await hint({stage, turn_agent_id:'designer'})).toBe('Sends this to the lead, Solution Designer, who answers next.');
  // Evidence: someone else keeps the floor, and the lead still gets the message.
  expect(await hint({stage:'evidence', turn_agent_id:'evidence'}))
    .toBe('Sends this to the lead, Solution Designer. Researcher keeps the floor, and the lead takes your message into the discussion.');
  // Waiting for the decision: a message starts another round; deciding is the button above.
  expect(await hint({stage:'decision', turn_agent_id:null, recommendation:'Try B.'}))
    .toBe('Sends this to the lead, Solution Designer, who takes it up in a new round before you decide. To decide now, use Record decision above.');
  expect(await hint({stage:'decision', turn_agent_id:null, recommendation:'Try B.'}, {linked_question:{id:'d1', question:'Which?'}}))
    .toBe('Sends this to the lead, Solution Designer, who takes it up in a new round before you decide. To decide now, use Answer coordinator above.');
  // No lead: everyone in the discussion gets it. Closed: no box, so no line.
  expect(await hint({lead_id:null, stage:null, turn_agent_id:null})).toBe('Sends this to everyone in the discussion.');
  expect(await hint({status:'closed', stage:'decision'})).toBeUndefined();
});

it('names the current seat and promotes a recommendation to an operator decision', async () => {
  const challenge = { ...detail, lead_id:'designer', turn_agent_id:'evidence', stage:'evidence', participants:[
    {agent_id:'designer',label:'Solution designer'}, {agent_id:'evidence',label:'Researcher'}] };
  const show = async (extra = {}) => (await createView({ ...helpers, api: async () => ({challenge:{...challenge,...extra},messages:[]}) }).view('research|q1')).b;
  expect(await show()).toContain('Researcher');
  // The lead and who has the floor are in People; the stage strip marks the current step.
  expect(await show()).toMatch(/Researcher<\/span><span class="meta">Evidence · has the floor/);
  expect(await show()).toContain('<li class="now" aria-current="step">Researcher answers with evidence</li>');
  const decision = await show({stage:'decision',turn_agent_id:null,recommendation:'Try the smaller prototype.'});
  expect(decision).toContain('Record decision</button>');
  expect(decision).toContain('Try the smaller prototype.');
  expect(decision).not.toContain('Close challenge</button>');
  const done = await show({status:'closed',stage:'decision',decision:'Fund the pilot.'});
  expect(done).toContain('Fund the pilot.');
  expect(done).not.toContain('Waiting for your decision');
});

it('offers a single answer for a linked coordinator question', async () => {
  const result=await createView({...helpers,api:async()=>({challenge:{...detail,stage:'decision',lead_id:'designer',recommendation:'Adopt the prototype'},messages:[],linked_question:{id:'dec1',question:'Reserve the machines?'}})}).view('research|q1');
  expect(result.b).toContain('Reserve the machines?');
  expect(result.b).toContain('data-ch-answer');
  expect(result.b).toContain('Change linked question');
  expect(result.b).not.toContain('data-ch-close');
});

it('requires a design verdict and submits the reviewed revision with the rejection reason', async () => {
  const view = { ...detail, revision: 3, stage: 'decision', lead_id: 'designer', recommendation: 'Adopt the prototype.' };
  const button = { onclick: undefined as undefined | (() => Promise<void>) };
  const values: Record<string,{value:string}> = { '#chNote':{value:'Too expensive.'}, '#chDesign':{value:''} };
  let sheet!: {fields:string; onGo:(sh:object)=>Promise<unknown>};
  const post = vi.fn(), openD = vi.fn();
  const api = async (path:string) => path.startsWith('/decisions/') ? {decision:{id:'dec1',question:'Adopt?',options:[],options_version:4,proposed_design:{key:'ADR-001',rev:6}}}
    : {challenge:view,messages:[],linked_question:{id:'dec1',question:'Adopt?'}};
  const result = await createView({...helpers, api, post, openD, run:(fn:()=>unknown)=>fn(), $$:()=>[],
    $:(selector:string)=>selector==='[data-ch-answer]' ? button : values[selector],
    fbSheet:(opts:typeof sheet)=>{sheet=opts;}, selField:(_id:string,_label:string,options:string[][])=>options.map(o=>o[1]).join(' '),
  }).view('research|q1');
  result.after();
  await button.onclick!();
  expect(sheet.fields).toContain('Accept design Reject design');
  expect(await sheet.onGo({})).toContain('Choose whether to accept or reject');
  expect(post).not.toHaveBeenCalled();
  values['#chDesign'].value='reject';
  await sheet.onGo({});
  expect(post).toHaveBeenCalledWith('/challenges/q1/answer',{revision:3,question_id:'dec1',options_version:4,text:'Too expensive.',design:{key:'ADR-001',rev:6,verdict:'reject'}});
});

describe('the challenge page puts the decision first', () => {
  const lead = { ...detail, lead_id: 'designer', participant_ids: ['designer', 'evidence'], participants: [
    { agent_id: 'designer', label: 'Solution designer', side: 'host', role: 'designer' },
    { agent_id: 'evidence', label: 'Researcher', side: 'source', role: 'coordinator' }] };
  const page = async (challenge: object, extra: object = {}) =>
    createView({ ...helpers, api: async () => ({ challenge: { ...lead, ...challenge }, messages: [], ...extra }) }).view('research|q1');
  const recommendation = 'Write the paper on trusted motions.\n\nThe evidence so far is thin.\n\nRun one sealed experiment.';
  const points = [{ label: 'Direction', text: 'A paper on trusted motions.' }, { label: 'Experiment', text: 'One sealed, paired run.' }];

  it('leads with the status, the question and the action, before the recommendation and the discussion', async () => {
    const { b, a } = await page({ stage: 'decision', recommendation, recommendation_in_short: 'a paper on trusted motions', recommendation_points: points });
    expect(a).toBe('');
    const at = (text: string) => b.indexOf(text);
    for (const text of ['Waiting for your decision', 'Which idea should we test?', 'Solution designer recommends: <b>a paper on trusted motions</b>', 'data-ch-close>Record decision', 'Ask a follow-up'])
      expect(at(text), text).toBeGreaterThan(-1);
    expect(at('data-ch-close>Record decision')).toBeLessThan(at('class="ch-grid"'));
    expect(at('Recommendation · Solution designer')).toBeLessThan(at('id="chDiscussion"'));
    expect(at('id="chDiscussion"')).toBeLessThan(at('The question asked'));
    expect(at('The question asked')).toBeLessThan(at('>People<'));
    expect(at('>People<')).toBeLessThan(at('>Setup<'));
    expect(b).toContain('<li class="now" aria-current="step">Your decision</li>');
    expect(b.match(/<li class="done">/g)).toHaveLength(3);
  });

  it('shows the recommendation as its numbered points, with the full text one click away', async () => {
    const { b } = await page({ stage: 'decision', recommendation, recommendation_points: points });
    expect(b).toContain('<ol class="ch-points"><li><b>Direction:</b> A paper on trusted motions.</li><li><b>Experiment:</b> One sealed, paired run.</li></ol>');
    expect(b).toContain('<summary>Read the full recommendation</summary>' + recommendation);
  });

  it('without a short form, shows the first paragraph in the header and the card, and the rest behind the expander', async () => {
    const { b } = await page({ stage: 'decision', recommendation });
    expect(b).toContain('Solution designer recommends: <b>Write the paper on trusted motions.</b>');
    expect(b).not.toContain('ch-points');
    expect(b).toContain('Write the paper on trusted motions.<details class="ch-full"><summary>Read the full recommendation</summary>');
  });

  it('shows the decision in the header once closed, without actions or a message box', async () => {
    const { b, t } = await page({ status: 'closed', stage: 'decision', recommendation, decision: 'Fund the pilot.' });
    expect(t).toContain('Closed');
    expect(b).toContain('<span class="ch-cap">Your decision</span>Fund the pilot.');
    expect(b).not.toMatch(/data-ch-(close|answer|follow|edit|question)|chReply|Waiting for your decision/);
    expect(b.match(/<li class="done">/g)).toHaveLength(4);
  });

  it('answers a linked coordinator question from the header', async () => {
    const { b } = await page({ stage: 'decision', recommendation }, { linked_question: { id: 'dec1', question: 'Reserve the machines?' } });
    expect(b.indexOf('data-ch-answer>Answer coordinator')).toBeLessThan(b.indexOf('class="ch-grid"'));
    expect(b).toContain('Answers Research’s question: Reserve the machines?');
    expect(b).not.toContain('data-ch-close');
  });

  it('a challenge without a lead has no stage strip, offers to adopt the latest contribution, and can be closed', async () => {
    const messages = [{ author_kind: 'agent', author_id: 'evidence', author_label: 'Researcher', text: 'Try A.', created_at: 1 },
      { author_kind: 'agent', author_id: 'designer', author_label: 'Solution designer', text: 'Try B.', created_at: 2 }];
    const { b } = await page({ lead_id: null, stage: null }, { messages });
    expect(b).not.toContain('ch-steps');
    expect(b).toContain('In discussion');
    expect(b).toContain('Open discussion with 2 seats.');
    expect(b).toContain('data-ch-adopt>Use Solution designer’s reply as the recommendation');
    expect(b).toContain('data-ch-close>Close challenge');
    expect(b).toContain('data-ch-edit');
    expect(b).toContain('Strategy designer');
    expect(b).toContain('Research coordinator');
  });

  it('folds a long message behind Show more and keeps a short brief whole', async () => {
    const long = 'word '.repeat(200);
    const { b } = await page({ stage: 'evidence', turn_agent_id: 'evidence' }, { messages: [{ author_kind: 'agent', author_id: 'designer', author_label: 'Solution designer', text: long, created_at: 1 }] });
    expect(b).toContain('<div class="ch-text ch-fold">');
    expect(b).toContain('data-ch-more aria-expanded="false">Show more');
    expect(b).toContain('Lead');
    expect(b).not.toContain('Full brief');
  });

  it('shortens a long brief, with the full brief one click away', async () => {
    const question = 'Which claim can we defend?\n\n' + 'Context. '.repeat(80);
    const { b } = await page({ question, stage: 'opening', turn_agent_id: 'designer' });
    expect(b).toContain('<h2 class="ch-title">Which claim can we defend?</h2>');
    expect(b).toContain('<p class="ch-brief">Which claim can we defend?</p><details class="ch-full"><summary>Full brief</summary>');
  });

  it('opens a folded message in place and focuses the message box for a follow-up', async () => {
    const els: Record<string, any> = {};
    const fold = { classList: { toggle: vi.fn() } };
    const more = { getAttribute: () => 'false', setAttribute: vi.fn(), textContent: 'Show more', previousElementSibling: fold };
    const textarea = { focus: vi.fn() };
    els['#chDiscussion'] = {}; els['[data-ch-follow]'] = {}; els['#chReply'] = { scrollIntoView: vi.fn() };
    const result = await createView({ ...helpers, api: async () => ({ challenge: { ...lead, stage: 'decision', recommendation }, messages: [] }), $$: () => [],
      $: (selector: string, scope?: object) => (scope ? textarea : els[selector]) }).view('research|q1');
    result.after();
    els['#chDiscussion'].onclick({ target: { closest: () => more } });
    expect(fold.classList.toggle).toHaveBeenCalledWith('ch-fold', false);
    expect(more.textContent).toBe('Show less');
    els['[data-ch-follow]'].onclick();
    expect(textarea.focus).toHaveBeenCalled();
  });

  it('keeps an opened long message open, and the scroll, when the page draws itself again (live refresh, a reply)', async () => {
    const long = 'word '.repeat(200);
    const msgs = [{ id: 'm1', author_kind: 'agent', author_id: 'designer', author_label: 'Solution designer', text: long, created_at: 1 },
      { id: 'm2', author_kind: 'agent', author_id: 'evidence', author_label: 'Researcher', text: long, created_at: 2 }];
    const els: Record<string, any> = {};
    const g = globalThis as any, scrollTo = vi.fn();
    g.scrollY = 0; g.scrollTo = scrollTo;
    try {
      const view = createView({ ...helpers, api: async () => ({ challenge: { ...lead, stage: 'evidence' }, messages: msgs }), $$: () => [],
        $: (selector: string) => els[selector] });
      els['#chDiscussion'] = {};
      const first = await view.view('research|q1');
      expect(first.b).toContain('<li class="ch-msg" data-ch-msg="m1">');
      first.after();
      // Open m1 with Show more.
      const fold = { classList: { toggle: vi.fn() } };
      const more = { getAttribute: () => 'false', setAttribute: vi.fn(), textContent: 'Show more', previousElementSibling: fold,
        closest: (sel: string) => (sel === '[data-ch-msg]' ? { dataset: { chMsg: 'm1' } } : null) };
      els['#chDiscussion'].onclick({ target: { closest: () => more } });
      // The live refresh draws the page again, the operator having scrolled to 840: m1 stays open, m2 stays folded, no jump.
      g.scrollY = 840;
      const again = await view.view('research|q1');
      const m1 = again.b.slice(again.b.indexOf('data-ch-msg="m1"'), again.b.indexOf('data-ch-msg="m2"'));
      const m2 = again.b.slice(again.b.indexOf('data-ch-msg="m2"'));
      expect(m1).toContain('<div class="ch-text">');
      expect(m1).toContain('data-ch-more aria-expanded="true">Show less');
      expect(m2).toContain('<div class="ch-text ch-fold">');
      g.scrollY = 0; // the new screen came in shorter, and the browser moved up
      again.after();
      expect(scrollTo).toHaveBeenCalledWith(0, 840);
      // Show less folds it for the next redraw too; another challenge starts folded and at its own place.
      const less = { ...more, getAttribute: () => 'true' };
      els['#chDiscussion'].onclick({ target: { closest: () => less } });
      expect((await view.view('research|q1')).b).not.toContain('aria-expanded="true"');
      els['#chDiscussion'].onclick({ target: { closest: () => more } });
      scrollTo.mockClear();
      const other = await view.view('research|q2');
      expect(other.b).not.toContain('aria-expanded="true"');
      other.after();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally { delete g.scrollTo; }
  });

  it('lays the page out in two columns on desktop and one on a phone, with the action buttons full width', () => {
    const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
    expect(css).toContain('.ch-grid{display:grid;grid-template-columns:minmax(0,1fr) 300px');
    expect(css).toMatch(/@media \(max-width:767px\)\{\n {2}\.ch-grid\{grid-template-columns:minmax\(0,1fr\)\}/);
  });
});

describe('the header actions still do their work', () => {
  const base = { ...detail, revision: 7, lead_id: 'designer', participant_ids: ['designer', 'evidence'], participants: [
    { agent_id: 'designer', label: 'Solution designer' }, { agent_id: 'evidence', label: 'Researcher' }] };
  const mount = async (challenge: object, messages: object[] = []) => {
    const buttons: Record<string, { onclick?: () => unknown }> = {};
    const sheets: { title: string; onGo: (sh: object) => Promise<unknown> }[] = [];
    const calls: unknown[][] = [];
    const values: Record<string, { value: string }> = { '#chDecision': { value: '  Fund the pilot.  ' } };
    const view = createView({ ...helpers, openD: vi.fn(), run: (fn: () => unknown) => fn(),
      api: async (...args: unknown[]) => { calls.push(args); return args.length > 1 ? {} : { challenge: { ...base, ...challenge }, messages }; },
      fbSheet: (o: (typeof sheets)[number]) => { sheets.push(o); },
      $$: (selector: string) => (selector === '[data-ch-close]' ? [buttons.close ??= {}] : []),
      $: (selector: string) => (selector === '[data-ch-adopt]' ? (buttons.adopt ??= {}) : values[selector]) });
    (await view.view('research|q1')).after();
    return { buttons, sheets, calls };
  };

  it('records the decision and closes the challenge', async () => {
    const { buttons, sheets, calls } = await mount({ stage: 'decision', recommendation: 'Fund it.' });
    buttons.close.onclick!();
    expect(sheets[0].title).toBe('Record your decision');
    await sheets[0].onGo({});
    expect(calls).toContainEqual(['/challenges/q1', 'PATCH', { status: 'closed', revision: 7, decision: 'Fund the pilot.' }]);
  });

  it('adopts the latest contribution as the recommendation of a challenge without a lead', async () => {
    const messages = [{ author_kind: 'agent', author_id: 'evidence', author_label: 'Researcher', text: 'Try A.', created_at: 1 },
      { author_kind: 'agent', author_id: 'designer', author_label: 'Solution designer', text: 'Try B.', created_at: 2 }];
    const { buttons, sheets, calls } = await mount({ lead_id: null, stage: null }, messages);
    buttons.adopt.onclick!();
    await sheets[0].onGo({});
    expect(calls).toContainEqual(['/challenges/q1', 'PATCH', { revision: 7, lead_id: 'designer', adopt_decision: true }]);
  });
});

describe('Take to the Conclave', () => {
  // Invented seats: the host team's coordinator (Anthropic), a host analyst (OpenAI) and the requesting team's coordinator (gateway).
  const seats = [
    { agent_id: 'chief', label: 'Chief of Staff', role: 'coordinator', side: 'host', provider: 'anthropic', client: 'claude', model: 'claude-opus-4' },
    { agent_id: 'analyst', label: 'Engineering Advisor', role: 'analyst', side: 'host', provider: 'openai', client: 'codex', model: 'gpt-5' },
    { agent_id: 'asker', label: 'Research Critic', role: 'coordinator', side: 'source', provider: 'gateway', client: null, model: null },
  ];
  const choices = { host_team: 'strategy', hosts: [{ id: 'strategy', name: 'Strategy & Governance' }], participants: seats,
    defaults: { allowed_providers: ['anthropic', 'openai', 'gateway'], dynamic: 'brainstorm' } };
  // A stand-in for the sheet: it keeps what the inputs hold and answers the selectors the editor reads.
  const open = async (extra: object = {}) => {
    const state = { providers: new Set(['anthropic', 'openai', 'gateway']), selection: 'chief', dynamic: 'brainstorm', question: 'Move the rollout?', seats: new Set<string>() };
    const els: Record<string, any> = {
      '#chSeats': { innerHTML: '' }, '#chLeadHelp': { textContent: '' }, '#fbGo': { disabled: false }, '#fbErr': { textContent: '' },
      '#chPreview': { textContent: '', classList: { toggle: vi.fn() } }, '#chQuestion': { get value() { return state.question; } },
      '.sheet-acts': { insertAdjacentHTML: vi.fn() },
    };
    const on: Record<string, (e: object) => void> = {};
    const sh = { classList: { add: vi.fn() }, addEventListener: (type: string, fn: (e: object) => void) => { on[type] = fn; } };
    let sheet!: { title: string; label: string; fields: string; onGo: (s: object) => Promise<unknown> };
    const post = vi.fn(async () => ({ challenge: { id: 'q9' } })), openD = vi.fn();
    const $ = (sel: string) => {
      const radio = /^input\[name="(chSelection|chDynamic)"\]:checked$/.exec(sel);
      if (radio) return { value: radio[1] === 'chSelection' ? state.selection : state.dynamic };
      return els[sel] ?? null;
    };
    const $$ = (sel: string) => sel === 'input[name="chProvider"]:checked' ? [...state.providers].map(value => ({ value }))
      : sel === 'input[name="chSeat"]:checked' ? [...state.seats].map(value => ({ value })) : [];
    await createView({ ...helpers, $, $$, post, openD, api: async () => choices, teamName: String,
      selField: (id: string) => `<select id="${id}"></select>`,
      seatLogo: (client: string) => `<logo ${client}>`, modelName: (m: string) => (m ? m.toUpperCase() : ''),
      fbSheet: (o: typeof sheet) => { sheet = o; return sh; }, ...extra }).editor('research');
    const lead = (id: string) => on.click({ target: { closest: () => ({ dataset: { chLead: id } }) } });
    const change = (name: string, value = '', checked = true) => on.change({ target: { name, value, checked, id: '' } });
    return { sheet, els, state, lead, change, post, openD, go: () => sheet.onGo(sh) };
  };

  it('is named Take to the Conclave in the team menu, the sheet, its start button and the Challenges page', async () => {
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(js).toContain("{ label: 'Take to the Conclave', icon: 'plus', accent: true, fn:");
    expect(js + source).not.toContain('Bring a challenge');
    const { sheet } = await open();
    expect(sheet.title).toBe('Take to the Conclave');
    expect(sheet.label).toBe('Take to the Conclave');
    const page = await createView({ ...helpers, api: async () => ({ challenges: [] }) }).view('strategy');
    expect(page.a).toContain('Take to the Conclave</button>');
    expect(page.t).toContain('Challenges');
  });

  it('asks in four numbered steps, with cards for how to work and switches for the providers instead of dropdowns', async () => {
    const { sheet } = await open();
    const at = (text: string) => sheet.fields.indexOf(text);
    for (const [n, title] of ['The question', 'How to work', 'Who joins', 'Providers allowed'].entries()) expect(at(`${n + 1} · ${title}</h3>`), title).toBeGreaterThan(-1);
    expect(at('1 · The question')).toBeLessThan(at('2 · How to work'));
    expect(sheet.fields).toContain('Hosted by Strategy & Governance</p>');
    // How to work: one radio group of three cards, each with its icon, name and outcome; the host's default is chosen.
    expect(sheet.fields).toContain('<div class="ch-ways" role="radiogroup" aria-label="How to work">');
    expect(sheet.fields.match(/<label class="ch-way"><input type="radio" name="chDynamic"/g)).toHaveLength(3);
    expect(sheet.fields).toContain('<input type="radio" name="chDynamic" value="brainstorm" checked>');
    expect(sheet.fields).toContain('<b>Prototype to decide</b><span class="ch-way-out">A small test with a success criterion and a decision.</span>');
    // Who joins: a two-way switch.
    expect(sheet.fields).toContain('<input type="radio" name="chSelection" value="chief" checked><span>Coordinator chooses</span>');
    expect(sheet.fields).toContain('<input type="radio" name="chSelection" value="manual"><span>I choose</span>');
    // Providers: a pill per provider with its logo and a switch, all on to start with.
    expect(sheet.fields.match(/role="switch" class="ch-sw" name="chProvider"/g)).toHaveLength(3);
    expect(sheet.fields).toContain('ap-logo ap-cl');
    expect(sheet.fields).toContain('<span>Private gateway</span><input type="checkbox" role="switch" class="ch-sw" name="chProvider" value="gateway" checked>');
    expect(sheet.fields).toContain('Seats on a provider you switch off can’t join.');
    expect(sheet.fields).not.toMatch(/<select id="ch(Dynamic|Selection|Lead)"/);
  });

  it('shows each seat with its logo, role and model, marks who starts, and offers one Lead tag that toggles', async () => {
    const { els, lead } = await open();
    const html = () => els['#chSeats'].innerHTML as string;
    expect(html()).toContain('<logo claude><span class="ch-seat-who"><b>Chief of Staff</b><small>Host coordinator</small></span><span class="ap-model">CLAUDE-OPUS-4</span>');
    expect(html()).toContain('<b>Engineering Advisor</b><small>May be invited</small>');
    expect(html()).toContain('<span class="ch-tag st">Starts</span>');
    // Coordinator chooses: the coordinators receive the question and can lead; the others are only invited.
    expect(html().match(/data-ch-lead=/g)).toHaveLength(2);
    expect(html()).not.toContain('data-ch-lead="analyst"');
    expect(els['#chPreview'].textContent).toBe('3 seats · Brainstorm · Open discussion');
    lead('chief');
    expect(html()).toContain('class="ch-lead on" data-ch-lead="chief" aria-pressed="true"');
    expect(html().match(/Starts/g)).toHaveLength(1);
    expect(els['#chPreview'].textContent).toBe('3 seats · Brainstorm · Chief of Staff leads');
    lead('asker'); // at most one lead
    expect(html().match(/class="ch-lead on"/g)).toHaveLength(1);
    expect(html()).toContain('data-ch-lead="asker" aria-pressed="true"');
    lead('asker'); // tapping the lead again: an open discussion
    expect(html()).not.toContain('ch-lead on');
    expect(els['#chPreview'].textContent).toBe('3 seats · Brainstorm · Open discussion');
  });

  it('dims the seats of a provider that is switched off and says in the summary what is missing', async () => {
    const { els, state, change, go } = await open();
    state.providers.delete('openai'); change('chProvider', 'openai', false);
    expect(els['#chSeats'].innerHTML).toContain('<div class="ch-seat off"><logo codex><span class="ch-seat-who"><b>Engineering Advisor</b><small>OpenAI is switched off</small>');
    expect(els['#chPreview'].textContent).toBe('2 seats · Brainstorm · Open discussion');
    expect(els['#fbGo'].disabled).toBe(false);
    state.providers.delete('anthropic'); change('chProvider', 'anthropic', false);
    expect(els['#chPreview'].textContent).toBe('The host coordinator needs an allowed provider. Choose the seats yourself or switch on its provider.');
    expect(els['#chPreview'].classList.toggle).toHaveBeenLastCalledWith('bad', true);
    expect(els['#fbGo'].disabled).toBe(true);
    expect(await go()).toContain('The host coordinator needs an allowed provider.');
    state.providers.clear(); change('chProvider', 'gateway', false);
    expect(els['#chPreview'].textContent).toBe('Switch on at least one provider.');
    expect(await go()).toBe('Choose at least one allowed provider.');
  });

  it('with I choose, gives each seat a checkbox and needs a host seat before it starts', async () => {
    const { els, state, change, lead, go, post } = await open();
    state.selection = 'manual'; change('chSelection', 'manual');
    expect(els['#chSeats'].innerHTML.match(/<input type="checkbox" name="chSeat"/g)).toHaveLength(3);
    expect(els['#chPreview'].textContent).toBe('Choose at least one eligible host seat.');
    expect(els['#fbGo'].disabled).toBe(true);
    state.seats.add('analyst'); change('chSeat', 'analyst', true);
    expect(els['#chSeats'].innerHTML).toContain('value="analyst" aria-label="Engineering Advisor joins" checked');
    expect(els['#chPreview'].textContent).toBe('1 seat · Brainstorm · Open discussion');
    lead('analyst');
    state.dynamic = 'prototype'; change('chDynamic', 'prototype');
    expect(els['#chPreview'].textContent).toBe('1 seat · Prototype to decide · Engineering Advisor leads');
    await go();
    expect(post).toHaveBeenCalledWith('/challenges', { allowed_providers: ['anthropic', 'openai', 'gateway'], selection: 'manual', participant_ids: ['analyst'],
      dynamic: 'prototype', lead_id: 'analyst', source_team: 'research', host_team: 'strategy', question: 'Move the rollout?' });
  });

  it('starts a challenge with the same request body as before', async () => {
    const { lead, go, post, openD } = await open();
    lead('chief');
    await go();
    expect(post).toHaveBeenCalledWith('/challenges', { allowed_providers: ['anthropic', 'openai', 'gateway'], selection: 'chief', participant_ids: [],
      dynamic: 'brainstorm', lead_id: 'chief', source_team: 'research', host_team: 'strategy', question: 'Move the rollout?' });
    expect(openD).toHaveBeenCalledWith('challenges', 'research|q9', false);
  });

  it('lays the cards out in a row on desktop and stacked on a phone', () => {
    const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
    expect(css).toContain('.ch-ways{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))');
    expect(css).toMatch(/@media \(max-width:767px\)\{\n {2}\.ch-ways\{grid-template-columns:minmax\(0,1fr\)\}/);
    expect(css).toContain('.ch-seat{display:flex;flex-wrap:wrap;');
  });
});
