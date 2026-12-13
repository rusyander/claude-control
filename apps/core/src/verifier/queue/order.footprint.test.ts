import type { QueueConfig, QueueLease, QueueTicket } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { planGrants } from './order.ts';
import type { GrantInput, QueueView, WaitingTicket } from './queue.types.ts';

/**
 * След прогона тестов (rr-l-01 e192c730): два раннера в одной копии по общим пакетам делят каталоги
 * покрытия и кеши — второй роняет первый (ENOENT `coverage/.tmp`). Очередь не выдаёт слот билету,
 * чей след пересекается со следом живой аренды или билета, выданного раньше в том же проходе.
 */

const HOLDER = { pid: 1, start: 's1', bootId: 'b' };
const NOW = 1_000_000;
const CONFIG: QueueConfig = { slots: 4, shareCap: 1, agingMs: 60_000, beatMs: 1_000 };

type Footprint = NonNullable<QueueTicket['footprint']>;

function ticket(id: string, key: string, footprint?: Footprint, at = 10): WaitingTicket {
  const t: QueueTicket = {
    ticketId: id,
    kind: 'check',
    class: 'work',
    project: 'p',
    taskId: 't',
    key,
    enqueuedAt: at,
    build: 'b1',
    ...(footprint ? { footprint } : {}),
  };
  return { ticket: t, holder: HOLDER, beatAt: NOW };
}

function lease(id: string, key: string, footprint?: Footprint): QueueLease {
  return {
    leaseId: id,
    ticket: ticket(`lt-${id}`, key, footprint, 0).ticket,
    holder: HOLDER,
    heartbeatAt: NOW,
    slots: 4,
  };
}

const input = (view: QueueView): GrantInput => ({
  view,
  now: NOW,
  config: CONFIG,
  liveness: {},
  lowMemory: false,
});

const X = 'c:/wt/agentdeck-x';
const Y = 'c:/wt/agentdeck-y';

describe('planGrants: test runs over the same packages of one copy never overlap (rr-l-01 e192c730)', () => {
  it('a ticket overlapping a live lease in the same copy waits copy-busy; another copy or disjoint packages are granted', () => {
    const plan = planGrants(
      input({
        leases: [lease('l1', 'js-test', { copy: X, units: 'all' })],
        tickets: [
          ticket('same-copy', 'ci-partial', { copy: X, units: ['packages/web'] }, 1),
          ticket('other-copy', 'ci-partial-y', { copy: Y, units: ['packages/web'] }, 2),
        ],
      }),
    );
    expect(plan.blocked['same-copy']).toBe('copy-busy');
    expect(plan.grant).toEqual(['other-copy']);

    const disjoint = planGrants(
      input({
        leases: [lease('l1', 'core-test', { copy: X, units: ['apps/core'] })],
        tickets: [
          ticket('web', 'web-test', { copy: X, units: ['packages/web'] }, 1),
          ticket('core', 'core-test-2', { copy: X, units: ['apps/core', 'packages/ui'] }, 2),
        ],
      }),
    );
    expect(disjoint.grant).toEqual(['web']);
    expect(disjoint.blocked).toEqual({ core: 'copy-busy' });
  });

  it('two waiting tickets of one copy and package: the first is granted, the second waits copy-busy and keeps its place', () => {
    const plan = planGrants(
      input({
        leases: [],
        tickets: [
          ticket('first', 'k1', { copy: X, units: ['packages/web'] }, 1),
          ticket('second', 'k2', { copy: X, units: 'all' }, 2),
          ticket('lint', 'k3', undefined, 3),
        ],
      }),
    );
    expect(plan.grant).toEqual(['first', 'lint']);
    expect(plan.blocked).toEqual({ second: 'copy-busy' });
  });

  it('a ticket or lease without a footprint (lint, session, leased run) never blocks and is never blocked', () => {
    const plan = planGrants(
      input({
        leases: [lease('l1', 'lint', undefined)],
        tickets: [
          ticket('tests', 'k1', { copy: X, units: 'all' }, 1),
          ticket('types', 'k2', undefined, 2),
        ],
      }),
    );
    expect(plan.grant).toEqual(['tests', 'types']);
    expect(plan.blocked).toEqual({});
  });
});
