import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { HiddenRunner, RunnerCall } from './library.types.ts';

/**
 * Раннеры скрытых тестов (P2): вызов выводится из пути файла — `*.test.ts` → vitest пакета,
 * `*_test.go` → go test модуля, `test_*.py` → unittest инструмента. Своего сценария у задачи нет:
 * харнесс P3 и проверка библиотеки зовут одно и то же.
 */

const MARKER: Record<HiddenRunner, string> = {
  vitest: 'package.json',
  go: 'go.mod',
  python: 'pyproject.toml',
};

export function runnerOf(path: string): HiddenRunner | null {
  const name = posix.basename(path);
  if (name.endsWith('.test.ts')) return 'vitest';
  if (name.endsWith('_test.go')) return 'go';
  if (/^test_.*\.py$/.test(name)) return 'python';
  return null;
}

/** Ближайший каталог-предок файла с маркером раннера ('' = корень); нет — null. */
export function rootOf(repoDir: string, path: string, runner: HiddenRunner): string | null {
  let dir = posix.dirname(path);
  for (;;) {
    const at = dir === '.' ? '' : dir;
    if (existsSync(join(repoDir, at, MARKER[runner]))) return at;
    if (at === '') return null;
    dir = posix.dirname(dir);
  }
}

const relTo = (root: string, path: string): string =>
  root === '' ? path : path.slice(root.length + 1);

/** Один вызов на один скрытый файл: красный каждого файла — отдельно, не «хоть один». */
export function hiddenCall(repoDir: string, path: string): RunnerCall {
  const runner = runnerOf(path);
  if (!runner) throw new Error(`hidden file is not a test of a known runner: ${path}`);
  const cwd = rootOf(repoDir, path, runner);
  if (cwd === null) throw new Error(`no ${MARKER[runner]} above ${path}`);
  const rel = relTo(cwd, path);
  if (runner === 'vitest') return { runner, cwd, argv: ['pnpm', 'exec', 'vitest', 'run', rel] };
  if (runner === 'go') {
    const pkg = posix.dirname(rel);
    return { runner, cwd, argv: ['go', 'test', pkg === '.' ? '.' : `./${pkg}/`] };
  }
  const mod = rel.replace(/\.py$/, '').split('/').join('.');
  return { runner, cwd, argv: ['python', '-m', 'unittest', mod] };
}

function suiteCalls(runner: HiddenRunner, cwd: string): RunnerCall[] {
  if (runner === 'vitest')
    return [
      { runner, cwd, argv: ['pnpm', 'exec', 'tsc', '-p', 'tsconfig.json'] },
      { runner, cwd, argv: ['pnpm', 'exec', 'vitest', 'run'] },
    ];
  if (runner === 'go')
    return [
      { runner, cwd, argv: ['go', 'vet', './...'] },
      { runner, cwd, argv: ['go', 'test', './...'] },
    ];
  return [
    { runner, cwd, argv: ['python', '-m', 'unittest', 'discover', '-s', 'tests', '-t', '.'] },
  ];
}

/**
 * Проверки после эталона: каждый корень, который задевают скрытые тесты или сама правка, гонит
 * статику и весь свой набор (эталон, сломавший видимый тест, — не эталон); TS-файлы правки — eslint.
 */
export function verifyCalls(
  repoDir: string,
  hiddenPaths: readonly string[],
  changed: readonly string[],
): RunnerCall[] {
  const roots = new Map<string, HiddenRunner>();
  for (const path of [...hiddenPaths, ...changed]) {
    const byName = runnerOf(path);
    const runner = byName ?? guessRunner(path);
    if (!runner) continue;
    const cwd = rootOf(repoDir, path, runner);
    // Корень репозитория у pnpm-воркспейса — не пакет: его набор = все пакеты, это уже чужие задачи.
    if (cwd === null || (runner === 'vitest' && cwd === '' && isWorkspace(repoDir))) continue;
    roots.set(`${runner}\0${cwd}`, runner);
  }
  const calls = [...roots.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([key, runner]) => suiteCalls(runner, key.split('\0')[1] as string));
  const ts = changed.filter((p) => /\.(ts|tsx|js|mjs)$/.test(p) && existsSync(join(repoDir, p)));
  if (ts.length > 0 && existsSync(join(repoDir, 'eslint.config.js')))
    calls.push({ runner: 'vitest', cwd: '', argv: ['pnpm', 'exec', 'eslint', ...ts] });
  return calls;
}

function guessRunner(path: string): HiddenRunner | null {
  if (/\.(ts|tsx)$/.test(path)) return 'vitest';
  if (path.endsWith('.go')) return 'go';
  if (path.endsWith('.py')) return 'python';
  return null;
}

function isWorkspace(repoDir: string): boolean {
  return existsSync(join(repoDir, 'pnpm-workspace.yaml'));
}

/** Окружение ребёнка без следов vitest и родительского pnpm: иначе раннер внутри примет их за свои. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(npm_|VITEST|PNPM_SCRIPT)/i.test(k) || ['NODE_OPTIONS', 'NODE_ENV', 'TEST'].includes(k))
      continue;
    env[k] = v;
  }
  return {
    ...env,
    CI: '1',
    GOTOOLCHAIN: 'local',
    GOPROXY: 'off',
    GOFLAGS: '',
    GOWORK: 'off',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

export interface CallResult {
  code: number | null;
  out: string;
}

/** `python` в вызове — имя по умолчанию; на машине может быть `python3` (`pythonBinary`). */
export function runCall(
  repoDir: string,
  call: RunnerCall,
  python = 'python',
  timeout = 240_000,
): CallResult {
  const [first, ...args] = call.argv;
  const cmd = first === 'python' ? python : (first as string);
  const opts: SpawnSyncOptions = {
    cwd: join(repoDir, call.cwd),
    env: childEnv(),
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    // pnpm на Windows — `pnpm.cmd`: без оболочки spawn его не находит; аргументы — свои литералы.
    shell: process.platform === 'win32' && cmd === 'pnpm',
  };
  const r = spawnSync(cmd, args, opts);
  return {
    code: r.status,
    out: `${String(r.stdout ?? '')}${String(r.stderr ?? '')}${r.error ? String(r.error) : ''}`,
  };
}

function probe(cmd: string, args: string[]): boolean {
  return runCall(tmpdir(), { runner: 'vitest', cwd: '', argv: [cmd, ...args] }).code === 0;
}

/** Python ≥ 3.10 под любым из двух имён; нет — undefined. */
export function pythonBinary(): string | undefined {
  return ['python3', 'python'].find((p) =>
    probe(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))']),
  );
}

/** Красный ради самого теста: «тестов не найдено» — не красный, а пустой прогон. */
export const EMPTY_RUN = /No test files found|no test files|NO TESTS RAN|Ran 0 tests/i;

export function hasRunner(runner: HiddenRunner | 'pnpm'): boolean {
  if (runner === 'go') return probe('go', ['version']);
  if (runner === 'python') return pythonBinary() !== undefined;
  return probe('pnpm', ['--version']);
}
