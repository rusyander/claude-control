import { describe, expect, it } from 'vitest';
import { parseCLI } from 'vitest/node';

import { isWholeSuite } from '../../../../tools/vitest-whole-suite.mjs';

/**
 * Общий для всех vitest.config.ts ответ «это прогон всего набора?» — от него зависит покрытие и
 * его пороги. Частичный прогон с покрытием краснеет порогом там, где кода не трогали; прогон всего
 * набора без покрытия молча пропускает падение покрытия. Обе ошибки уже случались (ревью m4, F-80).
 */
const verdict = (args: string[]) => ({ args, whole: isWholeSuite(args, parseCLI) });
// Весь список одним сравнением: красный прогон называет каждую неверную форму, а не первую.
const each = (list: string[][], whole: boolean) => {
  expect(list.map(verdict)).toEqual(list.map((args) => ({ args, whole })));
};

describe('vitest whole-suite detection (tools/vitest-whole-suite.mjs)', () => {
  it('bare run / watch / dev and no argv at all are the whole suite', () => {
    each([[], ['run'], ['watch'], ['dev'], ['--config', 'vitest.config.ts', 'run']], true);
  });

  it('flag values in both forms are not filters: --reporter json and --reporter=json stay whole', () => {
    each(
      [
        ['run', '--reporter', 'json'],
        ['run', '--reporter=json'],
        ['run', '--reporter=default', '--reporter=json', '--outputFile.json=report.json'],
        ['run', '--outputFile.json', 'report.json'],
        ['run', '--sequence.shuffle', '--sequence.seed', '7'],
        ['run', '--sequence.shuffle', '--sequence.seed=7'],
        ['run', '--maxWorkers', '8'],
        ['run', '--no-isolate'],
        ['run', '--no-since-last-run'],
      ],
      true,
    );
  });

  it('m4 / F-80 value flags vitest knows are not filters', () => {
    each(
      [
        ['run', '--reporter', 'verbose'],
        ['run', '--shard', '1/2'],
        ['run', '--project', 'core'],
        ['run', '--coverage.reportsDirectory', 'coverage'],
        ['run', '--coverage.reportsDirectory=coverage', '--reporter=dot'],
        ['run', '--silent', 'passed-only'],
        ['run', '--diff', 'd.json'],
        ['run', '--configLoader', 'runner'],
        ['run', '--api', '51204'],
        ['run', '--inspect-brk', '9229'],
        ['run', '--inspect', '9229'],
        ['run', '--retry', '2'],
      ],
      true,
    );
  });

  it('--since-last-run and --last-failed (vitest 5.1) narrow the set, in both spellings', () => {
    each(
      [
        ['run', '--since-last-run'],
        ['run', '--sinceLastRun'],
        ['run', '--last-failed'],
        ['run', '--lastFailed'],
        ['--last-failed'],
      ],
      false,
    );
  });

  it('--changed and related narrow the set, with and without a value', () => {
    each(
      [
        ['run', '--changed'],
        ['run', '--changed', 'HEAD~1'],
        ['run', '--changed=HEAD~1'],
        ['related', 'src/journal/lease.ts'],
        ['run', '--related', 'src/journal/lease.ts'],
        ['run', '--related=src/journal/lease.ts'],
      ],
      false,
    );
  });

  it('a file filter or a name filter is partial, in both forms', () => {
    each(
      [
        ['run', 'src/journal'],
        ['src/api'],
        ['run', '--reporter', 'json', 'src/journal/lease.test.ts'],
        ['run', '--retry', '2', 'src/journal/lease.test.ts'],
        ['run', '-t', 'lease'],
        ['run', '-t=lease'],
        ['run', '--testNamePattern', 'lease'],
        ['run', '--testNamePattern=lease'],
      ],
      false,
    );
  });

  it('argv vitest itself rejects is not a whole-suite run (vitest refuses it anyway)', () => {
    each([['run', '--silent', 'src/api']], false);
  });
});
