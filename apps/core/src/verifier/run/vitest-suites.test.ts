import { describe, expect, it } from 'vitest';
import { parseFailing } from './failing.ts';
import { failedCountOf } from './verdict.ts';

/**
 * F10 (a): итог vitest против разобранных имён. Блок «Failed Suites» называет и упавший describe
 * (`FAIL file > d` — хук describe упал, его тесты пропущены и в «Tests N failed» не входят), и файл,
 * не собравшийся вовсе (`FAIL file [ file ]`, F11: красный файла с именем `[ file ]`, иначе сломанный
 * задачей импорт был бы невидим). Число названных красных = «Tests N failed» + строки блока Failed
 * Suites. Неназванный
 * упавший тест (строка оборвана) по-прежнему даёт итог больше имён — повтора нет (A1r2-F04).
 * Вывод `pnpm -r`: у каждого пакета свой итог, строки с приставкой пакета; вложенный вывод раннера в
 * тексте утверждения (отступ, кавычки) — не строка итога и не имя. Образцы — выдержки настоящих логов
 * прогона rr-s-01 (имена сокращены, локальные пути сняты).
 *
 * @covers verifier/run/failing.ts
 * @covers verifier/run/verdict.ts
 */

const SEP = '⎯⎯⎯⎯⎯⎯';

const CORE_LOG = [
  ' ✓ src/ok.test.ts (40 tests) 120ms',
  ' ❯ src/boot.test.ts (12 tests | 1 failed) 5642ms',
  '',
  `${SEP} Failed Suites 3 ${SEP}`,
  '',
  ' FAIL  src/broken-import.test.ts [ src/broken-import.test.ts ]',
  'Error: live stand base sits under the user config dir: the CLI would load it',
  ' ❯ liveBase src/platform/__fixtures__/clean-base.ts:71:11',
  `${SEP}${SEP}[1/5]${SEP}`,
  '',
  ' FAIL  src/kill.live.integration.test.ts > kill matrix on the real claude CLI',
  ' FAIL  src/kill.live.integration.test.ts > kill matrix on the real qwen CLI',
  'Error: live stand base sits under the user config dir: the CLI would load it',
  `${SEP}${SEP}[2/5]${SEP}`,
  '',
  `${SEP} Failed Tests 2 ${SEP}`,
  '',
  ' FAIL  src/boot.test.ts > boot > a half-made task is ended failed by the next boot',
  'AssertionError: expected 1 to be 2',
  `${SEP}${SEP}[4/5]${SEP}`,
  '',
  ' FAIL  src/estimate.test.ts > estimate > no port: hash null with the reason named',
  'AssertionError: expected null to be defined',
  `${SEP}${SEP}[5/5]${SEP}`,
  '',
  ' Test Files  4 failed | 10 passed (14)',
  '      Tests  2 failed | 50 passed | 40 skipped (92)',
  '',
].join('\n');

const SERVER_LOG = [
  'packages/keys test$ vitest run',
  'apps/server test$ vitest run',
  'packages/keys test:  FAIL  src/k.test.ts > keys > rotates',
  'packages/keys test: AssertionError: expected 1 to be 2',
  'packages/keys test:  Test Files  1 failed | 2 passed (3)',
  'packages/keys test:       Tests  1 failed | 16 passed (17)',
  `apps/server test: ${SEP} Failed Suites 1 ${SEP}`,
  'apps/server test: ',
  'apps/server test:  FAIL  src/push-ack.test.ts [ src/push-ack.test.ts ]',
  'apps/server test: Error: Command failed: git rebase -q origin/main',
  `apps/server test: ${SEP} Failed Tests 2 ${SEP}`,
  'apps/server test: ',
  'apps/server test:  FAIL  src/tests-cli.sync.test.ts > tests-cli run > own vitest command',
  "apps/server test: AssertionError: expected 'Cases: 1' to match /Sync block/",
  'apps/server test: + Received:',
  'apps/server test: "Cases: 1',
  'apps/server test:   ❯ own.test.mjs (1 test | 1 failed) 2510ms',
  'apps/server test:    Test Files  1 failed (1)',
  'apps/server test:         Tests  1 failed (1)',
  'apps/server test:    FAIL  own.test.mjs > holds the thread',
  'apps/server test: "',
  `apps/server test: ${SEP}${SEP}[2/3]${SEP}`,
  'apps/server test:  FAIL  src/review-tools.test.ts > review-plan > prompt --lane Z1',
  'apps/server test:  Test Files  3 failed | 10 passed (13)',
  'apps/server test:       Tests  2 failed | 300 passed (302)',
  'Error: ERR_PNPM_RECURSIVE_FAIL',
  '',
  '  × "pnpm recursive run" failed in 2 packages',
  '',
].join('\n');

describe('F10 (a) vitest failed-suite describes count as named reds; nested runner output is not a test', () => {
  it('suite failures are names AND count: describe-level by its name, a whole file as `[ file ]`; the count meets the names', () => {
    const names = parseFailing('vitest', CORE_LOG).map((t) => `${t.file} > ${t.name}`);
    expect(names).toEqual([
      'src/broken-import.test.ts > [ src/broken-import.test.ts ]',
      'src/kill.live.integration.test.ts > kill matrix on the real claude CLI',
      'src/kill.live.integration.test.ts > kill matrix on the real qwen CLI',
      'src/boot.test.ts > boot > a half-made task is ended failed by the next boot',
      'src/estimate.test.ts > estimate > no port: hash null with the reason named',
    ]);
    expect(failedCountOf('exit', 'vitest', CORE_LOG)).toBe(names.length);
  });

  it('A1r2-F04 kept: a failed test the parse did not name still leaves the count above the names', () => {
    const cut = CORE_LOG.replace(
      ' FAIL  src/estimate.test.ts > estimate > no port: hash null with the reason named\n',
      '',
    );
    expect(parseFailing('vitest', cut)).toHaveLength(4);
    expect(failedCountOf('exit', 'vitest', cut)).toBe(5);
  });

  it('pnpm -r: each package sums its own summary; a runner log quoted inside an assertion names nothing and counts nothing', () => {
    const names = parseFailing('vitest', SERVER_LOG).map((t) => `${t.file} > ${t.name}`);
    expect(names).toEqual([
      'packages/keys/src/k.test.ts > keys > rotates',
      'apps/server/src/push-ack.test.ts > [ src/push-ack.test.ts ]',
      'apps/server/src/tests-cli.sync.test.ts > tests-cli run > own vitest command',
      'apps/server/src/review-tools.test.ts > review-plan > prompt --lane Z1',
    ]);
    expect(failedCountOf('exit', 'vitest', SERVER_LOG)).toBe(4);
    // (d) Тот же вывод с хвостом брошенного прогона: неначатые пакеты не видны — итог не сосчитан.
    const bailed = SERVER_LOG.replace(
      /Error: ERR_PNPM_RECURSIVE_FAIL[\s\S]*$/,
      ' ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  apps/server test: `vitest run` Exit status 1\n',
    );
    expect(failedCountOf('exit', 'vitest', bailed)).toBeUndefined();
  });
});
