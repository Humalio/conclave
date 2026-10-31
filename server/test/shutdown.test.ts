/**
 * Shutdown: on SIGTERM the hub answers or closes every open long poll and stream at once, stops taking requests,
 * closes the database and exits within 5 seconds (it used to wait for the polls until systemd killed it after 90 s).
 * Runs the real entry point as a child process; Windows has no SIGTERM to deliver, so it is skipped there.
 */
import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_USERNAME, ADMIN_PASSWORD, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(process.platform === 'win32')('SIGTERM', () => {
  it('ends open long polls and streams and exits within 5 seconds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahterm-'));
    mkdirSync(join(dir, 'vault'), { recursive: true });
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: join(dir, 'data'), VAULT_DIR: join(dir, 'vault'), KEY_PEPPER: 'test-pepper', ADMIN_USERNAME, ADMIN_PASSWORD, LOG_LEVEL: 'silent', VAULT_SCAN_SECONDS: '0', VAULT_WATCH: '0', NODE_ENV: 'test' },
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
    try {
      const base = `http://127.0.0.1:${port}`;
      let session: { cookie: string; csrf: string } | undefined;
      for (let i = 0; i < 100 && !session; i++) { try { session = await adminLogin(base); } catch { await new Promise((r) => setTimeout(r, 300)); } }
      expect(session).toBeDefined();
      const api = async (path: string, body: unknown) => (await (await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: session!.cookie, 'x-csrf-token': session!.csrf }, body: JSON.stringify(body) })).json()) as any;
      const pc = (await api('/pcs', { name: 'term-pc' })).pc.id as string;
      const secret = (await api('/keys', { kind: 'app_key', machine_id: pc, app_name: 'claude-code' })).secret as string;
      expect(secret).not.toBe('');
      const auth = { authorization: `Bearer ${secret}` };
      // A long poll and a push stream, both held open by the hub.
      const poll = fetch(`${base}/connector/v1/orders?wait=25`, { headers: auth }).then((r) => r.status, () => 'closed');
      const stream = await fetch(`${base}/connector/v1/stream?installation=termtest1`, { headers: auth });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      const ended = reader.read().then(function next(r): Promise<unknown> | string { return r.done ? 'ended' : reader.read().then(next); }, () => 'ended');
      await new Promise((r) => setTimeout(r, 500));
      const t0 = Date.now();
      child.kill('SIGTERM');
      const code = await exited;
      const took = Date.now() - t0;
      expect(took).toBeLessThan(5000);
      expect(code).toBe(0);
      await Promise.race([poll, new Promise((r) => setTimeout(r, 2000))]); // the poll was answered or cut, not left hanging
      expect(await Promise.race([ended, new Promise((r) => setTimeout(() => r('open'), 2000))])).toBe('ended'); // the stream was closed
    } finally { child.kill('SIGKILL'); }
  });
});
