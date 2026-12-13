import type { CheckEntry } from '@agentdeck/contracts/core/records';
import { own } from '../../../lib/own.ts';
import { normaliseBinary, scriptHit } from './match.ts';

/**
 * Команда CI, что гоняет раннер тестов (04:123, D§3.7): такая проверка `ci:` — класса
 * `test-runner`, как найденные тесты стеков, а не `static` (повтор флаки, красный-до, «тест
 * покрывает требование» судят по классу). Узкий прогон (`filter`) — только когда команда ровно
 * штатная форма раннера: лишний флаг (`--config`, путь, `-race`) узкий шаблон потерял бы, и
 * прогон шёл бы не той конфигурацией — тогда гонится вся проверка (дольше, но честно). Повтор флаки
 * упавших у такой команды — её argv целиком плюс выборка имён раннера (`retry`, F9).
 */

/** Бинари-раннеры тестов. */
const RUNNER_BINS = new Set([
  'vitest',
  'jest',
  'mocha',
  'ava',
  'pytest',
  'phpunit',
  'rspec',
  'bats',
  'ctest',
]);
/** Инструмент + подкоманда тестов. */
const TEST_SUBCOMMANDS: Record<string, string[]> = {
  go: ['test'],
  cargo: ['test', 'nextest'],
  dotnet: ['test'],
  deno: ['test'],
  bun: ['test'],
  swift: ['test'],
  mix: ['test'],
  gradle: ['test'],
  mvn: ['test'],
  make: ['test'],
};
const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Индекс бинаря за обёрткой запуска: `npx`/`bunx`, `pnpm exec|dlx`, `uv|poetry|pipenv run`. */
function runnerAt(argv: readonly string[]): number {
  const bin = normaliseBinary(argv[0] ?? '');
  let i = 0;
  if (bin === 'npx' || bin === 'bunx') i = 1;
  else if (PMS.has(bin) && ['exec', 'dlx', 'x'].includes(argv[1] ?? '')) i = 2;
  else if (['uv', 'poetry', 'pipenv'].includes(bin) && argv[1] === 'run') i = 2;
  while (i > 0 && (argv[i] ?? '').startsWith('-')) i += 1;
  return i;
}

/** Скрипт менеджера пакетов, что по имени — тесты (`test`, `test:unit`), не e2e. */
function testScript(argv: readonly string[]): boolean {
  const hit = scriptHit(argv);
  return (
    hit !== null && hit.scripts.some((s) => /^(test|tests|spec)([:_-]|$)/.test(s) && !/e2e/.test(s))
  );
}

type Kind = NonNullable<CheckEntry['filter']>['kind'];

export interface TestRunner {
  filter?: CheckEntry['filter'];
  /** Раннер узнан, а узкого прогона нет (лишний флаг): вывод всё равно разбирается его формой. */
  report?: Kind;
  /** Узкого прогона нет, а повтор флаки упавших по имени есть: argv CI + выборка раннера (F9). */
  retry?: CheckEntry['filter'];
  /** Почему нет ни узкого прогона, ни повтора по имени — заметка профиля. */
  noRetry?: string;
}

/**
 * Выборка, что у команды уже своя: повтор дописал бы её второй раз (раннер взял бы одну из двух или
 * упал). `--` уводит дописанное в сквозные аргументы — тоже мимо.
 */
const OWN_SELECTION: Partial<Record<Kind, RegExp>> = {
  vitest: /^(?:-t|--testNamePattern|--test-name-pattern)(?:=.*)?$/,
  jest: /^(?:-t|--testNamePattern|--test-name-pattern)(?:=.*)?$/,
  pytest: /^-k/,
  go: /^--?(?:test\.)?(?:run|args)(?:=.*)?$/,
};

/**
 * Повтор флаки команды CI не в штатной форме (F9): та же команда целиком — её конфигурация, флаги и
 * пути — плюс выборка упавших тем фильтром имён, что у раннера свой (`-t`, `-k`, `-run`). Покрытие
 * в повторе выключено: порог покрытия на одном тесте красен всегда, и повтор не доказал бы ничего.
 * vitest и jest берут файл позиционно (`{files}`): повтор, которому файлы даны, не грузит весь набор,
 * а повтор на базе (F12) гонит файл целиком без фильтра имён; файлов нет — argv как прежде.
 */
function retryFor(kind: Kind, argv: readonly string[], tail: readonly string[]): TestRunner {
  const own = OWN_SELECTION[kind];
  const clash = tail.find((a) => a === '--' || (own !== undefined && own.test(a)));
  if (clash !== undefined)
    return {
      noRetry: `${kind} command already passes ${clash}: a retry by test name would clash with it`,
    };
  switch (kind) {
    case 'vitest': {
      // Прошедшие тесты повтора называет verbose; свой репортёр команды не трогается.
      const reporter = tail.some((a) => a === '--reporter' || a.startsWith('--reporter='));
      const verbose = reporter ? [] : ['--reporter=verbose'];
      return {
        retry: {
          kind,
          argv: [...argv, '{files}', ...verbose, '--coverage.enabled=false', '-t', '{tests}'],
        },
      };
    }
    case 'jest':
      return { retry: { kind, argv: [...argv, '{files}', '--coverage=false', '-t', '{tests}'] } };
    case 'pytest': {
      // `--no-cov` есть только у pytest-cov: дописывается, лишь когда команда сама зовёт `--cov`.
      const cov = tail.some((a) => a.startsWith('--cov')) ? ['--no-cov'] : [];
      return { retry: { kind, argv: [...argv, ...cov, '{tests}'] } };
    }
    case 'go':
      return { retry: { kind, argv: [...argv, '-run', '{tests}'] } };
    default:
      return {
        noRetry: `${kind} command not in its plain form: a retry by test name is not built for it`,
      };
  }
}

const NOT_PARSED = (tool: string): string =>
  `${tool}: failing tests are not named from its output, nothing to retry by name`;

/** Раннер, чей разбор упавших есть в `run/failing.ts`, — по бинарю. */
const REPORT_BINS: Partial<Record<string, Kind>> = {
  vitest: 'vitest',
  jest: 'jest',
  pytest: 'pytest',
};
/** То же по инструменту с подкомандой тестов (nextest пишет иначе, чем cargo test). */
const REPORT_SUBS: Partial<Record<string, Kind>> = {
  'go test': 'go',
  'cargo test': 'cargo',
  'dotnet test': 'dotnet',
  'gradle test': 'gradle',
  'mvn test': 'maven',
};

/**
 * `python -m unittest [discover …]`: узкий прогон зовёт тест его id (`pkg.mod.Cls.test`), а id
 * раннер пишет от каталога верхнего уровня discover (`-t`, без него — `-s`). Совпал он с рабочим
 * каталогом — id импортируется оттуда же, узкий прогон честен; иной каталог — вся проверка.
 */
function unittestRunner(prefix: readonly string[], tail: readonly string[]): TestRunner {
  const narrow = { filter: { kind: 'unittest' as const, argv: [...prefix, '-v', '{tests}'] } };
  if (tail[0] !== 'discover') return narrow;
  // discover [start [pattern [top]]] позиционно или флагами -s/-p/-t (с `=` у длинных форм).
  const named: Record<string, string> = {};
  const positional: string[] = [];
  const LONG: Record<string, string> = {
    '--start-directory': 's',
    '--pattern': 'p',
    '--top-level-directory': 't',
  };
  const args = tail.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const eq = /^(--[\w-]+)=(.*)$/.exec(a);
    // Ключ формы `--имя`: слову из прототипа объекта (`constructor`) он не равен.
    const longEq = eq ? LONG[eq[1]!] : undefined;
    const longName = own(LONG, a);
    if (eq && longEq) named[longEq] = eq[2]!;
    else if (/^-[sptk]$/.test(a)) named[a.slice(1)] = args[++i] ?? '';
    else if (longName) named[longName] = args[++i] ?? '';
    else if (!a.startsWith('-')) positional.push(a);
  }
  const top = named.t ?? positional[2] ?? named.s ?? positional[0] ?? '.';
  return ['.', './'].includes(top)
    ? narrow
    : {
        report: 'unittest',
        noRetry: `unittest discover top dir ${top} is not the working dir: test ids do not import from it, no retry by name`,
      };
}

/** Раннер тестов команды CI и её узкий прогон; не раннер — `null`. */
export function testRunnerOf(argv: readonly string[]): TestRunner | null {
  const i = runnerAt(argv);
  const prefix = argv.slice(0, i + 1);
  const rest = argv.slice(i + 1);
  let tool = normaliseBinary(argv[i] ?? '');
  let tail = rest;
  // `python -m pytest|unittest` — модуль и есть раннер.
  if (tool === 'python' && rest[0] === '-m' && ['pytest', 'unittest'].includes(rest[1] ?? '')) {
    tool = rest[1] as string;
    prefix.push('-m', tool);
    tail = rest.slice(2);
  }
  if (tool === 'unittest') return unittestRunner(prefix, tail);
  if (RUNNER_BINS.has(tool)) {
    const plain =
      tail.length === 0 || (tool === 'vitest' && tail.length === 1 && tail[0] === 'run');
    const report = own(REPORT_BINS, tool);
    if (!plain)
      return report ? { report, ...retryFor(report, argv, tail) } : { noRetry: NOT_PARSED(tool) };
    if (tool === 'vitest')
      return {
        filter: {
          kind: 'vitest',
          argv: [...prefix, 'run', '{files}', '--reporter=verbose', '-t', '{tests}'],
        },
      };
    if (tool === 'jest')
      return { filter: { kind: 'jest', argv: [...prefix, '{files}', '-t', '{tests}'] } };
    if (tool === 'pytest') return { filter: { kind: 'pytest', argv: [...prefix, '{tests}'] } };
    return { noRetry: NOT_PARSED(tool) };
  }
  const sub = tail[0] ?? '';
  if (own(TEST_SUBCOMMANDS, tool)?.includes(sub)) {
    const head = prefix.slice(0, -1);
    if (tool === 'go' && sub === 'test' && tail.length === 2 && tail[1] === './...')
      return {
        filter: { kind: 'go', argv: [...head, 'go', 'test', '{units}', '-run', '{tests}'] },
      };
    if (tool === 'cargo' && sub === 'test' && tail.length === 1)
      return { filter: { kind: 'cargo', argv: [...head, 'cargo', 'test', '{tests}'] } };
    const report = own(REPORT_SUBS, `${tool} ${sub}`);
    return report
      ? { report, ...retryFor(report, argv, tail.slice(1)) }
      : { noRetry: NOT_PARSED(`${tool} ${sub}`) };
  }
  return i === 0 && PMS.has(tool) && testScript(argv)
    ? {
        noRetry:
          'package script runs the tests: its runner is not in the command, no retry by name',
      }
    : null;
}
