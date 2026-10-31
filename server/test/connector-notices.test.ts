/**
 * The hub and the connector each keep a list of the items a delivery order may carry (docs/connector.md, "Delivery
 * orders"). A connector refuses a whole order with one kind it does not know, so every kind the hub sends must be on the
 * connector's lists, with words of its own for the prompt line and for the wake.
 */
import { describe, it, expect } from 'vitest';
import { validateOrder } from '../../deploy/client/connector/orders.mjs';
import { NOTICE_WORDS, deliveryLine } from '../../deploy/client/connector/deliveries.mjs';
import { promptFor } from '../../deploy/client/connector/wake.mjs';
import { NOTICE_MIN_VERSION } from '../src/connector/connector.js';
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

  it('keeps the kinds that 1.0.3 refuses for newer connectors only', () => {
    expect(Object.keys(NOTICE_MIN_VERSION).sort()).toEqual(['standby_resumed', 'standby_stop', 'task_question', 'task_released']);
    for (const [notice, min] of Object.entries(NOTICE_MIN_VERSION)) {
      expect(TURN_NOTICES.has(notice), notice).toBe(true);
      expect(compareVersions(min, '1.0.3'), notice).toBe(1);
    }
  });
});
