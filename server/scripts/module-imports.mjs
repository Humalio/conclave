// Which core files module code imports (docs/modules.md, "The module API"). A module's source may import core only through
// the module API (src/modules/api.ts) and a module's tests only through the module test API (test/moduleTestApi.ts); both
// may import any module's own files. Used by build-folder-modules.mjs, test-folder-modules.mjs and test/module-imports.test.ts.
// Run on its own: node module-imports.mjs <module source folder>... (exit 1 and one line per import that breaks the rule).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** How a module's source imports the module API: its files sit at server/src/<id>/ when built or tested. */
export const MODULE_API_IMPORT = '../modules/api.js';
/** Where the two surfaces sit in the core tree that a module run lays out (scripts/test-folder-modules.mjs). */
const API = 'server/src/modules/api';
const TEST_API = 'server/test/moduleTestApi';
const CORE_SRC = fileURLToPath(new URL('../src/', import.meta.url));

const SPECIFIERS = [
  /\b(?:import|export)\s+(?:type\s+)?[\w*{}\s,$]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bvi\.(?:mock|doMock|unmock|importActual|importMock)\s*(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g,
];
const CODE = /\.(?:ts|mts|js|mjs)$/;
const bare = (path) => path.replace(/\.(?:ts|mts|js|mjs)$/, '');

/** Every relative import in a file's text: static, type-only, re-exports, dynamic and vi.mock paths. */
export function relativeImports(text) {
  const found = new Set();
  for (const pattern of SPECIFIERS) for (const match of text.matchAll(pattern)) if (match[1].startsWith('.')) found.add(match[1]);
  return [...found];
}

/** The modules in the folders (each sub-folder with a module.ts), by id. */
export function moduleSources(roots) {
  const modules = new Map();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const id of readdirSync(root).sort()) if (existsSync(join(root, id, 'module.ts')) && !modules.has(id)) modules.set(id, join(root, id));
  }
  return modules;
}

const walk = (dir) => readdirSync(dir).flatMap((name) => statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)).map((f) => name + '/' + f) : [name]);

/**
 * The files of the modules in `roots` that break the rule, each with the import and the core file it reaches.
 * Sources are a module's top-level .ts files (laid out at server/src/<id>/); tests are the code files under its test/ folder
 * (laid out at server/test/). console.js is the console's and is not checked here.
 */
export function moduleImportViolations(roots) {
  const modules = moduleSources(roots);
  const files = [];
  for (const [id, dir] of modules) {
    for (const name of readdirSync(dir).sort()) if (name.endsWith('.ts') && statSync(join(dir, name)).isFile()) files.push({ path: join(dir, name), at: `server/src/${id}/${name}` });
    if (existsSync(join(dir, 'test'))) for (const name of walk(join(dir, 'test')).sort()) if (CODE.test(name)) files.push({ path: join(dir, 'test', name), at: `server/test/${name}`, test: true });
  }
  const moduleTests = new Set(files.filter((f) => f.test).map((f) => bare(f.at)));
  // A folder under src that core does not have is a module's, from a module checkout that is not in `roots`.
  const coreSrc = new Set(existsSync(CORE_SRC) ? readdirSync(CORE_SRC) : []);
  const allowed = (target, test) => {
    const [top, src, id] = target.split('/');
    if (top === 'server' && src === 'src' && target.split('/').length > 3 && (modules.has(id) || !coreSrc.has(id))) return true;
    return test ? bare(target) === TEST_API || moduleTests.has(bare(target)) : bare(target) === API;
  };
  const out = [];
  for (const file of files) {
    for (const specifier of relativeImports(readFileSync(file.path, 'utf8'))) {
      const target = posix.normalize(posix.join(posix.dirname(file.at), specifier));
      if (!allowed(target, file.test)) out.push({ file: file.path, specifier, reaches: target, rule: file.test ? 'test' : 'source' });
    }
  }
  return out;
}

/** One line per broken import, for a person reading a failed run. */
export function describeViolations(violations, from = process.cwd()) {
  return violations.map((v) => `${relative(from, v.file)} imports ${v.specifier} (${v.reaches}): ${v.rule === 'test'
    ? 'a module test imports core through ./moduleTestApi.js alone'
    : `a module imports core through ${MODULE_API_IMPORT} alone`}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roots = process.argv.slice(2).map((root) => resolve(root));
  if (!roots.length) { console.error('Usage: node module-imports.mjs <module source folder>...'); process.exit(2); }
  const lines = describeViolations(moduleImportViolations(roots));
  for (const line of lines) console.error(line);
  process.exitCode = lines.length ? 1 : 0;
}
