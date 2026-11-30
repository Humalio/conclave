// Every way a chat or a woken run can lose the hub has one entry (faults.mjs): who must act, whether a chat retries by itself, and that no
// fault needs a restart unless it says why. This file breaks each reason and checks that it explains itself in plain words, and that the
// ones a person never has to act on recover. docs/connector.md, "When a chat or a run loses the hub", lists the same codes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REASONS, PLAIN, plain } from './connector/reasons.mjs';
import { ORDER_REASONS } from './connector/orders.mjs';
import { FAULTS, CHAT_FAULTS, WAKE_FAULTS, missingFaults, retryable, say } from './connector/faults.mjs';
import { speakUp, WAITING } from './connector/mcpserver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DOC = readFileSync(join(here, '..', '..', 'docs', 'connector.md'), 'utf8');
const FIXES = new Set(['self', 'click', 'run', 'person', 'none']);
const assertPlain = (s) => {
  assert.match(s, /^[^.!?]+\.$/, `one sentence: ${s}`);
  assert.doesNotMatch(s, /MCP|\/mcp|Reconnect\b|time(d)?[ -]?out|server|token|broker|Run:|conclave (check|setup|repair|service|migrate)|[`_]/, s);
};

describe('every reason has an entry, a plain sentence and a place in the docs', () => {
  test('no reason in reasons.mjs or orders.mjs is missing from faults.mjs, and no entry is left without a reason', () => {
    assert.deepEqual(missingFaults(), []);
    const known = new Set([...Object.keys(REASONS), ...Object.keys(ORDER_REASONS)]);
    assert.deepEqual(Object.keys(FAULTS).filter((c) => !known.has(c)), []);
    assert.deepEqual(Object.keys(CHAT_FAULTS).filter((c) => !REASONS[c]), []);
    assert.deepEqual(Object.keys(WAKE_FAULTS).filter((c) => !ORDER_REASONS[c]), []);
  });
  for (const code of Object.keys(FAULTS)) {
    test(`${code}: one plain sentence, one thing to do, no restart`, () => {
      const f = FAULTS[code], s = say(code);
      assert.ok(FIXES.has(f.fix), 'a known kind of fix');
      assert.ok(s.length >= 20 && s.length <= 700, 'a sentence, not a code or an essay');
      assert.ok(!/[A-Z_]{4,}_[A-Z_]+/.test(s), 'no constant name in it');
      assert.ok(!/(sk|ah)_[a-z]*_?[A-Za-z0-9]{12,}/.test(s), 'no key in it');
      if (f.fix === 'run') assert.match(s, /Run: conclave |run conclave |conclave (migrate|repair|check|register)|Run: /i, 'a fix by a command names the command');
      if (f.restart) assert.ok(f.why_restart, 'a restart needs its reason in the entry');
      assert.ok(DOC.includes('`' + code + '`'), 'listed in docs/connector.md');
    });
  }
  test('only entry_stale asks for a new chat start, and says why; nothing needs a restart of the connector', () => {
    assert.deepEqual(Object.entries(FAULTS).filter(([, f]) => f.restart).map(([c]) => c), []);
    assert.ok(CHAT_FAULTS.entry_stale.why_restart);
  });
});

describe('a chat that cannot sign in answers, and asks again where that can help', () => {
  for (const code of Object.keys(CHAT_FAULTS)) {
    test(`${code}: a session still gets its one status tool and the sentence`, () => {
      const init = speakUp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, code);
      assert.equal(init.result.serverInfo.name, 'conclave');
      const tools = speakUp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, code).result.tools;
      assert.deepEqual(tools.map((t) => t.name), ['conclave_status']);
      const call = speakUp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'conclave_status' } }, code);
      assert.equal(call.result.isError, true);
      assert.equal(call.result.content[0].text, plain(code));
      assert.equal(call.result.structuredContent.reason, code);
      assertPlain(plain(code));
    });
  }
  test('every sentence a chat can show is one sentence a person understands: nothing about commands, servers or timing', () => {
    for (const s of Object.values(PLAIN)) assertPlain(s);
    for (const c of ['connecting', 'connector_not_running', 'hub_unreachable']) assert.equal(plain(c), 'Conclave is reconnecting; try again in a minute.', c);
  });
  test('the reasons the PC user clears with one click are the ones the session promises to recover from', () => {
    for (const c of WAITING) assert.ok(retryable(c), `${c} retries`);
    for (const c of Object.keys(CHAT_FAULTS)) if (CHAT_FAULTS[c].fix === 'click') assert.ok(retryable(c), `${c} retries`);
  });
  test('a reason the chat cannot clear by itself and that only a restart of the machine fixes is not marked as retrying', () => {
    for (const c of ['ca_changed', 'ca_bundle', 'not_https', 'keyfile_unsafe']) assert.equal(retryable(c), false, c);
  });
});
