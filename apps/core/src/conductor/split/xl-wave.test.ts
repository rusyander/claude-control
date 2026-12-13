import { describe, expect, it } from 'vitest';
import { dlpSecretMask } from '../../bootstrap/secret-mask.ts';
import { readWave, waveDetail } from './xl-wave.ts';

/**
 * Волна детей XL в журнале родителя: часть названа местом в упорядоченном делении, деталь
 * переживает маску журнала (эталон этапа 13, ts-l-01), журнал прежнего ядра дочитывается по именам.
 */

const API = 'api: POST /transfers body key minor';
const ORDERED = [{ name: API }, { name: 'web' }, { name: 'cli' }];
const CHILD = '019a6f2e-0000-7000-8000-00000000c0de';

describe('XL wave detail', () => {
  it('places map to the part names of the ordered split; a place outside it or not an integer is dropped', () => {
    const detail = JSON.stringify({
      children: [
        { unit: 1, taskId: CHILD },
        { unit: 4, taskId: 'beyond-the-split' },
        { unit: '2', taskId: 'place-as-text' },
        { unit: 1, taskId: 7 },
      ],
      refusedUnits: [{ unit: 3, why: 'dependency heads conflict: src/a.ts' }, { unit: 2 }],
      taskIds: [CHILD],
      problems: ['cli: dependency heads conflict: src/a.ts'],
    });
    const facts = readWave(detail, ORDERED)!;
    expect([...facts.byName]).toEqual([[API, CHILD]]);
    expect([...facts.refused]).toEqual([['cli', 'dependency heads conflict: src/a.ts']]);
  });

  it('the journal mask leaves the places and ids of a wave whose part names read as a key–secret pair', () => {
    const detail = waveDetail({
      children: [{ unit: 1, taskId: CHILD }],
      refusedUnits: [{ unit: 2, why: `${API}: no child task` }],
      taskIds: [CHILD],
      problems: [`web: dependency ${API} has no child task`],
    });
    const masked = dlpSecretMask(detail).text;
    expect([...readWave(masked, ORDERED)!.byName]).toEqual([[API, CHILD]]);
    expect(JSON.parse(masked).taskIds).toEqual([CHILD]);
  });

  it('places and ids come before any model text in the detail', () => {
    const detail = waveDetail({
      children: [{ unit: 1, taskId: CHILD }],
      refusedUnits: [{ unit: 2, why: 'w' }],
      taskIds: [CHILD],
      problems: ['web: w'],
    });
    expect(Object.keys(JSON.parse(detail))).toEqual([
      'children',
      'refusedUnits',
      'taskIds',
      'problems',
    ]);
  });

  it('a journal of the previous core (parts by name) is read the way it was written', () => {
    const legacy = JSON.stringify({
      taskIds: [CHILD],
      problems: ['web: refused'],
      byName: { api: CHILD },
      refused: { web: 'refused' },
    });
    const facts = readWave(legacy, ORDERED)!;
    expect([...facts.byName]).toEqual([['api', CHILD]]);
    expect([...facts.refused]).toEqual([['web', 'refused']]);
  });

  it('a wave before Q-2 (ids only) or a detail that is not JSON gives nothing to find dependencies by', () => {
    expect(readWave(JSON.stringify({ taskIds: [CHILD], problems: [] }), ORDERED)).toBeNull();
    expect(readWave('••••••', ORDERED)).toBeNull();
    expect(readWave(undefined, ORDERED)).toBeNull();
  });
});
