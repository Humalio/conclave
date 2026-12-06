/**
 * Onboarding HTTP endpoints (docs/onboarding.md#endpoints): plain HTTPS outside /mcp and /api. Off loopback, plain HTTP
 * is refused with 426, except the public downloads (their hashes, not the transport, make them safe).
 */
import { existsSync, readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { KeyError, StatusError } from '../keys/keys.js';
import { sha256Hex } from '../util/crypto.js';
import type { ReleaseCache } from '../connector/releaseCache.js';
import type { HubReleases } from '../connector/hubReleases.js';
import { OnboardError, MAX_WAIT_S, type Onboarding } from './onboarding.js';

/**
 * The files the hub serves under /onboard/client/: only the restore template, which the checkout fills (checkout/render.ts). A PC
 * joins with the connector, which it installs from its release, so the legacy setup script, helper and prompt are no longer served.
 */
export const CLIENT_FILES = ['restore-prompt.md'] as const;

/** The folders the hub looks in for its client files, in order (the build's dist/client, then the repository's deploy/client). */
const defaultClientDirs = (): string[] => {
  const here = dirname(fileURLToPath(import.meta.url));
  return [join(here, '../client'), join(here, '../../../deploy/client'), join(process.cwd(), '../deploy/client')];
};
/** A client folder holding the connector's release files, which the release watcher needs (connector/release.mjs and connector/release-keys.json). */
export const hasReleaseFiles = (dir: string): boolean => existsSync(join(dir, 'connector', 'release.mjs')) && existsSync(join(dir, 'connector', 'release-keys.json'));

/**
 * The client folder. CLIENT_DIR (explicit) wins when it holds restore-prompt.md. Otherwise the first candidate that also holds the
 * connector release files, so a build that copied only restore-prompt.md into dist/client no longer hides deploy/client; with none
 * complete, the first candidate with restore-prompt.md, as before.
 */
export function findClientDir(explicit?: string, defaults: string[] = defaultClientDirs()): string | null {
  const has = (c: string) => existsSync(join(c, 'restore-prompt.md'));
  if (explicit && has(explicit)) return explicit;
  const found = defaults.filter(has);
  return found.find(hasReleaseFiles) ?? found[0] ?? null;
}

/** One line for the start log: the folder chosen and whether the release keys were found there (null folder: the problem line says so). */
export function clientDirNote(dir: string | null): string | null {
  return dir ? `client folder ${dir}: release keys ${hasReleaseFiles(dir) ? 'found' : 'NOT found (signed connector releases will not be approved by the hub itself; point CLIENT_DIR at a folder holding connector/release.mjs and connector/release-keys.json)'}` : null;
}

/** One line for the log when the client folder is not found (missing, or not readable by the hub user), else null; the hub says it once at start. */
export function clientDirProblem(dir: string | null): string | null {
  return dir ? null : 'client folder not found or not readable by the hub user: the restore prompt is not served and signed connector releases are not found. Check that deploy/client exists and that its folders can be entered by the hub user (a deploy folder of mode 711, the client folder 755).';
}

/** Client files and the hub's CA certificate, read from disk on each call (small; an upgrade needs no restart). Line ends are LF. */
export class ClientFiles {
  constructor(private readonly dir: string | null, private readonly caFile?: string) {}
  file(name: string): { text: string; sha256: string } | null {
    if (!this.dir || !(CLIENT_FILES as readonly string[]).includes(name)) return null;
    const p = join(this.dir, name);
    if (!existsSync(p)) return null;
    const text = readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    return { text, sha256: sha256Hex(text) };
  }
  manifest(): Record<string, { sha256: string; bytes: number } | null> {
    const out: Record<string, { sha256: string; bytes: number } | null> = {};
    for (const n of CLIENT_FILES) { const f = this.file(n); out[n] = f ? { sha256: f.sha256, bytes: Buffer.byteLength(f.text) } : null; }
    return out;
  }
  /** The CA certificate (PEM) and its SHA-256 fingerprint: lowercase hex of the DER, as X509Certificate.fingerprint256. */
  ca(): { pem: string; sha256: string } | null {
    if (!this.caFile || !existsSync(this.caFile)) return null;
    const pem = readFileSync(this.caFile, 'utf8');
    try { return { pem, sha256: new X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase() }; } catch { return null; }
  }
  /** The GitHub release address the connector's release keys name (`release_base` in connector/release-keys.json, public), or null. */
  releaseBase(): string | null {
    if (!this.dir) return null;
    try {
      const b = (JSON.parse(readFileSync(join(this.dir, 'connector', 'release-keys.json'), 'utf8')) as { release_base?: unknown }).release_base;
      return typeof b === 'string' && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download$/.test(b) ? b : null;
    } catch { return null; }
  }
}

const STATUS: Record<string, number> = {
  invalid_argument: 400, contains_key: 400, unauthorized: 401, invalid_pairing_code: 401, capability_off: 403, suspended: 403, not_found: 404, denied: 404,
  conflict: 409, invalid_state: 409, checkout_open: 409, handout_changed: 409, scan_pending: 409, pack_pending: 409, connector_outdated: 410, lockdown: 423, upgrade_required: 426, rate_limited: 429,
};

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');

/** A hub without CA_CERT_FILE is paired in Public mode: the PC's hub_ca_sha256 must say so (docs/connector.md, "Certificates"). */
export const PUBLIC_CA = 'public';
export const bearer = (req: FastifyRequest) => { const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? '')); return m ? m[1]! : null; };

export function securedOnboardingRoute(f: FastifyInstance) {
  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof KeyError) {
      const extra = e.extra ?? {};
      if (typeof extra.retry_after_s === 'number') reply.header('retry-after', String(extra.retry_after_s));
      if (e.code === 'unauthorized') reply.header('www-authenticate', 'Bearer');
      // A module's refusal (StatusError) carries its own status.
      return reply.code(e instanceof StatusError ? e.status : STATUS[e.code] ?? 400).send({ error: e.code, message: e.message, ...extra });
    }
    throw e;
  };
  /** Enrolment, requests and pickup carry secrets or authority: HTTPS only, off loopback. */
  const httpsOnly = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (req.protocol === 'https' || isLoopback(req.ip)) return true;
    void reply.code(426).header('upgrade', 'TLS/1.2, HTTP/1.1').header('connection', 'Upgrade').send({ error: 'upgrade_required', message: 'Use the hub\'s HTTPS URL; plain HTTP is refused for onboarding.' });
    return false;
  };
  return (method: 'get' | 'post' | 'put', path: string, fn: (req: FastifyRequest) => unknown) => {
    f[method](path, async (req, reply) => {
      if (!httpsOnly(req, reply)) return reply;
      try { return await fn(req); } catch (e) { return send(reply, e); }
    });
  };
}

export function registerOnboarding(f: FastifyInstance, ob: Onboarding, files: ClientFiles, releaseDir?: string, releases?: ReleaseCache | null, modules?: import('../modules/registry.js').ModuleRegistry, uploaded?: HubReleases | null): void {
  const route = securedOnboardingRoute(f);
  const obj = (b: unknown) => (b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : {});

  route('post', '/onboard/module-request', (req) => {
    const client = ob.authApp(bearer(req), req.ip), body = obj(req.body);
    if (typeof body.kind !== 'string' || !/^[a-z][a-z0-9_]{0,59}$/.test(body.kind)
        || typeof body.record !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(body.record)) {
      throw new KeyError('invalid_argument', 'Provide a request kind and record.');
    }
    const matches = modules?.enabled().flatMap((module) => {
      const handlers = module.contributes?.onboardingRequests;
      return handlers && Object.hasOwn(handlers, body.kind as string) ? [handlers[body.kind as string]!] : [];
    }) ?? [];
    if (matches.length !== 1) throw new KeyError('not_found', 'This request is unavailable.');
    return matches[0]!(client, body.record, req.ip, ob);
  });
  // ── public downloads (also on the LAN plain-HTTP port) ──
  f.get('/onboard/client/manifest', async () => ({ files: files.manifest(), ca_sha256: files.ca()?.sha256 ?? null }));
  f.get('/onboard/client/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name, file = files.file(name);
    if (!file) return reply.code(404).send({ error: 'not_found', message: 'No such client file on this hub.' });
    const type = name.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/javascript; charset=utf-8';
    return reply.type(type).header('x-content-sha256', file.sha256).send(file.text);
  });
  f.get('/onboard/ca.crt', async (_req, reply) => {
    const ca = files.ca();
    if (!ca) return reply.code(404).send({ error: 'not_found', message: 'No CA certificate is configured on this hub (CA_CERT_FILE).' });
    return reply.type('application/x-pem-file').header('x-ca-sha256', ca.sha256).send(ca.pem);
  });

  // ── signed connector releases, for PCs behind a relay (docs/relay.md) ──
  // Public files, like the GitHub release assets they copy: the connector checks the signature and the hashes itself, so the transport proves nothing.
  f.get('/connector/v1/release/:tag/:name', async (req, reply) => {
    const { tag, name } = req.params as { tag: string; name: string };
    const none = () => reply.code(404).send({ error: 'not_found', message: 'No such release file on this hub.' });
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag)) return none();
    // A release the release script uploaded and the hub checked is served first, as it was uploaded, byte for byte
    // (docs/connector.md, "Releases on the hub"); with it, no GitHub release is needed.
    const own = uploaded ? await uploaded.file(tag, name) : null;
    if (own) {
      const type = name === 'SHA256SUMS' ? 'text/plain; charset=utf-8' : name.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
      return reply.type(type).header('cache-control', 'public, max-age=300').send(own);
    }
    // No release folder: the hub's own checked copy of the approved version, fetched from GitHub on first ask (docs/connector.md, "The hub fetches the release itself").
    if (!releaseDir && releases) {
      const version = releases.approved();
      const wanted = version ? [`conclave-install-${version}.mjs`, `conclave-connector-${version}.json`, `conclave-connector-${version}.json.sig`, `conclave-connector-${version}.bundle`, 'SHA256SUMS'] : [];
      if (!version || tag !== `connector-v${version}` || !wanted.includes(name)) return none();
      const held = await releases.ensure();
      if (!held) {
        if (releases.refused()) return reply.code(503).send({ error: 'release_refused', message: `The hub checked connector release ${version} from GitHub and refused it, so it does not serve it. The hub's alert says why.` });
        if (releases.unavailable()) return reply.code(503).header('retry-after', '60').send({ error: 'release_unavailable', message: `The hub could not get connector release ${version} from GitHub just now.` });
        return none();
      }
      const body = readFileSync(join(held.dir, name));
      const type = name === 'SHA256SUMS' ? 'text/plain; charset=utf-8' : name.endsWith('.mjs') ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
      return reply.type(type).header('cache-control', 'public, max-age=300').send(body);
    }
    if (!releaseDir) return none();
    // The installer and SHA256SUMS, so a PC that reaches only a relay can install (docs/connector.md, "The installer through the hub").
    // The installer only under its own version's tag; the folder's one SHA256SUMS (the newest release's) only under a tag whose installer it lists.
    const tagged = /^connector-v([0-9][0-9A-Za-z.+-]{0,40})$/.exec(tag)?.[1] ?? null;
    const isInstaller = tagged !== null && name === `conclave-install-${tagged}.mjs`;
    const ok = isInstaller || name === 'SHA256SUMS' || /^conclave-connector-[A-Za-z0-9][A-Za-z0-9._+-]{0,60}\.(bundle|json|json\.sig)$/.test(name);
    const p = ok ? join(releaseDir, name) : null;
    if (!p || !existsSync(p)) return none();
    const body = readFileSync(p);
    if (name === 'SHA256SUMS') {
      const want = tagged ? `conclave-install-${tagged}.mjs` : null;
      if (!want || !body.toString('utf8').split(/\r?\n/).some((l) => /^[0-9a-f]{64} [ *]?(.+)$/.exec(l.trim())?.[1] === want)) return none();
      return reply.type('text/plain; charset=utf-8').header('cache-control', 'public, max-age=300').send(body);
    }
    return reply.type(isInstaller ? 'text/javascript; charset=utf-8' : 'application/octet-stream').header('cache-control', 'public, max-age=300').send(body);
  });

  // ── enrolment (the code) ──
  // The code may come in the x-conclave-enrol-code header (the legacy setup script), never in a URL.
  route('post', '/onboard/enrol', (req) => { const b = obj(req.body), h = req.headers['x-conclave-enrol-code']; return ob.enrol((b.code ?? (typeof h === 'string' ? h : undefined)) as string, b.nonce as string, req.ip); });
  route('post', '/onboard/enrol/confirm', (req) => ob.enrolConfirm(obj(req.body).nonce as string, req.ip));

  // ── connector pairing (docs/connector.md, "Pairing"): no key; the code is bound to this hub's id, origin and CA ──
  // Through a registered relay (its secret was verified for this request) the hub the PC pins is the relay: its origin and its CA.
  const pinned = (req: FastifyRequest) => req.relay ? { ...ob.hubInfo(), origin: req.relay.origin, caSha256: req.relay.ca_sha256 } : { ...ob.hubInfo(), caSha256: files.ca()?.sha256 ?? PUBLIC_CA };
  route('get', '/connector/v1/hub', (req) => { const h = pinned(req); return { hub_id: h.id, origin: h.origin }; });
  route('post', '/connector/v1/pair', (req) => { const b = obj(req.body); return ob.pair(b.pairing_code, { origin: b.hub_origin, caSha256: b.hub_ca_sha256 }, pinned(req), req.ip, { version: b.version, platform: b.platform }); });

  // ── requests (the PC key) ──
  route('post', '/onboard/requests', (req) => ob.file(ob.authApp(bearer(req), req.ip), req.body));
  // After pairing (app key): what the agent may ask about, and a linked PC's pre-approved join (docs/onboarding.md#the-prompt).
  route('get', '/onboard/choices', (req) => ob.choices(ob.authApp(bearer(req), req.ip)));
  route('get', '/onboard/requests', (req) => ({ requests: ob.pending(ob.authApp(bearer(req), req.ip)) }));
  route('get', '/onboard/requests/:id', async (req) => {
    const app = ob.authApp(bearer(req), req.ip);
    const q = obj(req.query);
    const w = q.wait_s === undefined ? 0 : Number(q.wait_s), v = q.version === undefined ? undefined : Number(q.version);
    if (!Number.isFinite(w) || w < 0 || w > MAX_WAIT_S) throw new OnboardError('invalid_argument', `wait_s: 0 to ${MAX_WAIT_S}`);
    return ob.status(app, (req.params as { id: string }).id, w, Number.isInteger(v) ? v : undefined);
  });
  route('put', '/onboard/requests/:id', (req) => {
    const app = ob.authApp(bearer(req), req.ip);
    const { version, ...rest } = obj(req.body);
    return ob.amend(app, (req.params as { id: string }).id, version, rest);
  });
  // The restore's config scan of each folder, before pickup (docs/checkout.md §6 step 4).
  route('post', '/onboard/requests/:id/scan', (req) => ob.reportScan(ob.authApp(bearer(req), req.ip), (req.params as { id: string }).id, req.body));
  route('post', '/onboard/requests/:id/withdraw', (req) => ob.withdraw(ob.authApp(bearer(req), req.ip), (req.params as { id: string }).id));

  // ── pickup ──
  route('post', '/onboard/pickup', (req) => {
    const b = obj(req.body);
    return ob.pickup(ob.authApp(bearer(req), req.ip), b.request_id as string, req.ip, b.destination_approval);
  });
  // Key pickup codes and the Codex wake's key collection ended with the key handover (docs/onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc).
  for (const p of ['/onboard/key-pickup', '/onboard/key-collect/poll', '/onboard/key-collect/confirm']) route('post', p, (req) => { ob.authApp(bearer(req), req.ip); return ob.keyRouteGone(); });
  // The invite redeem of connector 1.0.8 and older, now a module request above: the answer says to update the connector.
  route('post', '/onboard/invites/:id/redeem', (req) => { ob.authApp(bearer(req), req.ip); return ob.redeemRouteGone(); });
  route('post', '/onboard/pickup/confirm', (req) => { const b = obj(req.body); return ob.confirm(ob.authApp(bearer(req), req.ip), b.pickup_id as string, b.written, b.transport, req.ip); });
}
