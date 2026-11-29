import { describe, it, expect } from 'vitest';
import { roleWords } from '../src/onboarding/onboarding.js';

describe('role names in words', () => {
  it('roleWords', () => {
    expect(roleWords('head_of_ops')).toBe('Head of ops');
    expect(roleWords('code-reviewer')).toBe('Code reviewer');
    expect(roleWords('writer')).toBe('Writer');
  });
});
