import { describe, expect, it } from 'vitest';
import { parseFailing, testsFailed } from './failing.ts';

/**
 * (d) rr-l-01: `pnpm -r test` бросает пакеты при первом упавшем (`ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`)
 * — пакет, снятый до своего итога, оставил красные без имени и без счёта, а запись выглядела
 * законченной: итог одного пакета сходился с его именами. Прогон без итога у пакета, что начал
 * тесты, — незаконченный (`null`, повтора по имени нет). Строки vitest с меткой проекта без
 * черт (`FAIL   shared  src/x.test.ts > d > it`) — имена тех же красных (тайм-ауты web).
 */

const WEB = [
  'apps/web test: ⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯',
  'apps/web test: ',
  'apps/web test:  FAIL   isolated  src/shared/lib/runs/runsStore.signature.test.ts > signatureRefusalText',
  'apps/web test: Error: Hook timed out in 10000ms.',
  'apps/web test: ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯',
  'apps/web test: ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
  'apps/web test: ',
  'apps/web test:  FAIL   shared  src/app/queryClient.double-toast.test.ts > один отказ — один тост > хук глушит общий тост',
  'apps/web test: Error: Test timed out in 5000ms.',
  'apps/web test: ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯',
  'apps/web test:  FAIL   shared  src/pages/Chat/lib/uploads.single-source.test.ts > вложения > нет второго списка',
  'apps/web test: Error: Test timed out in 5000ms.',
  'apps/web test: ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯',
  'apps/web test:  Test Files  3 failed | 300 passed (303)',
  'apps/web test:       Tests  2 failed | 3113 passed | 1 skipped (3116)',
];

const HEAD = [
  'Scope: 13 of 15 workspace projects',
  'apps/web test$ vitest run',
  'apps/server test$ vitest run',
  'apps/web test:  RUN  v4.0.8 ./apps/web',
  'apps/server test:  RUN  v4.0.8 ./apps/server',
  'apps/server test:  ✓ src/a.test.ts (3 tests) 12ms',
  'apps/server test:  ❯ src/hook.test.ts (6 tests | 1 failed) 4200ms',
  'apps/server test:      × hook > блок правленого скрипта 189ms',
];

/** pnpm 12 при первом упавшем пакете: server снят до своего итога. */
const BAILED = [
  ...HEAD,
  ...WEB,
  'apps/web test: Failed',
  '[ELIFECYCLE] Test failed. See above for more details.',
  'apps/server test: Failed',
  'Error: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL',
].join('\n');

/** Тот же прогон с `--no-bail`: server дошёл до итога. */
const COMPLETE = [
  ...HEAD,
  ...WEB,
  'apps/server test: ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
  'apps/server test:  FAIL  src/hook.test.ts > hook > блок правленого скрипта',
  'apps/server test: AssertionError: expected 0 to be 1',
  'apps/server test:       Tests  1 failed | 900 passed (901)',
  'apps/web test: Failed',
  'apps/server test: Failed',
  'Error: ERR_PNPM_RECURSIVE_FAIL',
].join('\n');

describe('(d) a bailed pnpm -r run is not a complete run', () => {
  it('(d) project-labelled vitest lines name the web timeouts; the failed describe counts as a red', () => {
    expect(parseFailing('vitest', BAILED)).toEqual([
      {
        file: 'apps/web/src/shared/lib/runs/runsStore.signature.test.ts',
        name: 'signatureRefusalText',
      },
      {
        file: 'apps/web/src/app/queryClient.double-toast.test.ts',
        name: 'один отказ — один тост > хук глушит общий тост',
      },
      {
        file: 'apps/web/src/pages/Chat/lib/uploads.single-source.test.ts',
        name: 'вложения > нет второго списка',
      },
    ]);
  });

  it('(d) a package that started its tests and has no summary leaves the run uncounted', () => {
    expect(testsFailed('vitest', BAILED)).toBeNull();
    // Без маркера pnpm тоже: признак — сам пакет без итога.
    expect(
      testsFailed('vitest', BAILED.replace('ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL', '')),
    ).toBeNull();
    // Пакет снят ещё на сборе файлов: только шапка vitest, ни одной строки теста — тоже начат.
    const collecting = [
      'apps/web test$ vitest run',
      'apps/server test$ vitest run',
      ...WEB,
      'apps/server test:  RUN  v4.0.8 ./apps/server',
      'apps/web test: Failed',
      'Error: ERR_PNPM_RECURSIVE_FAIL',
    ].join('\n');
    expect(testsFailed('vitest', collecting)).toBeNull();
  });

  it('(d) a bail marker leaves the run uncounted even when every started package has its summary', () => {
    const webOnly = [
      'apps/web test$ vitest run',
      ...WEB,
      'Error: ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL',
    ].join('\n');
    expect(testsFailed('vitest', webOnly)).toBeNull();
    expect(testsFailed('vitest', webOnly.replace('_RUN_FIRST_FAIL', '_FAIL'))).toBe(3);
  });

  it('(d) the same run with --no-bail is complete: every red named and counted', () => {
    const names = parseFailing('vitest', COMPLETE);
    expect(names.map((n) => n.file)).toEqual([
      'apps/web/src/shared/lib/runs/runsStore.signature.test.ts',
      'apps/web/src/app/queryClient.double-toast.test.ts',
      'apps/web/src/pages/Chat/lib/uploads.single-source.test.ts',
      'apps/server/src/hook.test.ts',
    ]);
    expect(testsFailed('vitest', COMPLETE)).toBe(names.length);
  });
});
