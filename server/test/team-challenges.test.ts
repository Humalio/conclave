import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { Challenges } from '../src/teams/challenges.js';
import { adminLogin, testConfig } from './hub.js';
import { splitNotice } from '../src/notices/l2.js';

const registry = vi.hoisted(() => new Map<string, { key: string; provider: string }>());
vi.mock('../src/teams/challengeIdentity.js', async (load) => {
  const actual = await load<typeof import('../src/teams/challengeIdentity.js')>();
  return {
    ...actual,
    challengeIdentity: (_db: unknown, id: string, key?: string) => ({
      model: 'Model',
      client: 'client',
      effort: null,
      provider: registry.get(id)?.key === key ? (registry.get(id)?.provider ?? null) : null,
    }),
    matchChallengeSession: (_db: unknown, id: string, key: string, app: string) =>
      !!registry.has(id) && registry.get(id)?.key === key && app === 'app',
  };
});
const root = mkdtempSync(join(tmpdir(), 'challenge-')),
  sys = { kind: 'system' as const, id: null },
  op = { kind: 'admin' as const, id: 'operator' };
let app: App, service: Challenges, base: string, auth: { csrf: string; cookie: string };
beforeAll(async () => {
  mkdirSync(join(root, 'vault'));
  app = await buildApp(testConfig(root));
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = 'http://127.0.0.1:' + (app.fastify.server.address() as { port: number }).port;
  auth = await adminLogin(base);
  service = new Challenges(app.db, app.keys);
});
afterAll(async () => {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});
/** The challenge's revision now: every reply changes it. */
const rev = (id: string) => service.view(id).challenge.revision;
let seq = 0;
function world() {
  const n = ++seq;
  const seat = (name: string, provider: string) => {
    const a = app.keys.createAgent(name + n, null, sys),
      k = app.keys.createSessionKey({ agentId: a.id, label: name }, sys);
    registry.set(a.id, { key: k.credential.id, provider });
    return { id: a.id, kind: 'agent' as const, credentialId: k.credential.id, appCredentialId: 'app' };
  };
  const chief = seat('chief', 'anthropic'),
    lead = seat('lead', 'openai'),
    dev = seat('dev', 'openai'),
    other = seat('other', 'openai');
  const mk = (name: string, members: (typeof chief)[]) => {
    const t = app.teams.create(
      {
        name: name + n,
        goal: 'Discuss',
        members: members.map((m, i) => ({
          agent_id: m.id,
          credential_id: m.credentialId,
          role: i ? 'worker' : 'coordinator',
        })),
      },
      sys,
    );
    app.db.prepare("UPDATE teams SET status='running' WHERE id=?").run(t.id);
    return t.id;
  };
  const host = mk('host', [chief, dev]),
    source = mk('source', [lead, other]);
  const spec = {
    source_team: source,
    host_team: host,
    participant_ids: [],
    allowed_providers: ['anthropic', 'openai'],
    question: 'Sensitive scope ' + n,
    selection: 'chief' as const,
    dynamic: 'brainstorm' as const,
  };
  const defaults = service.setDefaults(
    host,
    { enabled: true, allowed_providers: ['anthropic', 'openai'], dynamic: 'brainstorm', revision: 0 },
    op,
  );
  return { chief, lead, dev, other, host, source, spec, defaults };
}

it('keeps challenges and discussion scoped, checks the real session on every read and write, and sends only opaque notices', () => {
  const { chief, lead, dev, other, spec, source, host } = world();
  expect(() => service.create(spec, other)).toThrow();
  expect(() => service.agentSetup({ ...lead, credentialId: 'other' }, source, host)).toThrow();
  const c = service.create(spec, lead).challenge;
  expect(new Set(c.participant_ids)).toEqual(new Set([chief.id, lead.id]));
  expect(service.forAgent(chief, c.id).challenge.question).toBe(spec.question);
  expect(() => service.forAgent(dev, c.id)).toThrow();
  expect(service.agentList(other)).toEqual([]);
  const notices = app.db
    .prepare("SELECT agent_id,body FROM agent_notices WHERE kind='challenge_update' AND body LIKE ?")
    .all('%' + c.id + '%');
  expect(notices.map((v) => v.agent_id)).toEqual([chief.id]);
  expect(notices[0]?.body).not.toContain(spec.question);
  const updated = service.update(c.id, { revision: 1, participant_ids: [lead.id, dev.id] }, chief).challenge;
  expect(updated.participant_ids).toContain(dev.id);
  service.postMessage(c.id, 'test this hypothesis', dev);
  expect(service.forAgent(lead, c.id).messages[0]?.text).toBe('test this hypothesis');
  expect(() => service.forAgent({ ...dev, appCredentialId: 'other-app' }, c.id)).toThrow();
  expect(() => service.update(c.id, { dynamic: 'prototype', revision: 1 }, op)).toThrow();
  expect(service.update(c.id, { dynamic: 'prototype', revision: rev(c.id) }, lead).challenge.playbook.stop).toContain(
    'agreed test',
  );
  const second = service.create({ ...spec, dynamic: 'challenge_direction' }, op).challenge;
  expect(second.dynamic).toBe('challenge_direction');
  expect(service.view(c.id).challenge.dynamic).toBe('prototype');
  app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), host, dev.id);
  expect(() => service.forAgent(dev, c.id)).toThrow();
  expect(() => service.postMessage(c.id, 'stale', dev)).toThrow();
  expect(service.update(c.id, { status: 'closed', revision: rev(c.id) }, op).challenge.status).toBe('closed');
  expect(() => service.postMessage(c.id, 'late reply', chief)).toThrow();
});

it('enforces manual panel and provider ceilings, current defaults and missing chief without fallback', () => {
  const { spec, chief, lead, dev, host, defaults } = world();
  expect(() => service.create({ ...spec, allowed_providers: ['openai'] }, op)).toThrow('coordinator');
  expect(() => service.create({ ...spec, selection: 'manual', participant_ids: [lead.id] }, op)).toThrow('host');
  const c = service.create(
    { ...spec, selection: 'manual', participant_ids: [dev.id, lead.id], allowed_providers: ['openai'] },
    lead,
  ).challenge;
  expect(() => service.update(c.id, { revision: 1, allowed_providers: ['openai', 'anthropic'] }, lead)).toThrow(
    'widen',
  );
  expect(() => service.update(c.id, { revision: 1, participant_ids: [dev.id, lead.id, chief.id] }, lead)).toThrow();
  service.setDefaults(host, { ...defaults, allowed_providers: ['anthropic'] }, op);
  expect(service.agentList(lead)).toEqual([]);
  expect(() => service.forAgent(dev, c.id)).toThrow();
  expect(() => service.setDefaults(host, defaults, op)).toThrow('Reload');
  expect(() => service.setDefaults(host, { ...defaults, revision: 2 }, lead)).toThrow('operator');
});

it('excludes a member whose team key differs from the verified connector route', () => {
  const { spec, dev, source, host } = world();
  const otherKey = app.keys.createSessionKey({ agentId: dev.id, label: 'different login' }, sys).credential.id;
  app.db.prepare('UPDATE team_members SET credential_id=? WHERE team_id=? AND agent_id=?').run(otherKey, host, dev.id);
  expect(service.setup(source, host).participants.find((s) => s.agent_id === dev.id)?.provider).toBeNull();
  expect(() => service.create({ ...spec, selection: 'manual', participant_ids: [dev.id] }, op)).toThrow('unavailable');
});

it('serves the console routes behind operator authentication and preserves history across service instances', async () => {
  const { host, source, dev, spec } = world();
  const body = { ...spec, selection: 'manual', participant_ids: [dev.id], allowed_providers: ['openai'] };
  const call = async (method: string, path: string, body?: unknown) =>
    app.fastify.inject({
      method: method as 'GET',
      url: '/api' + path,
      headers: {
        cookie: auth.cookie,
        'x-csrf-token': auth.csrf,
        origin: 'http://hub.test',
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  expect(
    (await app.fastify.inject({ method: 'GET', url: '/api/challenges/setup?source_team=' + source })).statusCode,
  ).toBe(401);
  const start = await call('POST', '/challenges', body);
  expect(start.statusCode, start.body).toBe(200);
  const cid = start.json().challenge.id;
  expect((await call('GET', '/teams/' + host + '/challenges')).json().challenges[0].id).toBe(cid);
  const svc = new Challenges(app.db, app.keys);
  expect(svc.view(cid).challenge.question).toBe(spec.question);
});

it('bounds reply notifications to one return wake per operator round', () => {
  const { chief, lead, spec } = world();
  const c = service.create(spec, op).challenge;
  const count = (id: string) =>
    app.db
      .prepare("SELECT COUNT(*) AS n FROM agent_notices WHERE kind='challenge_update' AND agent_id=? AND body LIKE ?")
      .get(id, '%' + c.id + '%')!.n;
  const initial = count(lead.id) as number;
  service.postMessage(c.id, 'First idea', chief);
  expect(count(lead.id)).toBe(initial + 1);
  service.postMessage(c.id, 'Another idea', chief);
  service.postMessage(c.id, 'Acknowledged', lead);
  expect(count(lead.id)).toBe(initial + 1);
  expect(count(chief.id)).toBe(1);
  service.postMessage(c.id, 'Test this assumption', op);
  service.postMessage(c.id, 'Experiment complete', chief);
  expect(count(lead.id)).toBe(initial + 3);
  expect(count(chief.id)).toBe(2);
});

it('assigns each round to exactly one participant and preserves the recommendation for the operator decision', async () => {
  const { chief, lead, dev, spec } = world();
  const c = service.create(
    { ...spec, selection: 'manual', participant_ids: [dev.id, chief.id, lead.id], lead_id: chief.id },
    op,
  ).challenge;
  const noticeTargets = () =>
    app.db
      .prepare("SELECT agent_id FROM agent_notices WHERE kind='challenge_update' AND body LIKE ? ORDER BY rowid")
      .all('%' + c.id + '%')
      .map((n) => n.agent_id);
  expect([c.stage, c.turn_agent_id, c.turn_revision]).toEqual(['opening', chief.id, 1]);
  expect(noticeTargets()).toEqual([chief.id]);
  expect(() => service.postMessage(c.id, 'stale', chief, 0)).toThrow('current turn');
  expect(() => service.postMessage(c.id, 'out of order', dev, 1)).toThrow('current turn');
  // The operator's message reaches the lead, who has the floor anyway; the turn stays the same.
  service.postMessage(c.id, 'A clarification from the operator', op);
  expect(noticeTargets()).toEqual([chief.id, chief.id]);
  const first = service.postMessage(c.id, 'How might we test this?', chief, 1).challenge;
  expect([first.stage, first.turn_agent_id]).toEqual(['evidence', dev.id]);
  expect(() => service.postMessage(c.id, 'How might we test this?', chief, 1)).toThrow('current turn');
  const second = service.postMessage(c.id, 'Experiment result', dev, 2).challenge;
  expect([second.stage, second.turn_agent_id]).toEqual(['evidence', lead.id]);
  const recommendation = service.postMessage(c.id, 'Source observation', lead, 3).challenge;
  expect([recommendation.stage, recommendation.turn_agent_id]).toEqual(['recommendation', chief.id]);
  const ready = service.postMessage(c.id, 'Adopt approach B', chief, 4).challenge;
  expect([ready.stage, ready.turn_agent_id, ready.recommendation]).toEqual(['decision', null, 'Adopt approach B']);
  expect(noticeTargets()).toEqual([chief.id, chief.id, dev.id, lead.id, chief.id]);
  expect(() => service.postMessage(c.id, 'duplicate', chief, 4)).toThrow('current turn');
  expect(() => service.update(c.id, { status: 'closed', revision: rev(c.id) }, lead)).toThrow('operator');
  expect(() => service.update(c.id, { status: 'closed', revision: rev(c.id) }, op)).toThrow('decision');
  const queue = () =>
    fetch(base + '/api/challenges/decisions', { headers: { cookie: auth.cookie } })
      .then((r) => r.json())
      .then((r: any) => r.challenges.map((v: any) => v.id));
  expect(await queue()).toContain(c.id);
  const closed = service.update(c.id, { status: 'closed', revision: rev(c.id), decision: 'Proceed with B' }, op).challenge;
  expect(closed.decision).toBe('Proceed with B');
  expect(service.view(c.id).messages.map((v) => v.stage)).toEqual([
    null,
    'opening',
    'evidence',
    'evidence',
    'recommendation',
    'decision',
  ]);
  expect(service.view(c.id, Number(ready.recommendation_message_id)).challenge.recommendation).toBe('Adopt approach B');
  expect(await queue()).not.toContain(c.id);
});

it('wakes the lead once with each operator message in a led challenge, at every stage, and reopens the floor at the decision', () => {
  const { chief, lead, dev, spec } = world();
  const c = service.create(
    { ...spec, selection: 'manual', participant_ids: [dev.id, chief.id, lead.id], lead_id: chief.id },
    op,
  ).challenge;
  const wakes = () =>
    app.db
      .prepare("SELECT agent_id,body FROM agent_notices WHERE kind='challenge_update' AND body LIKE ? ORDER BY rowid")
      .all('%' + c.id + '%') as { agent_id: string; body: string }[];
  // Posts as the operator and returns the wakes it made, with the turn before and after.
  const operatorSays = (text: string) => {
    const before = wakes().length, was = service.view(c.id).challenge;
    const now = service.postMessage(c.id, text, op).challenge;
    return { made: wakes().slice(before), was, now };
  };
  const expectLeadWoken = (made: { agent_id: string; body: string }[], text: string) => {
    expect(made.map((w) => w.agent_id)).toEqual([chief.id]);
    // The operator's words travel with the wake, marked apart from the hub's own wording.
    expect(splitNotice(made[0]!.body).l2).toEqual([text]);
  };
  const keepsTheTurn = (r: { was: any; now: any }) =>
    expect([r.now.stage, r.now.turn_agent_id, r.now.turn_revision]).toEqual([r.was.stage, r.was.turn_agent_id, r.was.turn_revision]);

  // Opening: the lead has the floor.
  const opening = operatorSays('Keep the budget in mind.');
  expectLeadWoken(opening.made, 'Keep the budget in mind.');
  keepsTheTurn(opening);
  expect(opening.made[0]!.body).toContain('the turn order stays as it is');
  service.postMessage(c.id, 'Opening', chief, 1);
  // Evidence: another participant has the floor and keeps it; only the lead is woken.
  const evidence = operatorSays('Check the second supplier too.');
  expect(evidence.was.turn_agent_id).toBe(dev.id);
  expectLeadWoken(evidence.made, 'Check the second supplier too.');
  keepsTheTurn(evidence);
  service.postMessage(c.id, 'Evidence A', dev, 2);
  service.postMessage(c.id, 'Evidence B', lead, 3);
  // Recommendation: the lead has the floor again.
  const recommending = operatorSays('Say what you would cut first.');
  expect(recommending.was.stage).toBe('recommendation');
  expectLeadWoken(recommending.made, 'Say what you would cut first.');
  keepsTheTurn(recommending);
  const ready = service.postMessage(c.id, 'Use approach B', chief, 4).challenge;
  expect([ready.stage, ready.turn_agent_id]).toEqual(['decision', null]);
  // Decision: the message opens a new round with the lead, who answers it with a revised recommendation.
  const decision = operatorSays('Go with the most promising approach and keep it small.');
  expectLeadWoken(decision.made, 'Go with the most promising approach and keep it small.');
  expect(decision.made[0]!.body).toContain('You have the floor again');
  expect([decision.now.stage, decision.now.turn_agent_id, decision.now.turn_revision]).toEqual(['recommendation', chief.id, 6]);
  expect(() => service.postMessage(c.id, 'Out of turn', dev, 6)).toThrow('current turn');
  const revised = service.postMessage(c.id, 'Use approach B, the smaller pilot first', chief, 6).challenge;
  expect([revised.stage, revised.turn_agent_id, revised.recommendation]).toEqual(['decision', null, 'Use approach B, the smaller pilot first']);
  // Every operator message made exactly one wake, always to the lead; the participants' own turns woke the others.
  expect(wakes().filter((w) => w.agent_id === chief.id && w.body.startsWith('The operator')).length).toBe(4);
  expect(wakes().filter((w) => w.agent_id !== chief.id).every((w) => !w.body.startsWith('The operator'))).toBe(true);
});

it('adopts only a reviewed legacy discussion and creates no agent notices', () => {
  const { chief, lead, spec } = world();
  const c = service.create(spec, op).challenge;
  const adopt = () => ({ revision: rev(c.id), lead_id: chief.id, adopt_decision: true as const });
  expect(() => service.update(c.id, adopt(), op)).toThrow('last contribution');
  service.postMessage(c.id, 'Opening idea', chief);
  expect(() => service.update(c.id, adopt(), op)).toThrow('last contribution');
  service.postMessage(c.id, 'Independent evidence', lead);
  expect(() => service.update(c.id, adopt(), op)).toThrow('last contribution');
  service.postMessage(c.id, 'Suggested next step', chief);
  expect(() => service.update(c.id, adopt(), lead)).toThrow('operator');
  const count = () =>
    app.db
      .prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='challenge_update' AND body LIKE ?")
      .get('%' + c.id + '%')!.n;
  const before = count(),
    ready = service.update(c.id, adopt(), op).challenge;
  expect(ready.recommendation).toBe('Suggested next step');
  expect([ready.stage, ready.turn_agent_id, count()]).toEqual(['decision', null, before]);
  expect(() => service.update(c.id, adopt(), op)).toThrow('Adopt');
});

it('allows a missing turn owner to be replaced, without reviving an old token or repeating evidence', () => {
  const { chief, dev, lead, spec, host } = world();
  const c = service.create(
    { ...spec, selection: 'manual', participant_ids: [chief.id, dev.id, lead.id], lead_id: chief.id },
    op,
  ).challenge;
  service.postMessage(c.id, 'Opening', chief, 1);
  app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), host, dev.id);
  expect(service.view(c.id).challenge.turn_available).toBe(false);
  expect(() => service.postMessage(c.id, 'Revoked', dev, 2)).toThrow();
  const reassigned = service.update(c.id, { revision: rev(c.id), participant_ids: [chief.id, lead.id] }, op).challenge;
  expect([reassigned.turn_agent_id, reassigned.turn_revision]).toEqual([lead.id, 3]);
  expect(() => service.postMessage(c.id, 'Stale', lead, 2)).toThrow('current turn');
  service.postMessage(c.id, 'Evidence', lead, 3);
  const changed = service.update(c.id, { revision: rev(c.id), lead_id: lead.id }, op).challenge;
  expect([changed.stage, changed.turn_agent_id, changed.turn_revision]).toEqual(['opening', lead.id, 5]);
  const next = service.postMessage(c.id, 'A new angle', lead, 5).challenge;
  expect(next.turn_agent_id).toBe(chief.id);
});

it('invalidates in-flight replies when the operator changes the collaboration dynamic', () => {
  const { chief, spec } = world();
  const c = service.create({ ...spec, lead_id: chief.id }, op).challenge;
  const changed = service.update(c.id, { revision: 1, dynamic: 'prototype' }, op).challenge;
  expect(changed.turn_revision).toBe(2);
  expect(() => service.postMessage(c.id, 'Reply from the original brief', chief, 1)).toThrow('current turn');
  const same = service.update(c.id, { revision: 2, dynamic: 'prototype' }, op).challenge;
  expect(same.turn_revision).toBe(2);
  expect(service.postMessage(c.id, 'Start the experiment', chief, 2).challenge.stage).toBe('evidence');
});

it.each(['challenge', 'question', 'design'])('settles a linked recommendation once from the %s screen', async (side) => {
  const { chief, lead, source, other, host, spec } = world();
  const c = service.create({ ...spec, lead_id: chief.id }, op).challenge;
  service.postMessage(c.id, 'Open', chief, 1);
  service.postMessage(c.id, 'Evidence', lead, 2);
  service.postMessage(c.id, 'Recommendation', chief, 3);
  const questionId = 'dec_' + c.id;
  const question = (id: string, team: string, agent: string) =>
    app.db
      .prepare(
        "INSERT INTO decisions(id,team_id,agent_id,question,options,created_at,updated_at) VALUES(?,?,?,'Which route?',?,1,1)",
      )
      .run(id, team, agent, JSON.stringify([{ key: 'A', label: 'Use route A' }]));
  question(questionId, source, lead.id);
  question(questionId + 'other', source, other.id);
  question(questionId + 'host', host, chief.id);
  const req = async (method: string, path: string, body?: unknown) =>
    app.fastify.inject({
      method: method as 'GET',
      url: '/api' + path,
      headers: {
        cookie: auth.cookie,
        'x-csrf-token': auth.csrf,
        origin: 'http://hub.test',
        'content-type': 'application/json',
      },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
  const ch = '/challenges/' + c.id,
    q = '/decisions/' + questionId;
  const r0 = rev(c.id);
  expect((await req('GET', ch + '/questions')).json().questions.map((v: { id: string }) => v.id)).toEqual([questionId]);
  expect((await req('PUT', ch + '/question', { revision: r0, question_id: questionId + 'other' })).statusCode).toBe(400);
  const link = await req('PUT', ch + '/question', { revision: r0, question_id: questionId });
  expect(link.statusCode, link.body).toBe(200);
  expect((await req('GET', q)).json().decision.linked_challenge_id).toBe(c.id);
  const queue = JSON.stringify((await req('GET', '/needs-you')).json());
  expect(queue).toContain('challenge:' + c.id);
  expect(queue).not.toContain('question:' + questionId + '"');
  expect((await req('PATCH', ch, { revision: r0 + 1, status: 'closed', decision: 'bypass' })).statusCode).toBe(409);
  expect(
    (await req('POST', ch + '/answer', { revision: r0, question_id: questionId, options_version: 1, option: 'A' }))
      .statusCode,
  ).toBe(409);
  expect((await req('GET', q)).json().decision.status).toBe('open');
  if (side === 'design') {
    const operator = { kind: 'operator' as const, id: op.id };
    const bp = app.blueprint;
    const project = bp.createProject({ key: bp.suggestKey(source), name: 'Design question', kind: 'implementation' }, operator);
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project.id, source);
    bp.write(project.id, { version: project.version, ops: [{ op: 'upsert', key: 'ADR-001', kind: 'decision', title: 'Book equipment', status: 'proposed' }] }, operator);
    app.db.prepare('UPDATE decisions SET refs=? WHERE id=?').run(JSON.stringify(['ADR-001']), questionId);
    const design = (await req('GET', q)).json().decision.proposed_design;
    expect(design).toMatchObject({key:'ADR-001',rev:1});
    const answer = { revision: r0 + 1, question_id: questionId, options_version: 1, text: 'Use existing equipment.' };
    expect((await req('POST', q+'/answer', {text:answer.text})).statusCode).toBe(409);
    expect((await req('POST', ch+'/answer', answer)).statusCode).toBe(409);
    expect((await req('POST', ch+'/answer', {...answer,design:{...design,rev:2,verdict:'reject'}})).statusCode).toBe(409);
    expect(service.view(c.id).challenge.status).toBe('open');
    app.db.exec("CREATE TEMP TRIGGER simulate_design_write_failure BEFORE UPDATE ON bp_items WHEN OLD.key='ADR-001' BEGIN SELECT RAISE(ABORT,'simulated unavailable design'); END");
    try {
      expect((await req('POST', ch+'/answer', {...answer,design:{...design,verdict:'reject'}})).statusCode).toBe(409);
      expect(service.view(c.id).challenge.status).toBe('open');
      expect((await req('GET', q)).json().decision.status).toBe('open');
    } finally { app.db.exec('DROP TRIGGER simulate_design_write_failure'); }
    const result = await req('POST', ch+'/answer', {...answer,design:{...design,verdict:'reject'}});
    expect(result.statusCode, result.body).toBe(200);
    expect(bp.item(project.id,'ADR-001')).toMatchObject({status:'rejected',fields:{consequences:answer.text}});
    expect(service.view(c.id).challenge.decision).toBe('Rejected: '+answer.text);
    return;
  }
  const body = { option: 'A', text: 'Book the equipment.', options_version: 1 };
  if (side === 'challenge') {
    app.db.exec(
      "CREATE TEMP TRIGGER simulate_delivery_error BEFORE INSERT ON agent_notices WHEN NEW.kind='decision' BEGIN SELECT RAISE(ABORT,'simulated unavailable inbox'); END",
    );
    try {
      expect((await req('POST', q + '/answer', body)).statusCode).toBeGreaterThanOrEqual(400);
      expect(service.view(c.id).challenge.status).toBe('open');
      expect((await req('GET', q)).json().decision.status).toBe('open');
    } finally {
      app.db.exec('DROP TRIGGER simulate_delivery_error');
    }
  }
  const settled =
    side === 'challenge'
      ? await req('POST', ch + '/answer', { ...body, revision: r0 + 1, question_id: questionId })
      : await req('POST', q + '/answer', body);
  expect(settled.statusCode, settled.body).toBe(200);
  expect((await req('GET', q)).json().decision.answer_text).toBe(body.text);
  const resolved = service.view(c.id);
  expect(resolved.challenge.status).toBe('closed');
  expect(resolved.challenge.decision).toBe('Use route A — Book the equipment.');
  expect(resolved.messages.filter((m) => m.stage === 'decision')).toHaveLength(1);
  expect((await req('POST', q + '/answer', body)).statusCode).toBeGreaterThanOrEqual(400);
  expect(
    app.db
      .prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='decision' AND agent_id=? AND body LIKE ?")
      .get(lead.id, '%' + questionId + '%')!.n,
  ).toBe(1);
});

it('keeps the requesting coordinator on their own challenge when the host coordinator picks the panel (finding 6)', () => {
  const { chief, lead, dev, spec } = world();
  const c = service.create(spec, lead).challenge;
  const picked = service.update(c.id, { revision: rev(c.id), participant_ids: [dev.id] }, chief).challenge;
  expect(new Set(picked.participant_ids)).toEqual(new Set([chief.id, dev.id, lead.id]));
  expect(service.forAgent(lead, c.id).challenge.id).toBe(c.id);
  expect(service.update(c.id, { revision: rev(c.id), dynamic: 'prototype' }, lead).challenge.dynamic).toBe('prototype');
});

it('checks who asks before saying anything about the teams named (finding 14)', () => {
  const { other, lead, spec } = world();
  const unknown = { ...spec, host_team: 'team_doesnotexist0' };
  // Not a coordinator of the source team: the same answer whether the host team exists or not.
  expect(() => service.create(unknown, other)).toThrow('Challenge not found for this session.');
  expect(() => service.create(spec, other)).toThrow('Challenge not found for this session.');
  expect(() => service.create({ ...spec, source_team: 'team_doesnotexist1' }, lead)).toThrow('Challenge not found for this session.');
  // A wrong session is refused before the teams are read too.
  expect(() => service.create(unknown, { ...lead, appCredentialId: 'other-app' })).toThrow('Challenge not found for this session.');
  // The coordinator still hears about a host team that does not exist.
  expect(() => service.create(unknown, lead)).toThrow('Team not found.');
});

it('a declined linked question leaves its challenge open with the recommendation, as a withdrawn one does (finding 15)', async () => {
  const { chief, lead, source, spec } = world();
  const settle = async (how: 'decline' | 'withdraw') => {
    const c = service.create({ ...spec, lead_id: chief.id }, op).challenge;
    service.postMessage(c.id, 'Open', chief, 1);
    service.postMessage(c.id, 'Evidence', lead, 2);
    service.postMessage(c.id, 'Recommendation', chief, 3);
    const q = 'dec_' + how + c.id;
    app.db.prepare("INSERT INTO decisions(id,team_id,agent_id,question,options,created_at,updated_at) VALUES(?,?,?,'Which route?',?,1,1)")
      .run(q, source, lead.id, JSON.stringify([{ key: 'A', label: 'Use route A' }]));
    const call = (method: 'PUT' | 'POST', url: string, body: unknown) => app.fastify.inject({ method, url: '/api' + url,
      headers: { cookie: auth.cookie, 'x-csrf-token': auth.csrf, origin: 'http://hub.test', 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    const link = await call('PUT', '/challenges/' + c.id + '/question', { revision: rev(c.id), question_id: q });
    expect(link.statusCode, link.body).toBe(200);
    const linked = rev(c.id);
    if (how === 'decline') { const r = await call('POST', '/decisions/' + q + '/decline', { note: 'Decide within your role.' }); expect(r.statusCode, r.body).toBe(200); }
    else app.db.prepare("UPDATE decisions SET status='withdrawn', updated_at=? WHERE id=?").run(Date.now(), q);
    const after = service.view(c.id).challenge;
    return { status: after.status, stage: after.stage, decision: after.decision, recommendation: after.recommendation, bumped: after.revision > linked,
      linked: !!app.db.prepare('SELECT 1 FROM challenge_questions WHERE question_id=?').get(q) };
  };
  const declined = await settle('decline'), withdrawn = await settle('withdraw');
  expect(declined).toEqual({ status: 'open', stage: 'decision', decision: null, recommendation: 'Recommendation', bumped: true, linked: false });
  expect(declined).toEqual(withdrawn);
});

it('every reply changes the revision, so a screen opened before it cannot close the challenge (finding 16)', () => {
  const { chief, spec } = world();
  const c = service.create(spec, op).challenge;
  const seen = rev(c.id);
  const replied = service.postMessage(c.id, 'A new point', chief).challenge;
  expect(replied.revision).toBe(seen + 1);
  expect(() => service.update(c.id, { status: 'closed', revision: seen }, op)).toThrow('Reload');
  service.postMessage(c.id, 'From the operator', op);
  expect(rev(c.id)).toBe(seen + 2);
  const led = service.create({ ...spec, lead_id: chief.id }, op).challenge;
  service.postMessage(led.id, 'Opening', chief, 1);
  expect(rev(led.id)).toBe(led.revision + 1);
});

it('a challenge list reads each team pair\'s seats once, not once per challenge (finding 17)', () => {
  const { lead, host, spec } = world();
  for (let i = 0; i < 3; i++) service.create({ ...spec, question: spec.question + ' ' + i }, lead);
  const members = vi.spyOn(service as unknown as { members: (s: string, h: string) => unknown }, 'members');
  try {
    expect(service.list(host)).toHaveLength(3);
    expect(members).toHaveBeenCalledTimes(1);
    members.mockClear();
    expect(service.agentList(lead)).toHaveLength(3);
    expect(members).toHaveBeenCalledTimes(1);
  } finally { members.mockRestore(); }
});
