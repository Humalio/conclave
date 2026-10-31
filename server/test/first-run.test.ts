/**
 * What a new user meets first (the clean-machine tester's report, 21 Nov 2026): the sign-in card names the product and says
 * what to do, an empty or wrong sign-in says what went wrong in a sentence, a signed-out start logs no refused call, and an
 * unknown address in a browser shows a "Page not found" page with a link home while the API keeps its JSON 404.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { wantsPage } from '../src/notFound.js';
import { testConfig } from './hub.js';

const read = (...p: string[]) => readFileSync(join(process.cwd(), '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const html = read('server', 'public', 'index.html'), js = read('server', 'public', 'app.js');

describe('the sign-in card', () => {
  const card = html.slice(html.indexOf('<div class="login" id="login"'), html.indexOf('</form>'));
  it('names the product and says in one line how to sign in', () => {
    expect(card).toContain('<h1 class="login-name">Conclave</h1>');
    expect(card).toContain('<p class="login-help">Sign in with the username and password your hub\'s admin gave you.</p>');
    expect(card).toContain('placeholder="Username"');
  });
  it('checks empty fields itself and says what is missing', () => {
    expect(card).toContain('<form id="lf" autocomplete="on" novalidate>');
    const src = js.slice(js.indexOf('const loginMissing = '), js.indexOf('const LOGIN_ERR = '));
    const missing = new Function(`${src}; return loginMissing;`)() as (u: string, p: string, code: string | null) => [string, string] | null;
    expect(missing('', '', null)).toEqual(['Type your username and password.', '#lu']);
    expect(missing('', 'pw', null)).toEqual(['Type your username.', '#lu']);
    expect(missing('ana', '', null)).toEqual(['Type your password.', '#lp']);
    expect(missing('ana', 'pw', '')).toEqual(['Type the 6-digit code from your authenticator app.', '#lt']);
    expect(missing('ana', 'pw', null)).toBeNull();
    expect(missing('ana', 'pw', '123456')).toBeNull();
  });
  it('says a wrong login in a sentence', () => {
    expect(js).toContain("invalid_credentials: 'Wrong username or password.'");
    expect(js).toContain("$('#le').textContent = LOGIN_ERR[er.code] || er.message;");
    expect(js).not.toContain("invalid_credentials: 'Invalid'");
  });
  it('asks whether a session exists before /api/me, so a signed-out start logs no refused call', () => {
    expect(js).toContain("fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json()).then((x) => (x.signed_in ? start() : showLogin()), start);");
  });
});

describe('unknown addresses', () => {
  it('a page only for a browser GET or HEAD outside the API and machine routes', () => {
    const H = 'text/html,application/xhtml+xml,*/*;q=0.8';
    expect(wantsPage('GET', '/nonexistent', H)).toBe(true);
    expect(wantsPage('HEAD', '/login', H)).toBe(true);
    expect(wantsPage('GET', '/robots.txt', H)).toBe(true);
    expect(wantsPage('GET', '/nonexistent', 'application/json')).toBe(false);
    expect(wantsPage('GET', '/nonexistent', undefined)).toBe(false);
    expect(wantsPage('POST', '/nonexistent', H)).toBe(false);
    for (const p of ['/api/nope', '/api', '/mcp/x', '/connector/v1/release', '/bridge/x', '/onboard/install', '/relay/x', '/health/x']) expect(wantsPage('GET', p, H), p).toBe(false);
    expect(wantsPage('GET', '/apis', H)).toBe(true);
  });

  let app: App, base = '';
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahnf-')); mkdirSync(join(dir, 'vault'), { recursive: true });
    app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  });
  afterAll(async () => { await app.close(); });

  it('a browser gets the "Page not found" page with a link home, and the typed path is not echoed', async () => {
    const r = await fetch(`${base}/nonexistent<b>x</b>?q=1`, { headers: { accept: 'text/html,*/*' } });
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    const body = await r.text();
    expect(body).toContain('<title>Page not found · Conclave</title>');
    expect(body).toContain('<a class="btn pri lg" href="/">Go to the Conclave console</a>');
    expect(body).not.toContain('nonexistent');
    expect(body).not.toMatch(/<script/);
  });
  it('the API and other clients keep the JSON 404', async () => {
    for (const [path, accept] of [['/api/nonexistent', 'text/html'], ['/nonexistent', 'application/json'], ['/connector/v1/release', 'text/html']]) {
      const r = await fetch(`${base}${path}`, { headers: { accept } });
      expect(r.status, path).toBe(404);
      expect(await r.json(), path).toEqual({ message: `Route GET:${path} not found`, error: 'Not Found', statusCode: 404 });
    }
  });
  it('the console itself still loads', async () => {
    const r = await fetch(`${base}/`, { headers: { accept: 'text/html' } });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('<h1 class="login-name">Conclave</h1>');
  });
});
