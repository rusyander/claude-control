import { describe, expect, it } from 'vitest';
import type { DenySet } from '../../adapters/adapter.types.ts';
import {
  LEAD_WORKER_LINE,
  briefWithLeadWorker,
  isLeadWorker,
  withLeadWorkerDeny,
} from './lead-worker.ts';

/**
 * Исполнитель под ведением (P141): кто он, строка брифа и класс `subagent` в запретах шага.
 * Дорога сессии ставит их вместе (`road.ts`); живой путь на настоящем CLI —
 * `lead-worker.live.integration.test.ts`.
 */

const LED = { created: { lead: { profile: 'balanced' } } } as never;
const PLAIN = { created: {} } as never;
const DENY: DenySet = { paths: ['/p'], commands: [], mcpTools: [], tools: ['web'] };

describe('lead worker session (P141)', () => {
  it('a unit step of a lead-routed task is a lead worker; its chat, its review step and a task without lead are not', () => {
    expect(isLeadWorker(LED, 'work')).toBe(true);
    expect(isLeadWorker(LED, 'plan')).toBe(true);
    expect(isLeadWorker(LED, 'chat')).toBe(false);
    expect(isLeadWorker(LED, 'review')).toBe(false);
    expect(isLeadWorker(PLAIN, 'work')).toBe(false);
    expect(isLeadWorker({ created: null } as never, 'work')).toBe(false);
  });

  it('the brief gets the works-alone line only for a lead worker, after what was there', () => {
    expect(briefWithLeadWorker('BRIEF', true)).toBe(`BRIEF\n\n${LEAD_WORKER_LINE}`);
    expect(briefWithLeadWorker('', true)).toBe(LEAD_WORKER_LINE);
    expect(briefWithLeadWorker('BRIEF', false)).toBe('BRIEF');
    expect(LEAD_WORKER_LINE).toMatch(/no subagents/);
  });

  it('the step deny gains the subagent class once, only for a lead worker; the rest stays', () => {
    expect(withLeadWorkerDeny(DENY, true)).toEqual({ ...DENY, tools: ['web', 'subagent'] });
    expect(DENY.tools).toEqual(['web']);
    const once = withLeadWorkerDeny(DENY, true);
    expect(withLeadWorkerDeny(once, true)).toBe(once);
    expect(withLeadWorkerDeny(DENY, false)).toBe(DENY);
  });
});
