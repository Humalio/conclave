import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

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
  expect(result.a).toContain('Bring a challenge');
});


it('names the current seat and promotes a recommendation to an operator decision', async () => {
  const challenge = { ...detail, lead_id:'designer', turn_agent_id:'evidence', stage:'evidence', participants:[
    {agent_id:'designer',label:'Solution designer'}, {agent_id:'evidence',label:'Researcher'}] };
  const show = async (extra = {}) => (await createView({ ...helpers, api: async () => ({challenge:{...challenge,...extra},messages:[]}) }).view('research|q1')).b;
  expect(await show()).toContain('Researcher');
  expect(await show()).toContain('Discussion lead');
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
