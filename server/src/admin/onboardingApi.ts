/** Admin routes for onboarding (docs/onboarding.md#admin-api): Add PC, Re-enrol, codes, settings, the one approval, capability. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import type { Keys } from '../keys/keys.js';
import type { Config } from '../config.js';
import type { Onboarding, ApproveIn } from '../onboarding/onboarding.js';
import type { ClientFiles } from '../onboarding/http.js';
import type { Connector } from '../connector/connector.js';
import { KeyError } from '../keys/keys.js';
import { through, type ThroughRelay, type Relays } from '../relay/relays.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PAIRING_MS, caCheck, connectorPrompt, type ConnectorPromptIn } from '../connector/identity.js';
import type { HubCertificate } from '../connector/hubCertificate.js';
import type { ReleaseCache } from '../connector/releaseCache.js';
import type { HubReleases } from '../connector/hubReleases.js';

export interface OnboardingApiDeps { keys: Keys; onboarding: Onboarding; files: ClientFiles; config: Config; connector?: Connector; relays?: Relays; hubCertificate?: HubCertificate; /** The hub's own checked copy of the approved release, fetched from GitHub (null with CONNECTOR_RELEASE_DIR or the fetch off). */ releases?: ReleaseCache | null; /** Signed releases uploaded to the hub: held first, before the folder and the GitHub copy. */ hubReleases?: HubReleases | null }

const folder = z.object({ path: z.string(), access: z.enum(['read', 'write']) });
const role = z.object({ name: z.string(), team_role: z.enum(['coordinator', 'worker', 'reviewer', 'stakeholder', 'curator']), count: z.number().int(), job: z.string(), reviews: z.array(z.string()).optional(), folders: z.array(folder).optional() });
const rule = z.object({ title: z.string(), source: z.string(), text: z.string(), category: z.string().optional(), role: z.enum(['coordinator', 'worker', 'reviewer', 'stakeholder', 'curator']).optional() });
// Bounds are checked by the hub (onboarding.ts), with field-level problems; the schema only fixes the shape.
const requirement = z.object({ kind: z.enum(['fr', 'nfr']), title: z.string(), text: z.string(), category: z.enum(['perf', 'sec', 'rel', 'use', 'ops']).optional(), acs: z.array(z.string()).optional(), module: z.string().optional() });
/** The kept research records; the hub's request rules check each field (docs/onboarding.md#the-request). */
const research = z.object({ lines: z.array(z.record(z.string(), z.unknown())), papers: z.array(z.record(z.string(), z.unknown())) });
const standard = z.object({ key: z.string(), title: z.string().optional(), text: z.string().optional() });
const team = z.object({ name: z.string().optional(), goal: z.string().optional(), delivery_mode: z.enum(['on_demand', 'poll']).optional(), close_on_approve: z.boolean().optional(), coordinator_reviews: z.boolean().optional(),
  lease_minutes: z.number().int().optional(), stall_minutes: z.number().int().optional(), max_review_rounds: z.number().int().optional() });

export function onboardingPairing(d: OnboardingApiDeps) {
  const { onboarding: ob, files, config } = d;
  // "Through relay X": the prompt and the pairing block carry the relay's origin, its CA fingerprint and the release base instead of the hub's.
  const relayOf = (id: string | null | undefined): ThroughRelay | null => {
    if (!id) return null;
    const r = d.relays?.get(id);
    if (!r) throw new KeyError('not_found', 'No such relay.');
    return through(r);
  };
  // The connector's pairing block (docs/connector.md, "Pairing"): the same code, its 30 minutes, the hub check the PC's user
  // types, and the prompt, which never holds the code: it is the same for every PC of the hub (docs/onboarding.md, "The prompt"). When nothing can be pinned both are null and connector_unavailable says why: no_ca (the
  // hub serves no CA certificate) or no_origin (its public URL is not HTTPS). There is no other prompt: a PC joins with the connector.
  // The installer the prompt names: the newest approved version, and its SHA-256 when the hub holds the file, in
  // CONNECTOR_RELEASE_DIR (hashed once per file change) or in the copy it fetched from GitHub. Without the file the prompt names SHA256SUMS of the same release.
  // `held`: the hub holds the installer and the three signed release files of that version, so a prompt through a relay downloads all
  // four from the relay and runs the installer with `--from .` (docs/relay.md, "Updates through the relay").
  const shaSeen = new Map<string, { mtime: number; sha: string }>();
  const installer = () => {
    const version = d.connector?.approvedVersions().at(-1) ?? null;
    let sha: string | null = null, held = false;
    // A release the release script uploaded and the hub checked comes first (docs/connector.md, "Releases on the hub").
    const uploaded = version ? d.hubReleases?.installerSha(version) ?? null : null;
    if (uploaded) { held = true; sha = uploaded; }
    else if (version && config.connectorReleaseDir) {
      const f = join(config.connectorReleaseDir, `conclave-install-${version}.mjs`);
      try {
        if (existsSync(f)) {
          const mtime = statSync(f).mtimeMs, had = shaSeen.get(f);
          sha = had && had.mtime === mtime ? had.sha : createHash('sha256').update(readFileSync(f)).digest('hex');
          shaSeen.set(f, { mtime, sha });
          held = ['.json', '.json.sig', '.bundle'].every((x) => existsSync(join(config.connectorReleaseDir!, `conclave-connector-${version}${x}`)));
        }
      } catch { sha = null; }
    } else if (version && d.releases) {
      // No release folder: the copy the hub fetched from GitHub and checked (docs/connector.md, "The hub fetches the release itself").
      const cur = d.releases.current();
      if (cur?.version === version) { held = true; sha = cur.installerSha; }
    }
    return { version, held, hubCopy: held ? null : d.releases?.refused() ? 'refused' as const : d.releases?.unavailable() ? 'unreachable' as const : null, sha: sha ?? (version ? d.connector?.installerSha(version) ?? null : null) };
  };
  const pairing = (code: string, relay: ThroughRelay | null = null, invite: ConnectorPromptIn['invite'] = null) => {
    const inst = installer();
    // The hub names its own release route only when it holds the files; with no link set, the GitHub release in release-keys.json.
    const own = (u: string | null | undefined) => !!u && /\/connector\/v1\/release\/?$/.test(u);
    const dl = (config.connectorReleaseUrl && (!own(config.connectorReleaseUrl) || inst.held) ? config.connectorReleaseUrl : null) ?? files.releaseBase();
    if (relay) return { pairing: { code, code_expires_at: Date.now() + PAIRING_MS, ca_check: caCheck(relay.ca_sha256), hub_origin: relay.origin, relay: { id: relay.id, name: relay.name, release_base: relay.release_base } },
      connector_prompt: connectorPrompt({ hubUrl: relay.origin, relay: relay.name, caSha256: relay.ca_sha256, version: inst.version, downloadUrl: (inst.held ? relay.release_base : null) ?? dl, installerSha256: inst.sha, hubCopy: inst.hubCopy, invite, hubId: ob.hubInfo().id }), connector_unavailable: null };
    const ca = files.ca(), hub = ob.hubInfo();
    if (!hub.origin) return { pairing: null, connector_prompt: null, connector_unavailable: 'no_origin' as const };
    if (!ca) {
      // No CA_CERT_FILE: a hub whose certificate the public roots accept is Public, and the prompt has no --ca (docs/connector.md, "Certificates").
      // A certificate error means no prompt; a network failure of the hub's own check still gives the Public prompt, with a note.
      const st = d.hubCertificate?.status() ?? { mode: 'untrusted' as const, note: null, valid_to: null };
      if (st.mode !== 'public' && st.mode !== 'unverified') return { pairing: null, connector_prompt: null, connector_unavailable: 'untrusted' as const };
      const inst2 = installer();
      return { pairing: { code, code_expires_at: Date.now() + PAIRING_MS, ca_check: null, hub_origin: hub.origin, trust: 'public' as const, trust_note: st.note },
        connector_prompt: connectorPrompt({ hubUrl: hub.origin, caSha256: null, version: inst2.version, downloadUrl: inst2.held ? `${hub.origin}/connector/v1/release` : dl, installerSha256: inst2.sha, hubCopy: inst2.hubCopy, invite, hubId: ob.hubInfo().id }), connector_unavailable: null };
    }
    return { pairing: { code, code_expires_at: Date.now() + PAIRING_MS, ca_check: caCheck(ca.sha256), hub_origin: hub.origin },
      // A hub with its own CA is trusted by the PC only once it pairs, and a direct prompt never skips the certificate check: GitHub, never the hub's route.
      connector_prompt: connectorPrompt({ hubUrl: hub.origin, caSha256: ca.sha256, version: inst.version, downloadUrl: own(dl) ? files.releaseBase() : dl, installerSha256: inst.sha, hubCopy: inst.hubCopy, invite, hubId: ob.hubInfo().id }), connector_unavailable: null };
  };

  return { relayOf, pairing };
}

export function registerOnboardingApi(api: FastifyInstance, d: OnboardingApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { keys, onboarding: ob, files, config } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  const { relayOf, pairing } = onboardingPairing(d);

  // Add PC: the code appears only in this response (and in Re-enrol's).
  api.post('/api/pcs/add', async (req) => {
    const b = body(z.object({ name: z.string(), description: z.string().max(500).nullable().optional(), relay_id: z.string().nullable().optional(), require_prompt: z.boolean().optional() }), req);
    const relay = relayOf(b.relay_id);
    await d.hubCertificate?.ensure();
    await d.releases?.ensure();
    // The console asks for a prompt: when the hub cannot make one, nothing is created, and the answer says why and how to fix it.
    if (b.require_prompt && !relay) {
      const why = !ob.hubInfo().origin ? 'no_origin' : !files.ca() && (d.hubCertificate?.status().mode ?? 'untrusted') === 'untrusted' ? 'untrusted' : null;
      if (why) throw new KeyError('invalid_state', why === 'untrusted'
        ? "No PC was added: this hub's certificate isn't publicly trusted, so it can't make the prompt. Fix: set CA_CERT_FILE on the hub to your CA's root certificate (docs: getting-started, Certificates) and restart it, or give the hub a certificate from a public authority."
        : "No PC was added: this hub's public address isn't HTTPS, so it can't make the prompt. Fix: set PUBLIC_URL on the hub to its https address and restart it, then add the PC again.");
    }
    if (b.require_prompt && !d.connector?.approvedVersions().length) {
      throw new KeyError('invalid_state', 'No PC was added. The hub needs an approved signed connector release. On a new hub, wait a minute and try again. Otherwise check Work → Home → Needs you for a release to approve, and verify that the hub can reach GitHub Releases.');
    }
    const r = ob.addPc(b.name, b.description ?? null, actor(req));
    // The connector download (null until set), the newest approved version (it names the installer file, null while none is
    // approved) and the pairing block (docs/connector.md, "Add PC").
    return { pc: r.pc, key: { id: r.key.id, label: r.key.label, onboarding_enabled_at: r.key.onboarding_enabled_at }, code: r.code,
      download_url: config.connectorReleaseUrl ?? null, connector_version: d.connector?.approvedVersions().at(-1) ?? null, ...pairing(r.code, relay) };
  });
  api.post('/api/pcs/:id/re-enrol', async (req) => {
    const relay = relayOf(body(z.object({ relay_id: z.string().nullable().optional() }), req).relay_id);
    await d.hubCertificate?.ensure();
    await d.releases?.ensure();
    const r = ob.reEnrol(idOf(req), actor(req));
    d.connector?.endDisconnect(idOf(req), actor(req)); // Re-enrol PC ends a disconnect (docs/connector.md)
    return { pc: r.pc, key: { id: r.key.id, label: r.key.label }, code: r.code, reopened: r.reopened, handover: r.handover, ...pairing(r.code, relay) };
  });
  // Show the prompt again (Add PC's New prompt): a new code, and the old one is void. Only before the PC has paired.
  api.post('/api/pcs/:id/prompt', async (req) => {
    const relay = relayOf(body(z.object({ relay_id: z.string().nullable().optional() }), req).relay_id);
    await d.hubCertificate?.ensure();
    await d.releases?.ensure();
    const r = ob.renewCode(idOf(req), actor(req));
    return { pc: r.pc, code: r.code, download_url: config.connectorReleaseUrl ?? null, connector_version: d.connector?.approvedVersions().at(-1) ?? null, ...pairing(r.code, relay) };
  });
  // "Paired just now" (Needs you): It was me keeps the pairing; Revoke undoes it (docs/onboarding.md#paired-just-now).
  api.get('/api/pairings', async () => ({ pairings: ob.newPairings() }));
  api.post('/api/pairings/:id/keep', async (req) => ob.keepPairing(idOf(req), actor(req)));
  api.post('/api/pairings/:id/revoke', async (req) => ob.revokePairing(idOf(req), actor(req)));
  api.get('/api/onboarding/pcs', async () => ({ pcs: ob.pcStates() }));
  api.get('/api/pcs/:id/enrolment', async (req) => ({ enrolment: ob.enrolment(idOf(req)) }));
  api.delete('/api/pcs/:id/enrolment', async (req) => ob.revokeCode(idOf(req), actor(req)));

  api.get('/api/settings/onboarding', async () => ({ settings: ob.settings() }));
  api.put('/api/settings/onboarding', async (req) => {
    const n = z.number().int().optional();
    const b = body(z.object({ max_roles: n, max_agents: n, max_per_role: n, max_rules: n, max_requirements: n, file_per_hour: n, file_per_day: n }).strict(), req);
    return { settings: ob.setSettings(Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)), actor(req)) };
  });

  api.get('/api/onboarding', async (req) => ({ requests: ob.list((req.query as { status?: string }).status) }));
  api.get('/api/onboarding/:id', async (req) => ob.detail(idOf(req)));
  api.post('/api/onboarding/:id/approve', async (req) => {
    const b = body(z.object({
      version: z.number().int(),
      edits: z.object({ project: z.object({ name: z.string(), existing: z.boolean(), kind: z.enum(['implementation', 'research']).optional(), more_teams: z.boolean().optional() }).optional(), team: team.optional(), roles: z.array(role).optional(), rules: z.array(rule).optional(), requirements: z.array(requirement).optional(), research: research.optional(), standard: z.array(standard).optional() }).optional(),
      agents: z.array(z.object({ slot: z.string(), include: z.boolean().optional(), template_id: z.string().nullable().optional(), bound: z.boolean().optional() })).optional(),
      start_when_set_up: z.boolean().optional(), confirm_root_write: z.boolean().optional(),
      // The owner of the agents the approval creates (docs/authorization.md#agent-owners); omitted: unowned.
      owner_id: z.string().min(1).max(100).nullable().optional(),
    }), req);
    return ob.approve(idOf(req), b as ApproveIn, actor(req)); // research records: checked field by field by the request rules
  });
  api.post('/api/onboarding/:id/needs-changes', async (req) => ob.needsChanges(idOf(req), body(z.object({ note: z.string().min(1).max(500) }), req).note, actor(req)));
  api.post('/api/onboarding/:id/deny', async (req) => ob.deny(idOf(req), body(z.object({ note: z.string().max(500).nullable().optional() }), req).note ?? null, actor(req)));
  api.post('/api/onboarding/:id/cancel', async (req) => ob.cancel(idOf(req), body(z.object({ note: z.string().max(500).nullable().optional() }), req).note ?? null, actor(req)));
  api.post('/api/onboarding/:id/reissue-pickup', async (req) => ob.reissuePickup(idOf(req), actor(req)));
  // The operator sets a team's source after setup, on its Setup card (docs/onboarding.md#setup-progress); checked like the request's.
  api.put('/api/onboarding/:id/source', async (req) => ({ setup: ob.setSource(idOf(req), body(z.object({ source: z.unknown() }).strict(), req).source, actor(req)) }));

  api.put('/api/keys/:id/onboarding', async (req) => ({ key: keys.setOnboarding(idOf(req), true, actor(req)) }));
  api.delete('/api/keys/:id/onboarding', async (req) => ({ key: keys.setOnboarding(idOf(req), false, actor(req)) }));
}
