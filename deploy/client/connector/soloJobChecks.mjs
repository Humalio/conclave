import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const IMAGE = 'node:26-slim';

function dockerRunner(folder, env) {
  const options = { env, windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 128 * 1024 };
  const exec = (command, args, timeout) => spawnSync(command, args, { ...options, timeout: timeout ?? options.timeout });
  const socket = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  const native = (args, timeout) => exec('docker', ['--host', socket, ...args], timeout);
  if (native(['image', 'inspect', IMAGE]).status === 0) return { folder, run: native };
  if (process.platform !== 'win32') return null;
  const wsl = (args, timeout) => exec('wsl.exe', ['--exec', ...args], timeout);
  const local = wsl(['wslpath', '-a', '-u', folder]);
  const linux = (args, timeout) => wsl(['docker', '--host', 'unix:///var/run/docker.sock', ...args], timeout);
  if (local.status !== 0 || !local.stdout.trim().startsWith('/') || linux(['image', 'inspect', IMAGE]).status !== 0) return null;
  return { folder: local.stdout.trim(), run: linux };
}

/** Run Node's project tests on a disposable, bounded copy. The source and host services are never mounted. */
export function isolatedNodeTests({ scratch, source, edits, env, observe }) {
  const unavailable = { file: 'Node test suite', operation: 'node_test', passed: false, unavailable: true };
  const snapshot = mkdtempSync(join(scratch, 'checks-'));
  chmodSync(snapshot, 0o755);
  const overlay = new Map(edits.map(edit => [edit.path, edit.after]));
  try {
    let count = 0;
    const queue = [''];
    while (queue.length) {
      const dir = queue.shift();
      const { entries, truncated } = JSON.parse(source.list(dir));
      if (truncated || count + entries.length > 200) return unavailable;
      count += entries.length;
      for (const entry of entries) {
        const path = dir ? dir + '/' + entry : entry;
        if (entry.endsWith('/')) queue.push(path.slice(0, -1));
        else {
          const output = join(snapshot, ...path.split('/'));
          const original = source.read(path);
          mkdirSync(dirname(output), { recursive: true, mode: 0o755 });
          writeFileSync(output, overlay.get(path) ?? original, { flag: 'wx', mode: 0o644 });
        }
      }
    }
  } catch (error) { observe?.({ phase: 'snapshot', error }); return unavailable; }
  const docker = dockerRunner(snapshot, env);
  if (!docker || /[,\r\n]/.test(docker.folder)) { observe?.({ phase: 'docker' }); return unavailable; }
  const id = 'conclave-test-' + randomBytes(10).toString('hex');
  try {
    const test = docker.run(['run', '--name', id, '--rm', '--pull', 'never', '--network', 'none', '--read-only',
      '--user', '65534:65534', '--pids-limit', '64', '--cpus', '1', '--memory', '512m', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m',
      '--mount', 'type=bind,src=' + docker.folder + ',dst=/work,readonly', '--workdir', '/work',
      '--entrypoint', 'node', IMAGE, '--test', '--test-reporter=tap'], 30_000);
    const ran = /^# tests [1-9]\d*$/m.test(test.stdout ?? '');
    observe?.({ phase: 'run', status: test.status, stderr: test.stderr, stdout: test.stdout, error: test.error });
    if (!ran) return unavailable;
    return { file: 'Node test suite', operation: 'node_test', passed: test.status === 0 };
  } finally { docker.run(['rm', '-f', id]); }
}
