import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JournalLine } from '@agentdeck/contracts/core/journal';
import {
  runDelegation,
  tierRows,
  type DelegationRun,
} from '../../conductor/run/__fixtures__/delegation-stand.ts';

/**
 * F-01 / F-121 / F-11 / F-96 (этап 18, P226, круг исправлений): правка делегата, чьё тело файла не
 * прочитано (больше 8 млн знаков) или чей суд упал, не принята неосуждённой — красный шаг с кодом
 * `tripwire-unread`, причина называет число и пути, повтор идёт на D. Цикл дирижёра — настоящий.
 */

const failing = vi.hoisted(() => ({ next: false }));

vi.mock('../../verifier/tripwire/index.ts', async (orig) => {
  const real = await orig<typeof import('../../verifier/tripwire/index.ts')>();
  return {
    ...real,
    escapesOf: (...args: Parameters<typeof real.escapesOf>) => {
      if (failing.next) {
        failing.next = false;
        throw new RangeError('Maximum call stack size exceeded');
      }
      return real.escapesOf(...args);
    },
  };
});

let run: DelegationRun | null = null;
afterEach(async () => {
  failing.next = false;
  await run?.stub.close();
  run = null;
});

const AWS = 'AKIAIOSFODNN7EXAMPLE';

const redsOf = (r: DelegationRun): JournalLine<'signal'>[] =>
  r
    .lines()
    .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
    .filter((l) => l.data.signal === 'step-red');

describe('stage 18 fix loop: a delegated step whose file body was not read is not accepted unjudged', () => {
  it('F-01 / F-121 / F-11 a secret behind 8M characters: the attempt is red, the reason names the count and the path, the redo runs on D', async () => {
    run = await runDelegation({
      unitPaths: ['src/a.ts', 'src/key.ts'],
      edits: {
        'work:0': {
          'src/a.ts': 'export const a = 2;\n',
          'src/key.ts': `export const k = '${AWS}';\n// ${'x'.repeat(8_000_100)}\n`,
        },
      },
    });
    expect(run.stand.task.state.task).toBe('done');
    const reds = redsOf(run);
    expect(reds.map((l) => l.data.subject)).toEqual(['tripwire-unread']);
    expect(reds[0]?.data.detail).toBe(
      'tripwire not run: 1 file(s) judged by path only, body not read: src/key.ts',
    );
    expect(tierRows(run).map((t) => t.out.delegated ?? false)).toEqual([true, false, false]);
  }, 120_000);

  it('F-96 a trip of the court itself on the diff is an unread diff, not a stuck task', async () => {
    failing.next = true;
    run = await runDelegation({
      unitPaths: ['src/a.ts'],
      edits: { 'work:0': { 'src/a.ts': 'export const a = 2;\n' } },
    });
    expect(run.stand.task.state.task).toBe('done');
    const reds = redsOf(run);
    expect(reds.map((l) => l.data.subject)).toEqual(['tripwire-unread']);
    expect(reds[0]?.data.detail).toBe(
      'tripwire not run: tripwire failed on the diff: Maximum call stack size exceeded',
    );
    expect(tierRows(run).map((t) => t.out.delegated ?? false)).toEqual([true, false, false]);
  }, 90_000);
});

const KEY = ['sk-ant-api03-', 'Zx9Qw8Er7Ty6Ui5Op4As3Df2'].join('');

describe('stage 18 fix loop w2: a ceiling step names the files judged by path only', () => {
  it('F-11 a file past 8M characters on the step after a catch: not red, one info tripwire-skipped signal with the count and the path', async () => {
    run = await runDelegation({
      unitPaths: ['src/a.ts', 'src/big.ts'],
      edits: {
        'work:0': { 'src/a.ts': `export const k = '${KEY}';\n` },
        'work:1': {
          'src/a.ts': 'export const a = 2;\n',
          'src/big.ts': `// ${'x'.repeat(8_000_100)}\n`,
        },
      },
    });
    expect(run.stand.task.state.task).toBe('done');
    expect(redsOf(run).map((l) => l.data.subject)).toEqual(['tripwire']);
    const skipped = run
      .lines()
      .filter((l): l is JournalLine<'signal'> => l.kind === 'signal')
      .filter((l) => l.data.signal === 'tripwire-skipped');
    expect(skipped.map((l) => [l.data.severity, l.data.detail])).toEqual([
      ['info', '1 file(s) judged by path only: src/big.ts'],
    ]);
  }, 120_000);
});
