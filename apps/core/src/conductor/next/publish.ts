import type { Scenario, StepDef } from '@agentdeck/contracts/core/scenario';
import { publicationOf } from '../../journal/reduce/publish.ts';
import type { TaskFoldState, UnitRecord } from '../../journal/reduce/reduce.types.ts';
import { integratedGate } from '../gates/integrated.ts';
import { nextRound } from './active.ts';
import { answerOwed } from './after-publish.ts';
import { endCode, latest, remedied } from './attempts.ts';
import {
  END_REASON,
  PUBLISH_NEXT,
  type Attempt,
  type NextAction,
  type NextInput,
  type OpenAfterPublish,
  type PublishNext,
  type UnitView,
} from './next.types.ts';

/**
 * Публикация глазами судьи `next` (05 §Push and MR, §After publish; замена G8): единица идёт по
 * машине «готово к публикации» → «опубликовано» → «отвечает» → «сдано». Здесь только суд по
 * свёртке — публикует крючок `onPublish` (зона P), шаг публикации — шаг ядра.
 */

/** Единица опубликовала своё: её потребители по рёбрам могут публиковаться (P76). */
export const UNIT_PUBLISHED: ReadonlySet<string> = new Set([
  'published',
  'answering',
  'done',
  'conditional',
]);

/** Шаг правки сценария, которым идут правка по отказу и разрешение конфликта (G1). */
export function fixDefOf(scenario: Scenario): StepDef | undefined {
  return scenario.steps.find((s) => s.kind === 'fix');
}

/** `publish-refused: <next>: …` → что дальше; неизвестное — `null` (обычный провал шага). */
export function refusalNext(reason: string | undefined): PublishNext | null {
  const parts = (reason ?? '').split(':').map((p) => p.trim());
  if (parts[0] !== END_REASON.publishRefused) return null;
  return (PUBLISH_NEXT as readonly string[]).includes(parts[1] ?? '')
    ? (parts[1] as PublishNext)
    : null;
}

/** Нужен ли ответ: открытая нить ревьюера или конфликт по единственному чтению при открытии MR. */
export function needsAnswer(state: TaskFoldState, unitId: string): boolean {
  const read = publicationOf(state, unitId).read;
  return read !== null && (read.conflict || read.threads.some((t) => !t.resolved));
}

/**
 * Носитель доработки (P162, `created.reworkOf`), чей шаг ответа ещё не сдан: работа — слово
 * человека в запросе, не нити MR, поэтому шаг идёт и без открытых нитей — ровно до первой сдачи.
 */
function reworkUnanswered(state: TaskFoldState, view: UnitView, def: StepDef): boolean {
  if (!state.created?.reworkOf) return false;
  return !(view.byDef.get(def.id) ?? []).some((a) => a.rec.state === 'done');
}

/** Есть открытые нити (без конфликта): только им нужен шаг ответа ревьюерам. */
function openThreads(state: TaskFoldState, unitId: string): number {
  return publicationOf(state, unitId).read?.threads.filter((t) => !t.resolved).length ?? 0;
}

function retry(unitId: string, def: StepDef, last: Attempt): NextAction {
  return { kind: 'start-step', unitId, stepDefId: def.id, round: last.rec.round + 1, why: 'retry' };
}

/**
 * Виды шагов, которые могут менять дерево копии: правка (и разрешение конфликта — тот же шаг),
 * работа, ответ ревьюерам с правкой, шаг пользователя (что он делает, ядро не знает — считать, что
 * меняет). Ревью, проверки, вопросы и публикация дерево не трогают.
 */
const TREE_KINDS: ReadonlySet<string> = new Set(['work', 'fix', 'answer-reviewers', 'custom']);

/** Шаг финальной проверки, после которого идёт публикация (её `after`). */
function gateOf(scenario: Scenario, def: StepDef): StepDef | undefined {
  return def.after
    .map((id) => scenario.steps.find((s) => s.id === id))
    .find((s) => s?.kind === 'final-gate');
}

/**
 * Средство отказа сменило дерево после последней сданной финальной проверки (настоящий прогон
 * этапа 13 be-m-01e): публикация снова пошла бы мимо проверки и отказала бы
 * `regate: composition-mismatch`. Правку прямо перед проверкой ловит уже `staleBy` (по сданной
 * попытке); здесь — шаг дерева не из её `after` (работа, шаг пользователя выше по цепочке). Тогда —
 * проверка следующим кругом; средство без дерева (ответ, ожидание форжа) — публикация сразу.
 */
function regateAfterRemedy(
  scenario: Scenario,
  view: UnitView,
  def: StepDef,
  last: Attempt,
): NextAction | null {
  const gate = gateOf(scenario, def);
  const g = gate ? latest(view, gate.id) : undefined;
  if (!gate || !g || g.rec.state !== 'done') return null;
  const after = Math.max(last.rec.startedSeq, g.rec.startedSeq);
  for (const step of scenario.steps) {
    if (!TREE_KINDS.has(step.kind)) continue;
    for (const a of view.byDef.get(step.id) ?? []) {
      if (a.rec.state === 'done' && a.rec.startedSeq > after)
        return {
          kind: 'start-step',
          unitId: view.unitId,
          stepDefId: gate.id,
          round: g.rec.round + 1,
          why: 'stale',
        };
    }
  }
  return null;
}

/** Отказ публикатора (P03): его `next` ведёт к правке, конфликту, вопросу, ожиданию форжа. */
function afterRefusal(
  input: NextInput,
  scenario: Scenario,
  view: UnitView,
  def: StepDef,
  last: Attempt,
  next: PublishNext,
): NextAction {
  const { state } = input;
  const unitId = view.unitId;
  if (remedied(view, last))
    return regateAfterRemedy(scenario, view, def, last) ?? retry(unitId, def, last);
  // Сюда доходит только при зелёных воротах `integrated` нового круга (`publishStep` выше).
  if (next === 'reintegrate') return retry(unitId, def, last);
  if (next === 'wait-forge') {
    // Ждёт только публикация этой единицы (P77): срок — от стены строки `publish.backoff`.
    const backoff = publicationOf(state, unitId).backoff;
    if (backoff && backoff.seq > last.rec.startedSeq) {
      const until = backoff.at + backoff.waitMs;
      if (input.nowMs !== undefined && input.nowMs < until) {
        return {
          kind: 'wait',
          reason: `publish waits for the forge: attempt ${backoff.attempt}, ${backoff.cause}`,
          untilWallMs: until,
        };
      }
    }
    return retry(unitId, def, last);
  }
  if (next === 'ask') {
    // Готовность ждёт снятых точек человека задачи (05 §Readiness): пока хоть одна открыта —
    // ждать; все сняты — публикация снова (готовность судит заново по свежей свёртке).
    const open = Object.values(state.asks).filter((a) => a.state === 'open').length;
    if (open > 0) {
      return { kind: 'wait', reason: `publish waits for ${open} open human point(s)` };
    }
    return retry(unitId, def, last);
  }
  if (next === 'regate') {
    const gate = gateOf(scenario, def);
    if (!gate) return retry(unitId, def, last);
    const g = latest(view, gate.id);
    return {
      kind: 'start-step',
      unitId,
      stepDefId: gate.id,
      round: g ? g.rec.round + 1 : 0,
      why: 'stale',
    };
  }
  const fix = fixDefOf(scenario);
  if (!fix) {
    return {
      kind: 'end-unit',
      unitId,
      event: 'close',
      reason: `${last.rec.reason ?? next}: the scenario has no fix step`,
    };
  }
  const f = latest(view, fix.id);
  return {
    kind: 'start-step',
    unitId,
    stepDefId: fix.id,
    round: f ? f.rec.round + 1 : 0,
    why: next === 'resolve-conflict' ? 'resolve-conflict' : 'fix',
  };
}

/** Предшественники единицы, закрытые без публикации. */
export function closedPredecessors(state: TaskFoldState, unit: UnitRecord): string[] {
  return unit.after.filter((id) => state.units[id]?.state === 'closed');
}

/** Одна причина для закрытия за закрытым предшественником: у шага публикации и у плановой (s13). */
export function closedBeforePublishing(ids: readonly string[]): string {
  return `predecessor ${ids.join(', ')} closed before publishing`;
}

/**
 * Шаг публикации, ещё не сданный. `running` — единица становится «готово к публикации»; дальше
 * порядок по рёбрам (P76): предшественник не опубликован — ждать, закрыт — единица тоже.
 */
export function publishStep(
  input: NextInput,
  scenario: Scenario,
  view: UnitView,
  unit: UnitRecord,
  def: StepDef,
): NextAction | null {
  const { state } = input;
  const unitId = view.unitId;
  if (unit.state === 'running') {
    return {
      kind: 'end-unit',
      unitId,
      event: 'ready',
      reason: 'all steps before publish satisfied',
    };
  }
  const closed = closedPredecessors(state, unit);
  if (closed.length > 0) {
    return { kind: 'end-unit', unitId, event: 'close', reason: closedBeforePublishing(closed) };
  }
  const behind = unit.after.filter((id) => !UNIT_PUBLISHED.has(state.units[id]?.state ?? ''));
  if (behind.length > 0) {
    return { kind: 'wait', reason: `publish order: waits for unit ${behind.join(', ')}` };
  }
  // Ворота `integrated` (W3-18b): единица с интеграцией публикуется только после её зелёного.
  const integrated = integratedGate(state, unitId);
  if (integrated?.kind === 'red')
    return { kind: 'end-unit', unitId, event: 'close', reason: integrated.reason };
  if (integrated?.kind === 'wait') return { kind: 'wait', reason: integrated.reason };
  const last = latest(view, def.id);
  if (!last) return { kind: 'start-step', unitId, stepDefId: def.id, round: 0, why: 'first' };
  if (last.rec.state === 'failed' && endCode(last.rec) === END_REASON.publishRefused) {
    const next = refusalNext(last.rec.reason);
    if (next) return afterRefusal(input, scenario, view, def, last, next);
  }
  // Провал без отказа (сбой, нет публикатора) — обычный провал шага, его ведёт `next.ts`.
  if (last.rec.state === 'failed') return null;
  // Сдана, но устарела (правка после MR, ответ ревьюерам с правкой): публикация снова.
  return { kind: 'start-step', unitId, stepDefId: def.id, round: last.rec.round + 1, why: 'stale' };
}

/**
 * Шаг хвоста после публикации. `ready-to-publish` с уже сданной публикацией — «опубликовано»;
 * `published` с нитями или конфликтом — «отвечает»; ответ без нитей — пропуск ядра, кроме
 * носителя доработки: его шаг ответа идёт по слову человека (`reworkUnanswered`).
 */
export function tailStep(
  state: TaskFoldState,
  view: UnitView,
  unit: UnitRecord,
  def: StepDef,
  open?: OpenAfterPublish,
): NextAction | null {
  const unitId = view.unitId;
  if (unit.state === 'ready-to-publish') {
    return { kind: 'end-unit', unitId, event: 'published', reason: 'publish step done' };
  }
  if (def.kind !== 'answer-reviewers') return null;
  // Требование зоны открылось после MR (остаток D5): ответ на него — новый круг шага ответа.
  const owed = latest(view, def.id);
  if (unit.state === 'answering' && owed?.rec.state !== 'failed' && answerOwed(view, def, open)) {
    const round = owed ? owed.rec.round + 1 : 0;
    const go: NextAction = { kind: 'start-step', unitId, stepDefId: def.id, round, why: 'stale' };
    if (!owed) return go;
    // Круг ответа идёт под тем же пределом G14, что круги ревью: сверх него — вопрос точки 6.
    const capped = nextRound(state, unitId, def, round, owed.stepId, false, go);
    return capped.kind === 'stop-step'
      ? { kind: 'end-unit', unitId, event: 'close', reason: capped.reason }
      : capped;
  }
  const rework = reworkUnanswered(state, view, def);
  if (unit.state === 'published' && (needsAnswer(state, unitId) || rework)) {
    return {
      kind: 'end-unit',
      unitId,
      event: 'threads-found',
      reason: needsAnswer(state, unitId)
        ? 'reviewer threads or a conflict at MR open'
        : `rework of task ${state.created!.reworkOf!.taskId}: the human note is the work`,
    };
  }
  if (openThreads(state, unitId) > 0 || rework) return null;
  const last = latest(view, def.id);
  return {
    kind: 'skip-step',
    unitId,
    stepDefId: def.id,
    round: last ? last.rec.round + 1 : 0,
    basis: 'core',
    reason: `${END_REASON.noThreads}: no reviewer threads`,
  };
}

/**
 * «Отвечает» с конфликтом (G14): после MR — шаг правки сливает базу, один раз на чтение; никакой
 * перебазировки и силы. Правка уже шла после чтения — дальше обычный ход хвоста.
 */
export function resolveConflict(
  state: TaskFoldState,
  scenario: Scenario,
  view: UnitView,
  unit: UnitRecord,
): NextAction | null {
  const read = publicationOf(state, view.unitId).read;
  if (unit.state !== 'answering' || !read?.conflict) return null;
  const fix = fixDefOf(scenario);
  if (!fix) return null;
  const f = latest(view, fix.id);
  if (f && f.rec.startedSeq > read.seq) return null;
  return {
    kind: 'start-step',
    unitId: view.unitId,
    stepDefId: fix.id,
    round: f ? f.rec.round + 1 : 0,
    why: 'resolve-conflict',
  };
}

/** Все шаги сданы: событие машины единицы по её состоянию. */
export function unitEndEvent(
  unit: UnitRecord,
  publishes: boolean,
): Extract<NextAction, { kind: 'end-unit' }>['event'] {
  switch (unit.state) {
    case 'ready-to-publish':
      return 'published';
    case 'published':
      return 'no-threads';
    case 'answering':
      return 'answered';
    default:
      return publishes ? 'ready' : 'close';
  }
}
