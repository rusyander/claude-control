import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { CheckRecord } from '@agentdeck/contracts/core/records';
import { describe, expect, it } from 'vitest';
import { red } from '../red/__fixtures__/record.ts';
import { classifyRed } from '../red/classify.ts';
import { parseFailing, testsFailed } from './failing.ts';
import { narrowVerdict, verdictOf } from './verdict.ts';
import type { RunResult } from './run.types.ts';

/**
 * F11: настоящие логи сухого прогона rr-s-01 (имя пользователя в путях заменено) через настоящие
 * разбор, итог раннера, класс красного и вердикт узкого прогона.
 * - Ядро (`pnpm --filter @agentdeck/core test`): собственные тесты ядра печатают строку
 *   `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL` ВНУТРИ своего вывода, задолго до итога. Итог раннера по ней
 *   терялся — без `failedCount` дельта с базой (один тест) шла не на повтор, а сразу в «дефект».
 * - Остальные пакеты (`pnpm --no-bail -r --filter !@agentdeck/core test`): число и имена сходятся.
 * - Повтор по 85 именам одной командой: cmd.exe отказал «слишком длинная командная строка», выход 1
 *   без единого теста и без итога раннера — это не красный повтор, а прогон без вердикта.
 *
 * @covers verifier/run/failing.ts
 * @covers verifier/run/verdict.ts
 * @covers verifier/red/classify.ts
 */

const FIX = new URL('./__fixtures__/rr-s-01/', import.meta.url);
const log = (name: string): string =>
  gunzipSync(readFileSync(new URL(`${name}.log.gz`, FIX))).toString('utf8');

const LOGS = {
  coreUnit: log('core-unit'),
  coreBase: log('core-base'),
  serverUnit: log('server-unit'),
  serverBase: log('server-base'),
  retryTooLong: log('retry-too-long'),
};

const FOREIGN_LEASE = {
  file: 'src/routes/local/own/own.foreign-lease.integration.test.ts',
  name: 'F-88 local:own — a live foreign core’s lease is never adopted, released or stopped > F-88 local:own: a live foreign core’s lease and model server survive this core’s restore and shutdown; the task behind it gets ONE human point naming the owner core and the lease, also after a restart; owner dies → the lease is adopted and its server stopped by this core',
};

/** Запись так, как её пишет прогон: имена — разбор лога, `failedCount` — итог раннера. */
function recordOf(text: string, over: Partial<CheckRecord>): CheckRecord {
  const count = testsFailed('vitest', text);
  return red(parseFailing('vitest', text), {
    ...over,
    ...(count === null ? { failedCount: undefined } : { failedCount: count }),
  });
}

function classify(unit: string, base: string, runs: CheckRecord[] = []) {
  return classifyRed({
    final: recordOf(unit, { key: 'f'.repeat(64), startedAt: 100 }),
    base: recordOf(base, { key: 'b'.repeat(64), grade: 'base', startedAt: 50 }),
    inChangedClosure: false,
    changed: [],
    quarantined: [],
    scenarioRequired: false,
    retry: { runs },
  });
}

describe('F11 rr-s-01 real logs: count, names, completeness', () => {
  it('core unit: 285 failed tests + 2 failed describes + 45 whole files named, and the runner count reads 332 despite the quoted pnpm marker', () => {
    expect(LOGS.coreUnit).toContain('ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL');
    const failing = parseFailing('vitest', LOGS.coreUnit);
    expect(failing).toHaveLength(332);
    expect(failing.filter((t) => t.name === `[ ${t.file} ]`)).toHaveLength(45);
    expect(testsFailed('vitest', LOGS.coreUnit)).toBe(332);
  });

  it('core base: 284 + 2 + 44 named, runner count 330', () => {
    expect(parseFailing('vitest', LOGS.coreBase)).toHaveLength(330);
    expect(testsFailed('vitest', LOGS.coreBase)).toBe(330);
  });

  it('core log: a nested `packages/core-lib test$` head inside the output does not re-root the core files', () => {
    const files = parseFailing('vitest', LOGS.coreUnit).map((t) => t.file ?? '');
    expect(files.every((f) => f.startsWith('src/'))).toBe(true);
  });

  it('server (pnpm --no-bail -r): 85 + 1 whole file / 84 + 1 named and counted, every file under apps/server', () => {
    for (const [text, n] of [
      [LOGS.serverUnit, 86],
      [LOGS.serverBase, 85],
    ] as const) {
      const failing = parseFailing('vitest', text);
      expect(failing).toHaveLength(n);
      expect(testsFailed('vitest', text)).toBe(n);
      expect(failing.every((t) => t.file?.startsWith('apps/server/'))).toBe(true);
    }
  });

  it('core final vs base: the one-test delta goes to a retry by name (its whole-file red is not a name to retry), never straight to a defect', () => {
    const out = classify(LOGS.coreUnit, LOGS.coreBase);
    expect(out).toMatchObject({ kind: 'retry', tests: [FOREIGN_LEASE] });
  });

  it('a green retry of that test (file loaded, no whole-file red) proves the test AND its whole-file red; the rest is red on base too → stale', () => {
    const retry = recordOf('', {
      key: 'f'.repeat(64),
      grade: 'retry',
      startedAt: 200,
      verdict: { kind: 'pass' },
      exit: 0,
      failing: [],
      passing: [FOREIGN_LEASE],
    });
    const out = classify(LOGS.coreUnit, LOGS.coreBase, [{ ...retry, failing: [] }]);
    expect(out).toMatchObject({ kind: 'class', red: 'stale' });
    expect(out.kind === 'class' ? out.why : '').toMatch(/нестабильны.*\+1/);
  });

  it('the retry still shows the whole-file red: the test is proven, the file red is not on base → defect, no second retry', () => {
    const fileRed = { file: FOREIGN_LEASE.file, name: `[ ${FOREIGN_LEASE.file} ]` };
    const retry = recordOf('', {
      key: 'f'.repeat(64),
      grade: 'retry',
      startedAt: 200,
      passing: [FOREIGN_LEASE],
    });
    const out = classify(LOGS.coreUnit, LOGS.coreBase, [{ ...retry, failing: [fileRed] }]);
    expect(out).toMatchObject({ kind: 'class', red: 'defect' });
  });

  it('server final vs base: the four-test delta goes to a retry by name', () => {
    const out = classify(LOGS.serverUnit, LOGS.serverBase);
    expect(out.kind).toBe('retry');
    expect(out.kind === 'retry' ? out.tests.map((t) => t.file) : []).toEqual([
      'apps/server/src/lib/dev-watch.process.test.ts',
      'apps/server/src/domains/global-layer/service.test.ts',
      'apps/server/src/domains/kit/review-tools.test.ts',
      'apps/server/src/domains/project-git/sieve-facts/sieve-facts.test.ts',
    ]);
  });
});

describe('F11 rr-s-01 real logs: a retry that never reached the runner', () => {
  const result = (text: string): RunResult =>
    ({
      end: 'exit',
      exit: 1,
      signal: null,
      ms: 40,
      log: text,
      logBytes: Buffer.byteLength(text),
      truncated: false,
      failing: parseFailing('vitest', text),
      standEpoch: null,
      standMoved: false,
      temp: { removed: true },
    }) as RunResult;

  it('cmd.exe «command line too long», exit 1, no test, no summary → no-verdict(env), not a red retry', () => {
    const run = result(LOGS.retryTooLong);
    expect(run.failing).toEqual([]);
    expect(testsFailed('vitest', LOGS.retryTooLong)).toBeNull();
    const out = narrowVerdict(verdictOf(run), { kind: 'vitest', log: run.log });
    expect(out.verdict).toEqual({ kind: 'no-verdict', reason: 'env' });
  });

  it('a narrow red WITH a named failing test stays red (guard)', () => {
    const run = result(LOGS.serverUnit);
    const out = narrowVerdict(verdictOf(run), { kind: 'vitest', log: run.log });
    expect(out.verdict).toEqual({ kind: 'fail', reason: 'red' });
  });
});
