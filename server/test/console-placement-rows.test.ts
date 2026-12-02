/**
 * What the console does with the rows a module's placement callback returns (docs/modules.md, "Console placements"): a row
 * with the fields the console reads is shown, anything else is left out and reported in Modules. Runs the console's own
 * `placed` function from public/app.js with the module state stubbed.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const from = js.indexOf('const optionalText = ');
const source = js.slice(from, js.indexOf('\nconst moduleActions', from));

type Row = Record<string, unknown>;
function consoleWith(kind: string, ...callbacks: ((context: unknown) => unknown)[]) {
  const problems: [string, string][] = [];
  const placements = { [kind]: callbacks.map((contribution, at) => ({ id: 'mod' + at, contribution })) };
  const placed = new Function('consolePlacements', 'modOn', 'moduleConsoleProblem', source + '\nreturn placed;')(
    placements, () => true, (id: string, message: string) => problems.push([id, message])) as (kind: string, context: unknown) => Promise<Row[]>;
  return { placed: (context: unknown = {}) => placed(kind, context), problems };
}

describe('placement callback rows', () => {
  it('is found in the console source', () => {
    expect(from).toBeGreaterThan(0);
    expect(source).toContain('async function placed(');
  });

  it('shows project menu actions with a label and a function, one or several', async () => {
    const fn = () => {};
    const { placed, problems } = consoleWith('projectMenu', () => [{ label: 'New meeting', icon: 'note', group: 'briefings', fn }, { label: 'Schedule', section: 'read', fn }], () => ({ label: 'One', fn }), () => undefined);
    expect((await placed()).map((x) => x.label)).toEqual(['New meeting', 'Schedule', 'One']);
    expect(problems).toEqual([]);
  });

  it('leaves out a menu action without a function or with a label that is not text, and reports the module', async () => {
    const { placed, problems } = consoleWith('projectMenu', () => [{ label: 'Works', fn() {} }, { label: 'No function' }, { label: 7, fn() {} }, 'text', null]);
    expect((await placed()).map((x) => x.label)).toEqual(['Works']);
    expect(problems).toEqual([['mod0', 'projectMenu callback returned a row the console cannot show.']]);
  });

  it('keeps overview lines with a text label, detail and href, and drops the rest', async () => {
    const { placed, problems } = consoleWith('projectOverview', () => ({ label: 'Meeting schedule', detail: 'Upcoming', href: '#x' }), () => [{ detail: 'no label' }, { label: 'ok' }, { label: 'bad href', href: {} }]);
    expect((await placed()).map((x) => x.label)).toEqual(['Meeting schedule', 'ok']);
    expect(problems.map(([id]) => id)).toEqual(['mod1']);
  });

  it('needs a label and a mount function for a settings section', async () => {
    const { placed, problems } = consoleWith('settings', () => [{ label: 'A', mount() {} }, { label: 'B' }]);
    expect((await placed()).map((x) => x.label)).toEqual(['A']);
    expect(problems).toHaveLength(1);
  });

  it('checks a run location answer, its actions and its notes', async () => {
    const fn = () => {};
    const good = { current: null, busy: true, actions: [{ key: 'run', label: 'Run', icon: 'swap', changesLocation: true, fn }], notes: ['Retrying…'] };
    const { placed, problems } = consoleWith('memberRunLocation', () => good, () => ({ actions: 'run' }), () => ({ actions: [{ label: 'no key', fn }] }), () => ({ notes: [3] }), () => ({}));
    expect(await placed()).toEqual([good, {}]);
    expect(problems.map(([id]) => id)).toEqual(['mod1', 'mod2', 'mod3']);
  });

  it('still reports a callback that throws or rejects, and shows what the others return', async () => {
    const { placed, problems } = consoleWith('projectOverview', () => { throw new Error('no'); }, async () => { throw new Error('later'); }, () => ({ label: 'Fine' }));
    expect((await placed()).map((x) => x.label)).toEqual(['Fine']);
    expect(problems).toEqual([['mod0', 'projectOverview callback failed.'], ['mod1', 'projectOverview callback failed.']]);
  });
});
