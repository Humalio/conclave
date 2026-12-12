/**
 * The module API (docs/modules.md, "The module API"): a module's source imports core only through src/modules/api.ts, and
 * its tests only through test/moduleTestApi.ts. The checker (scripts/module-imports.mjs) runs before every module test run
 * and in build.sh; here it is checked on a made-up module, and then run on every module source of this run (the folders in
 * CONCLAVE_MODULE_SOURCE_DIRS, which the module test driver sets; none when core is tested alone).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import * as api from '../src/modules/api.js';
import { MODULE_API } from '../src/modules/registry.js';
import { describeViolations, moduleImportViolations, relativeImports } from '../scripts/module-imports.mjs';

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
/** A module source folder with these files (path under the folder → text). */
function modules(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'ahimports-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const found = (root: string) => moduleImportViolations([root]).map((v) => [relative(root, v.file).split('\\').join('/'), v.specifier]);

describe('the import checker', () => {
  it('reads static, type-only, multi-line, re-exported, dynamic and mocked imports', () => {
    expect(relativeImports(`import { a } from './a.js';
import type { B } from "../b.js";
import {
  c,
  type D,
} from '../c.js';
export { e } from './e.js';
export * from './f.js';
import './g.js';
const h = await import('../h.js');
type I = typeof import('./i.js');
vi.mock('../j.js', () => ({}));
const k = await vi.importActual<typeof import('./k.js')>('./k.js');
import { z } from 'zod';
import { readFileSync } from 'node:fs';`).sort()).toEqual(['../b.js', '../c.js', '../h.js', '../j.js', './a.js', './e.js', './f.js', './g.js', './i.js', './k.js']);
  });

  it('lets a module reach core through the two surfaces and modules through their own files, and names every other core file', () => {
    const root = modules({
      'demo/module.ts': `import { defineModule, MODULE_API, type Db } from '../modules/api.js';
import { own } from './own.js';
import { other } from '../other/other.js';
import { elsewhere } from '../elsewhere/file.js';
import { z } from 'zod';
import type { Teams } from '../teams/teams.js';
import {
  tx,
} from '../db/db.js';
const app = await import('../app.js');`,
      'demo/own.ts': `export const own = 1;`,
      'demo/console.js': `import { nothing } from '../../public/app.js';`,
      'demo/test/demo.test.ts': `import { buildApp, testConfig } from './moduleTestApi.js';
import { own } from '../src/demo/own.js';
import { other } from '../src/other/other.js';
import { help } from './fixtures/help.js';
import { shared } from './shared.js';
import { testConfig as direct } from './hub.js';
import { buildApp as direct2 } from '../src/app.js';
import { defineModule } from '../src/modules/api.js';
import { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';
vi.mock('../src/teams/teams.js');`,
      'demo/test/fixtures/help.ts': `import { tx } from '../moduleTestApi.js';
import { migrate } from '../../src/db/db.js';
export const help = 1;`,
      'other/module.ts': `import { defineModule } from '../modules/api.js';`,
      'other/other.ts': `export const other = 1;`,
      'other/test/shared.ts': `export const shared = 1;`,
    });
    expect(found(root).sort()).toEqual([
      ['demo/module.ts', '../app.js'],
      ['demo/module.ts', '../db/db.js'],
      ['demo/module.ts', '../teams/teams.js'],
      ['demo/test/demo.test.ts', '../../deploy/client/connector/version.mjs'],
      ['demo/test/demo.test.ts', '../src/app.js'],
      ['demo/test/demo.test.ts', '../src/modules/api.js'],
      ['demo/test/demo.test.ts', '../src/teams/teams.js'],
      ['demo/test/demo.test.ts', './hub.js'],
      ['demo/test/fixtures/help.ts', '../../src/db/db.js'],
    ]);
    expect(describeViolations(moduleImportViolations([root]), root)[0]).toMatch(/ imports \.\.\/\S+ \(server\/src\/\S+\): a module (test )?imports core through \S+ alone\.$/);
  });

  it('finds nothing in a module that keeps to the rule, and nothing in a folder without modules', () => {
    expect(found(modules({ 'ok/module.ts': `import { defineModule } from '../modules/api.js';`, 'ok/test/ok.test.ts': `import { buildApp } from './moduleTestApi.js';` }))).toEqual([]);
    expect(found(modules({ 'notes/readme.md': 'No module here.' }))).toEqual([]);
  });
});

describe('every module of this run', () => {
  it('imports core only through the module API and the module test API', () => {
    const sources = (process.env.CONCLAVE_MODULE_SOURCE_DIRS ?? '').split(delimiter).filter(Boolean);
    expect(describeViolations(moduleImportViolations(sources))).toEqual([]);
  });
});

describe('the module API', () => {
  // Removing or renaming one of these breaks modules built for this MODULE_API: raise it (registry.ts) when you do. Adding is free.
  it('has the values of module interface 3', () => {
    expect(MODULE_API).toBe(3);
    expect(api.MODULE_API).toBe(MODULE_API);
    expect(Object.keys(api).filter((key) => key !== 'default').sort()).toEqual([
      'ALL_ACTIONS', 'ATTACH_LIMITS', 'CEILING_ACTIONS', 'COMPONENTS', 'IMAGE_TYPES', 'KeyError', 'MB', 'MODULE_API', 'NEVER', 'NO_AGENT_LINKS', 'ONE_OPERATOR', 'OPEN',
      'OperatorPeople', 'REACH_MAX_TARGETS', 'REACH_TTL_MS', 'ScanBudgetExceeded', 'StatusError', 'UNDELIVERED_WAIT_MS', 'approvalsOf', 'contributeOf',
      'defineModule', 'diffLines', 'disposition', 'hashPassword', 'l2', 'newId', 'normFolder', 'onboardingPairing', 'parseResource', 'physicallyWithin', 'randomToken',
      'TEAM_ROLES', 'recheckAdmin', 'reservedPrefixes', 'resourceWithin', 'sha256Hex', 'sniff', 'tx', 'unknownActions',
    ].sort());
  });
});
