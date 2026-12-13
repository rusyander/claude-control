import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  PIECE,
  runDelegation,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * F-107 / F-116 (этап 18, P226): дифф правки делегата не прочитан (git не отдал вывод — файл больше
 * буфера) — шаг не принят неосуждённым: красный с кодом `tripwire-unread`, повтор на D, а причина
 * не `tripwire: …` — ключ понижения за промах чтения не замерзает.
 */

vi.mock('../../verifier/tripwire/index.ts', async (orig) => {
  const real = await orig<typeof import('../../verifier/tripwire/index.ts')>();
  let calls = 0;
  return {
    ...real,
    unitDiffOf: async (dir: string, base: string) => {
      calls += 1;
      // Первая попытка делегата — вывод не прочитан; повтор на D читается как обычно.
      return calls === 1
        ? {
            unknown:
              'unit diff: ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout maxBuffer length exceeded',
          }
        : real.unitDiffOf(dir, base);
    },
  };
});

let run: DelegationRun | null = null;
afterEach(async () => {
  await run?.stub.close();
  run = null;
});

describe('stage 18 F-107 / F-116: an unread diff of a delegated step is not accepted unjudged', () => {
  it('the delegate attempt is red with the unread code, the redo runs on D', async () => {
    run = await runDelegation({
      unitPaths: [PIECE],
      edits: { 'work:0': { [PIECE]: 'export const a = 2;\n' } },
    });
    expect(run.stand.task.state.task).toBe('done');
    const signals = run
      .lines()
      .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
      .filter((l) => l.data.signal === 'step-red');
    expect(signals.map((l) => l.data.subject)).toEqual(['tripwire-unread']);
    const red = signals[0];
    expect(red?.data.detail).toMatch(/tripwire not run: unit diff: /);
    expect(red?.data.detail).not.toMatch(/^tripwire: /);
    expect(tierRows(run).map((t) => t.out.delegated ?? false)).toEqual([true, false, false]);
  }, 90_000);
});
