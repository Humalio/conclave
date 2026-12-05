import { test } from 'node:test';
import assert from 'node:assert/strict';
import { typedAnswer } from './connector/answerOnly.mjs';

const codex = (value, extra = []) => [
  ...extra,
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } },
  { type: 'turn.completed' },
].map(JSON.stringify).join('\n');

test('requires a completed, well-shaped answer with no intervening tools', () => {
  const answer = { kind: 'answer', answer: ' 42 ' };
  assert.equal(typedAnswer(codex(answer), 'codex'), '42');
  assert.equal(typedAnswer(codex({ kind: 'needs_tools', answer: null }), 'codex'), null);
  assert.equal(typedAnswer(codex(answer, [{ type: 'item.completed', item: { type: 'mcp_tool_call' } }]), 'codex'), null);
  assert.equal(typedAnswer(codex({ ...answer, other: true }), 'codex'), null);
  assert.equal(typedAnswer(JSON.stringify({ structured_output: answer, is_error: false }), 'claude'), '42');
});
