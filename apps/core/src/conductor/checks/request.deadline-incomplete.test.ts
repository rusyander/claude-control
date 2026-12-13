import type { CheckEntry, CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DEADLINE_MS } from '../../verifier/run/deadline.ts';
import { checkEntry } from './__fixtures__/harness.ts';
import type { Gathered } from './request/request.types.ts';
import { deadlineFor } from './request/run-once.ts';

/**
 * (e) rr-l-01: первый прогон `pnpm -r … test` бросил пакеты на 166 с (красный web, `ERR_PNPM_
 * RECURSIVE_RUN_FIRST_FAIL`), его длительность выучилась как полный набор — срок 3 × 166 с снял
 * следующий, законченный прогон на 507 с посреди тестов server. Красный без итога раннера у
 * проверки, чей итог читается, — недоигранный прогон: длительность — нижняя граница (как у
 * снятого), а не выученная.
 *
 * @covers conductor/checks/request/run-once.ts
 */

const ENTRY: CheckEntry = checkEntry({
  id: 'ci:e192c730',
  unit: 'project',
  argv: ['pnpm', '--no-bail', '-r', '--filter', '!@x/core', 'test'],
  filter: undefined,
  report: 'vitest',
  retry: { kind: 'vitest', argv: ['vitest', 'run', '{files}', '-t', '{tests}'] },
  requiredAt: [],
});

function red(ms: number, failedCount: number | undefined, id: string): CheckRecord {
  return {
    id,
    key: `k-${id}`,
    checkId: ENTRY.id,
    unit: '.',
    grade: 'unit',
    verdict: { kind: 'fail', reason: 'red' },
    exit: 1,
    ms,
    startedAt: ms,
    failing: [{ file: 'apps/web/src/a.test.ts', name: 'a > times out' }],
    ...(failedCount !== undefined ? { failedCount } : {}),
  } as unknown as CheckRecord;
}

const gathered = (records: CheckRecord[]): Gathered =>
  ({
    records: { value: [] },
    store: { value: { history: () => ({ value: records }) } },
  }) as unknown as Gathered;

describe('(e) a red run that never reached its runner summary does not teach the deadline', () => {
  it('(e) the bailed 166 s red leaves the default deadline; a complete red of the same length is learned', () => {
    expect(deadlineFor(gathered([red(166_644, undefined, 'bailed')]), ENTRY, '.')).toBe(
      DEFAULT_DEADLINE_MS,
    );
    expect(deadlineFor(gathered([red(166_644, 1, 'complete')]), ENTRY, '.')).toBe(
      Math.ceil(166_644 * 3),
    );
  });

  it('(e) a bailed red longer than half the default raises the deadline to twice its length', () => {
    expect(deadlineFor(gathered([red(1_200_000, undefined, 'long')]), ENTRY, '.')).toBe(2_400_000);
  });

  it('(e) a check whose output has no runner form keeps learning every red', () => {
    const plain = { ...ENTRY, report: undefined, retry: undefined } as CheckEntry;
    expect(deadlineFor(gathered([red(166_644, undefined, 'plain')]), plain, '.')).toBe(
      Math.ceil(166_644 * 3),
    );
    // go итога упавших не печатает никогда: его красный без итога — законченный прогон.
    const go = {
      ...plain,
      filter: { kind: 'go', argv: ['go', 'test', './...', '-run', '{tests}'] },
    } as CheckEntry;
    expect(deadlineFor(gathered([red(166_644, undefined, 'go')]), go, '.')).toBe(
      Math.ceil(166_644 * 3),
    );
  });
});
