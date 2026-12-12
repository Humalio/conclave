import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { Challenges } from '../src/teams/challenges.js';
import { adminLogin, testConfig } from './hub.js';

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
  expect(service.update(c.id, { dynamic: 'prototype', revision: 2 }, lead).challenge.playbook.stop).toContain(
    'agreed test',
  );
  const second = service.create({ ...spec, dynamic: 'challenge_direction' }, op).challenge;
  expect(second.dynamic).toBe('challenge_direction');
  expect(service.view(c.id).challenge.dynamic).toBe('prototype');
  app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), host, dev.id);
  expect(() => service.forAgent(dev, c.id)).toThrow();
  expect(() => service.postMessage(c.id, 'stale', dev)).toThrow();
  expect(service.update(c.id, { status: 'closed', revision: 3 }, op).challenge.status).toBe('closed');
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
  service.postMessage(c.id, 'A clarification from the operator', op);
  expect(noticeTargets()).toEqual([chief.id]);
  const first = service.postMessage(c.id, 'How might we test this?', chief, 1).challenge;
  expect([first.stage, first.turn_agent_id]).toEqual(['evidence', dev.id]);
  expect(() => service.postMessage(c.id, 'How might we test this?', chief, 1)).toThrow('current turn');
  const second = service.postMessage(c.id, 'Experiment result', dev, 2).challenge;
  expect([second.stage, second.turn_agent_id]).toEqual(['evidence', lead.id]);
  const recommendation = service.postMessage(c.id, 'Source observation', lead, 3).challenge;
  expect([recommendation.stage, recommendation.turn_agent_id]).toEqual(['recommendation', chief.id]);
  const ready = service.postMessage(c.id, 'Adopt approach B', chief, 4).challenge;
  expect([ready.stage, ready.turn_agent_id, ready.recommendation]).toEqual(['decision', null, 'Adopt approach B']);
  expect(noticeTargets()).toEqual([chief.id, dev.id, lead.id, chief.id]);
  expect(() => service.postMessage(c.id, 'duplicate', chief, 4)).toThrow('current turn');
  expect(() => service.update(c.id, { status: 'closed', revision: 1 }, lead)).toThrow('operator');
  expect(() => service.update(c.id, { status: 'closed', revision: 1 }, op)).toThrow('decision');
  const queue = () =>
    fetch(base + '/api/challenges/decisions', { headers: { cookie: auth.cookie } })
      .then((r) => r.json())
      .then((r: any) => r.challenges.map((v: any) => v.id));
  expect(await queue()).toContain(c.id);
  const closed = service.update(c.id, { status: 'closed', revision: 1, decision: 'Proceed with B' }, op).challenge;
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

it('adopts only a reviewed legacy discussion and creates no agent notices', () => {
  const { chief, lead, spec } = world();
  const c = service.create(spec, op).challenge;
  const adopt = { revision: 1, lead_id: chief.id, adopt_decision: true as const };
  expect(() => service.update(c.id, adopt, op)).toThrow('last contribution');
  service.postMessage(c.id, 'Opening idea', chief);
  expect(() => service.update(c.id, adopt, op)).toThrow('last contribution');
  service.postMessage(c.id, 'Independent evidence', lead);
  expect(() => service.update(c.id, adopt, op)).toThrow('last contribution');
  service.postMessage(c.id, 'Suggested next step', chief);
  expect(() => service.update(c.id, adopt, lead)).toThrow('operator');
  const count = () =>
    app.db
      .prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='challenge_update' AND body LIKE ?")
      .get('%' + c.id + '%')!.n;
  const before = count(),
    ready = service.update(c.id, adopt, op).challenge;
  expect(ready.recommendation).toBe('Suggested next step');
  expect([ready.stage, ready.turn_agent_id, count()]).toEqual(['decision', null, before]);
  expect(() => service.update(c.id, { ...adopt, revision: 2 }, op)).toThrow('Adopt');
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
  const reassigned = service.update(c.id, { revision: 1, participant_ids: [chief.id, lead.id] }, op).challenge;
  expect([reassigned.turn_agent_id, reassigned.turn_revision]).toEqual([lead.id, 3]);
  expect(() => service.postMessage(c.id, 'Stale', lead, 2)).toThrow('current turn');
  service.postMessage(c.id, 'Evidence', lead, 3);
  const changed = service.update(c.id, { revision: 2, lead_id: lead.id }, op).challenge;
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
  expect((await req('GET', ch + '/questions')).json().questions.map((v: { id: string }) => v.id)).toEqual([questionId]);
  expect((await req('PUT', ch + '/question', { revision: 1, question_id: questionId + 'other' })).statusCode).toBe(400);
  const link = await req('PUT', ch + '/question', { revision: 1, question_id: questionId });
  expect(link.statusCode, link.body).toBe(200);
  expect((await req('GET', q)).json().decision.linked_challenge_id).toBe(c.id);
  const queue = JSON.stringify((await req('GET', '/needs-you')).json());
  expect(queue).toContain('challenge:' + c.id);
  expect(queue).not.toContain('question:' + questionId + '"');
  expect((await req('PATCH', ch, { revision: 2, status: 'closed', decision: 'bypass' })).statusCode).toBe(409);
  expect(
    (await req('POST', ch + '/answer', { revision: 1, question_id: questionId, options_version: 1, option: 'A' }))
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
    const answer = { revision: 2, question_id: questionId, options_version: 1, text: 'Use existing equipment.' };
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
      ? await req('POST', ch + '/answer', { ...body, revision: 2, question_id: questionId })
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
