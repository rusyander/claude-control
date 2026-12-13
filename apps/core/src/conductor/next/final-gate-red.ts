import type { Scenario, StepDef } from '@agentdeck/contracts/core/scenario';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { integrationSkipOf } from '../gates/integrated.ts';
import { nextRound } from './active.ts';
import { latest, remedied } from './attempts.ts';
import {
  END_REASON,
  type Attempt,
  type GateUnmet,
  type NextAction,
  type UnitView,
} from './next.types.ts';
import { fixDefOf } from './publish.ts';

/**
 * Красная финальная проверка, которую лечит правка кода (настоящий прогон этапа 13, ts-s-01d):
 * ревью чистое → правка пропущена → состав отказал `red-unchanged` (красный `js:lint` в изменённом
 * замыкании). Шаг ядра без модели код не меняет, а судья `next` гнал ту же проверку по кругу —
 * тот же красный, предел кругов, единица закрыта, три зависимые не начались. Теперь такой отказ
 * кончает шаг `gate-red: …` (как отказ публикации — `publish-refused`), дальше правка с условиями
 * отказа в брифе, после сданной правки — проверка следующим кругом под пределом кругов (точка 6).
 * Отказ одним окружением (`service-env`) или сценарий без правки — прежний путь: круг заново.
 */

/**
 * Условие, которое правка кода этой единицы не лечит: окружение, стенд, движок (`verifier/compose`)
 * и красное в файле соседа по делению, которого единица взять не может — параллельного или уже
 * идущего (`split-conflict`, go-m-01). Такой отказ идёт к пределу кругов и человеку без круга правки.
 */
export const ENV_ONLY_UNMET: ReadonlySet<string> = new Set(['service-env', 'split-conflict']);
/** Символов причины на условия: `step.ended.reason` ≤ 2000, остаток назван числом. */
const ITEMS_CHARS = 1800;

/**
 * Шаг правки, которым единица может пойти: в сценарии есть, и роль единицы его не снимает
 * (единица интеграции идёт только своими шагами — её конфликт чинится в ветках единиц).
 */
export function fixFor(state: TaskFoldState, scenario: Scenario, unitId: string): StepDef | null {
  const fix = fixDefOf(scenario);
  if (!fix || integrationSkipOf(state, fix.id, unitId) !== null) return null;
  return fix;
}

/** Хоть одно условие отказа лечит правка кода (всё, кроме окружения). */
export function codeRemedies(unmet: readonly GateUnmet[] | undefined): boolean {
  return (unmet ?? []).some((u) => !ENV_ONLY_UNMET.has(u.code));
}

const itemOf = (u: GateUnmet): string => `${u.code} ${u.subject.replace(/;/g, ',')}`.trim();

/**
 * Причина конца шага финальной проверки `gate-red: <код крючка>: a; b` или `null` — отказ не для
 * правки (нет условий, лечимых кодом, или единице нечем править): тогда прежний красный круг.
 */
export function gateRedReason(
  state: TaskFoldState,
  scenario: Scenario,
  unitId: string,
  verdict: { code: string; unmet?: readonly GateUnmet[] },
): string | null {
  if (!codeRemedies(verdict.unmet) || !fixFor(state, scenario, unitId)) return null;
  const items = (verdict.unmet ?? []).map(itemOf);
  const kept: string[] = [];
  let used = 0;
  for (const item of items) {
    if (used + item.length + 2 > ITEMS_CHARS) break;
    kept.push(item);
    used += item.length + 2;
  }
  if (kept.length < items.length) kept.push(`+${items.length - kept.length} more`);
  return `${END_REASON.gateRed}: ${verdict.code}: ${kept.join('; ')}`;
}

/** Условия из причины `gate-red: <код>: a; b` (обратный ход `gateRedReason`); хвост «+N more» — числом. */
export function gateRedItems(reason: string | undefined): { items: GateUnmet[]; more: number } {
  const tail = (reason ?? '').replace(new RegExp(`^\\s*${END_REASON.gateRed}\\s*:[^:]*:`), '');
  const items: GateUnmet[] = [];
  let more = 0;
  for (const raw of tail.split(';')) {
    const item = raw.replace(/\s+/g, ' ').trim();
    if (item === '') continue;
    const extra = /^\+(\d+) more$/.exec(item);
    if (extra) {
      more += Number(extra[1]);
      continue;
    }
    const space = item.indexOf(' ');
    items.push(
      space < 0
        ? { code: item, subject: '' }
        : { code: item.slice(0, space), subject: item.slice(space + 1) },
    );
  }
  return { items, more };
}

/**
 * Последняя попытка финальной проверки кончилась `gate-red`: правка, сданная после неё, — проверка
 * следующим кругом; правки ещё не было — шаг правки. Оба хода — под пределом кругов проверки
 * (точка 6, ключ `round-cap:<единица>:<проверка>:<круг>` — один вопрос на круг; «остановить» —
 * конец единицы): правка, после которой проверке не дан круг, — работа модели впустую. Цикл
 * конечен: каждая правка двигает круг проверки к пределу.
 */
export function afterGateRed(
  state: TaskFoldState,
  scenario: Scenario,
  view: UnitView,
  def: StepDef,
  last: Attempt,
): NextAction {
  const unitId = view.unitId;
  const fix = fixFor(state, scenario, unitId);
  const round = last.rec.round + 1;
  const f = fix ? latest(view, fix.id) : undefined;
  const go: NextAction =
    !fix || remedied(view, last)
      ? { kind: 'start-step', unitId, stepDefId: def.id, round, why: 'red' }
      : {
          kind: 'start-step',
          unitId,
          stepDefId: fix.id,
          round: f ? f.rec.round + 1 : 0,
          why: 'fix',
        };
  const capped = nextRound(state, unitId, def, round, last.stepId, false, go);
  // Ответ «остановить» на кончившийся шаг: шаг уже кончился — кончается единица.
  return capped.kind === 'stop-step'
    ? { kind: 'end-unit', unitId, event: 'close', reason: capped.reason }
    : capped;
}
