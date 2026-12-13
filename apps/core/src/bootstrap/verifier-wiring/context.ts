import type { Fact } from '@agentdeck/contracts/core/facts';
import type { CheckRegistry, QueueClass } from '@agentdeck/contracts/core/records';
import type { ModelCheckContext } from '../../conductor/checks/index.ts';
import { changedUnitsOf } from '../../conductor/checks/scope.ts';
import { gateBaseOf, unitCopyOf } from '../../conductor/copy/index.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { treeRows } from '../../platform/git.ts';

/**
 * Область запроса проверки: единицы репозитория (`scopeOf`) и контекст вызова модели по шагу задачи
 * (`contextOf`). Вынесено из `queue.ts` (review 🔵5: файл рос сверх предела строк) — здесь только
 * чтение реестра и дерева, очереди, ключа и прогона нет.
 */

/** Единицы репозитория для запроса: реестр, изменённые против базы и проверки по единицам. */
export interface CheckScope {
  registry: Fact<CheckRegistry>;
  registryUnits: string[];
  changedUnits: string[];
  packageChecks: string[];
}

export interface ContextDeps {
  /** Реестр области: закреплённый снимок профиля задачи (G21), иначе живой профиль папки. */
  registry(repo: { repoKey: string; path: string }, taskId?: string): Promise<Fact<CheckRegistry>>;
  /** Секреты окружения сеанса (P61): выдержки ответа `check` модели маскируются и по значению. */
  known?(taskId: string, sessionId: string): readonly string[];
}

export function classOf(stepKind: string): QueueClass {
  if (stepKind.includes('fix')) return 'fix';
  if (stepKind.includes('review')) return 'review';
  if (stepKind.includes('deliver') || stepKind === 'publish') return 'deliver';
  return 'work';
}

export function contextWiring(deps: ContextDeps): {
  scopeOf(
    repo: { repoKey: string; path: string; baseRef: string | null },
    taskId?: string,
  ): Promise<CheckScope>;
  contextOf(
    task: LiveTask,
    b: { stepId: string; stepKind: string; sessionId?: string },
  ): Promise<Fact<ModelCheckContext>>;
} {
  async function scopeOf(
    repo: { repoKey: string; path: string; baseRef: string | null },
    taskId?: string,
  ): Promise<CheckScope> {
    const registry = await deps.registry({ repoKey: repo.repoKey, path: repo.path }, taskId);
    let changedUnits: string[] = [];
    if ('value' in registry) {
      const [rows, baseRows] = await Promise.all([
        treeRows(repo.path, 'worktree'),
        repo.baseRef === null ? null : treeRows(repo.path, repo.baseRef),
      ]);
      // Дерево не прочиталось или базы нет — изменёнными считаются все единицы: сомнение → прогон (04:55).
      changedUnits =
        'value' in rows && baseRows && 'value' in baseRows
          ? changedUnitsOf(registry.value, rows.value, baseRows.value)
          : Object.keys(registry.value.units);
    }
    return {
      registry,
      registryUnits: 'value' in registry ? Object.keys(registry.value.units) : [],
      changedUnits,
      packageChecks:
        'value' in registry
          ? registry.value.checks.filter((c) => c.unit === 'package').map((c) => c.id)
          : [],
    };
  }

  async function contextOf(
    task: LiveTask,
    b: { stepId: string; stepKind: string; sessionId?: string },
  ): Promise<Fact<ModelCheckContext>> {
    const created = task.state.created;
    // Проверка шага идёт в копии его единицы (G7), от её базы проверок; копии ещё нет
    // (псевдозадача, шаг без единицы) — в папке репозитория задачи, как до копий.
    const unitId = task.state.steps[b.stepId]?.unitId;
    const unitRepoKey = unitId ? task.state.units[unitId]?.repoKey : undefined;
    const repo = created?.repos.find((r) => r.repoKey === unitRepoKey) ?? created?.repos[0];
    if (!created || !repo) return { unknown: 'task has no repository pinned' };
    const copy = unitId ? unitCopyOf(task, unitId) : undefined;
    const copyDir = copy?.dir ?? repo.path;
    const baseRef = (unitId ? gateBaseOf(task, unitId) : undefined) ?? repo.baseRef;
    const scope = await scopeOf({ repoKey: repo.repoKey, path: copyDir, baseRef }, task.taskId);
    return {
      value: {
        taskId: task.taskId,
        stepId: b.stepId,
        project: repo.repoKey,
        copyDir,
        class: classOf(b.stepKind),
        phase: b.stepKind === 'final-gate' ? 'final' : 'mid-task',
        registryUnits: scope.registryUnits,
        // Единица JS-реестра названа именем пакета (`@scope/pkg`), а не каталогом: путь из `scope`
        // сводится к ней только по её путям, иначе подсказка об отказе не находит единицу.
        registryUnitPaths:
          'value' in scope.registry
            ? Object.fromEntries(
                Object.entries(scope.registry.value.units).map(([name, u]) => [name, u.paths]),
              )
            : {},
        changedUnits: scope.changedUnits,
        packageChecks: scope.packageChecks,
        registryChecks:
          'value' in scope.registry ? scope.registry.value.checks.map((c) => c.id) : [],
        ...(deps.known && b.sessionId ? { known: deps.known(task.taskId, b.sessionId) } : {}),
      },
    };
  }

  return { scopeOf, contextOf };
}
