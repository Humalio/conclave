import { describe, expect, it } from 'vitest';
import { repositoryStatus } from '../public/repository.js';

const reported = { status: 'synced', head: 'a', observed_at: 1700000000000, checkpoint: null };

describe('project repository PC status', () => {
  it('explains a history over the sync limit', () => {
    expect(repositoryStatus({ ...reported, status: 'too_large' }, { head: 'a' }, true)).toEqual(['Too large to sync', 'bad']);
  });

  it('only confirms a reported commit that matches the current shared branch', () => {
    expect(repositoryStatus(reported, { head: 'a' }, true)).toEqual(['Commit synced', 'ok']);
    for (const [report, head] of [[reported, 'b'], [reported, null], [{ ...reported, observed_at: null }, 'a']]) {
      expect(repositoryStatus(report, { head }, true)).toEqual(['Awaiting PC confirmation', 'info']);
    }
  });

  it('distinguishes a saved private draft from local changes that still need confirmation', () => {
    const dirty = { ...reported, status: 'dirty' };
    expect(repositoryStatus(dirty, { checkpoint: 'b' }, true)).toEqual(['Draft awaiting confirmation', 'warn']);
    expect(repositoryStatus({ ...dirty, checkpoint: 'b' }, { checkpoint: 'c' }, true)).toEqual(['Draft awaiting confirmation', 'warn']);
    expect(repositoryStatus({ ...dirty, checkpoint: 'b' }, { checkpoint: 'b' }, true)).toEqual(['Private draft saved', 'ok']);
  });

  it('gives paused, pending restore and conflict states precedence over synced', () => {
    expect(repositoryStatus(reported, { head: 'a' }, false)[0]).toBe('Sync paused');
    expect(repositoryStatus({ ...reported, resume: true }, { head: 'a' }, true)[0]).toBe('Awaiting draft restore');
    expect(repositoryStatus({ ...reported, status: 'diverged' }, { head: 'a' }, true)[1]).toBe('warn');
    expect(repositoryStatus({ ...reported, status: 'error' }, { head: 'a' }, true)[1]).toBe('bad');
  });

  it('surfaces untracked files left on the PC even after a successful sync', () => {
    expect(repositoryStatus({ ...reported, unselected: 2 }, { head: 'a' }, true)).toEqual(['2 files only on PC', 'warn']);
  });
});
