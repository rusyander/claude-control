import { defaultProviderOf } from '../../economy/route-grants.ts';
import type { TierDecision, TierInput } from '../../economy/tier.types.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { GrantIds } from '../../economy/route-grants.types.ts';
import { contourNarrow } from '../../policy/resolve/resolve.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';

/**
 * Набор, который судит `tier`, — один на суд шага (`decideRouting`, `offerJudgeOf`) и на пробы
 * правок человека (`set-model`, `set-cli`, пары риска ревью, переходник вопроса панели): иначе проба
 * приняла бы правку, а шаг кончился бы `no-route` (или наоборот) на первом расхождении.
 *
 * Сюда входит только то, что не зависит от шага и момента: набор свёртки (`set-route` поверх
 * `task.created`) под контуром (P118), провайдер по умолчанию (этап 18), «платный при отказе»
 * (P117), живой реестр маршрутов загрузки и лестницы переходников (потолок задачи на чужом CLI —
 * W3-D: иначе проба назвала бы модель, которую шаг не запустит).
 *
 * Вне общей части — вход суда шага в момент старта сессии; у пробы нет ни шага, ни момента:
 * - окна маршрутов и «сессия уже шла» (`started`/`startedOn`, P169): отказ окна держит шаг, а
 *   не кончает его `no-route`;
 * - факты шага (`stepKind`, роль, `avoidAdapter`, `author`, проверки) и делегирование (P200);
 * - `servedModels` и `busySlots` — их читают только суд делегата и P169;
 * - `capabilities`/`routeCapabilities` — их читают пол ревьюера (нужен `author`) и делегат.
 *
 * Переданы, но вердикт пробы не меняют: «платный при отказе» действует только на маршруты,
 * пропущенные окном, и на начатую задачу (P117, P169); провайдер по умолчанию не судит роли при
 * закреплённом CLI (`set-cli` с `adapter`, переходник вопроса панели, `route-grants.ts`). Оба
 * здесь, чтобы проба и шаг брали один вход, а не чтобы проба их судила.
 */

export interface JudgedSetPorts {
  /** Активный контур (уровень 1); нет — набор как есть. */
  contour?: ContourPolicy;
  /** Живой реестр маршрутов загрузки; нет — набор задачи без сверки с реестром. */
  registry?: TierInput['registry'];
  /** Лестницы переходников загрузки (W3-D); нет — потолок задачи берётся как есть. */
  ladders?: TierInput['ladders'];
}

/**
 * Кто судит набор: правки и уровень (задача, единица, шаг), по которым берётся D. Суд шага — правки
 * свёртки и его `{ taskId, unitId, stepId }`; проба правки — пробные строки и уровень правки. Нет —
 * D задачи по правкам свёртки (проба уровня задачи, вход без шага).
 */
export interface JudgedBy {
  overrides: TaskFoldState['overrides'];
  ids: GrantIds;
}

export type JudgedBase = Pick<TierInput, 'allowed'> &
  Partial<Pick<TierInput, 'paidOnRefusal' | 'defaultAdapter' | 'registry' | 'ladders'>>;

export interface JudgedSet {
  base: JudgedBase;
  contoured: ReturnType<typeof contourNarrow>;
}

/**
 * Провайдер по умолчанию D задачи сейчас — тот, по которому суд шага судит роли: правка задачи
 * (`set-cli` `mode:'default'`, чат панели шлёт её после создания), иначе `task.created`. Слияние
 * планов и строка делегирования в оценке берут D отсюда, а не из `created` напрямую: иначе вход CLI,
 * ставший D, остался бы планировщиком (его план — судья), а маршруты механики считались бы от
 * чужого D.
 */
export function taskDefaultAdapterOf(state: TaskFoldState): string | undefined {
  const created = state.created;
  if (!created) return undefined;
  return defaultProviderOf(
    {
      overrides: state.overrides,
      ...(created.defaultAdapter ? { defaultAdapter: created.defaultAdapter } : {}),
    },
    { taskId: state.taskId, unitId: null, stepId: null },
  ).adapter;
}

export function judgedSetOf(
  state: TaskFoldState,
  ports: JudgedSetPorts = {},
  by?: JudgedBy,
): JudgedSet {
  const created = state.created;
  // D — тот, по которому судит `tier` (`defaultProviderOf` с правками и уровнем судьи), и тот же, что у
  // запуска (`resolveAllowedRoutes`): без него роли сведённых контуром троек одного CLI складывались
  // бы как у задачи без D (F-336), а набор, свёрнутый по D задачи, не совпал бы с судом шага, чей D
  // задан на единице или шаге (F-35).
  const d = by
    ? defaultProviderOf(
        {
          overrides: by.overrides,
          ...(created?.defaultAdapter ? { defaultAdapter: created.defaultAdapter } : {}),
        },
        by.ids,
      ).adapter
    : taskDefaultAdapterOf(state);
  const contoured = contourNarrow(allowedRoutesOf(state), ports.contour, d);
  return {
    base: {
      allowed: contoured.ok ? contoured.set : [],
      ...(created?.paidOnRefusal === undefined ? {} : { paidOnRefusal: created.paidOnRefusal }),
      // Этап 18: провайдер по умолчанию задачи — роли ведущего на нём, чужие тройки — только свои роли.
      ...(created?.defaultAdapter === undefined ? {} : { defaultAdapter: created.defaultAdapter }),
      ...(ports.registry ? { registry: ports.registry } : {}),
      ...(ports.ladders ? { ladders: ports.ladders } : {}),
    },
    contoured,
  };
}

/**
 * Вердикт контура поверх решения `tier` (меняет `tier` на месте): шлюз `down` — первая причина
 * отказа; иначе — причины перевода троек на шлюз и модель контура по умолчанию, если её никто не
 * назвал (s10 G7).
 */
export function contourVerdict(tier: TierDecision, contoured: JudgedSet['contoured']): void {
  if (!contoured.ok) {
    tier.reasons.unshift(contoured.reason);
    return;
  }
  tier.reasons.push(...contoured.applied.map((a) => `${a.path}: ${a.reason}`));
  const fill = contoured.fill;
  if (fill && tier.ok && tier.model === null && tier.route.id === fill.routeId) {
    tier.model = fill.model;
    tier.sources.model = 'contour';
    tier.reasons.push(`model ${fill.model} is the default of the required contour`);
  }
}
