import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { describe, expect, it } from 'vitest';
import { initialState } from './reduce.ts';
import type { TaskFoldState } from './reduce.types.ts';
import { reduceStage18 } from './stage18.ts';

/** Свёртка передач (F-327): идентификатор называет только собственный ключ таблицы. */
describe('reduceStage18 hand-off keys', () => {
  const anomalies: string[] = [];
  const anomaly = (reason: string): TaskFoldState => {
    anomalies.push(reason);
    return initialState('t');
  };
  const line = (kind: string, data: unknown, seq: number) =>
    ({ kind, data, seq, actor: 'core' }) as unknown as JournalLine;
  const req = (handOffId: string) => ({
    handOffId,
    parentStepId: 'p1',
    unitId: 'u1',
    defId: 'hand-off-1',
    what: 'set a',
    paths: ['src/a.ts'],
    check: 'unit-tests',
  });

  it.each(['constructor', '__proto__', 'toString'])(
    'an id named %s is not an existing hand-off: its request folds, its settle is an anomaly',
    (id) => {
      anomalies.length = 0;
      const s0 = initialState('t');
      reduceStage18(
        s0,
        line(
          'handoff.settled',
          { handOffId: id, outcome: 'done', childStepId: 'c1', reason: 'r' },
          2,
        ),
        anomaly,
      );
      expect(anomalies).toEqual([`hand-off ${id} settled but never requested`]);
      anomalies.length = 0;
      const s1 = reduceStage18(s0, line('handoff.requested', req(id), 3), anomaly)!;
      expect(anomalies).toEqual([]);
      expect(Object.hasOwn(s1.handOffs ?? {}, id)).toBe(true);
    },
  );

  // Таблица передач заводится первой же передачей: пустое состояние её не имеет, и проверка выше
  // на нём не отличает собственный ключ от свойства прототипа. Здесь таблица уже есть.
  it.each(['constructor', '__proto__', 'toString'])(
    'with another hand-off already folded, an id named %s still is not an existing one',
    (id) => {
      anomalies.length = 0;
      const s0 = reduceStage18(
        initialState('t'),
        line('handoff.requested', req('h1'), 2),
        anomaly,
      )!;
      expect(Object.hasOwn(s0, 'handOffs')).toBe(true);
      reduceStage18(
        s0,
        line(
          'handoff.settled',
          { handOffId: id, outcome: 'done', childStepId: 'c1', reason: 'r' },
          3,
        ),
        anomaly,
      );
      expect(anomalies).toEqual([`hand-off ${id} settled but never requested`]);
      anomalies.length = 0;
      const s1 = reduceStage18(s0, line('handoff.requested', req(id), 4), anomaly)!;
      expect(anomalies).toEqual([]);
      expect(Object.hasOwn(s1.handOffs ?? {}, id)).toBe(true);
    },
  );

  // Таблица есть, но пуста: `all[id]` у неё находит свойство прототипа, а собственного ключа нет.
  // Первый блок (таблицы нет вовсе) этого не различает, второй (таблица с записью) различает (F-323).
  it.each(['constructor', '__proto__', 'toString'])(
    'with an empty hand-off table an id named %s is not an existing one either',
    (id) => {
      anomalies.length = 0;
      const s0: TaskFoldState = { ...initialState('t'), handOffs: {} };
      reduceStage18(
        s0,
        line(
          'handoff.settled',
          { handOffId: id, outcome: 'done', childStepId: 'c1', reason: 'r' },
          2,
        ),
        anomaly,
      );
      expect(anomalies).toEqual([`hand-off ${id} settled but never requested`]);
      anomalies.length = 0;
      reduceStage18(s0, line('handoff.requested', req(id), 3), anomaly);
      expect(anomalies).toEqual([]);
    },
  );
});
