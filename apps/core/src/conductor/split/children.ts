import { join } from 'node:path';
import { readTextFact } from '../../platform/safe-io/files.ts';
import type { EstimateBody } from '@agentdeck/contracts/core/estimate';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { estimateTask, REQUEST_ARTIFACT } from '../estimate/index.ts';
import type { SplitEnv } from '../estimate/estimate.types.ts';
import { itemCmdId } from '../intake/item-id.ts';
import type { TaskRegistry } from '../tasks.ts';
import { dependentBaseOf, parentBaseFacts } from './child-base.ts';
import { partsNeedIntegration } from './integration.ts';
import type { ProposedUnit } from './split.types.ts';
import type { XlWave } from './xl-wave.ts';

/**
 * Дочерние задачи XL (этап 11, D18, W3-18, P135): одна цель класса XL делится не единицами одной
 * задачи, а задачами — тем же утверждением/правкой деления (точка 10), на уровне задачи. Каждая
 * часть деления — своя задача тем же путём оценки (приём, разведка, план, работа, ревью,
 * публикация) с `parentTaskId` родителя и общей группой; места сеансов делит распределитель.
 * Родитель единиц не создаёт: его итог — деление и дети, дальше он кончается сам (`next`).
 */

/** Строка журнала родителя: какие дочерние задачи созданы запуском (detail — `waveDetail`). */
export const XL_CHILDREN_SIGNAL = 'xl-children';

/** Группа детей XL: группа родителя, если он сам из группы, иначе своя. */
export function childGroupOf(parent: LiveTask): string {
  return parent.state.created?.groupId ?? `xl-${parent.taskId}`;
}

/**
 * Делить ли задачами: задача ведущего класса XL, сама не дочерняя (глубина одна), деление на ≥ 2
 * части. Ребёнок XL делится единицами, как L, — иначе цель дробилась бы без конца.
 *
 * Параллельные части одного репозитория детям не отдаются (s13, ts-l-01): ребёнок публикует свой
 * MR один, интеграции над детьми нет, и красное от параллельных соседей никто бы не рассудил —
 * либо ребёнок упирался в него на целом репозитории, либо оно уходило бы в основную ветку
 * нерассуждённым. Такое деление идёт единицами одной задачи, как у L: единица интеграции и
 * шлюз части. Детьми остаются цепочки и части по одной на репозиторий.
 */
export function splitsIntoTasks(task: LiveTask, units: readonly ProposedUnit[]): boolean {
  const created = task.state.created;
  if (!created?.lead || created.parentTaskId) return false;
  return (
    task.state.lead?.taskClass?.class === 'XL' && units.length >= 2 && !partsNeedIntegration(units)
  );
}

/** Запрос родителя (уже под маской DLP); не прочитан — ребёнок идёт по названию своей части. */
async function parentRequest(task: LiveTask): Promise<string> {
  const read = await readTextFact(join(task.dir, REQUEST_ARTIFACT));
  return 'value' in read ? read.value : '';
}

const pathsOf = (unit: ProposedUnit): string =>
  unit.ownedPaths.length > 0 ? unit.ownedPaths.join(', ') : '(not named)';

/**
 * Чьи пункты запроса — чужие: соседние части деления со своими путями. Без этой строки ревью
 * ребёнка сверяло список с ЦЕЛЫМ запросом родителя и дописывало пункты соседей (настоящий прогон
 * этапа 13, 001g: ребёнок core-lib получил требования CLI, веба и отчёта — публикация закрыта).
 */
function siblingsLine(unit: ProposedUnit, all: readonly ProposedUnit[]): string {
  const others = all.filter((u) => u.name !== unit.name);
  if (others.length === 0) return '';
  const named = others.map((u) => `"${u.name}" (${pathsOf(u)})`).join('; ');
  return (
    `Other parts, each done by its own task: ${named}.\n` +
    'Requirements of this task are only the points of the request inside its owned paths; a point ' +
    'another part owns is not missing here.\n'
  );
}

/**
 * Тело оценки ребёнка: часть деления, база — приколотая база родителя (или `baseSha` — голова
 * зависимости, `child-base.ts`), сценарий — его. `siblings` — все части деления: запрос ребёнка
 * называет соседей, чтобы его разбор и ревью требований не брали их пункты.
 */
export function childBody(
  parent: LiveTask,
  unit: ProposedUnit,
  cmdId: string,
  parentText = '',
  baseSha?: string,
  siblings: readonly ProposedUnit[] = [],
): EstimateBody {
  const created = parent.state.created;
  if (!created) throw new Error(`task ${parent.taskId} has no task.created`);
  const scenario = parent.state.scenario?.ref ?? created.scenario;
  const deps = unit.deps.length > 0 ? `; after: ${unit.deps.join(', ')}` : '';
  const request =
    `Part "${unit.name}" of the task "${created.title}" (owned paths: ${pathsOf(unit)}${deps}).\n` +
    siblingsLine(unit, siblings) +
    '\n' +
    parentText;
  return {
    cmdId,
    proof: {},
    fields: {
      title: `${created.title} · ${unit.name}`.slice(0, 300),
      request,
      repos: created.repos
        .filter((r) => r.repoKey === unit.repoKey)
        .map((r) => ({ path: r.path, baseRef: baseSha ?? r.baseRef })),
      scenario: { id: scenario.id, version: scenario.version },
      launchPolicy: 'auto',
      ciWait: created.ciWait,
      ...(created.lang ? { lang: created.lang } : {}),
    },
  };
}

/** Итог создания детей — волна (`xl-wave.ts`): кто создан, кто отказан, местом части. */
export type ChildTasksMade = XlWave;

/**
 * Среда оценки ребёнка: разрешённый набор — ТЕКУЩИЙ набор родителя (последний `routes.set` поверх
 * `task.created`), не настройка. Без этого сужение родителя командой человека до создания детей
 * терялось: прогон этапа 13 (P11) сузил родителя до `claude/local:own`, а дети XL пошли по набору
 * настройки на маршрут по умолчанию и судились чужой моделью.
 */
function childEnvOf(env: SplitEnv, parent: LiveTask, repoKey: string): SplitEnv {
  const level = parent.state.created?.routesSourceLevel;
  // Провайдер по умолчанию D — тоже родительский: без него роли тройок ребёнка не судятся и чужой
  // CLI набора несёт в нём все роли, включая роли ведущего (этап 18, P195).
  const d = parent.state.created?.defaultAdapter;
  return {
    ...env,
    allowedRoutes: () => ({
      routes: allowedRoutesOf(parent.state),
      // Настройки — по репозиторию самого ребёнка (его проект), не машинные умолчания (F-209).
      level: level ?? env.allowedRoutes(repoKey).level,
      ...(d ? { defaultAdapter: d } : {}),
    }),
  };
}

/**
 * Правки модели/CLI/усилия области задачи родителя — в журнал ребёнка тем же порядком, область —
 * сам ребёнок: выбор человека «вся задача на этой модели» касается и её частей. Правки единиц и
 * шагов родителя остаются его: его единицы закрыты запуском деления.
 */
function inheritOverrides(parent: LiveTask, child: LiveTask, cmdId: string): void {
  for (const o of parent.state.overrides) {
    if (o.scope !== 'task' || o.scopeId !== parent.taskId) continue;
    child.append({
      kind: 'override.set',
      actor: 'core',
      cmdId,
      data: {
        cmdId,
        scope: 'task',
        scopeId: child.taskId,
        field: o.field,
        value: o.value,
        timing: o.timing,
      },
    });
  }
}

/**
 * Создать дочерние задачи по частям деления. `cmdId` ребёнка выводится из `splitId` и места части
 * в ПОЛНОМ упорядоченном списке (повтор запуска после краха находит уже созданного по
 * `origin.cmdId`, второго не создаёт). `only` — имена этой волны (Q-2 s11: часть с зависимостями
 * создаётся, когда её зависимости сданы); нет — все части.
 */
export async function createChildTasks(
  registry: TaskRegistry,
  env: SplitEnv,
  parent: LiveTask,
  splitId: string,
  units: readonly ProposedUnit[],
  only?: readonly string[],
): Promise<ChildTasksMade> {
  const groupId = childGroupOf(parent);
  const lead = parent.state.created?.lead;
  const made: ChildTasksMade = { children: [], refusedUnits: [], taskIds: [], problems: [] };
  const text = await parentRequest(parent);
  // Ссылка базы ребёнка — ссылка родителя (`origin/main`), не sha: MR ребёнка смотрит в основную
  // ветку; дети прежних волн — чьи головы берут зависимые части (Q-2 s11, `child-base.ts`).
  const facts = parentBaseFacts(parent, XL_CHILDREN_SIGNAL, splitId, units);
  const repos = parent.state.created?.repos ?? [];
  const ceiling = parent.state.created?.modelCeiling ?? null;
  const refuse = (unit: ProposedUnit, place: number, why: string): void => {
    made.problems.push(`${unit.name}: ${why}`);
    made.refusedUnits.push({ unit: place, why });
  };
  for (const [i, unit] of units.entries()) {
    if (only && !only.includes(unit.name)) continue;
    const repoPath = repos.find((r) => r.repoKey === unit.repoKey)?.path;
    const base = repoPath ? await dependentBaseOf(registry, repoPath, unit, facts.byName) : null;
    if (base && 'refused' in base) {
      refuse(unit, i + 1, base.refused);
      continue;
    }
    const body = childBody(parent, unit, itemCmdId(splitId, i + 1), text, base?.sha, units);
    const out = await estimateTask(body, registry, childEnvOf(env, parent, unit.repoKey), {
      pinRef: (repoKey) => facts.pins.get(repoKey),
      // Единица 0 ребёнка держит пути своей части, не `**`: суд владения видит правки соседних частей.
      ownedPaths: unit.ownedPaths,
      opened: (child, cmdId) => inheritOverrides(parent, child, cmdId),
      created: () => ({
        parentTaskId: parent.taskId,
        groupId,
        // Потолок модели родителя (человек опустил его для всей задачи) — и его частей.
        ...(ceiling ? { modelCeiling: ceiling } : {}),
        ...(lead ? { lead: { profile: lead.profile } } : {}),
        ...(parent.state.created?.reviewMode
          ? { reviewMode: parent.state.created.reviewMode }
          : {}),
        // Пол плана тоже родительский (P213): правка настроек посреди XL детей не меняет.
        ...(parent.state.created?.planFloor ? { planFloor: parent.state.created.planFloor } : {}),
      }),
    });
    if (out.status === 422) refuse(unit, i + 1, out.problems.join('; '));
    else {
      made.taskIds.push(out.reply.taskId);
      made.children.push({ unit: i + 1, taskId: out.reply.taskId });
    }
  }
  return made;
}

/** Части первой волны XL: без зависимостей (остальные ждут сданных зависимостей, Q-2 s11). */
export function firstWave(units: readonly ProposedUnit[]): string[] {
  return units.filter((u) => u.deps.length === 0).map((u) => u.name);
}
