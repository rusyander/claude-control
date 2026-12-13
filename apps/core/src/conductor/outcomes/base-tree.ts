import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckRegistry } from '@agentdeck/contracts/core/records';
import { join } from 'node:path';
import { copyWithTimes, linkDir, linkDirEntries, unlinkDirLinks } from '../../platform/copy-fs.ts';
import { addDetachedWorktree } from '../../platform/git.ts';
import { dropAddedWorktree } from '../../platform/git/worktree.ts';
import { pathExists } from '../../platform/safe-io/files.ts';
import { removeVerified } from '../../platform/safe-io/remove.ts';

/**
 * Дерево закреплённой базы рядом с копией (04:68-71, 04:78-79): «красный до» гоняет тест фикса на
 * базе, итог — проверку на базе для класса красного. `worktree add --detach` от копии (общий
 * каталог git), в него — файлы теста из копии (на базе их нет) и ссылки на окружение сборки копии
 * (`node_modules`, `.venv`): без них тест базы падал бы на импорте, а не на своём утверждении.
 * Снимается всегда, ссылки — до снятия: удаление дерева прошло бы сквозь ссылку в зависимости копии.
 */

/**
 * Имя каталога дерева базы: `base-` и случайный хвост id (12 знаков uuidv7). pnpm 12 на Windows
 * пишет `<корень>/node_modules/.pnpm-task-run-state-v1/<64 знака>.<12>-<pid>-1.published` без
 * префикса `\\?\`: путь длиннее 259 знаков — «не удается найти указанный путь» (os error 3) даже при
 * LongPathsEnabled, и прогон базы краснел до первого теста. Полный id съедал 24 знака из этих ~137
 * на корень дерева (07.12: стенд теста — 261 знак).
 */
export const baseTreeName = (id: string): string => `base-${id.slice(-12)}`;

export interface BaseTreeInput {
  copyDir: string;
  baseRef: string;
  /** Пустой каталог под дерево (`<core home>/tmp/checks/base-<хвост id>`); создаёт git. */
  dir: string;
  /** Файлы от корня репозитория, переносимые из копии (тесты фикса). */
  carry: readonly string[];
  /** Каталоги от корня, где у копии лежит окружение сборки ('' — корень, иначе каталог единицы). */
  envRoots: readonly string[];
}

/**
 * Каталоги окружения сборки для дерева базы: корень, каталог каждой единицы и `cwd` каждой проверки.
 * Подпроект вне воркспейса (свой npm в `apps/mobile`) единицей реестра не является, но его проверка
 * идёт в своём каталоге и грузит конфиг раннера из своего `node_modules`: без ссылки на него проверка
 * базы падала на загрузке конфига, до первого теста, и сравнить красный с базой было не с чем.
 */
export function baseEnvRoots(registry: Pick<CheckRegistry, 'units' | 'checks'>): string[] {
  return [
    ...new Set([
      '',
      ...Object.values(registry.units).map((u) => u.paths[0] ?? ''),
      ...registry.checks.map((entry) => entry.cwd),
    ]),
  ];
}

/**
 * `node_modules` — настоящий каталог со ссылками на записи копии (`linkDirEntries`): pnpm 12 не
 * гоняет `pnpm -r` с корнем `node_modules`-ссылкой (F6). Своё состояние задач pnpm пишет сам.
 */
const PNPM_STATE = /^\.pnpm-task-run-state/;

/**
 * Снять дерево. `pnpm -r` перед задачами сверяет зависимости и перекладывает `node_modules` базы
 * сам: ссылки-записи копии (`.pnpm`, `@scope`) он заменяет своими каталогами и junction
 * (`.pnpm/node_modules/<пакет>`), а такие junction `git worktree remove` на Windows не снимает —
 * каталог базы оставался. Остаток удаляется поштучно, ссылки не проходятся (`removeVerified`),
 * затем `prune` снимает регистрацию, если `remove` до неё не дошёл.
 */
async function dropTree(input: BaseTreeInput): Promise<void> {
  await dropAddedWorktree(input.copyDir, input.dir, {}, 60_000);
  if (!pathExists(input.dir)) return;
  removeVerified(input.dir);
  await dropAddedWorktree(input.copyDir, input.dir, {}, 60_000);
}

export async function withBaseTree<T>(
  input: BaseTreeInput,
  use: (dir: string) => Promise<Fact<T>>,
): Promise<Fact<T>> {
  const added = await addDetachedWorktree(input.copyDir, input.dir, input.baseRef);
  if ('failed' in added) return { unknown: `base tree at ${input.baseRef}: ${added.failed}` };
  const links: string[] = [];
  try {
    for (const rel of input.carry) {
      const copied = copyWithTimes(join(input.copyDir, rel), join(input.dir, rel));
      if (!copied.ok) return { unknown: `carry ${rel} into the base tree: ${copied.why}` };
    }
    for (const root of new Set(input.envRoots)) {
      // Нет каталога у копии — нечего связывать; каталог базы уже занят (отслеживаемый
      // `node_modules`?) — прогон идёт как есть, тест назовёт свою ошибку сам.
      const modules = linkDirEntries(
        join(input.copyDir, root, 'node_modules'),
        join(input.dir, root, 'node_modules'),
        (name) => PNPM_STATE.test(name),
        { copy: input.copyDir, base: input.dir },
      );
      links.push(...modules.links);
      const venv = join(input.dir, root, '.venv');
      if ('value' in linkDir(join(input.copyDir, root, '.venv'), venv)) links.push(venv);
    }
    return await use(input.dir);
  } finally {
    // Неснятая ссылка — дерево не удаляется: удаление прошло бы сквозь неё в зависимости копии.
    if (unlinkDirLinks(links)) await dropTree(input);
  }
}
