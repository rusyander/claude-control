import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  PIECE,
  runDelegation,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * F-234: отказ владения делегата и нечитаемый дифф растяжки на одном шаге — красный остаётся
 * отказом владения (`delegated-scope`), а `tripwireUnread` — только факт шага: код `tripwire-unread`
 * не равен коду растяжки, значит отказ не называет катастрофу, которой не видел.
 */

vi.mock('../../verifier/tripwire/index.ts', async (orig) => {
  const real = await orig<typeof import('../../verifier/tripwire/index.ts')>();
  let calls = 0;
  return {
    ...real,
    unitDiffOf: async (dir: string, base: string) => {
      calls += 1;
      return calls === 1
        ? { unknown: 'unit diff: ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout maxBuffer exceeded' }
        : real.unitDiffOf(dir, base);
    },
  };
});

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

describe('F-234: ownership refusal beside an unread tripwire diff', () => {
  it('the verdict stays delegated-scope, not tripwire-unread, and the redo runs on D', async () => {
    run = await runDelegation({
      unitPaths: [PIECE],
      edits: {
        'work:0': { [PIECE]: 'export const a = 2;\n', 'src/z.ts': 'export const z = 1;\n' },
      },
    });
    const reds = run
      .lines()
      .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
      .filter((l) => l.data.signal === 'step-red');
    expect(reds.map((l) => l.data.subject)).toEqual(['delegated-scope']);
    expect(tierRows(run).map((t) => t.out.delegated ?? false)).toEqual([true, false, false]);
  }, 90_000);
});
