// Первым: починка fs.rmSync в главном процессе vitest — уборка каталога прогона идёт отсюда.
import './src/lib/fs-repair.ts';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Свой temp на прогон набора. Сотни тестов заводят каталоги через `tmpdir()`, и
 * часть их переживала тест: процесс, отпущенный тестом, дописывал файлы уже после
 * уборки, отделившийся браузер печати держал профиль, а каталог, бывший cwd живого
 * ребёнка, не удалялся. За три дня в настоящем temp легли тысячи каталогов `cc-*`.
 * Здесь всё временное ложится в один каталог прогона, и он уходит целиком в конце.
 * Сам каталог — в настоящем temp, а не в репозитории: тесты «вне репозитория»
 * полагаются на то, что над их проектом нет git.
 */
// GIT_CEILING_DIRECTORIES: git в проекте теста не ищет репозиторий выше temp. Без
// неё проект без своего `git init`, оказавшийся внутри чужого репозитория,
// становился его частью: 07.10 прогон завёл в настоящем репозитории 128 копий
// с ветками — песочница тогда лежала внутри него.
// AGENTDECK_CORE_HOME: дом ядра — пустой каталог прогона, а не настоящий `~/.agentdeck/core`.
// Без неё тест, запустивший чат через рантайм, находил живое ядро этой машины и заводил в нём
// задачи: 02–03.11 в списке задач ядра на странице групп легли 28 задач «BGASK <temp>», часть —
// живыми. Тест, которому нужно ядро, ставит свой дом сам (proxy-host, steps-core-route).
// AGENTDECK_ANALYTICS_MEMO_DIR: память разбора аналитики — каталог прогона, а не настоящий
// `~/.agentdeck/analytics-memo`: маршрут отчёта пишет её при каждом обходе.
const VARS = [
  'TEMP',
  'TMP',
  'TMPDIR',
  'GIT_CEILING_DIRECTORIES',
  'AGENTDECK_CORE_HOME',
  'AGENTDECK_ANALYTICS_MEMO_DIR',
] as const;
const saved = new Map<string, string | undefined>();

function valueFor(name: (typeof VARS)[number], dir: string): string {
  if (name === 'GIT_CEILING_DIRECTORIES') return realpathSync.native(dir);
  if (name === 'AGENTDECK_CORE_HOME') return join(dir, 'core-home');
  if (name === 'AGENTDECK_ANALYTICS_MEMO_DIR') return join(dir, 'analytics-memo');
  return dir;
}
let sandbox: string | undefined;

/**
 * Переменные, которыми ВНЕШНИЙ git (хук, `git bisect run`) уводит команды в свой репозиторий, —
 * список `git rev-parse --local-env-vars`. Тесты зовут git с окружением процесса: 15.11 GIT_DIR от
 * `git bisect run` дошёл до `git init --bare` теста ядра, и общий config настоящего репозитория
 * получил core.bare=true. Снимаются до первого теста, в конце возвращаются (тот же список у ядра).
 */
export const GIT_LOCAL_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
] as const;
const droppedGit = new Map<string, string>();

/** Снять переменные git из `env` (имя без регистра — Windows), вернуть снятые: имя → значение. */
export function dropGitLocalEnv(env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const names = new Set<string>(GIT_LOCAL_ENV);
  const out = new Map<string, string>();
  for (const name of Object.keys(env)) {
    const value = env[name];
    if (!names.has(name.toUpperCase()) || value === undefined) continue;
    out.set(name, value);
    delete env[name];
  }
  return out;
}

export function setup(): void {
  for (const [name, value] of dropGitLocalEnv()) droppedGit.set(name, value);
  // Имя короткое и без слов продукта: «agentdeck…» в пути прятал процессы теста
  // от сканера CLI (свои процессы панели он пропускает), «agent» ломал сверки
  // путей, а лишние 30 знаков в каждом пути выводили инструкции набора за предел
  // и запрос — в 414.
  const dir = mkdtempSync(join(tmpdir(), 'vt-'));
  sandbox = dir;
  for (const name of VARS) {
    saved.set(name, process.env[name]);
    // Потолок — сам каталог прогона: репозиторий, заведённый тестом внутри него,
    // находится, а всё, что выше, — нет. Путём «как на диске»: короткое имя
    // Windows (`RUSYAN~1`) git с потолком не сопоставляет.
    process.env[name] = valueFor(name, dir);
  }
}

export async function teardown(): Promise<void> {
  for (const name of VARS) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of droppedGit) process.env[name] = value;
  droppedGit.clear();
  if (!sandbox) return;
  // Дети, отпущенные последними тестами, ещё выходят и держат свой cwd: ждём их
  // до 10 с. Не дождались — каталог прогона один, а не тысячи.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
