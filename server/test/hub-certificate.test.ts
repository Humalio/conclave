// The hub's check of its own certificate (docs/connector.md, "Certificates"): a real TLS server, the public roots replaced by a
// throwaway CA. A certificate error blocks Add PC; a network failure does not; no redirect is followed; a CA means no check.
import { describe, it, expect, afterEach } from 'vitest';
import https from 'node:https';
import http from 'node:http';
import { HubCertificate, UNVERIFIED_NOTE } from '../src/connector/hubCertificate.js';
// @ts-expect-error plain .mjs test helper
import { testCa } from './test-ca.mjs';

const open: Array<{ close: () => void }> = [];
afterEach(() => { for (const s of open.splice(0)) s.close(); });
function serve(pki: { leafKey: string; leafPem: string }, handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const s = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, handler ?? ((_q, r) => { r.writeHead(200); r.end('ok'); }));
  open.push(s);
  return new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(`https://127.0.0.1:${(s.address() as { port: number }).port}`)));
}

describe('HubCertificate', () => {
  it('a certificate a public root vouches for is public, with its expiry', async () => {
    const pki = testCa(); const url = await serve(pki);
    const c = new HubCertificate({ publicUrl: url, hasCa: () => false, roots: [pki.caPem] });
    const s = await c.refresh();
    expect(s.mode).toBe('public');
    expect(s.valid_to).toBeGreaterThan(Date.now());
  });
  it('a certificate no public root vouches for is untrusted', async () => {
    const pki = testCa(); const url = await serve(pki);
    const c = new HubCertificate({ publicUrl: url, hasCa: () => false, roots: [testCa().caPem] });
    expect((await c.refresh()).mode).toBe('untrusted');
  });
  it('a network failure is unverified with a note, never untrusted', async () => {
    const pki = testCa(); const url = await serve(pki);
    open.splice(0).forEach((s) => s.close());
    const c = new HubCertificate({ publicUrl: url, hasCa: () => false, roots: [pki.caPem] });
    const s = await c.refresh();
    expect(s.mode).toBe('unverified');
    expect(s.note).toBe(UNVERIFIED_NOTE);
  });
  it('a redirect is not followed: the answer is about this address only', async () => {
    const pki = testCa(); let hits = 0;
    const url = await serve(pki, (_q, r) => { hits++; r.writeHead(302, { location: 'https://example.invalid/' }); r.end(); });
    const c = new HubCertificate({ publicUrl: url, hasCa: () => false, roots: [pki.caPem] });
    expect((await c.refresh()).mode).toBe('public');
    expect(hits).toBe(1);
  });
  it('with a CA set the mode is private and nothing is fetched', async () => {
    let probes = 0;
    const c = new HubCertificate({ publicUrl: 'https://hub.example', hasCa: () => true, probe: async () => { probes++; return { ok: true, valid_to: null }; } });
    expect((await c.ensure()).mode).toBe('private');
    expect(probes).toBe(0);
  });
  it('an address that is not HTTPS has no origin to check', async () => {
    const c = new HubCertificate({ publicUrl: 'http://hub.example', hasCa: () => false });
    expect((await c.ensure()).mode).toBe('no_origin');
  });
  it('a good answer is kept for six hours, a bad one is asked again after 30 seconds', async () => {
    let t = 1_000_000, n = 0, good = false;
    const c = new HubCertificate({ publicUrl: 'https://hub.example', hasCa: () => false, now: () => t,
      probe: async () => { n++; return good ? { ok: true, valid_to: null } : { ok: false, cert: true }; } });
    expect((await c.ensure()).mode).toBe('untrusted');
    await c.ensure(); expect(n).toBe(1);
    t += 31_000; good = true;
    expect((await c.ensure()).mode).toBe('public'); expect(n).toBe(2);
    t += 3_600_000; await c.ensure(); expect(n).toBe(2);
    t += 6 * 3_600_000; await c.ensure(); expect(n).toBe(3);
  });
  it('a probe that throws is a network failure', async () => {
    const c = new HubCertificate({ publicUrl: 'https://hub.example', hasCa: () => false, probe: async () => { throw new Error('boom'); } });
    expect((await c.refresh()).mode).toBe('unverified');
  });
});
