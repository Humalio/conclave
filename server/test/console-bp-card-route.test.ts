/**
 * Operator console: a row in the team page's Project popup opens the Blueprint section for that team, in a one-team project too,
 * so the screen's trail and Back return to the team page. Proposals counts across teams, so its link names the team only when the
 * project has one.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const i = js.indexOf('function prjPopH(');
const pop = js.slice(i, js.indexOf('\n}', i) + 2);

describe('console: the Project popup routes', () => {
  it('names the team in every section link', () => {
    expect(pop).toContain('to = (tab) => bpArg(pid, tab, id)');
    expect(pop).toContain("bpArg(pid, tab, id, '', bpFiltStr({ kind, sel }))");
    // Meeting notes open from the team page's Meetings popup, with the team named the same way.
    expect(pop).not.toContain("'mtg'");
    expect(js).toContain("openD('blueprint', bpArg(pid, 'mtg', id))");
    expect(pop).toContain("bpArg(pid, 'q', id)");
    expect(pop).toContain("bpArg(pid, 'dropped', id)");
  });

  it('keeps Proposals across teams', () => {
    expect(pop).toContain("bpArg(pid, 'prop', id, one ? '' : 'all')");
  });
});
