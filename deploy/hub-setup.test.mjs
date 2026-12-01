import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const gitBash = join(process.env.ProgramFiles || 'C:/Program Files', 'Git/bin/bash.exe');
const bash = process.platform === 'win32' ? gitBash : 'bash';
const skip = process.platform === 'win32' && !existsSync(gitBash);
const script = readFileSync(new URL('setup.sh', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'conclave-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['deploy', 'bin', 'my vault']) mkdirSync(join(dir, folder));
  writeFileSync(join(dir, 'deploy/setup.sh'), script);
  writeFileSync(join(dir, 'bin/docker'), `#!/usr/bin/env bash
printf '%s\n' "$*" >> docker.log
case "$*" in
  'compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt')
    printf '%s\n' '-----BEGIN CERTIFICATE-----' 'fixture' '-----END CERTIFICATE-----' ;;
  'info') exit "${'${DOCKER_OFFLINE:-0}'}" ;;
esac
exit 0
`, { mode: 0o755 });
  writeFileSync(join(dir, 'bin/curl'), `#!/usr/bin/env bash
printf '%s\n' "$*" >> curl.log
[[ ! -e curl.offline ]]
`, { mode: 0o755 });
  const command = (...args) => spawnSync(bash, ['-c', 'export PATH="./bin:$PATH"; exec bash deploy/setup.sh "$@"', 'setup-fixture', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 15_000,
  });
  const run = (...args) => command('--vault', 'my vault', '--yes', ...args);
  const read = (file) => readFileSync(join(dir, file), 'utf8');
  return { dir, run, command, read };
}

test('default setup configures same-PC HTTPS and exports the CA before recreating the hub', { skip }, (t) => {
  const { run, read } = fixture(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const env = read('.env');
  assert.match(env, /^PUBLIC_URL=https:\/\/localhost:8443$/m);
  assert.match(env, /^HTTPS_BIND=127\.0\.0\.1$/m);
  assert.match(env, /^COMPOSE_PATH_SEPARATOR=:$/m);
  assert.match(env, /^CA_CERT_FILE=\/data\/hub-ca\.pem$/m);
  assert.doesNotMatch(env, /^ADMIN_PASSWORD=/m);
  assert.match(read('curl.log'), /--cacert data\/hub-ca\.pem .*https:\/\/localhost:8443\/health/);
  const password = read('.env.first-login').match(/^Password: (.+)$/m)[1].trim();
  assert.doesNotMatch(result.stdout, new RegExp(password));
  if (process.platform === 'win32') {
    assert.match(env, /^VAULT_HOST_DIR='[a-z]:\/[^\r\n]+\/my vault'$/im);
    assert.match(env, /^HUB_UID=1000\nHUB_GID=1000$/m);
  }
  assert.match(read('data/hub-ca.pem'), /^-----BEGIN CERTIFICATE-----/);
  const log = read('docker.log');
  assert.ok(log.includes('compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt'));
  assert.ok(log.indexOf('exec -T caddy') < log.indexOf('up -d --force-recreate agent-hub'));
});

test('LAN advertises HTTPS and HTTP-only mode explains why Add PC is unavailable', { skip }, (t) => {
  const lan = fixture(t);
  const result = lan.run('--mode', 'lan', '--host', 'hub.example.internal', '--no-start');
  assert.equal(result.status, 0, result.stderr);
  assert.match(lan.read('.env'), /^PUBLIC_URL=https:\/\/hub\.example\.internal:8443$/m);
  assert.match(lan.read('.env'), /^HTTPS_BIND=0\.0\.0\.0$/m);
  assert.match(result.stdout, /deploy\/setup.sh --resume/);
  const http = fixture(t);
  const httpResult = http.run('--mode', 'http', '--http-port', '8180', '--no-start');
  assert.equal(httpResult.status, 0, httpResult.stderr);
  assert.match(http.read('.env'), /^PUBLIC_URL=http:\/\/localhost:8180$/m);
  assert.doesNotMatch(http.read('.env'), /COMPOSE_FILE|CA_CERT_FILE/);
  assert.match(httpResult.stdout, /Add PC needs HTTPS/);
});

test('a failed external health check can resume without changing the login or hub keys', { skip }, (t) => {
  const { dir, command, read } = fixture(t);
  const offline = join(dir, 'curl.offline');
  writeFileSync(offline, '');
  const first = command('--yes');
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /did not pass the health check/);
  assert.doesNotMatch(first.stdout, /console address passed/);
  const partial = read('.env'), login = read('.env.first-login');
  assert.match(partial, /^ADMIN_PASSWORD=/m);
  assert.match(partial, /^VAULT_HOST_DIR=.*\/vault'$/m);
  assert.notEqual(command('--yes', '--force').status, 0);
  rmSync(offline);
  const resume = command('--resume');
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(read('.env.first-login'), login);
  assert.equal(read('.env'), partial.replace(/^ADMIN_PASSWORD=.*\n/m, ''));
});
