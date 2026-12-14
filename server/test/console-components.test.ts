/**
 * The console building blocks and slots a module gets (docs/modules.md, Console building blocks and Console slots). The console
 * is one script, so this reads public/app.js: `components` holds exactly the documented generic list, and the slots core draws
 * (project.people, vault.share, team.approvals and the rest) take one module's value and show it only while that module is on. Each module repository checks
 * that its console.js uses no building block outside this list.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const docsUrl = new URL('../../docs/modules.md', import.meta.url);
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a + 1); expect(a, from).toBeGreaterThan(-1); expect(b, to).toBeGreaterThan(a); return js.slice(a, b); };

/** The building blocks, in the documented order. Changing this list changes console interface version 1, CONSOLE_API (docs/modules.md). */
const BUILDING_BLOCKS = [
  'esc', 'ic', 'cap', 'plural', 'andList', 'MON', 'day', 'dt', 'planDate', 'ago', 'left', 'taSize', 'taB64', 'msgPre', 'mdClip',
  'raw', 'txt', 'row', 'dz', 'kd', 'overline', 'pill', 'info', 'none', 'noneQ', 'vnote', 'vtools', 'codeBox', 'moreBtn', 'filterBtn', 'deliveryLine', 'pcTile',
  'selField', 'agentPicker', 'agentPickerSet', 'fbArea', 'fbVal', 'fieldErr', 'switchBtn', 'flipSwitch', 'arm', 'confirmOnce', 'onceArm', 'onSearch', 'chipSearch', 'csrchFit', 'csrchMark', 'tipIcons',
  'openSheet', 'closeSheet', 'fbSheet', 'dbhSheet', 'toast', 'undo', 'taFrame',
  '$', '$$', 'post', 'run', 'usProjects', 'prjTakesTeam', 'routeOf', 'go', 'openD', 'reopen', 'refresh',
];
const SLOTS = ['project.people', 'vault.share', 'team.approvals', 'team.board', 'people.labels', 'agent.delegate', 'agent.owner', 'member.home'];

/** The keys of the object consoleComponents() freezes, read from the source. */
function componentKeys(): string[] {
  const body = slice('const consoleComponents = () => Object.freeze({', '\n});').split('\n').slice(1)
    .filter((line) => !line.trim().startsWith('//')).join(' ');
  return body.split(',').map((part) => part.trim()).filter(Boolean).map((part) => part.split(':')[0]!.trim());
}
/** The first-column names of a docs table under the given heading. */
function docNames(md: string, heading: string): string[] {
  const at = md.indexOf(`\n## ${heading}\n`);
  expect(at, heading).toBeGreaterThan(-1);
  const end = md.indexOf('\n## ', at + 1);
  const section = md.slice(at, end < 0 ? undefined : end);
  return section.split('\n').filter((line) => /^\| `/.test(line))
    .flatMap((line) => [...line.split('|')[1]!.matchAll(/`([^`]+)`/g)].map((m) => /^[$\w.]+/.exec(m[1]!)![0]));
}

describe('the console building blocks', () => {
  it('hands modules exactly the documented list, and nothing about one module', () => {
    expect(componentKeys()).toEqual(BUILDING_BLOCKS);
    for (const gone of ['busy', 'ideaText', 'ideaStatusLine', 'ownUsers', 'ownLabel', 'ownField', 'bpK', 'audBy', 'MU_COMP', 'MU_PRESETS', 'muName', 'muDay', 'muEnd', 'vpAlias', 'vpRel', 'vpName'])
      expect(componentKeys(), gone).not.toContain(gone);
  });

  it('documents the same list, in the same order, in docs/modules.md', () => {
    if (!existsSync(docsUrl)) return; // a module test run copies only the design guidelines
    const md = readFileSync(docsUrl, 'utf8').replace(/\r\n/g, '\n');
    expect(docNames(md, 'Console building blocks')).toEqual(BUILDING_BLOCKS);
    expect(docNames(md, 'Console slots')).toEqual(SLOTS);
    expect(md).toContain('belong to console interface version 1 (`CONSOLE_API`');
  });

  it('defines every building block in the console script', () => {
    for (const name of BUILDING_BLOCKS) {
      const q = name.replace(/\$/g, '\\$');
      expect(js, name).toMatch(new RegExp(`^(?:async )?(?:function ${q}\\(|const ${q} = |const .*[ ,]${q} = )`, 'm'));
    }
  });
});

describe('the console slots', () => {
  const fill = /fillSlot: (\(name, value\) => \{[\s\S]*?\n {6}\}),\n/.exec(js)?.[1];
  const make = (on: Set<string>) => new Function('modOn', `${slice('const CONSOLE_SLOTS = ', '\nfunction registerConsoleNav(')}
    return { slot, projectPeople, vaultShare, CONSOLE_SLOTS, fillFor: (id) => ${fill} };`)((id: string) => on.has(id)) as {
    slot: (name: string) => unknown; projectPeople: () => unknown; vaultShare: () => unknown; CONSOLE_SLOTS: string[];
    fillFor: (id: string) => (name: string, value: unknown) => void;
  };

  it('replaces the two one-module hooks with fillSlot', () => {
    expect(fill).toBeTruthy();
    expect(js).not.toContain('registerProjectPeople');
    expect(js).not.toContain('registerVaultShare');
    expect(js).toContain("const projectPeople = () => slot('project.people');");
    expect(js).toContain("const vaultShare = () => slot('vault.share');");
  });

  it('offers the documented slots', () => {
    expect(make(new Set()).CONSOLE_SLOTS).toEqual(SLOTS);
  });

  it("draws a module's value while the module is on, and nothing while it is off or before anyone fills it", () => {
    const on = new Set(['users']), c = make(on), share = () => 'shared', people = { mount() {}, sheet() {}, pickProject() {} };
    expect(c.projectPeople()).toBeNull();
    expect(c.vaultShare()).toBeNull();
    c.fillFor('users')('project.people', people);
    c.fillFor('users')('vault.share', share);
    expect(c.projectPeople()).toBe(people);
    expect(c.vaultShare()).toBe(share);
    expect(c.slot('vault.share')).toBe(share);
    on.delete('users');
    expect(c.projectPeople()).toBeNull();
    expect(c.vaultShare()).toBeNull();
  });

  it('refuses an unknown slot and a slot another module filled, and lets the same module fill it again', () => {
    const c = make(new Set(['users', 'other'])), first = () => 1, again = () => 2;
    expect(() => c.fillFor('users')('project.nobody', first)).toThrow('Unknown console slot project.nobody.');
    c.fillFor('users')('vault.share', first);
    expect(() => c.fillFor('other')('vault.share', again)).toThrow('Console slot vault.share is filled by another module.');
    expect(c.vaultShare()).toBe(first);
    c.fillFor('users')('vault.share', again);
    expect(c.vaultShare()).toBe(again);
  });
});
