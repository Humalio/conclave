import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { budgetHandoffs } from '../src/blueprint/budgetHandoffs.js';
import { adminLogin, testConfig } from './hub.js';

it('lets only the assigned coordinator propose phase scope and imports a single cumulative snapshot', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'budget-handoff-')));
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  try {
    const actor = { kind: 'operator' as const, id: null };
    const project = app.blueprint.createProject({ key: 'TEST', name: 'Budget handoff' }, actor);
    const system = { kind: 'system' as const, id: null };
    const agent = app.keys.createAgent('Coordinator', null, system);
    const { credential } = app.keys.createSessionKey({ agentId: agent.id, label: 'Coordinator key' }, system);
    const team = app.teams.create({ name: 'Project team', goal: 'Test handoff', members: [{agent_id:agent.id,role:'coordinator',credential_id:credential.id}] }, system);
    app.teams.start(team.id, system);
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project.id,team.id);
    const base=await app.fastify.listen({host:'127.0.0.1',port:0});
    const {cookie,csrf}=await adminLogin(base);
    const port=budgetHandoffs(app.db);
    const snapshot={system:'ekhinox',external_id:'3443',currency:'EUR',collected_at:100,report_date:null,phases:[
      {id:'19441',number:11,title:'Mapping',starts_on:'2026-08-05',ends_on:'2028-04-30',allocated:2500000,spent:316975,suggested:true},
      {id:'19430',number:1,title:'Management',starts_on:'2026-08-05',ends_on:'2028-04-30',allocated:1465840,spent:565000,suggested:false},
    ]};
    const queued=port.queue(project.id,team.id,agent.id,snapshot,'Exclude management.');
    expect(port.workItem(queued,agent.id)?.content).toContain(queued);
    expect(()=>port.readForAgent(queued,'another')).toThrow('No budget handoff');
    expect(()=>port.propose(queued,agent.id,{phase_ids:['unknown'],rationale:'Unverified'})).toThrow('source report');
    const approve=(handoff:string)=>app.fastify.inject({method:'POST',url:`/api/projects/${project.id}/budget-handoffs/${handoff}`,
      headers:{cookie,'x-csrf-token':csrf},payload:{action:'applied'}});
    expect((await approve(queued)).statusCode).toBe(404);
    const selection={phase_ids:['19441'],rationale:'Management is shared.'};
    port.propose(queued,agent.id,selection);
    expect((await approve(queued)).statusCode).toBe(200);
    const refreshed=port.queue(project.id,team.id,agent.id,{...snapshot,collected_at:200},'Same scope.');
    port.propose(refreshed,agent.id,selection);
    expect((await approve(refreshed)).statusCode).toBe(200);
    expect(port.list(project.id)).toMatchObject([{id:refreshed,status:'applied',snapshot:{phases:[{id:'19441',spent:316975}]}}]);
  } finally { await app.close(); }
});
