import type { JournalDataV1 } from '@agentdeck/contracts/core/journal';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import type { Scenario, ScenarioRef, StepDef } from '@agentdeck/contracts/core/scenario';
import {
  STEP_MACHINE,
  TASK_MACHINE,
  UNIT_MACHINE,
  nextState,
  taskEndedOutcome,
  type StepEvent,
  type TaskEvent,
  type UnitEvent,
} from '@agentdeck/contracts/core/states';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { isFusionDefId } from '../fusion/derive.ts';
import { END_REASON } from '../next/next.types.ts';
import { dropSeat } from '../schedule/lease.ts';
import { RED_DETAIL_CHARS, STEP_RED_SIGNAL } from './red-reason.ts';
import type {
  BriefSection,
  HookVerdict,
  LiveSession,
  RunDeps,
  SessionRefusal,
  StepCtx,
  UnitCtx,
} from './run.types.ts';

/**
 * Примитивы исполнителя: переходы машин и строки журнала одного действия. Каждое «если» только
 * проверяет, что машина ещё допускает событие (повтор после перезапуска не пишет второй переход).
 * Делят их `perform.ts` и `core-step.ts`.
 */

export interface PerformCtx {
  task: LiveTask;
  deps: RunDeps;
  scenario: Scenario;
  /** Сценарий новых шагов: ожидающая правка (G11) применяется со следующего шага. */
  ref: ScenarioRef;
  live: Map<string, LiveSession>;
  /**
   * Открыть сессию шага и отдать ей первое сообщение (бриф или дельту, этап 5): живые события
   * приходят в цикл (`run.ts`). Ответ — `null` или причина, по которой сессии нет.
   */
  openSession(s: StepCtx, sections: BriefSection[]): Promise<SessionRefusal | null>;
  /**
   * Отказы дороги подряд по шагу (Q1): счёт в памяти процесса, сбрасывается открытой сессией;
   * `route` — сколько из них отказ среды маршрута (`route-unavailable`).
   */
  refusals: Map<string, { count: number; route: number; busy?: number; afterOpen?: boolean }>;
  /**
   * Слово платформы в УЖЕ открытую сессию шага (напоминание, продолжение после сбоя маршрута).
   * Отказ отправки (F-01) — отказ дороги, как у вводной: сессия снимается деревом, строка
   * `session-refused` в журнале, шаг повторяется новой сессией; `false` — отправка не дошла,
   * дальше по сессии действовать нельзя. Остановка ядра и сессия, снятая другим путём за время
   * отправки, отказ не судят: `false` без строки и без выброса (F-59; F-52 r3).
   */
  sendLive(stepId: string, text: string, cmdId: string, origin?: SendOrigin): Promise<boolean>;
  /**
   * Ходы шага подряд, кончившиеся ошибкой маршрута (`route-retry`): счёт в памяти процесса,
   * сбрасывается ходом, который кончился без неё (`run.ts`).
   */
  routeFailures: Map<string, number>;
  /**
   * Спросить маршрут живой сессии (`SessionPort.consult`) со снятием исполнителя: остановка ядра
   * или конец задачи снимают долгую перезагрузку модели, ответ тогда — отказ `aborted`.
   */
  consultRoute(sessionId: string): Promise<SessionRefusal | null>;
  /**
   * Остановка исполнителя (`stop()`): ожидания внутри одного действия (слот слияния ждёт чтения
   * моделей маршрута, F-137) кончаются сразу, а не на своём пределе. Нет поля — ожидание по пределу.
   */
  stopSignal?: Promise<void>;
}

export function stepMove(
  task: LiveTask,
  stepId: string,
  event: StepEvent,
  cause?: number,
): boolean {
  const from = task.state.steps[stepId]?.state;
  if (!from) return false;
  const moved = nextState(STEP_MACHINE, from, event);
  if (!moved.ok) return false;
  task.append({
    kind: 'step.transition',
    actor: 'core',
    stepId,
    ...(cause === undefined ? {} : { cause }),
    data: { stepId, event, from, to: moved.to },
  });
  return true;
}

export function unitMove(task: LiveTask, unitId: string, event: UnitEvent): boolean {
  const from = task.state.units[unitId]?.state;
  if (!from) return false;
  const moved = nextState(UNIT_MACHINE, from, event);
  if (!moved.ok) return false;
  task.append({
    kind: 'unit.transition',
    actor: 'core',
    unitId,
    data: { unitId, event, from, to: moved.to },
  });
  return true;
}

export function taskMove(task: LiveTask, event: TaskEvent): void {
  const from = task.state.task;
  const moved = nextState(TASK_MACHINE, from, event);
  if (!moved.ok) return;
  const line = task.append({
    kind: 'task.transition',
    actor: 'core',
    data: { taskId: task.taskId, event, from, to: moved.to },
  });
  const ended = taskEndedOutcome(moved.to);
  if (ended) {
    task.append({ kind: 'task.ended', actor: 'core', cause: line.seq, data: { outcome: ended } });
  }
}

export function stepEnded(
  task: LiveTask,
  stepId: string,
  outcome: JournalDataV1['step.ended']['outcome'],
  basis: JournalDataV1['step.ended']['basis'],
  reason: string,
  byHuman?: boolean,
): void {
  if (task.state.steps[stepId]?.outcome !== undefined) return;
  task.append({
    kind: 'step.ended',
    actor: 'core',
    stepId,
    data: {
      stepId,
      outcome,
      basis,
      reason: reason.slice(0, 2000),
      ...(byHuman === true ? { byHuman } : {}),
    },
  });
}

export function defOf(scenario: Scenario, stepDefId: string): StepDef | undefined {
  return scenario.steps.find((s) => s.id === stepDefId);
}

export function unitCtx(ctx: PerformCtx, unitId: string): UnitCtx {
  const unit = ctx.task.state.units[unitId];
  return {
    taskId: ctx.task.taskId,
    unitId,
    repoKey: unit?.repoKey ?? '',
    copyDir: ctx.deps.copyDirOf?.(unitId) ?? null,
  };
}

export function stepCtx(ctx: PerformCtx, stepId: string): StepCtx | null {
  const rec = ctx.task.state.steps[stepId];
  const def = rec ? defOf(ctx.scenario, rec.stepDefId) : undefined;
  if (!rec || !def) return null;
  return {
    ...unitCtx(ctx, rec.unitId),
    stepId,
    def,
    round: rec.round,
    sessionId: ctx.live.get(stepId)?.sessionId ?? null,
  };
}

/** Текст сбоя канала в причинах и заметках ядра: сырой текст без предела уходил в журнал (F-58). */
export const UNDELIVERED_TEXT_MAX = 300;
export const undeliveredText = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, UNDELIVERED_TEXT_MAX);

/**
 * Снять сессию шага и вернуть его место. Сбой самого снятия (хост недоступен) — заметка
 * `session.end-failed`, не выброс: выброс уходил из `perform` (`perform.failed`), и шаг, чьё снятие
 * уже решено (`close-chat`, `close-ask`, `raise` с пределом кругов, провал, конец задачи), оставался
 * `running` до постороннего события, а место сеанса держалось (F-19, F-21). Сессия уже вне `live`:
 * повторного снятия нет, и сбой назван один раз.
 */
export async function endSession(
  ctx: PerformCtx,
  stepId: string,
  mode: 'soft' | 'tree',
): Promise<void> {
  // Место сеанса (этап 11) возвращается и без живой сессии: шаг мог получить место и упасть до
  // её открытия (крючки брифа, бюджет брифа). После снятия сеанса — иначе ждущий открыл бы свой,
  // пока этот ещё идёт.
  const seats = ctx.deps.allocator;
  const live = ctx.live.get(stepId);
  if (live) {
    ctx.live.delete(stepId);
    if (!live.ended) {
      try {
        await ctx.deps.sessions.end(live.sessionId, mode);
      } catch (err) {
        ctx.deps.note?.('session.end-failed', {
          stepId,
          sessionId: live.sessionId,
          reason: undeliveredText(err),
        });
      }
    }
  }
  if (seats) dropSeat(ctx.task, seats, stepId, `session end (${mode})`);
}

/** Шаг кончается провалом: переход `fail` (если ещё допустим) и `step.ended`. */
export async function failStep(
  ctx: PerformCtx,
  stepId: string,
  reason: string,
  basis: JournalDataV1['step.ended']['basis'] = 'core',
  opts: { byHuman?: boolean } = {},
): Promise<void> {
  await endSession(ctx, stepId, 'tree');
  stepMove(ctx.task, stepId, 'fail');
  stepEnded(ctx.task, stepId, 'failed', basis, reason, opts.byHuman);
}

/** Вердикт крючков после заявления: да — шаг готов; «шаг» — красный круг; «единица» — провал. */
export async function settle(
  ctx: PerformCtx,
  stepId: string,
  verdict: HookVerdict,
  basis: 'claimed' | 'derived' | 'core',
): Promise<void> {
  if (verdict.ok) {
    stepMove(ctx.task, stepId, 'checked-green');
    stepEnded(ctx.task, stepId, 'done', basis, `${basis}: gates green`);
    await endSession(ctx, stepId, 'soft');
    return;
  }
  const why = `${END_REASON.hook}: ${verdict.code} ${verdict.reason}`;
  // План-кандидат слияния (P229a) без кругов (`roundCap: 0`, повтора нет): красный вердикт закрывает
  // слот провалом с причиной — её судья видит в списке неудачных. Красный круг поднял бы точку 6
  // «исчерпал круги (0)» и держал оценку на вопросе человеку.
  const candidate = isFusionDefId(ctx.task.state.steps[stepId]?.stepDefId ?? '');
  if (verdict.stop === 'step') redSignal(ctx, stepId, verdict);
  if (verdict.stop === 'step' && !candidate) stepMove(ctx.task, stepId, 'checked-red');
  else await failStep(ctx, stepId, why);
}

/** Сигнал `step-red` с причиной красного вердикта: панель и разбор прогона видят, почему красный. */
export function redSignal(
  ctx: PerformCtx,
  stepId: string,
  verdict: { code: string; reason: string },
): void {
  ctx.task.append({
    kind: 'signal',
    actor: 'core',
    stepId,
    ...(ctx.task.state.steps[stepId] ? { unitId: ctx.task.state.steps[stepId].unitId } : {}),
    data: {
      signal: STEP_RED_SIGNAL,
      severity: 'warn',
      subject: verdict.code,
      detail: verdict.reason.slice(0, RED_DETAIL_CHARS),
    },
  });
}

export function startStep(ctx: PerformCtx, unitId: string, defId: string, round: number): string {
  const def = defOf(ctx.scenario, defId)!;
  const stepId = newId();
  ctx.task.append({
    kind: 'step.started',
    actor: 'core',
    unitId,
    stepId,
    data: {
      stepId,
      unitId,
      stepKind: def.kind,
      stepDefId: defId,
      round,
      scenario: ctx.ref,
      budgetMs: (def.budget.minutes ?? 0) * 60_000,
    },
  });
  return stepId;
}
