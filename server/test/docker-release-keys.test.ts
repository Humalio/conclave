/**
 * A hub installed with Docker finds the connector's public release keys by itself. The image holds only the build's dist/ (no
 * deploy/ folder), so the build step must put the release check and the keys into dist/client. The layout below is the Dockerfile's:
 * the build works in app/ with deploy/client beside it, and the run image keeps app/dist alone.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { clientDirNote, clientDirProblem, findClientDir, hasReleaseFiles } from '../src/onboarding/http.js';
import { ReleaseWatch } from '../src/connector/releaseWatch.js';

const server = process.cwd(), repo = join(server, '..');
const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

/** The run image's client folder, after the build step ran as in the Dockerfile and deploy/ stayed behind in the build stage. */
function image(): string {
  const root = mkdtempSync(join(tmpdir(), 'ahdk-')), app = join(root, 'app');
  made.push(root);
  mkdirSync(join(app, 'src', 'db', 'migrations'), { recursive: true });
  cpSync(join(repo, 'deploy', 'client'), join(root, 'deploy', 'client'), { recursive: true });
  // The build step checks the migrations with the compiled database code first; that check has its own tests, so it is stood in for here.
  mkdirSync(join(app, 'dist', 'db'), { recursive: true });
  writeFileSync(join(app, 'dist', 'db', 'db.js'), 'export const validateCoreMigrations = () => {};');
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  cpSync(join(server, 'scripts', 'copy-assets.mjs'), join(app, 'scripts', 'copy-assets.mjs'));
  execFileSync(process.execPath, [join(app, 'scripts', 'copy-assets.mjs')], { cwd: app });
  rmSync(join(root, 'deploy'), { recursive: true, force: true });
  return join(app, 'dist', 'client');
}
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)).replace(/\\/g, '/')).sort();

describe('a Docker install finds the release keys', () => {
  it('the Dockerfile builds with deploy/client at hand and ships dist/, with no CLIENT_DIR to set', () => {
    const docker = readFileSync(join(repo, 'Dockerfile'), 'utf8');
    expect(docker).toContain('COPY deploy/client /deploy/client');
    expect(docker).toContain('COPY --from=build /app/dist ./dist');
    expect(docker).not.toContain('CLIENT_DIR');
    expect(readFileSync(join(repo, '.dockerignore'), 'utf8')).toMatch(/^!deploy\/client\r?$/m);
  });

  it('the image holds the release check and the public keys, and nothing else of deploy/client', () => {
    expect(files(image())).toEqual(['connector/release-keys.json', 'connector/release.mjs', 'restore-prompt.md']);
  });

  it('a fresh start chooses that folder and has no warning about it', () => {
    const dist = image();
    const dir = findClientDir(undefined, [dist]);
    expect(dir).toBe(dist);
    expect(hasReleaseFiles(dist)).toBe(true);
    expect(clientDirNote(dir)).toBe(`client folder ${dist}: release keys found`);
    expect(clientDirProblem(dir)).toBeNull();
  });

  it('with no Releases link set, the hub checks the page the shipped keys name, and logs nothing', async () => {
    const asked: string[] = [], logged: string[] = [];
    // An empty listing: the database, the connector registry and the audit log are never reached.
    const watch = new ReleaseWatch({
      db: {} as never, connector: {} as never, audit: {} as never, clientDir: image(), log: (m) => logged.push(m),
      fetch: async (url) => { asked.push(url); return { status: 200, headers: { get: () => null }, text: async () => '[]' }; },
    });
    expect(await watch.check()).toEqual({ seen: 0, approved: [], waiting: [], rejected: [] });
    expect(asked).toEqual([expect.stringMatching(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\?/)]);
    expect(logged).toEqual([]);
  });
});
