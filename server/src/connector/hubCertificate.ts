/**
 * The hub's certificate mode (docs/connector.md, "Certificates"). With CA_CERT_FILE set the hub is Private: the prompt
 * pins that CA. Without it the hub is Public when its own address validates against Node's built-in public roots, the
 * trust a browser gives it, and then the prompt carries no --ca. The hub fetches its own PUBLIC_URL at start and every
 * 6 hours (and when Add PC finds no fresh answer), with the roots passed explicitly and the host name checked, so
 * NODE_EXTRA_CA_CERTS and the operating system's store play no part. It never follows a redirect and never turns checking off.
 *
 * Only a certificate error blocks Add PC. A network failure (hairpin NAT, split DNS) leaves the Public prompt with a note: the
 * connector checks the certificate itself and refuses anything that does not validate.
 */
import https from 'node:https';
import tls from 'node:tls';
import { isIP } from 'node:net';

export type CertMode = 'private' | 'public' | 'unverified' | 'untrusted' | 'no_origin';
export interface CertStatus { mode: CertMode; checked_at: number | null; /** When the public certificate expires (ms), when the check saw it. */ valid_to: number | null; /** A fixed sentence for the operator, or null. */ note: string | null }
export type ProbeResult = { ok: true; valid_to: number | null } | { ok: false; cert: boolean };
export type Probe = (url: URL, roots: readonly string[]) => Promise<ProbeResult>;

const CERT_CODES = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REVOKED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH', 'CERT_SIGNATURE_FAILURE', 'INVALID_CA']);
export const UNVERIFIED_NOTE = "The hub could not check its own certificate from where it runs. The PC checks it itself before it sends the code.";
export const EXPIRES_SOON_MS = 14 * 86_400_000;
const SIX_HOURS = 6 * 3_600_000, RETRY_MS = 30_000;

/** The default probe: one TLS handshake to the hub's own address, trusting only `roots`, the host name checked, no redirect followed. */
export const defaultProbe: Probe = (url, roots) => new Promise((resolve) => {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const req = https.request({ host, port: url.port || 443, method: 'HEAD', path: '/health', ca: roots as string[], servername: isIP(host) ? undefined : host, rejectUnauthorized: true,
    minVersion: 'TLSv1.2', agent: false, timeout: 10_000 }, (r) => {
    const c = (r.socket as tls.TLSSocket).getPeerCertificate?.();
    const to = c && c.valid_to ? Date.parse(c.valid_to) : NaN;
    r.resume(); resolve({ ok: true, valid_to: Number.isFinite(to) ? to : null });
  });
  req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  req.on('error', (e: NodeJS.ErrnoException) => resolve({ ok: false, cert: CERT_CODES.has(String(e.code)) }));
  req.end();
});

export class HubCertificate {
  private last: CertStatus | null = null;
  private pending: Promise<CertStatus> | null = null;
  private timer: NodeJS.Timeout | null = null;
  constructor(private o: { publicUrl: string; hasCa: () => boolean; probe?: Probe; roots?: readonly string[]; now?: () => number }) {}
  private now = () => (this.o.now ?? Date.now)();
  private url(): URL | null { try { const u = new URL(this.o.publicUrl); return u.protocol === 'https:' ? u : null; } catch { return null; } }
  /** The last answer without asking again (the pairing step, which is not async). */
  status(): CertStatus {
    if (this.o.hasCa()) return { mode: 'private', checked_at: null, valid_to: null, note: null };
    if (!this.url()) return { mode: 'no_origin', checked_at: null, valid_to: null, note: null };
    return this.last ?? { mode: 'unverified', checked_at: null, valid_to: null, note: null };
  }
  /** Checks now (one check at a time). With a CA set, or no HTTPS address, nothing is fetched. */
  refresh(): Promise<CertStatus> {
    if (this.o.hasCa() || !this.url()) return Promise.resolve(this.status());
    this.pending ??= (async () => {
      const r = await (this.o.probe ?? defaultProbe)(this.url()!, this.o.roots ?? tls.rootCertificates).catch((): ProbeResult => ({ ok: false, cert: false }));
      const at = this.now();
      this.last = r.ok ? { mode: 'public', checked_at: at, valid_to: r.valid_to, note: null }
        : r.cert ? { mode: 'untrusted', checked_at: at, valid_to: null, note: null }
        : { mode: 'unverified', checked_at: at, valid_to: null, note: UNVERIFIED_NOTE };
      return this.last;
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  /** The answer Add PC uses: the last one when it is fresh and good, else a new check (a bad or unclear answer is re-checked after 30 s). */
  async ensure(): Promise<CertStatus> {
    if (this.o.hasCa() || !this.url()) return this.status();
    const l = this.last, age = l?.checked_at != null ? this.now() - l.checked_at : Infinity;
    if (l && ((l.mode === 'public' && age < SIX_HOURS) || (l.mode !== 'public' && age < RETRY_MS))) return l;
    return this.refresh();
  }
  /** At start and every 6 hours. Returns the stop function. */
  start(): () => void {
    void this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, SIX_HOURS);
    this.timer.unref?.();
    return () => { if (this.timer) clearInterval(this.timer); this.timer = null; };
  }
}
