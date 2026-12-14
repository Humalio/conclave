import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { Challenges } from '../src/teams/challenges.js';
import { providerSetup, setChallengeProvider } from '../src/teams/challengeIdentity.js';
import { promptFor } from '../../deploy/client/connector/wake.mjs';
import { validateOrder } from '../../deploy/client/connector/orders.mjs';
import { adminLogin, testConfig } from './hub.js';

it('returns delayed evidence to the same lead and delivers one operator decision without waking the panel', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'challenge-delivery-')));
  mkdirSync(config.vaultDir, { recursive: true });
  const hub = await buildApp(config);
  const clients: Client[] = [];
  try {
    const base = await hub.fastify.listen({ host: '127.0.0.1', port: 0 });
    const sys = { kind: 'system' as const, id: null };
    const pc = hub.keys.createMachine('sandbox', null, sys);
    const key = hub.keys.createAppKey({ machineId: pc.id, appName: 'claude-code', maxLiveSessions: 10 }, sys);
    hub.db
      .prepare(
        'INSERT INTO connector_reports(machine_id,version,app_credential_id,first_check_in_at,last_check_in_at) VALUES(?,?,?,?,?)',
      )
      .run(pc.id, '1.0.10', key.credential.id, Date.now(), Date.now());
    async function seat(label: string) {
      const agent = hub.keys.createAgent(label, null, sys);
      const session = hub.keys.createSessionKey({ agentId: agent.id, label, machineId: pc.id }, sys);
      const team = hub.teams.create(
        {
          name: label,
          goal: 'Research',
          members: [{ agent_id: agent.id, role: 'coordinator', credential_id: session.credential.id }],
        },
        sys,
      );
      hub.teams.start(team.id, sys);
      const onboarding = 'onboard-' + agent.id;
      hub.db
        .prepare(
          `INSERT INTO onboarding_requests(id,machine_id,app_credential_id,kind,state,body,approved_body,filed_at,updated_at,waiting_since)
        VALUES(?,?,?,'new_team','collected','{}','{"client":"codex"}',1,1,1)`,
        )
        .run(onboarding, pc.id, key.credential.id);
      hub.db
        .prepare(
          `INSERT INTO onboarding_slots(id,request_id,slot,agent_id,role,team_role,label,session_var,folder,ceiling,credential_id,status,created_at)
        VALUES(?,?,'coord',?,'coord','coordinator',?,'KEY','workspace','[]',?,'confirmed',1)`,
        )
        .run('slot-' + agent.id, onboarding, agent.id, label, session.credential.id);
      const setup = providerSetup(hub.db, agent.id);
      expect(setup.binding).toBeNull();
      expect(setup.route?.client).toContain('codex');
      expect(setup.route?.model).toBe('PC default');
      setChallengeProvider(hub.db, agent.id, { route: setup.route, provider: 'openai' }, 'operator');
      const client = new Client({ name: 'connector-test', version: '1' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + key.secret } },
        }),
      );
      const token = (await client.callTool({ name: 'session_login', arguments: { session_key: session.secret } }))
        .structuredContent!.session_token;
      const call = async (name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: { ...args, session_token: token } });
      return { id: agent.id, team: team.id, call, route: setup.route };
    }
    const source = await seat('Source'),
      host = await seat('Innovation');
    new Challenges(hub.db, hub.keys).setDefaults(
      host.team,
      { revision: 0, enabled: true, allowed_providers: ['openai'], dynamic: 'brainstorm' },
      { kind: 'admin', id: 'operator' },
    );
    const question = 'Which evidence would change the release decision?';
    const created = await source.call('challenge_create', {
      source_team: source.team,
      host_team: host.team,
      question,
      allowed_providers: ['openai'],
      selection: 'chief',
      lead_id: host.id,
      participant_ids: [],
      dynamic: 'brainstorm',
    });
    expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
    const challenge_id = created.structuredContent!.id;
    async function takeWakes() {
      const headers = { authorization: 'Bearer ' + key.secret, 'content-type': 'application/json' };
      const response = await fetch(base + '/connector/v1/orders', { headers });
      expect(response.status).toBe(200);
      const { orders } = (await response.json()) as {
        orders: { kind: string; id: string; payload: { agent_id: string; items?: { notice: string }[] } }[];
      };
      for (const order of orders) {
        expect(validateOrder(order).ok).toBe(true);
        const receipt = await fetch(base + '/connector/v1/orders/' + order.id + '/result', {
          method: 'POST',
          headers,
          body: JSON.stringify({ state: 'done' }),
        });
        expect(receipt.status).toBe(200);
      }
      return orders.filter(
        (order) => order.kind === 'deliver' && order.payload.items?.some((i) => i.notice === 'plan_request'),
      );
    }
    const opening = await takeWakes();
    expect(opening.map((o) => o.payload.agent_id)).toEqual([host.id]);
    expect(promptFor(opening[0]!.payload.items, null)).toContain('session_whoami');
    expect(JSON.stringify(opening)).not.toContain(question);
    const notices = await host.call('session_whoami');
    expect(JSON.stringify(notices)).toContain('challenge_read');
    const read = await host.call('challenge_read', { challenge_id });
    expect(JSON.stringify(read.content)).toContain(question);
    expect(read.structuredContent?.challenge).toMatchObject({
      stage: 'opening',
      lead_id: host.id,
      turn_agent_id: host.id,
    });
    const reply = (who: typeof host, text: string, turn_revision: unknown) =>
      who.call('challenge_reply', { challenge_id, text, turn_revision });
    const openRevision = created.structuredContent!.turn_revision;
    expect((await reply(source, 'Out of turn', openRevision)).isError).toBe(true);
    expect((await host.call('challenge_reply', { challenge_id, text: 'No revision' })).isError).toBe(true);
    const opened = await reply(host, 'Please check the existing practice runs.', openRevision);
    expect(opened.structuredContent).toMatchObject({ stage: 'evidence', turn_agent_id: source.id });
    expect((await takeWakes()).map((o) => o.payload.agent_id)).toEqual([source.id]);
    // The lead's connector has completed its wake; the evidence can arrive in a later turn.
    expect(await takeWakes()).toEqual([]);
    const evidence = 'The experiment found a five-point gain.';
    // A short form belongs to the lead's recommendation only: on an evidence turn it is refused and the turn stays.
    const early = await source.call('challenge_reply', { challenge_id, text: evidence, turn_revision: opened.structuredContent!.turn_revision, in_short: 'Ship it' });
    expect(early.isError).toBe(true);
    expect(JSON.stringify(early.content)).toContain('recommendation turn only');
    const observed = await reply(source, evidence, opened.structuredContent!.turn_revision);
    expect(observed.structuredContent).toMatchObject({ stage: 'recommendation', turn_agent_id: host.id });
    expect((await reply(source, evidence, opened.structuredContent!.turn_revision)).isError).toBe(true);
    expect((await takeWakes()).map((o) => o.payload.agent_id)).toEqual([host.id]);
    expect(await takeWakes()).toEqual([]);
    const resumed = await host.call('challenge_read', { challenge_id });
    expect(JSON.stringify(resumed.content)).toContain(evidence);
    expect(resumed.structuredContent?.challenge).toMatchObject({ lead_id: host.id, turn_agent_id: host.id });
    // The lead is asked for the short form the operator reads first.
    expect(resumed.structuredContent?.next_action).toMatch(/in_short.*points/);
    const recommendation = 'Run a larger held-back validation before release.';
    const points = [
      { label: 'Direction', text: 'Validate on held-back runs first.' },
      { label: 'Decision rule', text: 'Release only if the gain holds.' },
    ];
    const tooMany = await host.call('challenge_reply', { challenge_id, text: recommendation, turn_revision: observed.structuredContent!.turn_revision, points: [...points, ...points, points[0]] });
    expect(tooMany.isError).toBe(true);
    const concluded = await host.call('challenge_reply', { challenge_id, text: recommendation, turn_revision: observed.structuredContent!.turn_revision, in_short: 'a larger held-back validation before release', points });
    expect(concluded.structuredContent).toMatchObject({ stage: 'decision', turn_agent_id: null });
    expect((await reply(host, recommendation, observed.structuredContent!.turn_revision)).isError).toBe(true);
    expect(await takeWakes()).toEqual([]);
    const { cookie } = await adminLogin(base);
    const decision = await fetch(base + '/api/challenges/' + challenge_id, { headers: { cookie } });
    expect(decision.status).toBe(200);
    const operatorView = (await decision.json()) as { challenge: { stage: string; recommendation_in_short: string | null; recommendation_points: unknown }; messages: { text: string }[] };
    expect(operatorView.challenge.stage).toBe('decision');
    expect(operatorView.challenge).toMatchObject({ recommendation: recommendation, recommendation_in_short: 'a larger held-back validation before release', recommendation_points: points });
    expect(operatorView.messages.filter((m) => m.text === recommendation)).toHaveLength(1);
    const inbox = await fetch(base + '/api/needs-you', { headers: { cookie } });
    expect(inbox.status).toBe(200);
    expect(JSON.stringify(await inbox.json())).toContain('challenge:' + challenge_id);
    hub.db.prepare('UPDATE agents SET model_choice=? WHERE id=?').run('changed-model', host.id);
    expect(providerSetup(hub.db, host.id).status).toBe('changed');
    expect(() => setChallengeProvider(hub.db, host.id, { route: host.route, provider: 'openai' }, 'operator')).toThrow(
      'route changed',
    );
    const denied = await host.call('challenge_read', { challenge_id });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain(question);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await hub.close();
  }
});
