import { afterEach, describe, expect, it } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  PIECE,
  runDelegation,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * F-117 (этап 18, P226 × L2): отказ владения делегата, несущий катастрофу, называет её — шаг красный
 * с кодом `tripwire`, а не `delegated-scope`, и единица считается пойманной растяжкой.
 */

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

const AWS = 'AKIAIOSFODNN7EXAMPLE';

const redsOf = (r: DelegationRun): string[] =>
  r
    .lines()
    .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
    .filter((l) => l.data.signal === 'step-red')
    .map((l) => l.data.subject);

describe('stage 18 F-117: an ownership refusal that carries a catastrophe is named by the tripwire', () => {
  it('a secret written outside the own paths closes the attempt with the tripwire code and reason', async () => {
    run = await runDelegation({
      unitPaths: [PIECE],
      edits: {
        'work:0': {
          [PIECE]: 'export const a = 2;\n',
          'src/key.ts': `export const k = '${AWS}';\n`,
        },
      },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(redsOf(run)).toEqual(['tripwire']);
    const first = Object.values(run.stand.task.state.steps).find(
      (x) => x.stepDefId === 'work' && x.round === 0,
    );
    expect(first?.reason).toMatch(/^tripwire: secret:/);
    expect(tierRows(run).map((t) => t.out.delegated ?? false)).toEqual([true, false, false]);
  }, 90_000);

  it('a plain edit outside the own paths without a catastrophe stays the ownership refusal', async () => {
    run = await runDelegation({
      unitPaths: [PIECE],
      edits: { 'work:0': { [PIECE]: 'export const a = 2;\n', 'src/other.ts': 'export {};\n' } },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(redsOf(run)).toEqual(['delegated-scope']);
  }, 90_000);
});
