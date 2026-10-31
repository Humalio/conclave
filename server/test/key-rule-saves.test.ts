/**
 * Saving a key's rules (docs/authorization.md, "Saving a key's rules"; docs/operations.md, "Keys: repeated rules"): a save keeps
 * the team's rules apart and never copies them, a save from an older version is refused, every policy.update names its source,
 * and the repeated-rules clean-up removes the copies an older console left, backup first.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { newId } from '../src/util/ids.js';
import { withoutDuplicateRules } from '../src/keys/keys.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const PASSWORD = 'correct horse battery';
let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const OWN = [{ effect: 'allow' as const, actions: ['fs.read', 'fs.list'], resource: 'path:/vault/Notes/**' }];
/** A worker in a team, so its key holds team rules beside one rule of its own. */
async function member() {
  const coord = app.keys.createAgent('Lead', null, sys), agent = app.keys.createAgent('Helper', null, sys);
  app.keys.createSessionKey({ agentId: coord.id, label: 'lead' }, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label: 'helper' }, sys);
  app.keys.setRules(k.credential.policy_id, OWN, 'test', sys);
  const t = await api('POST', '/teams', { name: 'Garden', goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: agent.id, role: 'worker' }] });
  expect(t.status).toBe(201);
  return { key: k.credential, policy: k.credential.policy_id };
}
const counts = (policy: string) => {
  const all = app.keys.rules(policy);
  return { own: all.filter((r) => !r.team_id).length, team: all.filter((r) => r.team_id).length };
};
const lastUpdate = (policy: string) => app.db.prepare("SELECT details FROM audit_events WHERE action='policy.update' AND target_id=? ORDER BY rowid DESC LIMIT 1").get(policy) as { details: string } | undefined;

beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'krs-'));
  const vaultDir = join(dir, 'vault');
  mkdirSync(join(vaultDir, 'Notes'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir, adminPassword: PASSWORD, vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: 0 }));
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', PASSWORD));
});
afterEach(async () => { await app.close(); });

describe('saving a key\'s rules', () => {
  it('keeps the count steady when the same rules are saved again and again, team rules included', async () => {
    const m = await member();
    const start = counts(m.policy);
    expect(start.team).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      const got = (await api('GET', `/keys/${m.key.id}/rules`)).body;
      // What an older console sent: every rule it loaded, the team's ones without their team mark.
      const rules = got.rules.map((r: any) => ({ effect: r.effect, actions: r.actions, resource: r.resource, from_template: r.from_template ?? null, note: r.note ?? null }));
      const put = await api('PUT', `/keys/${m.key.id}/rules`, { rules, base_version: got.version });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
    }
    expect(counts(m.policy)).toEqual(start);
  });

  it('drops an own rule repeated in the same save', () => {
    const own = [...OWN, ...OWN, { ...OWN[0]!, effect: 'deny' as const }];
    expect(withoutDuplicateRules(own, [])).toHaveLength(2);
  });

  it('refuses a save made from an older version, so a stale or second save cannot undo a newer change', async () => {
    const m = await member();
    const v0 = (await api('GET', `/keys/${m.key.id}/rules`)).body.version as number;
    const added = [...OWN, { effect: 'allow', actions: ['fs.create'], resource: 'path:/vault/Notes/**' }];
    expect((await api('PUT', `/keys/${m.key.id}/rules`, { rules: added, base_version: v0 })).status).toBe(200);
    const stale = await api('PUT', `/keys/${m.key.id}/rules`, { rules: OWN, base_version: v0, note: null });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).toContain('changed since you opened them');
    expect(app.keys.rules(m.policy, false).some((r) => r.actions.includes('fs.create'))).toBe(true);
  });

  it('records the source of each policy update', async () => {
    const m = await member();
    await api('PUT', `/keys/${m.key.id}/rules`, { rules: OWN, source: 'console.key_rules.save' });
    const d = JSON.parse(lastUpdate(m.policy)!.details);
    expect(d.source).toBe('PUT /api/keys/:id/rules');
    expect(d.client).toBe('console.key_rules.save');
    const v = app.keys.policyVersion(m.policy);
    app.keys.rollback(m.policy, v - 1, sys);
    expect(JSON.parse(lastUpdate(m.policy)!.details).source).toBe('rollback');
  });
});

describe('the repeated-rules clean-up', () => {
  it('previews, backs up and removes the copies an older save left, keeping team and own rules', async () => {
    const m = await member();
    const team = app.keys.rules(m.policy).filter((r) => r.team_id);
    // Copies as an older console wrote them: each team rule twice as the key's own, plus one left by a team that is gone.
    const ins = app.db.prepare('INSERT INTO permission_rules(id,policy_id,position,effect,actions,resource,from_template,note,created_at) VALUES (?,?,?,?,?,?,NULL,?,?)');
    let pos = 100;
    for (const r of [...team, ...team]) ins.run(newId.rule(), m.policy, pos++, r.effect, JSON.stringify(r.actions), r.resource, r.note, Date.now());
    ins.run(newId.rule(), m.policy, pos++, 'allow', JSON.stringify(['task.claim']), 'team:old', 'team Old', Date.now());
    const before = counts(m.policy);
    expect(before.own).toBe(1 + team.length * 2 + 1);

    const p = (await api('GET', '/db-health/rule-copies')).body.preview;
    expect(p.total).toBe(team.length * 2 + 1);
    const k = p.keys.find((x: any) => x.key_id === m.key.id);
    expect(k).toMatchObject({ before: before.own, after: 1, left_by_team: 1 });

    expect((await api('POST', '/db-health/rule-copies/run', { password: 'nope', preview_total: p.total })).status).not.toBe(200);
    const run = await api('POST', '/db-health/rule-copies/run', { password: PASSWORD, preview_total: p.total });
    expect(run.status).toBe(200);
    expect(run.body.result).toMatchObject({ total: p.total, keys: 1, difference: 0 });
    expect(run.body.result.backup).toBeTruthy();

    expect(counts(m.policy)).toEqual({ own: 1, team: team.length });
    expect(JSON.parse(lastUpdate(m.policy)!.details).source).toBe('db_health.rule_copies');
    expect((await api('GET', '/db-health/rule-copies')).body.preview.total).toBe(0);
    const hist = app.maintenance.health!.runs(5).find((x: any) => x.rule === 'rule_copies') as any;
    expect(hist, JSON.stringify(hist)).toMatchObject({ kind: 'rule', rows: p.total });
    expect(!!hist.ok).toBe(true);
  });
});

describe('the console key editor', () => {
  const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  it('keeps team rules apart and never saves them', () => {
    expect(js).toContain('if (r.team_id) { E.team.push(r); continue; }');
    expect(js).toContain('they are\'} not edited or saved here.');
  });
  it('saves once, from the version it loaded, and names itself', () => {
    expect(js).toContain("if (E.saving) return; E.saving = true; $('#rSave').disabled = true;");
    expect(js).toContain("base_version: E.version, source: 'console.key_rules.save'");
  });
  it('names the clean-up in the run history', () => {
    expect(js).toContain("r.rule === 'rule_copies' ? 'Repeated key rules'");
  });
});
