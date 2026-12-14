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
    const port=budgetHandoffs(app.db,app.keys);
    const snapshot={system:'ekhinox',external_id:'3443',currency:'EUR',collected_at:100,report_date:null,phases:[
      {id:'19441',number:11,title:'Mapping',starts_on:'2026-09-01',ends_on:'2028-04-30',allocated:2500000,spent:316975,suggested:true},
      {id:'19430',number:1,title:'Management',starts_on:'2026-08-05',ends_on:'2028-04-30',allocated:1465840,spent:565000,suggested:false},
    ]};
    const queued=port.queue(project.id,team.id,agent.id,snapshot,'Exclude management.');
    expect(port.workItem(queued,agent.id)?.content).toContain(queued);
    const remind=()=>app.fastify.inject({method:'POST',url:`/api/projects/${project.id}/budget-handoffs/${queued}`,
      headers:{cookie,'x-csrf-token':csrf},payload:{action:'retry'}});
    expect((await remind()).statusCode).toBe(200);
    expect((await remind()).statusCode).toBe(200);
    expect(app.keys.recentNotices(agent.id).filter(({ kind, current })=>kind==='budget_handoff' && current)).toHaveLength(1);
    expect(()=>port.readForAgent(queued,'another')).toThrow('No budget handoff');
    expect(()=>port.propose(queued,agent.id,{phase_ids:['unknown'],rationale:'Unverified'})).toThrow('source report');
    const approve=(handoff:string)=>app.fastify.inject({method:'POST',url:`/api/projects/${project.id}/budget-handoffs/${handoff}`,
      headers:{cookie,'x-csrf-token':csrf},payload:{action:'applied'}});
    expect((await approve(queued)).statusCode).toBe(404);
    const selection={phase_ids:['19441'],rationale:'Management is shared.'};
    const forecasts=[
      {title:'Researcher allocation',category:'staff',date:'2027-04-30',period_start:'2027-01-01',amount:100000,assumption:'One researcher at the indicative category rate.',staffing:{people:1,rate:10000}},
      {title:'Publication fees',category:'publication',date:'2027-06-01',amount:75000,assumption:'One fee estimated from the proposed venue.'},
      {title:'Workstation',category:'hardware',date:'2027-08-01',amount:120000,assumption:'One workstation from the planning estimate.'},
    ];
    expect(()=>port.propose(queued,agent.id,{...selection,forecasts:[{...forecasts[0],date:'2029-01-01'}]})).toThrow('budget period');
    expect(()=>port.propose(queued,agent.id,{...selection,forecasts:[{...forecasts[1],milestone:'M99'}]})).toThrow('active project milestone');
    expect(() => port.propose(queued, agent.id, { ...selection, phase_ids: ['19441', '19430'],
      forecasts: [{ ...forecasts[0], phase_id: '19441', period_start: '2026-08-15' }] })).toThrow('Forecast dates must fall within Mapping');
    expect(port.readForAgent(queued,agent.id)).toMatchObject({plan:null,milestones:[]});
    port.propose(queued,agent.id,{...selection,forecasts});
    expect(port.list(project.id)[0]).toMatchObject({status:'proposed',forecasts});
    expect(app.keys.recentNotices(agent.id).find(({ kind })=>kind==='budget_handoff')?.current).toBe(0);
    const budget=async()=> (await app.fastify.inject({method:'GET',url:`/api/projects/${project.id}/budget`,headers:{cookie}})).json();
    expect((await budget()).plan).toBeNull();
    expect((await approve(queued)).statusCode).toBe(200);
    expect((await budget())).toMatchObject({plan:{total:2500000,expenses:forecasts.map(({ staffing, ...item })=>({...item,status:'forecast'}))},
      summary:{recorded:0,forecast:295000,forecast_person_hours:10}});
    const saved = await budget();
    const badDates = await app.fastify.inject({ method: 'PUT', url: '/api/projects/' + project.id + '/budget',
      headers: { cookie, 'x-csrf-token': csrf }, payload: { revision: saved.revision, plan: { ...saved.plan, starts_on: '2026-08-05',
        expenses: [{ ...saved.plan.expenses[0], phase_id: '19441', period_start: '2026-08-15' }, ...saved.plan.expenses.slice(1)] } } });
    expect(badDates.statusCode).toBe(400);
    expect(badDates.json().message).toContain('Forecast dates must fall within Mapping');
    const refreshed=port.queue(project.id,team.id,agent.id,{...snapshot,collected_at:200},'Same scope.');
    port.propose(refreshed,agent.id,{...selection,forecasts});
    expect((await approve(refreshed)).statusCode).toBe(200);
    expect(port.list(project.id)).toMatchObject([{id:refreshed,status:'applied',snapshot:{phases:[{id:'19441',spent:316975}]}}]);
    expect((await budget()).plan.expenses).toHaveLength(3);
    const request = () => app.fastify.inject({ method:'POST',url:`/api/projects/${project.id}/budget-handoffs/${refreshed}`,
      headers:{cookie,'x-csrf-token':csrf},payload:{action:'forecast',focus:'Use the October staffing assumptions.'} });
    const result = await request();
    expect(result.statusCode).toBe(200);
    const next = port.readForAgent(result.json().id, agent.id);
    expect(next.snapshot.phases.map(({id})=>id)).toEqual(['19441']);
    expect(next.instructions).toContain('Use the October staffing assumptions.');
    expect(app.keys.recentNotices(agent.id).filter(({kind,current})=>kind==='budget_handoff' && current)).toHaveLength(1);
    expect((await request()).statusCode).toBe(409);
    const presentation = { title: 'Conference presentation', category: 'presentation', date: '2028-03-01',
      phase_id: '19441', amount: 230000, assumption: 'Provisional registration and travel.' };
    port.propose(result.json().id, agent.id, { ...selection, forecasts: [presentation] });
    const revision = await app.fastify.inject({ method: 'POST', url: '/api/projects/' + project.id + '/budget-handoffs/' + result.json().id,
      headers: { cookie, 'x-csrf-token': csrf }, payload: { action: 'revise', focus: 'Include publication fees through April 2028.' } });
    expect(revision.statusCode).toBe(200);
    expect(port.readForAgent(revision.json().id, agent.id)).toMatchObject({ status: 'queued' });
    expect(port.readForAgent(revision.json().id, agent.id).instructions).toContain('Include publication fees through April 2028.');
    const historical = app.db.prepare('SELECT status,proposal FROM project_budget_handoffs WHERE id=?').get(result.json().id) as { status: string; proposal: string };
    expect(historical.status).toBe('dismissed');
    expect(JSON.parse(historical.proposal).forecasts).toEqual([presentation]);

    const balancedId = revision.json().id;
    expect(() => port.propose(balancedId, agent.id, { ...selection,
      forecasts: [{ ...presentation, amount: 1_888_026 }] })).toThrow('non-staff costs exceed');
    const allocation = { ...forecasts[0], amount: 1_000_000 };
    port.propose(balancedId, agent.id, { ...selection, forecasts: [
      { ...allocation, title: 'First staff period' }, { ...allocation, title: 'Second staff period' },
      { ...presentation, amount: 650_000 },
    ] });
    expect(port.list(project.id).find(entry => entry.id === balancedId)).toMatchObject({
      forecast_balance: { limit: 1_888_025, staff_reduction: 761_975, shortfall: 0 },
      forecasts: [{ amount: 619_012 }, { amount: 619_013 }, { amount: 650_000 }],
    });
    expect((await approve(balancedId)).statusCode).toBe(200);
    expect((await budget()).summary.forecast + snapshot.phases[0]!.spent).toBe(2_500_000);

  } finally { await app.close(); }
});

it('keeps a newer staffing import when a forecast requested before it is approved, and checks staffing and snapshot imports', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'budget-staffing-')));
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  try {
    const system = { kind: 'system' as const, id: null };
    const project = app.blueprint.createProject({ key: 'STAF', name: 'Staffing' }, { kind: 'operator', id: null });
    const agent = app.keys.createAgent('Coordinator', null, system);
    const { credential } = app.keys.createSessionKey({ agentId: agent.id, label: 'Coordinator key' }, system);
    const team = app.teams.create({ name: 'Staffing team', goal: 'Test staffing', members: [{ agent_id: agent.id, role: 'coordinator', credential_id: credential.id }] }, system);
    app.teams.start(team.id, system);
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project.id, team.id);
    const port = budgetHandoffs(app.db, app.keys);
    const phase = { id: '19441', number: 11, title: 'Mapping', starts_on: '2026-09-01', ends_on: '2028-04-30', allocated: 2500000, spent: 316975, suggested: true };
    const snapshot = { system: 'ekhinox', external_id: '3443', currency: 'EUR', collected_at: 100, report_date: null, phases: [phase] };
    const staff = (name: string, hours: number) => ({ '19441': [{ name, category: 'Researcher', rate: 4000, assigned_hours: hours, active_hours: hours }] });
    const stored = (id: string) => JSON.parse((app.db.prepare('SELECT snapshot FROM project_budget_handoffs WHERE id=?').get(id) as { snapshot: string }).snapshot);

    const first = port.queue(project.id, team.id, agent.id, snapshot, 'Map the project.');
    port.propose(first, agent.id, { phase_ids: ['19441'], rationale: 'Mapping only.' });
    port.decide(project.id, first, 'applied');

    // Staffing refresh: it covers exactly the approved phases, and an older import never replaces a newer one.
    expect(() => port.refreshStaffing(project.id, first, { '19441': [], '19430': [] }, 300)).toThrow('approved phases only');
    expect(port.refreshStaffing(project.id, first, staff('Ana', 1000), 300)).toEqual({ phases: 1 });
    expect(() => port.refreshStaffing(project.id, first, staff('Old', 10), 200)).toThrow('newer staffing import');
    expect(stored(first)).toMatchObject({ staffing_collected_at: 300, phases: [{ staffing: [{ name: 'Ana' }] }] });

    // A forecast request copies the staffing of the time; a newer import then updates only the applied handoff.
    const forecast = port.requestForecast(project.id, first, 'Plan staff time.');
    expect(stored(forecast)).toMatchObject({ staffing_collected_at: 300, phases: [{ staffing: [{ name: 'Ana' }] }] });
    port.refreshStaffing(project.id, first, staff('Bea', 2000), 400);
    port.propose(forecast, agent.id, { phase_ids: ['19441'], rationale: 'Same scope.' });
    port.decide(project.id, forecast, 'applied');
    expect(stored(forecast)).toMatchObject({ staffing_collected_at: 400, phases: [{ staffing: [{ name: 'Bea', assigned_hours: 2000 }] }] });
    expect(port.list(project.id).map(({ id, status }) => ({ id, status }))).toEqual([{ id: forecast, status: 'applied' }]);

    // Group snapshot imports: only into a project with no applied budget, and never over a newer staffing import.
    const group = { ...snapshot, collected_at: 500, group_scope: { members: ['Bea'] } };
    expect(() => port.importGroupSnapshot(project.id, team.id, agent.id, group)).toThrow('Refresh the existing Ekhinox budget');
    const other = app.blueprint.createProject({ key: 'GRP', name: 'Group' }, { kind: 'operator', id: null });
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(other.id, team.id);
    expect(() => port.importGroupSnapshot(other.id, team.id, agent.id, snapshot)).toThrow('group scope');
    expect(port.importGroupSnapshot(other.id, team.id, agent.id, { ...group, staffing_collected_at: 600 })).toEqual({ phases: 1 });
    const imported = port.list(other.id)[0]!;
    expect(imported).toMatchObject({ status: 'applied', snapshot: { group_scope: { members: ['Bea'] } } });
    expect(port.groupScope(other.id, '3443')).toEqual({ members: ['Bea'] });
    expect(() => port.replaceGroupSnapshot(other.id, imported.id, { ...group, staffing_collected_at: 550 })).toThrow('newer staffing import');
    expect(() => port.replaceGroupSnapshot(other.id, imported.id, { ...group, external_id: '9999' })).toThrow('this Ekhinox project');
    expect(port.replaceGroupSnapshot(other.id, imported.id, { ...group, collected_at: 700, staffing_collected_at: 700, group_scope: { members: ['Bea', 'Cai'] } })).toEqual({ phases: 1 });
    expect(stored(imported.id)).toMatchObject({ collected_at: 700, group_scope: { members: ['Bea', 'Cai'] } });
  } finally { await app.close(); }
});
