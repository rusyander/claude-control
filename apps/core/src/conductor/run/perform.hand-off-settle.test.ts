import { describe, expect, it, vi } from 'vitest';
import type { NextAction } from '../next/next.types.ts';
import { perform } from './perform.ts';
import type { PerformCtx } from './moves.ts';

/**
 * `settle-hand-off` берёт единицу передачи из свёртки только по СВОЕМУ ключу (F-287): идентификатор
 * вроде `constructor` не читает прототип. Прототип здесь нарочно отравлен полем `unitId`: чтение без
 * защиты подставило бы его в строку `handoff.settled`.
 */

const settle = (handOffId: string): NextAction =>
  ({
    kind: 'settle-hand-off',
    handOffId,
    outcome: 'cancelled',
    childStepId: null,
    reason: 'test',
  }) as NextAction;

async function settledRow(handOffId: string, handOffs: Record<string, { unitId: string }>) {
  const append = vi.fn();
  const ctx = { task: { state: { handOffs }, append } } as unknown as PerformCtx;
  await perform(ctx, settle(handOffId));
  return append.mock.calls[0]![0] as { unitId?: string; kind: string };
}

describe('perform settle-hand-off: the unit comes from an own key of handOffs (F-287)', () => {
  it('a recorded hand-off names its unit on the settled row', async () => {
    const row = await settledRow('h1', { h1: { unitId: 'u1' } });
    expect(row).toMatchObject({ kind: 'handoff.settled', unitId: 'u1' });
  });

  it('an id that exists only on the prototype (constructor, __proto__) names no unit', async () => {
    Object.defineProperty(Object.prototype, 'unitId', { value: 'poisoned', configurable: true });
    try {
      for (const id of ['constructor', '__proto__', 'toString']) {
        const row = await settledRow(id, {});
        expect(row.kind).toBe('handoff.settled');
        // Своё поле строки: унаследованное от отравленного прототипа есть у любого объекта.
        expect(Object.hasOwn(row, 'unitId')).toBe(false);
      }
    } finally {
      delete (Object.prototype as { unitId?: string }).unitId;
    }
  });
});
