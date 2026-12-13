import { describe, expect, it } from 'vitest';
import { selectionArgs } from './argv.ts';
import { parseFailing, parsePassing, selectedNothing, testsFailed, testsRan } from './failing.ts';
import { failedCountOf, narrowVerdict } from './verdict.ts';

/**
 * Вывод `python -m unittest` для узкого прогона и повтора флаки. Логи сняты с Python 3.15.2
 * (`-v`, stderr); старая форма (до 3.11: в скобках только класс) — по исходнику unittest 3.10.
 */

const LOG_315 = [
  'test_adds (tests.test_calc.CalcTest.test_adds) ... ok',
  'test_doc (tests.test_calc.CalcTest.test_doc)',
  'Docstring line. ... ok',
  'test_errors (tests.test_calc.CalcTest.test_errors) ... ERROR',
  'test_fails (tests.test_calc.CalcTest.test_fails) ... FAIL',
  "test_skip (tests.test_calc.CalcTest.test_skip) ... skipped 'later'",
  'test_sub (tests.test_calc.CalcTest.test_sub) ... ',
  '  test_sub (tests.test_calc.CalcTest.test_sub) (i=1) ... FAIL',
  'test_unexpected (tests.test_calc.CalcTest.test_unexpected) ... unexpected success',
  '',
  '======================================================================',
  'ERROR: test_errors (tests.test_calc.CalcTest.test_errors)',
  '----------------------------------------------------------------------',
  'TypeError: boom',
  '',
  '======================================================================',
  'FAIL: test_fails (tests.test_calc.CalcTest.test_fails)',
  '----------------------------------------------------------------------',
  'AssertionError: 2 != 3',
  '',
  '======================================================================',
  'FAIL: test_sub (tests.test_calc.CalcTest.test_sub) (i=1)',
  '----------------------------------------------------------------------',
  'AssertionError: 1 != 0',
  '',
  '======================================================================',
  'UNEXPECTED SUCCESS: test_unexpected (tests.test_calc.CalcTest.test_unexpected)',
  '----------------------------------------------------------------------',
  'Ran 7 tests in 0.003s',
  '',
  'FAILED (failures=2, errors=1, skipped=1, unexpected successes=1)',
  '',
].join('\n');

const FILE = 'tests/test_calc.py';
const id = (m: string): string => `tests.test_calc.CalcTest.${m}`;

describe('unittest output: failing, passing, counts (filter kind unittest)', () => {
  it('failing = FAIL and ERROR of a test, as the full dotted id; subtest suffix, unexpected success dropped', () => {
    expect(parseFailing('unittest', LOG_315)).toEqual([
      { file: FILE, name: id('test_errors') },
      { file: FILE, name: id('test_fails') },
      { file: FILE, name: id('test_sub') },
    ]);
    // До 3.11 в скобках только модуль и класс — id дописывается именем метода.
    const old =
      'FAIL: test_fails (tests.test_calc.CalcTest)\nERROR: test_errors (tests.test_calc.CalcTest)\n';
    expect(parseFailing('unittest', old).map((f) => f.name)).toEqual([
      id('test_fails'),
      id('test_errors'),
    ]);
  });

  it('loader failures and setUpClass errors are not tests (like a pytest collect error)', () => {
    const log = [
      'ERROR: test_missing (unittest.loader._FailedTest.test_missing)',
      "AttributeError: type object 'CalcTest' has no attribute 'test_missing'",
      'ERROR: setUpClass (tests.test_setup.SetupTest)',
      'ERROR: tearDownModule (tests.test_setup)',
    ].join('\n');
    expect(parseFailing('unittest', log)).toEqual([]);
  });

  it('passing (-v) = `... ok` only, a docstring test included; skipped, failed, unexpected success are not passes', () => {
    expect(parsePassing('unittest', LOG_315)).toEqual([
      { file: FILE, name: id('test_adds') },
      { file: FILE, name: id('test_doc') },
    ]);
    expect(parsePassing('unittest', 'test_adds (tests.test_calc.CalcTest) ... ok\n')).toEqual([
      { file: FILE, name: id('test_adds') },
    ]);
    // Без -v раннер прошедших не называет.
    expect(parsePassing('unittest', '..\nRan 2 tests in 0.0s\n\nOK\n')).toBeUndefined();
  });

  it('counts from the summary: ran excludes skipped; failed = failures + errors + unexpected successes', () => {
    expect(testsRan('unittest', LOG_315)).toBe(6);
    expect(testsFailed('unittest', LOG_315)).toBe(4);
    expect(testsFailed('unittest', 'Ran 2 tests in 0.0s\n\nOK\n')).toBe(0);
    expect(testsFailed('unittest', 'Traceback: interpreter died\n')).toBeNull();
    expect(testsRan('unittest', 'garbage\n')).toBeNull();
    // Флаки повторяет только при совпадении итога с разобранными именами: здесь 4 ≠ 3 — нет.
    expect(failedCountOf('exit', 'unittest', LOG_315)).toBe(4);
    const one =
      'FAIL: test_fails (tests.test_calc.CalcTest.test_fails)\nRan 1 test in 0.0s\n\nFAILED (failures=1)\n';
    expect([failedCountOf('exit', 'unittest', one), parseFailing('unittest', one).length]).toEqual([
      1, 1,
    ]);
  });

  it('an empty selection is no-verdict(selection); an unimportable module or setUpClass error stays red', () => {
    const red = { kind: 'fail', reason: 'red' } as const;
    const missing = [
      'ERROR: test_missing (unittest.loader._FailedTest.test_missing)',
      "AttributeError: type object 'CalcTest' has no attribute 'test_missing'",
      'Ran 1 test in 0.001s',
      '',
      'FAILED (errors=1)',
    ].join('\n');
    expect(selectedNothing('unittest', missing)).toBe(true);
    expect(narrowVerdict(red, { kind: 'unittest', log: missing }).verdict).toEqual({
      kind: 'no-verdict',
      reason: 'selection',
    });
    expect(selectedNothing('unittest', 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n')).toBe(true);
    const unimportable = [
      'ERROR: test_nomod (unittest.loader._FailedTest.test_nomod)',
      'ImportError: Failed to import test module: test_nomod',
      "ModuleNotFoundError: No module named 'requests'",
      'Ran 1 test in 0.0s',
      '',
      'FAILED (errors=1)',
    ].join('\n');
    expect(narrowVerdict(red, { kind: 'unittest', log: unimportable }).verdict).toEqual(red);
    const setupClass =
      'ERROR: setUpClass (tests.t.SetupTest)\nRan 0 tests in 0.0s\n\nFAILED (errors=1)\n';
    expect(narrowVerdict(red, { kind: 'unittest', log: setupClass }).verdict).toEqual(red);
  });

  it('selection: parsed ids go to the runner one positional argument each; a non-dotted name runs the whole unit', () => {
    const names = parseFailing('unittest', LOG_315).map((f) => f.name);
    expect(selectionArgs('unittest', names)).toEqual([
      id('test_errors'),
      id('test_fails'),
      id('test_sub'),
    ]);
    // Модуль — тоже точечное имя (файлы фикса «красного до»); путь файла — нет.
    expect(selectionArgs('unittest', ['tests.test_calc', 'test_x'])).toEqual([
      'tests.test_calc',
      'test_x',
    ]);
    expect(selectionArgs('unittest', ['tests/test_calc.py'])).toBeNull();
    expect(selectionArgs('unittest', ['tests..test_calc'])).toBeNull();
    expect(selectionArgs('unittest', ['-k', 'x'])).toBeNull();
    expect(selectionArgs('unittest', ['a.b.c d'])).toBeNull();
  });
});
