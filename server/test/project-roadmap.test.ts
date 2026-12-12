import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';

it('maps research directions, hypothesis changes and evidence within one project', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'roadmap-')));
  mkdirSync(config.vaultDir,{recursive:true});
  const app = await buildApp(config);
  try {
    const actor = {kind:'operator' as const,id:null};
    const p = app.blueprint.createProject({key:'ROAD',name:'Roadmap',kind:'research'},actor);
    app.blueprint.write(p.id,{version:p.version,ops:[
      {op:'upsert',kind:'line',key:'L1',title:'Understand the material',status:'active',fields:{mode:'validate',question:'Can the part bend?' },
        body:'Practical removal needs room to bend.\n\n## What comes next\nTest the narrow layout.'},
      {op:'upsert',kind:'hypothesis',key:'H-L1-01',parent_key:'L1',title:'Trial hypothesis',status:'testing',fields:{statement:'A testable premise.'}},
      {op:'upsert',kind:'finding',key:'F-L1-01',parent_key:'L1',title:'Observed direction'},
      {op:'link',from:'F-L1-01',to:'H-L1-01',rel:'evidence'},
    ]},actor);
    app.blueprint.write(p.id,{version:app.blueprint.project(p.id)!.version,item_note:'The material is no longer available.',ops:[
      {op:'upsert',kind:'hypothesis',key:'H-L1-01',status:'inconclusive'},
      {op:'upsert',kind:'line',key:'L1',status:'closed'},
    ]},actor);
    const other=app.blueprint.createProject({key:'ELSE',name:'Elsewhere',kind:'research'},actor);
    app.blueprint.write(other.id,{version:other.version,ops:[
      {op:'upsert',kind:'line',key:'L2',title:'Other direction',status:'active',fields:{mode:'explore'}},
    ]},actor);
    const base=await app.fastify.listen({host:'127.0.0.1',port:0});
    const {cookie}=await adminLogin(base);
    const response=await app.fastify.inject({method:'GET',url:`/api/projects/${p.id}/roadmap`,headers:{cookie}});
    expect(response.statusCode,response.body).toBe(200);
    const data=response.json();
    expect(data.items.map((item:{key:string})=>item.key)).toEqual(expect.arrayContaining(['L1','H-L1-01','F-L1-01']));
    expect(data.items).toHaveLength(3);
    expect(data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({key:'L1',goal:'Can the part bend?',text:expect.stringContaining('Test the narrow layout.')}),
      expect.objectContaining({key:'H-L1-01',text:'A testable premise.'}),
    ]));
    expect(data.links).toEqual([{from_key:'F-L1-01',to_key:'H-L1-01',rel:'evidence'}]);
    expect(data.changes.filter((change:{key:string})=>change.key==='H-L1-01').map((change:{status:string})=>change.status))
      .toEqual(['testing','inconclusive']);
    expect(data.changes).toContainEqual(expect.objectContaining({key:'L1',status:'closed',note:'The material is no longer available.'}));
  } finally { await app.close(); }
});

it('asks the coordinator for Roadmap copy and displays it only after review', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'roadmap-update-')));
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  try {
    const system = { kind: 'system' as const, id: null };
    const operator = { kind: 'operator' as const, id: null };
    const lead = app.keys.createAgent('Research lead', null, system);
    const { credential } = app.keys.createSessionKey({ agentId: lead.id, label: 'Research lead' }, system);
    const team = app.teams.create({ name: 'Research', goal: 'Test removal',
      members: [{ agent_id: lead.id, role: 'coordinator', credential_id: credential.id }] }, system);
    app.teams.start(team.id, system);
    const project = app.blueprint.projectOfTeam(team.id)!;
    app.blueprint.write(project.id, { version: project.version, ops: [
      { op: 'upsert', key: 'SUM', kind: 'summary', title: 'Removal research', fields: { vision: 'Safer removal.' } },
      { op: 'upsert', key: 'L1', kind: 'line', title: 'Removal geometry', body: 'Technical notes remain here.', fields: { mode: 'validate' } },
      { op: 'upsert', key: 'L2', kind: 'line', title: 'Other work', fields: { mode: 'validate' } },
    ] }, operator);
    const base = await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const { cookie, csrf } = await adminLogin(base);
    const headers = { cookie, 'x-csrf-token': csrf };
    const request = (roadmap: boolean, scope: string[]) => app.fastify.inject({ method: 'POST',
      url: `/api/teams/${team.id}/plan-request`, headers, payload: { note: 'Explain what we learned.', scope, checks: { roadmap } } });
    const initialRequest = (await request(false, ['L2'])).json().request_id;
    const pending = await request(true, ['L1']);
    expect(pending.statusCode, pending.body).toBe(200);
    const id = pending.json().request_id;
    expect(id).not.toBe(initialRequest);
    expect(app.keys.recentNotices(lead.id).some(({ body }) =>
      body.includes('update the Roadmap') && body.includes(`request_id: ${id}`))).toBe(true);
    const read = async () => (await app.fastify.inject({ method: 'GET', url: `/api/projects/${project.id}/roadmap`, headers })).json();
    expect((await read()).teams[0].request).toMatchObject({ id, proposal_id: null });
    const copy = { title: 'Can the hose come out?', summary: 'We are checking whether a technician has enough room.',
      learned: 'The checked paths held up in simulation.', next: 'Review how the paper explains the remaining uncertainty.' };
    const op = { op: 'upsert' as const, kind: 'line', key: 'L1', reason: 'Write for a general audience.', fields: { roadmap: copy } };
    const submit = (ops: typeof op[]) => app.blueprint.submit(project.id, {
      version: app.blueprint.project(project.id)!.version, team_id: team.id, request_id: id, ops,
    }, lead.id);
    expect(() => submit([{ ...op, key: 'L2' }])).toThrow('change only the Roadmap copy');
    const replacement = { ...op, body: 'Do not replace the research notes.' };
    expect(() => submit([replacement])).toThrow('change only the Roadmap copy');
    expect(() => submit([{ ...op, fields: { roadmap: { ...copy, title: '' } } }])).toThrow('Roadmap copy needs a short title');
    const proposal = submit([op]);
    expect(proposal.status).toBe('proposed');
    if (proposal.status !== 'proposed') throw new Error('Expected Roadmap review');
    expect((await read()).items.find((item: {key: string}) => item.key === 'L1').copy).toBeNull();
    expect((await read()).teams[0].request).toMatchObject({ proposal_id: proposal.proposal.id });
    const approved = await app.fastify.inject({ method: 'POST', url: `/api/proposals/${proposal.proposal.id}/apply`, headers, payload: {} });
    expect(approved.statusCode, approved.body).toBe(200);
    expect((await read()).items.find((item: {key: string}) => item.key === 'L1')).toMatchObject({ copy, text: 'Technical notes remain here.' });
    expect((await read()).teams[0].request).toBeNull();
    expect(app.blueprint.openRefineOf(team.id)?.id).toBe(initialRequest);

    const chart = { title: 'Successful attempts', type: 'line', unit: 'attempts', labels: ['Round 1', 'Round 2'],
      series: [{ label: 'Prototype', values: [null, 21] }], sources: ['L1'] };
    const view = { id: 'benchmark', title: 'Benchmark results', charts: [chart] };
    const summary = { title: 'Removal geometry', summary: 'How the prototype performed.' };
    const resultsRequest = (await request(true, ['SUM'])).json().request_id;
    const submitResults = (result: typeof view) => app.blueprint.submit(project.id, {
      version: app.blueprint.project(project.id)!.version, team_id: team.id, request_id: resultsRequest,
      ops: [{ op: 'upsert', key: 'SUM', kind: 'summary', reason: 'Publish the verified benchmark.', fields: { roadmap: { ...summary, views: [result] } } }],
    }, lead.id);
    expect(() => submitResults({ ...view, charts: [{ ...chart, sources: ['M99'] }] })).toThrow('source M99 is unavailable');
    expect(() => submitResults({ ...view, charts: [{ ...chart, type: 'scatter' }] })).toThrow('Scatter charts need');
    const observations = Array.from({ length: 30 }, (_, i) => `Recorded benchmark observation ${i + 1}`);
    const snapshot = { ...view, charts: Array.from({ length: 4 }, (_, i) => ({
      ...chart, title: `Benchmark metric ${i + 1}`, labels: observations,
      series: [{ label: 'Prototype', values: observations.map((_, j) => j) }],
    })) };
    expect(JSON.stringify(snapshot).length).toBeGreaterThan(4000);
    const results = submitResults(snapshot);
    if (results.status !== 'proposed') throw new Error('Expected results review');
    expect((await read()).vision.copy).toBeNull();
    const publish = await app.fastify.inject({ method: 'POST', url: `/api/proposals/${results.proposal.id}/apply`, headers, payload: {} });
    expect(publish.statusCode, publish.body).toBe(200);
    expect(await read()).toMatchObject({
      vision: { copy: { ...summary, views: [snapshot] } },
      chartSources: { L1: { key: 'L1', title: 'Removal geometry' } },
    });
    app.blueprint.write(project.id, { version: app.blueprint.project(project.id)!.version, ops: [
      { op: 'upsert', key: 'SUM', kind: 'summary', fields: { roadmap: { ...summary, summary: 'Updated project summary.' } } },
    ] }, operator);
    expect((await read()).vision.copy).toMatchObject({ summary: 'Updated project summary.', views: [snapshot] });
  } finally { await app.close(); }
});
