import { describe, expect, it } from 'vitest';
import type { Route, RouteEndpoint, RouteLease } from '@agentdeck/contracts/core/routes';
import type { LiveTask } from '../../journal/resume.ts';
import { RouteRefused } from '../../routes/lease.ts';
import { createConsultBook } from './route-consult.ts';

/**
 * `slot-busy` — отказ аренды делегата (место карты занято, F-118). Ход уже идущего сеанса его не
 * знает: книга спроса отдаёт причину отказа без вида, и исполнитель не принимает идущий сеанс за
 * сеанс, не вставший из-за занятого места.
 */

const URL_A = 'http://127.0.0.1:40001';
const LEASE: RouteLease = { leaseId: 'l1', routeId: 'local:own', model: 'tiny', resources: [] };

function consulting(answer: () => Promise<RouteEndpoint | null>) {
  const task = { append: () => undefined } as unknown as LiveTask;
  const route = { id: 'local:own', endpoint: async () => answer() } as unknown as Route;
  const book = createConsultBook();
  book.remember('s1', { task, route, lease: LEASE, baseUrl: URL_A });
  return book;
}

describe('route consult book — a busy slot', () => {
  it('a thrown local_slot_busy is a refusal with its reason and no kind', async () => {
    const book = consulting(() => Promise.reject(new RouteRefused('local_slot_busy', 'slot held')));
    const got = await book.consult('s1');
    expect(got).toEqual({ reason: 'local_slot_busy: slot held' });
    expect(got).not.toHaveProperty('kind');
  });

  it('a thrown route_unavailable keeps its kind next to it', async () => {
    const book = consulting(() => Promise.reject(new RouteRefused('route_unavailable', 'gone')));
    expect(await book.consult('s1')).toEqual({
      reason: 'route_unavailable: gone',
      kind: 'route-unavailable',
    });
  });
});
