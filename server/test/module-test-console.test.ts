import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// The module test run (scripts/test-folder-modules.mjs) serves a module's console files at the URLs the console uses,
// as the folder loader does, although the module's manifest names none: a fixture module repository proves it.
it('the module test run serves a module console as the folder loader does', () => {
  const repo = mkdtempSync(join(tmpdir(), 'module-test-console-'));
  try {
    const mod = join(repo, 'fixture');
    mkdirSync(join(mod, 'test'), { recursive: true });
    writeFileSync(join(mod, 'module.ts'), [
      "import { defineModule, MODULE_API } from '../modules/api.js';",
      'export default defineModule({',
      "  id: 'fixture', name: 'Fixture', summary: 'Fixture', moduleApi: MODULE_API, version: '1',",
      '  dependsOn: [], settings: {}, tables: [], migrations: [], jobs: [], instructions: [], tools: [], routes: {},',
      '  console: { nav: [], screens: [] },',
      '});',
      '',
    ].join('\n'));
    writeFileSync(join(mod, 'console.js'), 'export default () => {};\n');
    writeFileSync(join(mod, 'console.css'), '.fixture {}\n');
    writeFileSync(join(mod, 'test', 'fixture-console.test.ts'), [
      "import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      "import { expect, it } from 'vitest';",
      "import { buildApp, ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './moduleTestApi.js';",
      "it('serves the fixture console', async () => {",
      "  const dir = mkdtempSync(join(tmpdir(), 'fixture-console-'));",
      "  mkdirSync(join(dir, 'vault'));",
      '  const app = await buildApp(testConfig(dir));',
      '  try {',
      "    const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });",
      "    const headers = { cookie: login.cookies.map(({ name, value }) => name + '=' + value).join('; ') };",
      "    expect((await app.fastify.inject({ url: '/api/me', headers })).json().modules.find((m: { id: string }) => m.id === 'fixture')).toMatchObject({ console_script: true, console_style: true });",
      "    const script = await app.fastify.inject({ url: '/modules/fixture/console.js', headers });",
      '    expect(script.statusCode).toBe(200);',
      "    expect(script.body).toBe('export default () => {};\\n');",
      "    expect((await app.fastify.inject({ url: '/modules/fixture/console.css', headers })).body).toBe('.fixture {}\\n');",
      '  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }',
      '});',
      '',
    ].join('\n'));
    const env = { ...process.env };
    delete env.CONCLAVE_MODULE_SOURCE_DIRS;
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/test-folder-modules.mjs', import.meta.url)), repo, 'fixture-console'], { env, encoding: 'utf8' });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/1 passed/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
}, 180_000);
