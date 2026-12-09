/**
 * The Assistant's route tags (docs/assistant.md, "Route tags"): every admin route carries one, so a new route cannot
 * become something the Assistant may call by accident, and each tag has what it promises: Undo for undo, a version check
 * for confirm. Keys, resets, restores and the Assistant's own routes are never.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { ASSISTANT_TAGS, type AssistantTag } from '../src/admin/assistantTags.js';
import { CARD_STATES } from '../src/assistant/cards.js';
import { UNDO_ROUTES } from '../src/assistant/undo.js';
import { testConfig } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: App, routes: string[] = [];
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahtags-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.fastify.ready();
  routes = [...new Set(app.adminRoutes)];
});
afterAll(async () => { await app?.close(); });

const all = (): Record<string, AssistantTag> => ({ ...app.modules.contributions.assistantTags, ...ASSISTANT_TAGS });
const tagged = (t: AssistantTag) => Object.entries(all()).filter(([, v]) => v === t).map(([k]) => k).sort();

describe('every admin route is tagged', () => {
  it('no route is left without an Assistant tag', () => {
    expect(routes.length).toBeGreaterThan(300);
    const tags = all();
    // A new route needs a tag in admin/assistantTags.ts (or its module's contributes.assistantTags): never, unless it is
    // truly safe for the Assistant to read, to change with an Undo, or to put on a card.
    expect(routes.filter((r) => !Object.hasOwn(tags, r))).toEqual([]);
  });
  it('no tag names a route the hub does not have, and none is tagged twice', () => {
    // The three /api/demo routes exist only on a demo hub (admin/demoApi.ts).
    expect(Object.keys(all()).filter((k) => !routes.includes(k) && !k.includes('/api/demo'))).toEqual([]);
    for (const r of Object.keys(all()).filter((k) => k.includes('/api/demo') && !k.startsWith('GET '))) expect(all()[r], r).toBe('never');
    const lists = [Object.keys(ASSISTANT_TAGS), ...app.modules.all.map((m) => Object.keys(m.contributes?.assistantTags ?? {}))].flat();
    expect(lists.filter((k, i) => lists.indexOf(k) !== i)).toEqual([]);
  });
  it('an unknown route is never', () => {
    expect(app.assistant.core.tagOf('POST /api/not-a-route')).toBe('never');
    expect(app.assistant.core.route('POST', '/api/not-a-route').tag).toBe('never');
  });
});

describe('what each tag promises', () => {
  it('every undo route has an Undo, and every Undo belongs to an undo route', () => {
    expect(tagged('undo')).toEqual(Object.keys(UNDO_ROUTES).sort());
  });
  it('every confirm route has a version check, and every check belongs to a confirm route', () => {
    expect(tagged('confirm')).toEqual(Object.keys({ ...CARD_STATES, ...app.modules.contributions.assistantCardStates }).filter((route) => routes.includes(route)).sort());
  });
  it('only GET routes and named POST reads are read', () => {
    for (const k of [...tagged('read'), ...tagged('read_request')]) expect(k.startsWith('GET ') || k.startsWith('POST '), k).toBe(true);
  });
  it('what stays with the operator is a card at most: adopting a suggestion, approving, deleting', () => {
    for (const r of ['POST /api/directive-reports/:id/adopt', 'POST /api/onboarding/:id/approve']) expect(all()[r], r).toBe('confirm');
    // Taking an exemption away is a directive change like any other: held, and undone.
    const deletes = routes.filter((r) => r.startsWith('DELETE ') && r !== 'DELETE /api/directives/:id/exemptions/:exemptionId');
    // Taking a library item off a scope, or giving it back where it was kept off, changes what agents are told: a card.
    for (const r of ['DELETE /api/library/:id/assignments/:assignmentId', 'DELETE /api/library/:id/exemptions/:exemptionId']) expect(all()[r], r).toBe('confirm');
    expect(deletes.filter((r) => all()[r] !== 'confirm' && all()[r] !== 'never')).toEqual([]);
    const ending = routes.filter((r) => r.includes('end-logins'));
    expect(ending.length).toBeGreaterThan(0);
    for (const r of ending) expect(all()[r], r).toBe('never');
  });
  it('keys, sign-in, passwords, resets, restores, modules and the Assistant\'s own routes are never', () => {
    const closed = routes.filter((r) => /^(POST|PUT|PATCH|DELETE) .*(\/keys|\/rotate|\/handover|\/reset|\/restore|\/login|\/totp|\/password|\/setup|\/api\/modules|\/api\/assistant|\/prompt|\/code)/.test(r));
    expect(closed.length).toBeGreaterThan(30);
    // A file restore in the vault is a key-free file change, but it stays the operator's too.
    for (const r of closed) expect(all()[r], r).toBe('never');
    for (const r of routes.filter((x) => x.includes('/api/assistant'))) expect(all()[r], r).toBe('never');
  });
});
