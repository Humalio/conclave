/**
 * Core alone keeps one operator (docs/modules.md#account-provider): `OperatorPeople` opens no route to members, sees
 * nothing for anyone else, refuses every change that needs another person in plain words, and core registers no member
 * board. The two-factor recovery command (docs/getting-started.md#lost-two-factor-device) resets the operator only.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { ModuleRegistry } from '../src/modules/registry.js';
import { NoScope, ONE_OPERATOR, OperatorPeople } from '../src/modules/people.js';
import { resetOperatorTwoFactor } from '../src/setup/resetTwoFactor.js';
import { ADMIN_USERNAME, testConfig } from './hub.js';

async function coreOnly<T>(run: (app: Awaited<ReturnType<typeof buildApp>>) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'ahppl-hub-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const app = await buildApp(testConfig(dir, { modulesDir: undefined }), { modules: new ModuleRegistry([...BUILTIN_MODULES]) });
  try { await app.store.ready; return await run(app); } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
}
const operator = (app: Awaited<ReturnType<typeof buildApp>>) =>
  app.db.prepare('SELECT id FROM admin_users WHERE username=?').get(ADMIN_USERNAME) as { id: string };

describe('core alone: one operator', () => {
  it('uses OperatorPeople, opens no route to members and registers no member board', () => coreOnly((app) => {
    expect(app.users).toBeInstanceOf(OperatorPeople);
    expect(app.users.readyRoutes.size).toBe(0);
    expect(app.fastify.hasRoute({ method: 'GET', url: '/api/projects/:id/board' })).toBe(false);
    expect(app.fastify.hasRoute({ method: 'GET', url: '/api/projects/:id/board/:taskId' })).toBe(false);
  }));

  it('gives anyone a scope that sees nothing', () => coreOnly((app) => {
    const s = app.users.memberScope('usr_orchard', false);
    expect(s).toBeInstanceOf(NoScope);
    expect(s.projects()).toEqual([]);
    expect(s.has('prj_orchard', 'blueprint')).toBe(false);
    expect(s.canSee('Orchard/notes.md')).toBe(false);
    expect(s.canWrite('Orchard/notes.md')).toBe(false);
    expect(s.mayExportFile('Orchard/notes.md')).toBe(false);
    expect(s.reload()).toBeNull();
  }));

  it('refuses a change that needs another person in plain words', () => coreOnly((app) => {
    expect(ONE_OPERATOR).not.toMatch(/provider/i);
    expect(() => app.users.storeFolderDelegation('usr_orchard', 'Orchard', 'read')).toThrow(ONE_OPERATOR);
    // Core alone approves nothing for a team: the operator answers, and a routed act is refused as the operator's.
    expect(app.approvals.isApprover('usr_orchard', 'team_orchard')).toBe(false);
    expect(app.approvals.refusal('Only the operator does this.')).toMatchObject({ code: 'operator_only', status: 403 });
  }));

  it('names the operator by display name, else username, and nobody else', () => coreOnly((app) => {
    const { id } = operator(app);
    expect(app.users.displayName(id)).toBe(ADMIN_USERNAME);
    app.db.prepare("UPDATE admin_users SET display_name='Orchard Keeper' WHERE id=?").run(id);
    expect(app.users.displayName(id)).toBe('Orchard Keeper');
    expect(app.users.displayName('usr_gone')).toBeNull();
  }));
});

describe('two-factor recovery command', () => {
  it('clears the operator’s authenticator and sessions, and records it', () => coreOnly((app) => {
    const { id } = operator(app);
    app.db.prepare("UPDATE admin_users SET totp_secret='JBSWY3DPEHPK3PXP', totp_last_step=1 WHERE id=?").run(id);
    app.db.prepare("INSERT INTO system_settings(key,value,updated_at) VALUES (?,'\"x\"',0)").run(`totp_pending:${id}`);
    app.db.prepare("INSERT INTO admin_sessions(id_hash,admin_id,csrf_token,created_at,last_seen_at,expires_at) VALUES (x'01',?,'c',0,0,?)").run(id, Date.now() + 60_000);
    const before = app.db.prepare('SELECT password_hash FROM admin_users WHERE id=?').get(id);

    expect(resetOperatorTwoFactor(app.db)).toBe(ADMIN_USERNAME);
    expect(app.db.prepare('SELECT totp_secret, totp_last_step FROM admin_users WHERE id=?').get(id)).toEqual({ totp_secret: null, totp_last_step: null });
    expect(app.db.prepare('SELECT password_hash FROM admin_users WHERE id=?').get(id)).toEqual(before);
    expect(app.db.prepare('SELECT COUNT(*) n FROM admin_sessions WHERE admin_id=?').get(id)).toEqual({ n: 0 });
    expect(app.db.prepare('SELECT 1 FROM system_settings WHERE key=?').get(`totp_pending:${id}`)).toBeUndefined();
    expect(app.db.prepare("SELECT target_id FROM audit_events WHERE action='user.totp_reset'").all()).toEqual([{ target_id: id }]);
  }));
});
