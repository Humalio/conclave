import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { typedAnswer, typedAnswerOutcome } from './connector/answerOnly.mjs';
import { addDestination } from './connector/destinations.mjs';
import { runSoloJob } from './connector/soloJob.mjs';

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

test('preserves structured requests for tools and clarification for a disposable job', () => {
  assert.deepEqual(typedAnswerOutcome(codex({ kind: 'needs_tools', answer: null }), 'codex'), { kind: 'needs_tools' });
  const clarification = codex({ kind: 'needs_clarification', answer: '  Which project should I inspect? ' });
  assert.deepEqual(typedAnswerOutcome(clarification, 'codex'), { kind: 'needs_clarification', question: 'Which project should I inspect?' });
  assert.equal(typedAnswer(clarification, 'codex'), null);
  assert.equal(typedAnswerOutcome(codex({ kind: 'needs_clarification', answer: 'a'.repeat(501) }), 'codex'), null);
});

test('a started Codex text turn gets one retry and a duplicate delivery replays the saved result', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-text-retry-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 }));
  const home = join(root, 'connector'), marker = join(root, 'first-launch');
  const { destination } = addDestination(home, root, 'Fixture workspace');
  const messages = [];
  const plan = { job_id: 'job_text_retry_fixture', operation: 'solo_start', client: 'codex', work_kind: 'answer',
    destination_id: destination.id, approval: destination.approval, brief: 'Give the result.' };
  const code = `const fs=require('node:fs');
    if (!fs.existsSync(process.argv[1])) {
      fs.writeFileSync(process.argv[1],'started'); console.log(JSON.stringify({type:'thread.started'}));
    } else console.log(${JSON.stringify(codex({ kind: 'answer', answer: '42' }))});`;
  const order = { home, hubKey: 'fixture', orderId: 'pca_text_retry_fixture', plan, allowCleanup: () => true,
    log: message => messages.push(message), program: () => ({ file: process.execPath, prefix: ['-e', code, '--', marker] }) };
  const finished = await runSoloJob(order);
  assert.equal(existsSync(marker), true);
  assert.deepEqual(finished, { state: 'done', result: { answer: '42' } });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /exited before a result \(code 0, last event thread\.started\)/);
  assert.deepEqual(await runSoloJob({ ...order, program: () => assert.fail('completed receipt was available') }), finished);
});

test('a text job interrupted before the result resumes the same order', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-text-interrupt-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 }));
  const home = join(root, 'connector');
  const { destination } = addDestination(home, root, 'Fixture workspace');
  const plan = { job_id: 'job_text_interrupt_fixture', operation: 'solo_start', client: 'claude', work_kind: 'answer',
    destination_id: destination.id, approval: destination.approval, brief: 'Give the result.' };
  const stop = new AbortController();
  const order = { home, hubKey: 'fixture', orderId: 'pca_text_interrupt_fixture', plan, allowCleanup: () => true, program: () => ({}) };
  assert.equal((await runSoloJob({ ...order, signal: stop.signal, run: async () => { stop.abort(); return null; } })).state, 'wait');
  assert.deepEqual(await runSoloJob({ ...order, run: async () => ({ kind: 'answer', answer: '42' }) }), { state: 'done', result: { answer: '42' } });
});
