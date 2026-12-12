/**
 * The hub and the connector each keep a list of the items a delivery order may carry (docs/connector.md, "Delivery
 * orders"). A connector before 1.0.11 refuses a whole order with one kind it does not know, so every kind the hub sends it
 * must be on the connector's lists, with words of its own for the prompt line and for the wake: an update request and a request
 * for more detail go to it as the known kind NOTICE_WIRE names. From 1.0.11 the connector knows them, and a kind it does not
 * know yet still wakes the agent, in general words.
 */
import { describe, it, expect } from 'vitest';
import { validateOrder } from '../../deploy/client/connector/orders.mjs';
import { NOTICE_WORDS, deliveryLine } from '../../deploy/client/connector/deliveries.mjs';
import { promptFor } from '../../deploy/client/connector/wake.mjs';
import { NOTICE_MIN_VERSION, NOTICE_WIRE, NOTICE_NATIVE_FROM } from '../src/connector/connector.js';
import { CONNECTOR_VERSION } from '../../deploy/client/connector/version.mjs';
import { ALL_TURN_NOTICES as TURN_NOTICES } from './builtins.js';
import { compareVersions } from '../src/version.js';

const order = (notice: string) => ({ id: 'pca_notice00001', kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice, task: 'task_x1' }] } });

describe('every item the hub puts into a delivery order, the connector knows', () => {
  it.each([...TURN_NOTICES, 'message'])('%s is accepted and has its own words', (notice) => {
    expect(validateOrder(order(notice)).ok).toBe(true);
    expect(deliveryLine([{ notice }])).toContain((NOTICE_WORDS as Record<string, string[]>)[notice]![0]);
    expect(promptFor([{ notice }], null)).not.toContain('work waits');
  });

  it('says to stop on a released task, and to read that task', () => {
    expect(promptFor([{ notice: 'task_released', task: 'task_x1' }], 'task_x1'))
      .toMatch(/a task was released: if you were working on it or reviewing it, stop.*\(task task_x1\)\. Call task_list \{task_id: "task_x1"\} for the details/);
  });

  it('sends a question about a task to the notice that names it', () => {
    expect(promptFor([{ notice: 'task_question' }], null))
      .toMatch(/a question was asked about a task\. Call task_question_read \(session_whoami lists the notice that names the task\) for the details/);
  });

  it('distinguishes task pickup from project planning and points both to their notices', () => {
    expect(deliveryLine([{ notice: 'task_undelivered', task: 'task_x1' }])).toBe(
      'Conclave: waiting for you: 1 task pickup to check. Check `task_list {task_id: "task_x1"}` and `session_whoami`.',
    );
    expect(deliveryLine([{ notice: 'plan_request' }])).toContain('Check `session_whoami`.');
  });

  it('sends an update request and a request for more detail to an older connector as kinds it knows', () => {
    expect(NOTICE_WIRE).toMatchObject({ status_request: 'plan_request', decision_needs_info: 'decision', request: 'plan_request', task_undelivered: 'plan_request' });
    expect(compareVersions(CONNECTOR_VERSION, NOTICE_NATIVE_FROM)).toBeGreaterThanOrEqual(0);
    for (const [hub, wire] of Object.entries(NOTICE_WIRE)) {
      expect(TURN_NOTICES.has(hub), hub).toBe(true);
      expect(NOTICE_MIN_VERSION[wire], wire).toBeUndefined();
    }
  });

  it('wakes for a kind it does not know yet, in general words, with the known items of the order', () => {
    const items = [{ notice: 'task_assigned', task: 'task_x1' }, { notice: 'brand_new_kind' }];
    expect(validateOrder({ ...order('brand_new_kind'), payload: { agent_id: 'agent-dev', items } }).ok).toBe(true);
    expect(deliveryLine(items)).toBe('Conclave: waiting for you: 1 task assigned to you; 1 other item. Check `task_list` and `message_read`.');
    const p = promptFor(items, 'task_x1');
    expect(p).toContain('a task was assigned to you; other work waits for you (task task_x1)');
    expect(p).toContain('session_whoami (its notices say what else waits)');
    // Still only a kind's id, never text.
    expect(validateOrder(order('Free text here')).ok).toBe(false);
  });

  it('keeps the kinds that 1.0.3 refuses for newer connectors only', () => {
    expect(Object.keys(NOTICE_MIN_VERSION).sort()).toEqual(['standby_resumed', 'standby_stop', 'task_question', 'task_released']);
    for (const [notice, min] of Object.entries(NOTICE_MIN_VERSION)) {
      expect(TURN_NOTICES.has(notice), notice).toBe(true);
      expect(compareVersions(min, '1.0.3'), notice).toBe(1);
    }
  });
});
