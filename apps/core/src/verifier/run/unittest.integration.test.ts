import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { afterAll, describe, expect, it } from 'vitest';
import { retryable } from '../flaky/flaky.ts';
import { profileOf } from '../profile/index.ts';
import { argvFor } from './argv.ts';
import { runCheck } from './run.ts';
import { narrowVerdict, verdictOf } from './verdict.ts';

/**
 * Узкий прогон unittest настоящим путём: проект на диске → обнаружение (`py:unittest` с фильтром)
 * → `runCheck` с настоящим python → упавшие из вывода → `argvFor` → узкий прогон по id → вердикт.
 * Без python в PATH — пропуск: подменять раннер значило бы проверять подмену.
 */

const hasPython = spawnSync('python', ['--version'], { encoding: 'utf8' }).status === 0;
const scratch = mkdtempSync(join(tmpdir(), 'agentdeck-core-unittest-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FILES: Record<string, string> = {
  'pyproject.toml': '[project]\nname = "calc"\nversion = "1.0"\n',
  'tests/__init__.py': '',
  'tests/test_calc.py': [
    'import unittest',
    '',
    'class CalcTest(unittest.TestCase):',
    '    def test_adds(self):',
    '        self.assertEqual(1 + 1, 2)',
    '',
    '    def test_fails(self):',
    '        self.assertEqual(1 + 1, 3)',
    '',
  ].join('\n'),
};

const env = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
  );

let runs = 0;
function run(entry: CheckEntry, argv: string[], cwd: string) {
  return runCheck(
    {
      checkRunId: `ut-${++runs}`,
      taskId: 'task-ut',
      entry,
      argv,
      cwd,
      env: env(),
      tempRoot: join(scratch, 'tmp'),
      deadlineMs: 60_000,
    },
    { leaseId: 'lease-ut', beatMs: 1000, heartbeat: () => 'ok' },
    { now: Date.now, standEpoch: () => null },
  );
}

describe.skipIf(!hasPython)('unittest narrow rerun through a real python', () => {
  it('detected py:unittest narrows by test id: the failing test reruns alone, a passing one is pass, a missing id is selection', async () => {
    const dir = join(scratch, 'repo');
    for (const [rel, text] of Object.entries(FILES)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const got = await profileOf(
      { repoKey: 'unittest:1', path: dir },
      { profilesDir: join(scratch, 'profiles'), os: 'linux' },
    );
    if (!('value' in got)) throw new Error(`profile: ${JSON.stringify(got)}`);
    const entry = got.value.registry.checks.find((c) => c.id === 'py:unittest');
    if (!entry) throw new Error('py:unittest not detected');
    expect(entry.filter?.kind).toBe('unittest');
    expect(retryable(entry)).toBe(true);

    const full = await run(entry, entry.argv, dir);
    expect(verdictOf(full)).toEqual({ kind: 'fail', reason: 'red' });
    const failing = [{ file: 'tests/test_calc.py', name: 'tests.test_calc.CalcTest.test_fails' }];
    expect(full.failing).toEqual(failing);
    // Итог раннера сходится с разобранными именами — флаки берёт повтор именно этого теста.
    expect(full.failedCount).toBe(1);

    const narrow = async (selection: string[]) => {
      const { argv, narrowed } = argvFor(entry, { unit: '.', selection, base: null, files: [] });
      expect(narrowed).toBe(true);
      const result = await run(entry, argv, dir);
      return {
        argv,
        result,
        ...narrowVerdict(verdictOf(result), { kind: 'unittest', log: result.log }),
      };
    };

    const rerun = await narrow(failing.map((f) => f.name));
    expect(rerun.argv).toEqual([
      'python',
      '-m',
      'unittest',
      '-v',
      'tests.test_calc.CalcTest.test_fails',
    ]);
    expect(rerun.verdict).toEqual({ kind: 'fail', reason: 'red' });
    expect(rerun.result.failing).toEqual(failing);
    expect(rerun.result.passing).toBeUndefined();

    const green = await narrow(['tests.test_calc.CalcTest.test_adds']);
    expect(green.verdict).toEqual({ kind: 'pass' });
    expect(green.result.passing).toEqual([
      { file: 'tests/test_calc.py', name: 'tests.test_calc.CalcTest.test_adds' },
    ]);

    const missing = await narrow(['tests.test_calc.CalcTest.test_renamed']);
    expect(missing.verdict).toEqual({ kind: 'no-verdict', reason: 'selection' });
  });
});
