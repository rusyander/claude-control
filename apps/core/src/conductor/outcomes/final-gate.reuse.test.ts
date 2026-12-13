import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { fixtureRecord } from '../../verifier/red/__fixtures__/record.ts';
import type { RecordStore } from '../../verifier/store/index.ts';
import { reusableBase } from './final-gate.ts';

/**
 * F11 (1): запись базы того же ключа берётся следующим вызовом шлюза, только если она годится в
 * итог: разряд base, ядро, подготовленное окружение, есть вердикт. Прогон базы без вердикта
 * (стенд, окружение, прерван) — не ответ, базу гонят снова. Читается через `scanAsync`, где он есть.
 *
 * @covers conductor/outcomes/final-gate.ts
 */

const KEY = 'b'.repeat(64);
const base = (over: Partial<CheckRecord>): CheckRecord =>
  fixtureRecord({ key: KEY, grade: 'base', verdict: { kind: 'fail', reason: 'red' }, ...over });

const storeOf = (
  records: CheckRecord[],
  via: 'scan' | 'scanAsync' = 'scan',
): Pick<RecordStore, 'scan' | 'scanAsync'> => {
  const value = { value: { records } } as ReturnType<RecordStore['scan']>;
  const empty = { value: { records: [] } } as unknown as ReturnType<RecordStore['scan']>;
  return via === 'scan'
    ? { scan: () => value }
    : { scan: () => empty, scanAsync: async () => value };
};

describe('F11 reusableBase', () => {
  it('a red or green core base with a prepared env at the key is reused', async () => {
    const red = base({});
    expect(await reusableBase(storeOf([red]), KEY)).toBe(red.id);
    const green = base({ verdict: { kind: 'pass' } });
    expect(await reusableBase(storeOf([green]), KEY)).toBe(green.id);
  });

  it('not reused: no verdict, env not prepared, another origin, another grade, another key', async () => {
    for (const r of [
      base({ verdict: { kind: 'no-verdict', reason: 'env' } }),
      base({ envPrepared: false }),
      base({ origin: 'session' }),
      base({ grade: 'unit' }),
      base({ key: 'c'.repeat(64) }),
    ])
      expect(await reusableBase(storeOf([r]), KEY)).toBeNull();
  });

  it('reads through scanAsync where the store view has it', async () => {
    const red = base({});
    expect(await reusableBase(storeOf([red], 'scanAsync'), KEY)).toBe(red.id);
  });
});
