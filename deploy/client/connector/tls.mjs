/**
 * How the connector trusts a hub's certificate: one helper, used by pairing, REST, the live link, vault sync and the key
 * service (docs/connector.md, "Certificates").
 *
 * - Private: the hub's own CA, one PEM certificate pinned by its SHA-256 (the prompt's --ca check). Only that CA is trusted.
 * - Public: the prompt carried no --ca, so the hub's address must validate against Node's built-in public roots
 *   (`tls.rootCertificates`), the trust a browser gives the hub. The roots are passed explicitly, so neither
 *   NODE_EXTRA_CA_CERTS nor the operating system's store counts: a root planted on the PC is not a public root.
 *
 * The mode is fixed at pairing and stored as the section's `ca_sha256`: a 64-hex fingerprint (Private) or the marker
 * `public` with no `ca_pem` (Public). A Private section never matches a Public one. `rejectUnauthorized` is never false
 * and the host name is always checked.
 */
import https from 'node:https';
import tls from 'node:tls';

export const PUBLIC_CA = 'public';
/** A section's CA identity: a SHA-256 fingerprint or the Public marker. */
export const CA_ID_RE = /^(?:[0-9a-f]{64}|public)$/;
export const isPublic = (caSha256OrSection) => (typeof caSha256OrSection === 'object' && caSha256OrSection !== null ? caSha256OrSection.ca_sha256 : caSha256OrSection) === PUBLIC_CA;

let roots = tls.rootCertificates;
/** The public roots: Node's bundled Mozilla set, nothing from the PC. */
export const publicRoots = () => roots;
/** Tests only: stands in for the public roots, so a test CA can play one. Called with nothing, it restores them. */
export function setPublicRootsForTest(pems) { roots = pems ?? tls.rootCertificates; publicAgentCache = null; }

let publicAgentCache = null;
/** The one agent for Public mode (a shared agent keeps the parsed roots). */
export const publicAgent = () => (publicAgentCache ??= new https.Agent(agentOptions(roots)));
/** Connection options for a trust list: the same TLS floor and checks in both modes. */
export const agentOptions = (ca) => ({ ca, keepAlive: false, minVersion: 'TLSv1.2', rejectUnauthorized: true });
