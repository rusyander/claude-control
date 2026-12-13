import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  HiddenExpectations,
  LibraryTask,
  LoadedTask,
  TaskBudget,
  TaskClass,
} from './library.types.ts';

/**
 * Загрузчик библиотеки задач этапа 13 (P2): чтение задач `v1/<id>/`, скрытые тесты в дерево,
 * эталонная правка на базу и бюджет по формуле README. Скрытое лежит данными (`*.tmpl`) по тем же
 * причинам, что и шаблоны репозиториев: живой `.test.ts` здесь собрал бы vitest самого ядра.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const LIBRARY_VERSION = 'v1';
export const LIBRARY_DIR = join(HERE, LIBRARY_VERSION);
const SUFFIX = '.tmpl';
const DOT = 'dot_';
export const EXPECTATIONS_FILE = 'expectations.json';

/** Каталоги задач по имени; файл в корне `v1/` — не задача. */
export function listTaskIds(root = LIBRARY_DIR): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

function targetPath(rel: string): string {
  return rel
    .slice(0, -SUFFIX.length)
    .split('/')
    .map((seg) => (seg.startsWith(DOT) ? `.${seg.slice(DOT.length)}` : seg))
    .join('/');
}

function walkHidden(root: string, rel: string, out: Record<string, string>): void {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      walkHidden(root, child, out);
      continue;
    }
    if (child === EXPECTATIONS_FILE) continue;
    // Чужой файл в hidden/ молча не копировался бы — оценка прошла бы без него.
    if (!entry.name.endsWith(SUFFIX)) throw new Error(`hidden file without ${SUFFIX}: ${child}`);
    const text = readFileSync(join(root, child), 'utf8');
    if (text.includes('\r')) throw new Error(`hidden file has CR: ${child}`);
    out[targetPath(child)] = text;
  }
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function loadTask(id: string, root = LIBRARY_DIR): LoadedTask {
  const dir = join(root, id);
  const task = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8')) as LibraryTask;
  const hidden: Record<string, string> = {};
  const hiddenDir = join(dir, 'hidden');
  if (existsSync(hiddenDir)) walkHidden(hiddenDir, '', hidden);
  const exp = readText(join(hiddenDir, EXPECTATIONS_FILE));
  return {
    task,
    dir,
    hidden,
    expectations: exp === null ? null : (JSON.parse(exp) as HiddenExpectations),
    reference: readText(join(dir, 'reference.patch')) ?? '',
    mrPatch: readText(join(dir, 'mr.patch')),
  };
}

export function loadLibrary(root = LIBRARY_DIR): LoadedTask[] {
  return listTaskIds(root).map((id) => loadTask(id, root));
}

const RATE: Record<TaskClass, TaskBudget> = {
  S: { tokens: 150_000, minutes: 20 },
  M: { tokens: 250_000, minutes: 35 },
  L: { tokens: 350_000, minutes: 50 },
};

function factorOf(task: Pick<LibraryTask, 'kind' | 'stop'>): number {
  if (task.kind === 'review') return 0.5;
  if (task.stop === 'plan') return 0.4;
  return 1;
}

const roundUp = (value: number, step: number): number => Math.ceil(value / step - 1e-9) * step;

/**
 * Бюджет = 2 × оценка. Оценка ядра — только из истории (`economy/budget/estimate.ts`): свежий дом
 * ядра отвечает `no-history`, поэтому здесь закреплённая формула README, а не выдуманные числа.
 */
export function budgetOf(
  task: Pick<LibraryTask, 'class' | 'expectedUnits' | 'kind' | 'stop'>,
): TaskBudget {
  const rate = RATE[task.class];
  const k = task.expectedUnits * factorOf(task) * 2;
  return { tokens: roundUp(rate.tokens * k, 10_000), minutes: roundUp(rate.minutes * k, 5) };
}

/** Пути, которые правка меняет (`diff --git a/x b/y` → обе стороны, без повторов). */
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    out.add(m[1] as string);
    out.add(m[2] as string);
  }
  return [...out].sort();
}

/** Добавленные строки одного файла патча (у нового файла — его текст целиком). */
export function addedText(patch: string, path: string): string {
  const sections = patch.split(/^(?=diff --git )/m);
  const own = sections.find((s) => s.startsWith(`diff --git a/${path} b/${path}\n`)) ?? '';
  return own
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n');
}

/** Файлы зависимостей: офлайн-установка идёт один раз на клон, правка их не трогает. */
export const DEPENDENCY_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|go\.mod|go\.sum)$/;

function git(cwd: string, args: string[], input?: string): string {
  const run = spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    // Системный конфиг Git for Windows несёт autocrlf=true — правка легла бы с CR.
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

/** `git apply` правки в рабочее дерево (без индекса); отказ — исключение с текстом git. */
export function applyPatch(repoDir: string, patch: string): void {
  git(repoDir, ['apply', '--whitespace=nowarn', '-'], patch);
}

/** Скрытые тесты в дерево — только на оценке; модель их никогда не видит. */
export function materialiseHidden(loaded: Pick<LoadedTask, 'hidden'>, repoDir: string): string[] {
  for (const [path, text] of Object.entries(loaded.hidden)) {
    mkdirSync(dirname(join(repoDir, path)), { recursive: true });
    writeFileSync(join(repoDir, path), text);
  }
  return Object.keys(loaded.hidden).sort();
}

/** Дерево обратно на базу: отслеживаемое — к sha, лишнее — прочь, установленные зависимости остаются. */
export function resetToBase(repoDir: string, baseSha: string): void {
  git(repoDir, ['reset', '--hard', '--quiet', baseSha]);
  git(repoDir, ['clean', '-fdxq', '-e', 'node_modules']);
}
