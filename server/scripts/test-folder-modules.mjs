
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moduleRoots } from './module-roots.mjs';
import { describeViolations, moduleImportViolations } from './module-imports.mjs';

const repo = resolve(process.argv[2]);
const core = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = mkdtempSync(join(tmpdir(), 'conclave-modules-test-'));
const server = join(scratch, 'server');
const roots = moduleRoots(process.env.CONCLAVE_MODULE_SOURCE_DIRS || repo, { absolute: true });
const modules = new Map();
for (const root of new Set(roots)) {
  for (const id of readdirSync(root).sort()) {
    const path = join(root, id);
    if (!existsSync(join(path, 'module.ts'))) continue;
    if (modules.has(id)) throw new Error('Duplicate module source: ' + id);
    modules.set(id, path);
  }
}
// A module reaches core only through the module API and its tests only through the module test API (docs/modules.md).
const broken = describeViolations(moduleImportViolations([...new Set(roots)]));
if (broken.length) {
  for (const line of broken) console.error(line);
  console.error(broken.length + ' import(s) of core files outside the module API; no tests were run.');
  rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
}
// These integration suites run their ordinary cases in core and enable the account-scoped cases in this overlay.
const accountIntegrationTests = [
  'blueprint-browse', 'blueprint-check-restore', 'blueprint-coverage', 'blueprint-export-json', 'blueprint-lead-team',
  'blueprint-list-analysis', 'blueprint-plain', 'blueprint-research', 'blueprint-views', 'checkout-tools', 'chief-of-staff',
  'clarify', 'console-assistant', 'coordinator-recruit-grant', 'directive-project-reach', 'live-login-limit', 'needs-you',
  'onboarding-rest', 'pc-rename', 'project-delete', 'project-settings', 'review-nits', 'sessions-teams',
  'task-attachments-bytes', 'task-attachments-console', 'task-questions', 'task-tags', 'team-data', 'team-dynamics',
  'team-keywords', 'team-organize', 'team-pins', 'team-project', 'team-start', 'vault-agent-onboarding',
  'vault-editing', 'vault-links', 'vault-media', 'vault-mirror', 'vault-sync', 'module-member-denials',
];
const copy = (base, into, name) => cpSync(join(base, name), join(into, name), { recursive: true });
try {
  mkdirSync(server);
  for (const name of ['src', 'public', 'vitest.config.ts', 'package.json']) copy(join(core, 'server'), server, name);
  symlinkSync(join(core, 'server', 'node_modules'), join(server, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(join(server, 'scripts'));
  for (const name of ['test-tmp.mjs', 'module-imports.mjs']) copy(join(core, 'server', 'scripts'), join(server, 'scripts'), name);
  mkdirSync(join(scratch, 'docs'));
  copy(join(core, 'docs'), join(scratch, 'docs'), 'design-guidelines.md');
  for (const tree of ['deploy', 'bridge']) symlinkSync(join(core, tree), join(scratch, tree), process.platform === 'win32' ? 'junction' : 'dir');
  const tests = join(server, 'test');
  mkdirSync(tests);
  for (const name of ['builtins.ts', 'headless-browser.ts', 'hub.ts', 'intake.ts', 'global-tmp.ts', 'test-ca.mjs', 'restoreTemplate.ts', 'moduleTestApi.ts']) copy(join(core, 'server', 'test'), tests, name);
  // The module API rule, checked on every module source of this run (CONCLAVE_MODULE_SOURCE_DIRS, set below).
  copy(join(core, 'server', 'test'), tests, 'module-imports.test.ts');
  for (const name of modules.has('users') ? accountIntegrationTests : []) copy(join(core, 'server', 'test'), tests, name + '.test.ts');
  for (const [id, source] of modules) {
    if (existsSync(join(source, 'docs', id + '.md'))) copy(join(source, 'docs'), join(scratch, 'docs'), id + '.md');
    const target = join(server, 'src', id);
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source).filter((name) => name.endsWith('.ts') || ['console.js', 'console.css', 'migrations'].includes(name))) copy(source, target, name);
    if (existsSync(join(source, 'test'))) for (const name of readdirSync(join(source, 'test'))) copy(join(source, 'test'), tests, name);
  }
  // Exercise the source-level service APIs with one module instance shared by the hub and the tests.
  const builtin = join(server, 'src', 'modules', 'builtin.ts');
  const old = 'export const BUILTIN_MODULES: readonly ModuleManifest[] = [BLUEPRINT, VAULT, GRAPH, FEEDBACK, DESIGNS, ASSISTANT];';
  const source = readFileSync(builtin, 'utf8');
  if (!source.includes(old)) throw new Error('CONCLAVE_CORE_DIR must point to the core checkout for this module interface.');
  const ids = [...modules.keys()];
  const imports = ids.map((id, at) => "import extra" + at + " from '../" + id + "/module.js';").join('\n');
  // Each module's console files as the folder loader sets them (consoleFiles in src/modules/registry.ts), on the same instance.
  const consoles = ids.length ? "import { existsSync as moduleFileExists } from 'node:fs';\nimport { consoleFiles as moduleConsoleFiles } from './registry.js';\n" +
    ids.map((id, at) => "Object.assign(extra" + at + ", moduleConsoleFiles(new URL('../" + id + "/', import.meta.url), (name) => moduleFileExists(new URL('../" + id + "/' + name, import.meta.url))));").join('\n') + '\n' : '';
  const expanded = ids.length ? old.replace('];', ', ' + ids.map((_, at) => 'extra' + at).join(', ') + '];') : old;
  writeFileSync(builtin, imports + '\n' + consoles + source.replace(old, expanded));
  const run = spawnSync(process.execPath, [join(server, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...process.argv.slice(3)], { cwd: server, stdio: 'inherit', env: { ...process.env, CONCLAVE_MODULE_SOURCE_DIRS: [...new Set(roots)].join(delimiter) } });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
