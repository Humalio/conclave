import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { auditPage } from '../src/audit/page.js';
import { accessGroup, auditSubstring, eventField, invocationGroup, sqlLogSource } from '../src/audit/rows.js';

describe('audit SQL streams', () => {
  it('filters the permitted scope across the window and treats wildcard characters literally', () => {
    const db = openDb(':memory:');
    try {
      const now = 20 * 86_400_000;
      const add = db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at,args_summary)
        VALUES (?,?,'sample','ok',1,?,?)`);
      add.run('first', 'agent_a', now - 500, JSON.stringify({ text: 'MARK%_' }));
      add.run('second', 'agent_a', now - 400, JSON.stringify({ text: 'marker' }));
      add.run('third', 'agent_b', now - 300, JSON.stringify({ text: 'mark%_' }));
      const source = sqlLogSource(db, [{ table: 'calls', conditions: eventField('agent_id', 'agent_a'), group: invocationGroup }]);
      const result = auditPage(source, { now, filter: 'agent_a:mark%_', match: auditSubstring('mark%_', ['args_summary']) });
      expect(result.rows.map((r) => r.value.id)).toEqual(['first']);
    } finally {
      db.close();
    }
  });

  it('merges separately indexed streams by time, row id and stream rank', () => {
    const db = openDb(':memory:');
    try {
      const now = 20 * 86_400_000;
      db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at)
        VALUES ('call-a','agent_a','sample','ok',1,?), ('call-b','agent_a','sample','ok',1,?)`).run(now, now);
      db.prepare(`INSERT INTO resource_access_events(id,agent_id,path,action,decision,created_at)
        VALUES ('access-a','agent_a','/notes','fs.read','allow',?), ('access-b','agent_a','/notes','fs.read','allow',?)`).run(now, now);
      const source = sqlLogSource(db, [
        { table: 'calls', conditions: [], group: invocationGroup },
        { table: 'access', conditions: [], group: accessGroup },
      ]);
      let cursor: string | undefined;
      const seen = [];
      do {
        const page = auditPage(source, { now, filter: 'all', limit: 1, cursor, fold: false });
        seen.push(...page.rows.map((r) => r.value.id));
        cursor = page.next ?? undefined;
      } while (cursor);
      expect(seen).toEqual(['access-b', 'call-b', 'access-a', 'call-a']);
    } finally {
      db.close();
    }
  });
});
