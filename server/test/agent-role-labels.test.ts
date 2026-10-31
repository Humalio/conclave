/** Migration 0187: a label that still has its generated form ("<team> <role key>") becomes the role in words; anything else stays. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from './hub.js';
import { roleWords } from '../src/onboarding/onboarding.js';

const sys = { kind: 'system' as const, id: null };
let app: App;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrolelabel-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
});
afterAll(async () => { await app?.close(); });

const labelOf = (id: string) => (app.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string }).label;

describe('role names in words', () => {
  it('roleWords', () => {
    expect(roleWords('head_of_ops')).toBe('Head of ops');
    expect(roleWords('code-reviewer')).toBe('Code reviewer');
    expect(roleWords('writer')).toBe('Writer');
  });

  it('the migration renames generated labels, names Leadership as asked, and leaves hand-edited labels and everything else alone', () => {
    const mk = (label: string, role: string) => { const a = app.keys.createAgent(label, null, sys); app.keys.createSessionKey({ agentId: a.id, label }, sys); app.db.prepare('UPDATE agents SET role=? WHERE id=?').run(role, a.id); return a.id; };
    const ops = mk('Leadership head_of_operations', 'head_of_operations'), qa = mk('Leadership head_of_quality_assurance', 'head_of_quality_assurance');
    const eng = mk('Leadership principal_engineer', 'principal_engineer'), numbered = mk('Leadership dev_helper 2', 'dev_helper');
    const edited = mk('Ops lead', 'head_of_ops'), plain = mk('Leadership writer', 'writer'), lead = mk('Leadership boss', 'coordinator');
    const other = mk('Lab report_writer', 'report_writer');
    const upper = mk('Crew head_of_operations', 'head_of_operations'), upperQa = mk('Crew head_of_quality_assurance 2', 'head_of_quality_assurance');
    const team = app.teams.create({ name: 'Leadership', goal: 'g', members: [ops, qa, eng, numbered, edited, plain].map((id) => ({ agent_id: id, role: 'worker' as const })).concat([{ agent_id: lead, role: 'coordinator' as never }]) }, sys);
    const lab = app.teams.create({ name: 'Lab', goal: 'g', members: [{ agent_id: other, role: 'coordinator' as never }] }, sys);
    // A team written in capitals while its generated labels read in mixed case, as on live (LEADERSHIP / Leadership).
    const crew = app.teams.create({ name: 'LEADERSHIP', goal: 'g', members: [{ agent_id: upper, role: 'coordinator' as never }, { agent_id: upperQa, role: 'worker' as const }] }, sys);
    app.db.prepare('UPDATE agents SET label=? WHERE id=?').run('Leadership head_of_operations', upper);
    app.db.prepare('UPDATE agents SET label=? WHERE id=?').run('Leadership head_of_quality_assurance 2', upperQa);
    expect(crew.id).toBeTruthy();
    expect(team.id).toBeTruthy(); expect(lab.id).toBeTruthy();
    const sql = readFileSync(join(__dirname, 'fixtures', 'core-212', '0187_agent_role_labels.sql'), 'utf8');
    app.db.exec(sql);
    expect(labelOf(ops)).toBe('Head of Operations');
    expect(labelOf(qa)).toBe('Head of QA');
    expect(labelOf(eng)).toBe('Principal Engineer');
    expect(labelOf(numbered)).toBe('Dev helper 2');
    expect(labelOf(other)).toBe('Report writer');
    expect(labelOf(upper)).toBe('Head of Operations');
    expect(labelOf(upperQa)).toBe('Head of QA 2');
    expect(labelOf(edited)).toBe('Ops lead');
    expect(labelOf(plain)).toBe('Leadership writer');
    expect(labelOf(lead)).toBe('Leadership boss');
    // Run again: nothing more to change.
    app.db.exec(sql);
    expect(labelOf(ops)).toBe('Head of Operations');
    expect(app.keys.agent(ops)!.id).toBe(ops);
  });
});
