/**
 * Audit categories (server/src/audit/categories.ts): every action has one, written by hand for core and declared by each
 * module through `auditEvents`; Audit.event refuses an action with none, so every suite catches a miss. The security flag
 * keeps the set the old name rule picked, and the console's category filter lists the same categories as the hub.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_CATEGORIES, CORE_AUDIT, actionsIn, auditEntry, declareAuditActions, isAuditCategory, securityActions } from '../src/audit/categories.js';
import { auditCategory } from '../src/audit/problems.js';
import { Audit } from '../src/audit/audit.js';
import { auditEventNames, contributionsOf } from '../src/modules/contributions.js';
import { openDb } from '../src/db/db.js';

describe('the core map', () => {
  it('gives every core action a known category', () => {
    const bad = Object.entries(CORE_AUDIT).filter(([, e]) => !isAuditCategory(typeof e === 'string' ? e : e[0]));
    expect(bad).toEqual([]);
    expect(Object.keys(CORE_AUDIT).length).toBeGreaterThan(300);
  });
  it('lists the names built at runtime, one per value they can take', () => {
    for (const a of ['blueprint.archive', 'blueprint.unarchive', 'blueprint.proposal_applied', 'blueprint.proposal_rejected', 'blueprint.proposal_stale',
      'alert.acknowledged', 'alert.closed', 'checkout.cancelled', 'checkout.expired', 'key.reactivate', 'key.suspend', 'key.revoke',
      'vault.file.create', 'vault.file.update', 'vault.file.rename', 'vault.file.delete', 'vault.file.restore', 'pc.folder_approved', 'pc.folder_rejected',
      'task.accept', 'task.discard', 'task.demote', 'task.postpone', 'task.restore', 'task.block', 'task.cancel', 'task.note_read', 'task.share_read',
      'checkout.start_refused', 'team.update_refused', 'blueprint.board_shared',
      ...['running', 'waiting', 'paused_usage', 'needs_approval', 'ended', 'stopped'].map((s) => `connector.wake_${s}`)]) expect(auditEntry(a), a).not.toBeNull();
  });
  it('marks as security exactly what the old name rule did', () => {
    const PREFIXES = ['key', 'auth', 'admin', 'policy', 'access', 'lockdown', 'reset', 'security', 'connector', 'relay', 'audit', 'user', 'assistant'];
    const old = (a: string) => PREFIXES.includes(a.split('.')[0]!) || ['pc.remove', 'project.delete', 'team.delete', 'vault.file.delete'].includes(a);
    expect(Object.keys(CORE_AUDIT).filter((a) => auditEntry(a)!.security !== old(a))).toEqual([]);
    expect(securityActions()).toContain('key.create');
    expect(securityActions()).not.toContain('task.accept');
  });
  it('groups by category, and an action from an older release falls back to the old rule for security only', () => {
    expect(actionsIn(['keys'])).toContain('key.create');
    expect(actionsIn(['keys'])).not.toContain('team.create');
    expect(auditCategory('team.create', false)).toEqual({ category: 'agents', security: false });
    expect(auditCategory('team.create', true)).toEqual({ category: 'agents', security: true });
    expect(auditCategory('reset.something_old', false)).toEqual({ category: null, security: true });
    expect(auditCategory('gone.something_old', false)).toEqual({ category: null, security: false });
  });
});

describe('Audit.event', () => {
  it('refuses an action with no category under test, naming where to add it', () => {
    const audit = new Audit(openDb(':memory:'));
    expect(() => audit.event({ kind: 'system', id: null }, 'nothing.declared_here', null)).toThrow(/nothing\.declared_here has no category.*categories\.ts/);
  });
});

describe('modules', () => {
  it('declare their actions through auditEvents, as a map; a plain list still names events', () => {
    contributionsOf([{ id: 'fake-mod', contributes: { auditEvents: { 'fakemod.made': 'work', 'fakemod.key_given': ['keys', 'security'] } } }]);
    expect(auditEntry('fakemod.made')).toEqual({ category: 'work', security: false });
    expect(auditEntry('fakemod.key_given')).toEqual({ category: 'keys', security: true });
    expect(auditEventNames({ auditEvents: { 'fakemod.made': 'work' } })).toEqual(['fakemod.made']);
    expect(auditEventNames({ auditEvents: ['fake_history_event'] })).toEqual(['fake_history_event']);
    // The same declaration again (a hub built twice in one process) is fine.
    expect(() => declareAuditActions('fake-mod', { 'fakemod.made': 'work' })).not.toThrow();
  });
  it('may not take a core action or one another module declared differently', () => {
    expect(() => declareAuditActions('fake-mod', { 'team.create': 'work' })).toThrow(/core's/);
    expect(() => declareAuditActions('other-mod', { 'fakemod.made': 'vault' })).toThrow(/fake-mod declared/);
  });
});

describe('the console', () => {
  it("offers the hub's categories, in the same order and words", () => {
    const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8');
    const line = /^const AUD_CAT = (\[.*\]);$/m.exec(js);
    expect(line).not.toBeNull();
    expect(JSON.parse(line![1]!.replace(/'/g, '"'))).toEqual([['', 'All'], ...Object.entries(AUDIT_CATEGORIES)]);
  });
});
