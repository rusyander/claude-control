import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { retryable, retryEntry } from '../flaky/flaky.ts';
import { argvFor } from '../run/argv.ts';
import { testRunnerOf } from './ci/runner.ts';
import { profileOf } from './index.ts';

/**
 * Раннеры тестов в профиле настоящим путём (каталог на диске → обход → обнаружение): Python без
 * объявленного pytest гоняет unittest, а не `python -m pytest`; команда CI, что гоняет раннер
 * тестов, — класс `test-runner` (повтор, красный-до, узкий прогон), прочие — `static`.
 */

const scratch = mkdtempSync(join(tmpdir(), 'agentdeck-core-test-runners-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
async function profile(files: Record<string, string>) {
  const dir = join(scratch, `repo-${++n}`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const got = await profileOf(
    { repoKey: `runners:${n}`, path: dir },
    { profilesDir: join(scratch, `profiles-${n}`), os: 'linux' },
  );
  if (!('value' in got)) throw new Error(`profile: ${JSON.stringify(got)}`);
  return got.value;
}

const PY = {
  'pyproject.toml': '[project]\nname = "tool"\nversion = "1.0"\ndependencies = ["requests"]\n',
  'tests/__init__.py': '',
  'tests/test_a.py': 'import unittest\n',
};

const pyChecks = async (files: Record<string, string>) =>
  (await profile(files)).registry.checks
    .filter((c) => c.id.startsWith('py:'))
    .map((c) => ({ id: c.id, argv: c.argv.join(' '), cls: c.class, filter: c.filter?.kind }));

describe('profile detection: Python test runner', () => {
  it('tests/ without a declared pytest → python -m unittest discover with a narrow run by test id, no pytest guess', async () => {
    expect(await pyChecks(PY)).toEqual([
      {
        id: 'py:unittest',
        argv: 'python -m unittest discover',
        cls: 'test-runner',
        filter: 'unittest',
      },
    ]);
    // Менеджер окружения — тот же unittest внутри его окружения, узкий прогон тоже.
    const uv = (await profile({ ...PY, 'uv.lock': '' })).registry.checks.find(
      (c) => c.id === 'py:unittest',
    );
    expect(uv?.argv.join(' ')).toBe('uv run python -m unittest discover');
    expect(uv?.filter).toEqual({
      kind: 'unittest',
      argv: ['uv', 'run', 'python', '-m', 'unittest', '-v', '{tests}'],
    });
    if (!uv) throw new Error('py:unittest missing');
    expect(
      argvFor(uv, { unit: '.', selection: ['tests.t.A.test_b'], base: null, files: [] }),
    ).toEqual({
      argv: ['uv', 'run', 'python', '-m', 'unittest', '-v', 'tests.t.A.test_b'],
      narrowed: true,
    });
  });

  // pytest не объявлен нигде — по-прежнему unittest (обратная сторона объявлений ниже).
  it.each([
    ['requirements/ without pytest', { 'requirements/base.txt': 'requests==2.32\n' }],
    ['requirements/ comment only', { 'requirements/dev.txt': '# pytest later\nruff\n' }],
    ['requirements/ non-txt file', { 'requirements/dev.in': 'pytest\n' }],
    [
      'setup.py pytest outside the three keys',
      {
        'setup.py':
          "from setuptools import setup\n# tested with pytest\nsetup(name='t', setup_requires=['pytest-runner'], install_requires=['requests'])\n",
      },
    ],
    [
      'setup.py commented pytest in install_requires',
      { 'setup.py': "setup(\n  install_requires=[\n    'requests',  # pytest someday\n  ],\n)\n" },
    ],
  ])('pytest not declared (%s) → still py:unittest', async (_name, extra) => {
    const got = await pyChecks({ ...PY, ...extra });
    expect(got.map((c) => [c.id, c.filter])).toEqual([['py:unittest', 'unittest']]);
  });

  it.each([
    [
      'pyproject dependency',
      { 'pyproject.toml': PY['pyproject.toml'].replace('"requests"', '"requests", "pytest>=8"') },
    ],
    [
      'pyproject [tool.pytest.ini_options]',
      { 'pyproject.toml': `${PY['pyproject.toml']}\n[tool.pytest.ini_options]\n` },
    ],
    ['requirements-dev.txt', { 'requirements-dev.txt': 'pytest==8.3.0\nruff\n' }],
    ['requirements/dev.txt', { 'requirements/dev.txt': '-r base.txt\npytest-cov>=5\n' }],
    ['requirements/test.txt', { 'requirements/test.txt': 'pytest\n' }],
    [
      'setup.py install_requires',
      { 'setup.py': "from setuptools import setup\nsetup(install_requires=['pytest>=8'])\n" },
    ],
    [
      'setup.py extras_require',
      {
        'setup.py':
          "setup(\n    name='t',\n    extras_require={'test': ['pytest', 'coverage'], 'doc': ['sphinx']},\n)\n",
      },
    ],
    ['setup.py tests_require', { 'setup.py': 'setup(tests_require=["pytest==8.3"])\n' }],
    [
      'setup.py list by name',
      { 'setup.py': "TEST_DEPS = [\n  'pytest',\n]\nsetup(tests_require=TEST_DEPS)\n" },
    ],
    ['pytest.ini', { 'pytest.ini': '[pytest]\n' }],
    ['tests/conftest.py', { 'tests/conftest.py': '' }],
    ['setup.cfg [tool:pytest]', { 'setup.cfg': '[tool:pytest]\naddopts = -q\n' }],
    ['tox.ini commands', { 'tox.ini': '[testenv]\ncommands = pytest {posargs}\n' }],
    ['Pipfile dev-packages', { Pipfile: '[dev-packages]\npytest = "*"\n' }],
  ])('pytest declared by %s → py:pytest with its narrow filter', async (_name, extra) => {
    const got = await pyChecks({ ...PY, ...extra });
    expect(got.map((c) => [c.id, c.filter])).toEqual([['py:pytest', 'pytest']]);
  });
});

const CI = (...runs: string[]): string =>
  `on: push\njobs:\n  ci:\n    steps:\n${runs.map((r) => `      - run: ${r}\n`).join('')}`;

describe('profile detection: CI test-runner commands', () => {
  it('a CI command that runs a test runner is a test-runner check; the plain runner form gets its narrow filter', async () => {
    const p = await profile({
      '.github/workflows/ci.yml': CI(
        'npx vitest run',
        'go test ./...',
        'cargo test',
        'python -m unittest discover',
        'pytest -q tests/unit',
        'npm run test:unit',
        'shellcheck scripts/x.sh',
        './scripts/integration.sh',
      ),
    });
    const ci = p.registry.checks.map((c) => ({
      argv: c.argv.join(' '),
      cls: c.class,
      filter: c.filter?.argv.join(' '),
      at: c.requiredAt,
    }));
    const pub = ['publish'];
    expect(ci).toEqual([
      {
        argv: 'npx vitest run',
        cls: 'test-runner',
        filter: 'npx vitest run {files} --reporter=verbose -t {tests}',
        at: pub,
      },
      {
        argv: 'go test ./...',
        cls: 'test-runner',
        filter: 'go test {units} -run {tests}',
        at: pub,
      },
      { argv: 'cargo test', cls: 'test-runner', filter: 'cargo test {tests}', at: pub },
      {
        argv: 'python -m unittest discover',
        cls: 'test-runner',
        filter: 'python -m unittest -v {tests}',
        at: pub,
      },
      // Лишние аргументы узкий шаблон потерял бы — вся проверка, но класс тестовый.
      { argv: 'pytest -q tests/unit', cls: 'test-runner', filter: undefined, at: pub },
      { argv: 'npm run test:unit', cls: 'test-runner', filter: undefined, at: pub },
      { argv: 'shellcheck scripts/x.sh', cls: 'static', filter: undefined, at: pub },
      { argv: './scripts/integration.sh', cls: 'static', filter: undefined, at: pub },
    ]);
    // Потребители класса: повтор положен тестовой проверке, узкий прогон строится её фильтром.
    const vitest = p.registry.checks.find((c) => c.argv.join(' ') === 'npx vitest run');
    const lint = p.registry.checks.find((c) => c.argv[0] === 'shellcheck');
    if (!vitest || !lint) throw new Error('ci checks missing');
    expect(retryable(vitest)).toBe(true);
    expect(retryable(lint)).toBe(false);
    expect(
      argvFor(vitest, { unit: '.', selection: ['sum > adds'], base: null, files: ['a.test.ts'] }),
    ).toEqual({
      argv: ['npx', 'vitest', 'run', 'a.test.ts', '--reporter=verbose', '-t', expect.any(String)],
      narrowed: true,
    });
  });

  it('F9 a CI runner command not in its plain form keeps the CI argv for the run and gets a retry by test name; unsupported forms are named', async () => {
    const p = await profile({
      '.github/workflows/ci.yml': CI(
        'npx vitest run --config vitest.ci.ts',
        'pytest -q --cov=app tests/unit',
        'go test -race ./...',
        'cargo test --workspace',
        'npm run test:unit',
      ),
    });
    const at = (argv: string) => p.registry.checks.find((c) => c.argv.join(' ') === argv);
    const vitest = at('npx vitest run --config vitest.ci.ts');
    if (!vitest) throw new Error('ci vitest check missing');
    expect([vitest.filter, vitest.report, vitest.retry?.argv.join(' ')]).toEqual([
      undefined,
      'vitest',
      'npx vitest run --config vitest.ci.ts {files} --reporter=verbose --coverage.enabled=false -t {tests}',
    ]);
    expect(at('pytest -q --cov=app tests/unit')?.retry?.argv.join(' ')).toBe(
      'pytest -q --cov=app tests/unit --no-cov {tests}',
    );
    expect(at('go test -race ./...')?.retry?.argv.join(' ')).toBe(
      'go test -race ./... -run {tests}',
    );
    expect(at('cargo test --workspace')?.retry).toBeUndefined();
    expect(at('npm run test:unit')?.retry).toBeUndefined();
    // Повтор — та же команда CI с выборкой, основной прогон — ровно она; повтор положен проверке.
    expect(retryable(vitest)).toBe(true);
    expect(
      argvFor(vitest, { unit: '.', selection: ['sum > adds'], base: null, files: [] }),
    ).toEqual({ argv: ['npx', 'vitest', 'run', '--config', 'vitest.ci.ts'], narrowed: false });
    expect(
      argvFor(retryEntry(vitest), { unit: '.', selection: ['sum > adds'], base: null, files: [] }),
    ).toEqual({
      argv: [
        ...['npx', 'vitest', 'run', '--config', 'vitest.ci.ts', '--reporter=verbose'],
        ...['--coverage.enabled=false', '-t', 'sum(?: > | )adds'],
      ],
      narrowed: true,
    });
    // Формы без повтора — заметка профиля с причиной, не молчание.
    const why = p.notes.map((n) => n.why).filter((w) => w.startsWith('no flaky retry'));
    expect(why).toEqual([
      'no flaky retry of the failed tests: cargo command not in its plain form: a retry by test name is not built for it: cargo test --workspace',
      'no flaky retry of the failed tests: package script runs the tests: its runner is not in the command, no retry by name: npm run test:unit',
    ]);
  });

  it('F9 retry by name: an own name filter or `--` in the command clashes (no retry, named); vitest keeps its own reporter; jest drops coverage', () => {
    const of = (cmd: string) => testRunnerOf(cmd.split(' '));
    expect(of('vitest run -t smoke')).toEqual({
      report: 'vitest',
      noRetry: 'vitest command already passes -t: a retry by test name would clash with it',
    });
    expect(of('vitest run --testNamePattern=smoke')?.noRetry).toMatch(/--testNamePattern=smoke/);
    expect(of('pytest -k fast tests')?.noRetry).toMatch(/passes -k:/);
    expect(of('go test ./... -run TestA')?.noRetry).toMatch(/passes -run:/);
    expect(of('go test ./... -args -v')?.noRetry).toMatch(/passes -args:/);
    expect(of('jest --ci -- extra')?.noRetry).toMatch(/passes --:/);
    expect(of('vitest run --reporter=dot')?.retry?.argv).toEqual([
      ...[
        'vitest',
        'run',
        '--reporter=dot',
        '{files}',
        '--coverage.enabled=false',
        '-t',
        '{tests}',
      ],
    ]);
    expect(of('npx jest --ci')?.retry?.argv).toEqual([
      ...['npx', 'jest', '--ci', '{files}', '--coverage=false', '-t', '{tests}'],
    ]);
    expect(of('pytest -q tests')?.retry?.argv).toEqual(['pytest', '-q', 'tests', '{tests}']);
    expect(of('mocha --recursive')).toEqual({
      noRetry: 'mocha: failing tests are not named from its output, nothing to retry by name',
    });
    // Штатная форма — узкий фильтр, шаблон повтора не нужен.
    expect(of('npx vitest run')?.retry).toBeUndefined();
  });

  it('CI unittest narrows only when discover ids resolve from the working dir (top level . or none)', () => {
    const narrow = (cmd: string) => testRunnerOf(cmd.split(' '))?.filter?.argv.join(' ');
    expect(narrow('python -m unittest discover -s tests -t .')).toBe(
      'python -m unittest -v {tests}',
    );
    expect(narrow('python3 -m unittest discover tests test_*.py .')).toBe(
      'python3 -m unittest -v {tests}',
    );
    expect(narrow('python -m unittest tests.test_calc')).toBe('python -m unittest -v {tests}');
    expect(narrow('uv run python -m unittest discover')).toBe(
      'uv run python -m unittest -v {tests}',
    );
    // Верхний каталог — не рабочий: id от него из cwd не импортируется — вся проверка.
    expect(narrow('python -m unittest discover -s tests')).toBeUndefined();
    expect(narrow('python -m unittest discover tests')).toBeUndefined();
    expect(
      narrow('python -m unittest discover --top-level-directory=src -s src/tests'),
    ).toBeUndefined();
    expect(narrow('python -m unittest discover -k fast -s tests -t src')).toBeUndefined();
    // Узкого прогона нет, но вывод — unittest: упавшие из него называются (F5).
    expect(testRunnerOf(['python', '-m', 'unittest', 'discover', '-s', 'tests'])).toEqual({
      report: 'unittest',
      noRetry:
        'unittest discover top dir tests is not the working dir: test ids do not import from it, no retry by name',
    });
  });
});
