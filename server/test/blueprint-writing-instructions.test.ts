import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { INSTRUCTIONS, HEADER_INSTRUCTIONS } from '../src/mcp/tools.js';
import { WRITING } from '../src/mcp/writing.js';
import { BP_RULE_COORDINATOR, BP_RULE_WORKER, ON_DEMAND_PLAYBOOKS } from '../src/teams/teams.js';

describe('blueprint writing instructions', () => {
  it('includes the writing rule once in the coordinator and worker defaults', () => {
    const db = openDb(':memory:');
    try {
      const read = db.prepare('SELECT playbook FROM team_role_defaults WHERE role=?');
      for (const [role, rule] of [['coordinator', BP_RULE_COORDINATOR], ['worker', BP_RULE_WORKER]] as const) {
        const row = read.get(role) as { playbook: string };
        expect(row.playbook.split(rule)).toHaveLength(2);
        expect(ON_DEMAND_PLAYBOOKS[role]!.split(rule)).toHaveLength(2);
      }
    } finally { db.close(); }
  });

  it('names agents by label in the MCP instructions', () => {
    expect(WRITING).toContain('Name agents by their label, not their id.');
    expect(INSTRUCTIONS).toContain(WRITING);
    expect(HEADER_INSTRUCTIONS).toContain(WRITING);
  });
});
