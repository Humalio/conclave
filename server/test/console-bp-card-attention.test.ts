/** The team page uses Needs you for requests from the team and its project. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => {
  const start = js.indexOf(head);
  expect(start, head).toBeGreaterThan(-1);
  return js.slice(start, js.indexOf('\n}', start) + 2);
};
const line = (head: string) => js.split('\n').find((l) => l.startsWith(head))!;
const { attentionOrder, teamNeedsFilter, nyArg } = new Function(
  [line('const attentionOrder = '), line('const teamNeedsFilter = '), line('const nyArg = '),
    'return { attentionOrder, teamNeedsFilter, nyArg };'].join('\n')
)();

describe('team Needs you', () => {
  it('puts pinned work first and Blueprint reviews ahead of other work', () => {
    const items = [{ kind: 'blocked' }, { kind: 'proposal' }, { kind: 'message', pinned: true }, { kind: 'unclear' }];
    expect(items.sort((a, b) => attentionOrder(a) - attentionOrder(b)).map((item) => item.kind))
      .toEqual(['message', 'proposal', 'unclear', 'blocked']);
  });
  it('keeps the team and shared project scope when opening the full queue', () => {
    expect(nyArg(teamNeedsFilter('team_a', 'prj_1'))).toBe('team=team_a&project=prj_1&shared=1');
    expect(nyArg(teamNeedsFilter('team_a', null))).toBe('team=team_a');
    expect(fn('VIEWS.team = async')).toContain("nyRead(NY_Q + '&' + nyArg(teamNeedsFilter(id, project)))");
    expect(fn('function teamAttention(')).toContain('nyArg(teamNeedsFilter(id, t.project_id))');
    expect(fn('VIEWS.needs = async')).toContain("f.shared === '1' ? '&shared=1'");
  });
  it('keeps Blueprint Review available and explains an unavailable queue', () => {
    expect(fn('VIEWS.blueprint = async')).toContain('bpWaits(nyB, team)');
    expect(fn('function teamAttention(')).toContain('Could not check what waits for you');
    expect(fn('function prjPopH(')).not.toContain('wait for you');
  });
});
