import { createHash } from 'node:crypto';
import { CORE_STOP_ABORT } from '@agentdeck/contracts/core/routes';
import type { LiveTask } from '../../journal/resume.ts';
import { allowedRoutesOf } from '../../journal/reduce/fold-view.ts';
import { isWorking, type TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import { chatImagesOf, chatOpeningOf } from '../estimate/placement.ts';
import { readJournalLines } from '../../journal/read-lines.ts';
import { decideNext } from '../next/next.ts';
import { withHandOffs } from '../next/hand-off.ts';
import { withFusion } from '../fusion/derive.ts';
import { createAfterPublishCache } from './after-publish-cache.ts';
import { xlParentIdle } from '../split/xl-wait.ts';
import type { LiveStepFact, NextAction } from '../next/next.types.ts';
import { checksInFlight, decideSafepoint } from '../safepoint/safepoint.ts';
import { firstPendingSeq, pendingDeliveries, recordDelivery } from '../human/deliver.ts';
import type { HumanLedger } from '../human/human.types.ts';
import { readHumanLedger } from '../human/ledger.ts';
import { settleLoginLost } from '../human/login-ask.ts';
import { offerJudgeOf } from '../scenario/index.ts';
import { applyAskUpkeep, decideAskUpkeep } from '../human/upkeep.ts';
import * as hook from './hooks.ts';
import { chatReopened, chatReopening, type LastTurn, type Reopening } from './chat-reopen.ts';
import { closeTask, endUnclosed } from './close.ts';
import { newerModelRow, switchLiveModel } from './model-switch.ts';
import {
  briefText,
  perform,
  sessionRefused,
  stepCtx,
  stepLine,
  type PerformCtx,
} from './perform.ts';
import type { SendOrigin } from '@agentdeck/contracts/core/user-layer';
import { END_REASON, ESTIMATE_SPLIT_WAIT } from '../next/next.types.ts';
import type {
  BriefSection,
  IdleSession,
  LiveSession,
  Outgoing,
  RunDeps,
  RunEconomy,
  RunHandle,
  SessionRefusal,
  StepCtx,
} from './run.types.ts';
import { endSession, taskMove, undeliveredText } from './moves.ts';
import { journalWaitTier, stepWindows, windowWakeMs } from './windows.ts';
import { crossFloorOf } from './cross-floor.ts';
import { economyReady } from './economy-ready.ts';
import {
  dropAllSeats,
  dropSeat,
  parkSeat,
  pruneSeatWaits,
  seatWaits,
  seatsFreed,
  unparkSeat,
  waitsForSeat,
} from '../schedule/lease.ts';

/** Строка журнала пинга прогрева: subject — сессия, detail — причины и числа решения E. */
export const KEEP_WARM_SIGNAL = 'keep-warm';
/** Начало причины отказа дороги, когда отправка вводной сессии отказала (D4). */
export const BRIEF_UNDELIVERED = 'brief-undelivered';
/** Начало причины отказа дороги, когда отправка в открытую сессию (не вводная) отказала (F-01). */
export const SEND_UNDELIVERED = 'send-undelivered';
export { UNDELIVERED_TEXT_MAX } from './moves.ts';
const UPKEEP_EVERY_MS = 60_000;
/** Окно без срока сброса (сеть, исчерпание) перепроверяется так часто. */
const WINDOW_RECHECK_MS = 5_000;
/** Такт прогрева: судья E решает по возрасту кэша, такт только даёт ему слово. */
const KEEP_WARM_TICK_MS = 60_000;

/**
 * Исполнитель дирижёра (02:39-44): журнал → `decideNext` → действие → журнал. Будят его новая
 * строка задачи, событие живой сессии и таймер ближайшего срока шага. Сам не решает ничего:
 * каждое не-«ждать» решение ложится строкой `decision` класса `next` перед исполнением.
 *
 * Перезапуск ядра = новый `runTask` над `resume()` журнала: живых сессий в памяти нет, `next`
 * видит шаг без сессии и велит `run-step` — дорога сессии прикрепляет прежнюю или запускает новую.
 */

/**
 * Рабочее время задачи сейчас: свёртка + хвост после последней строки, пока задача идёт. Хвост
 * считается по тому же правилу, что и свёртка (`isWorking`): иначе сроки шагов оценки не наступают,
 * а ожидание окна на оценке съедало бы бюджет шага.
 */
export function workNow(state: TaskFoldState, now: number): number {
  const tail = isWorking(state) && state.lastAt !== null ? now - state.lastAt : 0;
  return state.work.activeMs + Math.max(0, tail);
}

/**
 * Вход и выход `waiting-window` (этап 12): суд велит ждать окно маршрута, а ни одна сессия не
 * в ходе — задача ждёт окна (`window-wait`); ждущая окна задача получила другое решение (окно
 * открылось, человек перевёл её, вопрос точки 7) — снова идёт (`window-reset`). `true` — переход
 * записан, суд надо спросить заново.
 */
export function windowMove(task: LiveTask, action: NextAction, busy: boolean): boolean {
  const st = task.state;
  if (st.ended !== null) return false;
  const waitsWindow = action.kind === 'wait' && action.window !== undefined;
  if (st.task === 'running' && waitsWindow && !busy) {
    taskMove(task, 'window-wait');
    return true;
  }
  if (st.task === 'waiting-window' && !waitsWindow) {
    taskMove(task, 'window-reset');
    return true;
  }
  // Оценка ждёт окна, оставаясь оценкой (прогон ts-s-01): переход в журнале, флаг в свёртке.
  if (st.task === 'estimating' && st.estimateWindow !== true && waitsWindow && !busy) {
    taskMove(task, 'window-wait');
    return true;
  }
  if (st.task === 'estimating' && st.estimateWindow === true && !waitsWindow) {
    taskMove(task, 'window-reset');
    return true;
  }
  return false;
}

/** Предел задержки таймера Node (2^31−1 мс, ~24,8 суток): больше — Node ставит 1 мс, цикл крутится. */
const MAX_TIMER_MS = 2_147_483_647;

/** Задержка таймера в пределах Node: дальний срок будит раньше, и суд просто спрашивается снова. */
export function timerMs(ms: number): number {
  return Math.min(MAX_TIMER_MS, Math.max(1, ms));
}

/**
 * Ход цикла событий (`setImmediate`): после него успевают дочитать выходы дочерних процессов, сработать
 * таймеры и пойти циклы соседних задач. Цикл задачи берёт его на каждом круге: путь без настоящего
 * ввода-вывода (запись журнала синхронна, исполнение действия тоже) шёл бы одними микрозадачами и не
 * отдавал бы ядру ничего. ts-s-01 (23.11): повтор одного действия без конца держал единственный цикл
 * событий 35 минут — стояли проверки и запуски сессий соседних задач.
 */
const nextTurn = (): Promise<void> => new Promise<void>((done) => setImmediate(done));

/**
 * Сколько раз подряд одно и то же действие, решённое без единого события снаружи (ни строки журнала не от
 * самого цикла, ни перемены в живых сессиях), цикл исполняет, прежде чем встать и ждать события.
 * Законные повторы короче: отказ сессии — `SESSION_REFUSALS_CAP` (3), сбой маршрута —
 * `ROUTE_FAILURES_CAP` (3); предел выше обоих, иначе защита обрывала бы честную повторную попытку.
 * ts-s-01 (23.11): суд раз за разом выдавал `extend-tokens`, а цикл раз за разом его исполнял.
 */
export const LOOP_REPEAT_CAP = 5;
/** Строка журнала: действие повторялось без результата, задача ждёт; subject — задача, detail — действие. */
export const LOOP_NO_PROGRESS_SIGNAL = 'loop-no-progress';

/**
 * Повтор чтения журнала для зон после MR, когда оно отказало: EBUSY/EPERM держатся недолго — первый
 * повтор через секунду, дальше пауза вдвое до `AFTER_PUBLISH_RETRY_MAX_MS`; испорченный журнал
 * повтором не проходит — сразу редко. Раньше повтор шёл раз в секунду без конца (F-30).
 */
const AFTER_PUBLISH_RETRY_MS = 1_000;
const AFTER_PUBLISH_RETRY_MAX_MS = 60_000;
/** Сбоев чтения подряд, после которых человек видит строку в журнале задачи (испорченный — сразу). */
export const AFTER_PUBLISH_SIGNAL_AT = 5;
/** Строка журнала: зоны после MR не прочитаны, задача стоит; subject — задача, detail — сбой. */
export const AFTER_PUBLISH_UNREAD_SIGNAL = 'after-publish-unread';
/** Строка журнала: версия сценария задачи не разбирается, задача остановлена (F-74); detail — причина. */
export const SCENARIO_UNREADABLE_SIGNAL = 'scenario-unreadable';

/** Пауза до следующего чтения зон после `failures`-го сбоя подряд. */
export function afterPublishRetryMs(failures: number, lasting: boolean): number {
  if (lasting) return AFTER_PUBLISH_RETRY_MAX_MS;
  return Math.min(
    AFTER_PUBLISH_RETRY_MAX_MS,
    AFTER_PUBLISH_RETRY_MS * 2 ** Math.max(0, failures - 1),
  );
}

/** Отпечаток набора доставленных сессии секций (`state.sent[id]`): не зависит от порядка ключей. */
export function sentDigest(sent: Record<string, string>): string {
  const rows = Object.entries(sent)
    .map(([id, sha]) => `${id}=${sha}`)
    .sort();
  return createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16);
}

export function runTask(task: LiveTask, deps: RunDeps): RunHandle {
  const live = new Map<string, LiveSession>();
  const hooked = new Set<string>();
  let stopped = false;
  /** Остановка выводит из ожидания готовности экономики: `stop()` не ждёт чтение маршрута (F-294). */
  let releaseStop: () => void = () => undefined;
  const stopSignal = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  /** Набор маршрутов, под который экономика уже признана готовой; `null` — ещё не спрашивали. */
  let readyFor: string | null = null;
  /** Причина снятия подготовок после `stop`: остановка ядра — `CORE_STOP_ABORT`, конец задачи — нет. */
  let stopReason: string | undefined;
  let dirty = true;
  let liveVersion = 0;
  let wakeUp: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleWaiters: ((why: string) => void)[] = [];
  /** Действие, которое ничего не сдвинуло: повтор того же без нового события не пишется. */
  let stuck: string | null = null;
  /** Последнее исполненное действие и сколько раз подряд оно решено без события снаружи (`LOOP_REPEAT_CAP`). */
  let repeat = { key: '', count: 0, seq: -1, live: -1 };
  /** Действие, о повторе которого строка `loop-no-progress` уже в журнале: одна на полосу одинаковых. */
  let noProgressKey: string | null = null;
  /** Seq журнала, на котором крючки последний раз пересчитали ожидание деления оценки. */
  let estimateAsked = -1;
  /** Зона единиц после MR на seq журнала: чтение журнала — только когда появилась новая строка (F-59). */
  const afterPublishOf = createAfterPublishCache(
    () => readJournalLines(task.dir, task.taskId).lines,
  );
  /** Строка `after-publish-unread` текущей полосы сбоев уже в журнале (одна на полосу). */
  let afterPublishSignalled = false;
  /** Как кончился последний ход шага (этап 12, L3): по нему продолжение чата шлёт слово или нет. */
  const lastTurn = new Map<string, LastTurn>();

  const note = (event: string, data: Record<string, unknown>) => deps.note?.(event, data);
  const wake = () => {
    dirty = true;
    const w = wakeUp;
    wakeUp = null;
    w?.();
  };
  /**
   * Снятие идущих подготовок сеанса (`stop`): задача кончилась — команда человека, пока шаг ждёт
   * маршрут, цикл ядра снимает исполнителя (`conductor-wiring/loops.ts`), — или ядро останавливается.
   * Без него `stop` ждал цикл, а цикл — маршрут: слот, перезагрузку упавшей модели до 180 с.
   */
  const preparing = new Set<AbortController>();
  const abortPreparing = (): void => {
    for (const c of preparing) c.abort(stopReason);
  };
  const unsubscribe = task.subscribe(() => wake());
  // Место где-то на машине освободилось (этап 11, P141): ждущие шаги пробуют снова.
  const seats = deps.allocator;
  const unseat = seats?.subscribe(() => {
    seatsFreed(task);
    wake();
  });

  /**
   * Конец задачи — общий путь `closeTask`, кто бы её ни кончил: дирижёр (`finishTask`) или
   * команда человека мимо дирижёра. Живые сессии исполнителя снимаются деревом, крючки конца
   * идут ровно раз. Задача, кончившаяся до этого исполнителя, закрыта, только если отчёт конца
   * уже в журнале: кончившуюся в окне запуска исполнителя закрывает он сам.
   */
  let closed = task.state.ended !== null && !endUnclosed(task.state);
  const closeEnded = async (): Promise<void> => {
    if (closed || task.state.ended === null) return;
    closed = true;
    await closeTask(task, {
      hooks: deps.hooks,
      note,
      stopSessions: async () => {
        for (const [stepId, e] of live) {
          live.delete(stepId);
          if (!e.ended) await deps.sessions.end(e.sessionId, 'tree');
        }
        if (seats) dropAllSeats(task, seats, 'task ended');
        liveVersion += 1;
      },
    });
  };

  /**
   * Исход отправки первого слова — экономике: дошло — она пишет `brief.sent` (D4). Сбой записи
   * строки шага не роняет: слово у CLI, и свёртка без строки лишь пошлёт его секции ещё раз.
   */
  const openingDelivered = (s: StepCtx, sessionId: string, delivered: boolean): void => {
    try {
      deps.economy?.openingDelivered?.(task, s, sessionId, delivered);
    } catch (err) {
      note('brief.journal-failed', { stepId: s.stepId, sessionId, reason: undeliveredText(err) });
    }
  };

  /**
   * Снять только что открытую сессию деревом после отказа: сбой самого снятия открытие не отвергает
   * и шаг в `running` не оставляет — отказ уже решён, а снятие назван заметкой (F-57).
   */
  const endOpened = async (stepId: string, sessionId: string): Promise<void> => {
    try {
      await deps.sessions.end(sessionId, 'tree');
    } catch (err) {
      note('session.end-failed', { stepId, sessionId, reason: undeliveredText(err) });
    }
  };

  /**
   * Первое сообщение открытой сессии (этап 5): бриф новому сеансу, дельта возобновлённому
   * разговору; модель уже всё видела — короткая строка шага (ход всё равно нужен).
   */
  const openingOf = async (
    s: StepCtx,
    sessionId: string,
    sections: BriefSection[],
  ): Promise<(Reopening & { economy?: true }) | null> => {
    // Чат открывается словом человека, а не брифом шага: в виде сеанса первым пузырём стоит то,
    // что человек написал, и модель отвечает на него (этап 10). Продолжение чата после снятия
    // (окно, этап 12 L3) — слово без ответа ещё раз или ничего (`chat-reopen.ts`).
    if (s.def.kind === 'chat') {
      if (chatReopened(task, s.stepId, sessionId))
        return chatReopening(task, s.stepId, lastTurn.get(s.stepId));
      const first = chatOpeningOf(task);
      if (first) return { text: first, origin: 'platform' };
    }
    const economy = deps.economy;
    if (!economy?.opening) return { text: briefText(s, sections), origin: 'platform' };
    const text = await economy.opening(task, s, sessionId, sections);
    return text === null
      ? { text: stepLine(s), origin: 'platform' }
      : { text, origin: 'platform', economy: true };
  };

  /**
   * Ошибка хода с текстом «войдите заново» (P170): конец хода ждёт перечитанного входа. «Нет» —
   * вопрос пункта 4 поднят, сессия снимается (шаг ждёт человека); иначе — обычный конец хода.
   */
  const settleLogin = async (s: StepCtx, own: LiveSession, text: string): Promise<void> => {
    let got: 'asked' | 'normal' = 'normal';
    try {
      got = await settleLoginLost(
        task,
        { stepId: s.stepId, sessionId: own.sessionId, text, step: s.def },
        {
          ...(deps.loginState ? { loginState: deps.loginState } : {}),
          raise: deps.raise,
          note,
          // Перевод `cli:`/`model:` — пул и суд пола тем же входом, что у суда шага (P118, этап 18).
          judge: () =>
            offerJudgeOf(
              task.state,
              { stepId: s.stepId, unitId: s.unitId, def: s.def },
              deps.economy?.routingEnv?.(task) ?? {},
            ),
        },
      );
    } catch (err) {
      note('login.settle-failed', { stepId: s.stepId, reason: undeliveredText(err) });
    }
    const ctx = got === 'asked' && live.get(s.stepId) === own ? ctxFor() : null;
    // `settleLogin` зовётся без ожидания (`void`): выброс снятия был бы необработанным отказом.
    if (ctx) await endSession(ctx, s.stepId, 'tree');
    else own.turnEnd = { seq: task.state.seq };
    liveVersion += 1;
    wake();
  };

  const openSession = async (
    s: StepCtx,
    sections: BriefSection[],
  ): Promise<SessionRefusal | null> => {
    let entry: LiveSession | null = null;
    // Этап 12 (P170): текст «войдите заново» в ошибке этого хода — до его конца.
    let loginSuspect: string | null = null;
    // Этап 12 (L3): ход кончился ошибкой — слово человека осталось без ответа.
    let turnFailed = false;
    // Ход кончился ошибкой маршрута (API/транспорт): его текст — до конца хода.
    let routeSuspect: string | null = null;
    const abort = new AbortController();
    // Подготовка, начатая после снятия исполнителя, снята сразу: `stop` её уже не увидит.
    if (stopped) abort.abort(stopReason);
    preparing.add(abort);
    const got = await deps.sessions
      .open(
        s,
        [],
        {
          loginLost: (text) => {
            if (entry && !entry.warming) loginSuspect = text;
          },
          turnError: () => {
            if (entry && !entry.warming) turnFailed = true;
          },
          // Чат не повторяется: его ход ждёт человека, а не напоминания, — слово человека и есть
          // следующий ход (ход с ошибкой отмечен `turnError`, чат повторит слово новой сессии).
          // Отметка сбоя маршрута у чата закрыла бы доставку: `chatAction` повтора не даёт.
          routeFailed: (text) => {
            if (entry && !entry.warming && s.def.kind !== 'chat') routeSuspect = text;
          },
          turnEnded: () => {
            if (!entry) return;
            if (entry.warming) {
              // Конец хода прогрева: шаг стоит, где стоял, — прежний конец хода остаётся в силе.
              entry.warming = false;
              return;
            }
            lastTurn.set(s.stepId, turnFailed ? 'failed' : 'answered');
            turnFailed = false;
            const routeError = routeSuspect;
            routeSuspect = null;
            if (loginSuspect !== null) {
              const text = loginSuspect;
              loginSuspect = null;
              void settleLogin(s, entry, text);
              return;
            }
            // Ход без ошибки маршрута — маршрут снова отвечает: счёт повторов шага с нуля. Именно 0,
            // а не стёртая запись: без записи счёт читается из журнала (`routeFailuresOf`).
            if (routeError === null) routeFailures.set(s.stepId, 0);
            entry.turnEnd =
              routeError === null ? { seq: task.state.seq } : { seq: task.state.seq, routeError };
            liveVersion += 1;
            wake();
          },
          // Инструмент без результата и в конце хода держит безопасную точку закрытой (фоновая
          // команда, вопрос права): снимать сессию можно только после его результата.
          tool: (delta) => {
            if (!entry || entry.warming) return;
            entry.toolsOpen = Math.max(0, entry.toolsOpen + delta);
            if (delta === 1) entry.turnEnd = null;
            liveVersion += 1;
            wake();
          },
          ended: () => {
            if (!entry) return;
            entry.ended = true;
            // Сеанс кончился сам: место — сразу, не через три удара. Снятый нами (`endSession`) уже
            // не в `live` — его место отпускает снимающий, а не поздний конец прежнего сеанса шага.
            if (seats && live.get(s.stepId) === entry)
              dropSeat(task, seats, s.stepId, 'session ended');
            liveVersion += 1;
            wake();
          },
        },
        abort.signal,
      )
      .finally(() => preparing.delete(abort));
    if (!got.ok) {
      note('session.refused', { stepId: s.stepId, reason: got.reason });
      // Снятие подготовки (конец задачи, остановка ядра) — `aborted`, чей бы отказ ни пришёл.
      if (abort.signal.aborted) return { reason: got.reason, kind: 'aborted' };
      // `aborted` без своего снятия (общую перезагрузку снял её последний ждущий) — обычный отказ:
      // шаг его считает, а не молча стоит без строки в журнале.
      const kind = got.kind === 'aborted' ? undefined : got.kind;
      return kind ? { reason: got.reason, kind } : { reason: got.reason };
    }
    entry = {
      sessionId: got.sessionId,
      turnEnd: null,
      ended: false,
      toolsOpen: 0,
      sentSeq: task.state.seq,
      openedSeq: task.state.seq,
    };
    live.set(s.stepId, entry);
    liveVersion += 1;
    let opening: Awaited<ReturnType<typeof openingOf>>;
    try {
      opening = await openingOf(s, got.sessionId, sections);
    } catch (err) {
      // Дельта сверх бюджета (C бросает `BriefOverBudget`): сессия без задания не остаётся.
      live.delete(s.stepId);
      await endOpened(s.stepId, got.sessionId);
      return { reason: `${END_REASON.briefOverBudget}: ${String((err as Error).message ?? err)}` };
    }
    if (opening === null) {
      // Продолжение чата после отвеченного хода: слать нечего, сессия стоит в конце хода — слово
      // человека дойдёт обычной доставкой (`deliverIdle`).
      entry.turnEnd = { seq: task.state.seq };
      liveVersion += 1;
      wake();
      return null;
    }
    // Ключ дубля — сам шаг: та же сессия после перезапуска ядра получит «дубль», не второй бриф.
    // Продолжение чата после снятия — ключ этой сессии: ключ-UUID становится uuid сообщения CLI,
    // а Claude, продолжая тот же разговор (`--resume`), молча отбрасывает сообщение с uuid, который
    // в разговоре уже есть, — повтор слова с ключом шага не доходил до модели вовсе (этап 12, L3).
    // Дельта прикреплённой сессии, чья вводная уже дошла (`brief.sent`), — не повтор брифа: под
    // ключом шага хост принял бы её за дубль применённой вводной и в stdin не записал, а экономика
    // сочла бы её доставленной (F-18). Её ключ — набор уже доставленного: тот же набор после
    // следующего перезапуска даёт тот же ключ (записанная дельта второй раз не идёт), новая
    // доставленная секция — новый ключ.
    const resumedDelta =
      got.resumed && opening.economy === true && Object.hasOwn(task.state.sent, got.sessionId);
    const cmdId =
      s.def.kind === 'chat' && chatReopened(task, s.stepId, got.sessionId)
        ? `${s.stepId}:reopen:${got.sessionId}`
        : resumedDelta
          ? `${s.stepId}:resume:${sentDigest(task.state.sent[got.sessionId] ?? {})}`
          : s.stepId;
    // Картинки вопроса едут только с первым словом чата: модель видит их в том же ходе.
    const images = s.def.kind === 'chat' && opening.origin === 'platform' ? chatImagesOf(task) : [];
    // Слово человека, ждущее шаг до его первой границы хода (записка возврата, чей шаг кончился в
    // проверке; сообщение шагу, чью прошлую сессию сняли раньше границы), — в бриф новой сессии:
    // однотактный шаг границы хода не даёт, и слово пропало бы. Строка доставки — после отправки.
    const due = s.def.kind === 'chat' ? [] : pendingDeliveries(readHumanLedger(task), s.stepId);
    const text = [opening.text, ...due.map((m) => m.text)].join('\n\n');
    try {
      if (images.length > 0)
        await deps.sessions.send(got.sessionId, text, cmdId, opening.origin, images);
      else await deps.sessions.send(got.sessionId, text, cmdId, opening.origin);
    } catch (err) {
      // Собранное слово забывается и при остановке ядра: подтверждать его некому, а запись
      // экономики о нём жила бы до конца процесса (F-56).
      openingDelivered(s, got.sessionId, false);
      // Остановка ядра: сессию прикрепит следующее ядро и пошлёт вводную заново (`brief.sent` не
      // записан), судить здесь нечего. Не бросок: обычная остановка не пишет `perform.failed`.
      if (stopped) return null;
      // Прикреплённая сессия, чья вводная уже дошла в прошлом ядре (`brief.sent`), задание имеет:
      // отправка её дубля ничего не несёт, а снятие деревом убило бы работающий ход (F-14). Отказ
      // дубля записывается, сессия остаётся; слова человека из `due` ждут конца хода — в журнал
      // доставки они не попали.
      if (got.resumed && Object.hasOwn(task.state.sent, got.sessionId)) {
        note('brief.resend-failed', {
          stepId: s.stepId,
          sessionId: got.sessionId,
          reason: undeliveredText(err),
        });
        return null;
      }
      // Вводная не дошла до CLI (D4): сессия без задания не остаётся — снимается, а шаг получает
      // отказ дороги (строка `session-refused` в журнале задачи, повтор новой сессией). Раньше
      // отказ уходил только в core.jsonl, и шаг стоял `running` навсегда.
      live.delete(s.stepId);
      liveVersion += 1;
      await endOpened(s.stepId, got.sessionId);
      return { reason: `${BRIEF_UNDELIVERED}: ${undeliveredText(err)}` };
    }
    // `brief.sent` — только теперь, когда хост подтвердил запись (D4).
    openingDelivered(s, got.sessionId, true);
    if (due.length > 0) {
      const ledger = readHumanLedger(task);
      for (const m of due)
        recordDelivery(task, ledger, { stepId: s.stepId, sessionId: got.sessionId }, m.ref);
    }
    return null;
  };

  const ctxFor = (): PerformCtx | null => {
    const st = task.state;
    const ref = st.scenario?.pending?.to ?? st.scenario?.ref ?? st.created?.scenario;
    const scenario = ref ? deps.scenarioOf(ref) : undefined;
    if (!ref || !scenario) return null;
    return {
      task,
      deps,
      // Определения передач кусков (P228) и планов-кандидатов слияния (P229) — часть сценария
      // задачи для всего исполнителя.
      scenario: withFusion(withHandOffs(scenario, st), st),
      ref,
      live,
      openSession,
      refusals,
      routeFailures,
      consultRoute,
      sendLive: (stepId, text, cmdId, origin) => sendLive(stepId, text, cmdId, origin),
      // Остановка исполнителя обрывает ожидание слота слияния, а не ждёт предела `readyMs` (F-137).
      stopSignal,
    };
  };
  const refusals = new Map<
    string,
    { count: number; route: number; busy?: number; afterOpen?: boolean }
  >();
  const routeFailures = new Map<string, number>();

  /** Спрос маршрута живой сессии — снимаемый, как подготовка (`preparing`): перезагрузка долгая. */
  const consultRoute = async (sessionId: string): Promise<SessionRefusal | null> => {
    const port = deps.sessions;
    if (!port.consult) return null;
    const abort = new AbortController();
    if (stopped) abort.abort(stopReason);
    preparing.add(abort);
    try {
      const got = await port.consult(sessionId, abort.signal);
      if (abort.signal.aborted)
        return { reason: got?.reason ?? 'consult aborted', kind: 'aborted' };
      return got;
    } finally {
      preparing.delete(abort);
    }
  };

  /**
   * Отправить сессии слово человека и записать доставку ПОСЛЕ отправки (E, F26): строка до
   * отправки потеряла бы слово при крахе, а повтор после краха отсечёт ключ дубля `ref.id`.
   */
  const sendAll = async (stepId: string, entry: LiveSession, out: Outgoing[]): Promise<void> => {
    if (out.length === 0) return;
    let ledger: HumanLedger | null = null;
    for (const msg of out) {
      entry.turnEnd = null;
      entry.sentSeq = task.state.seq;
      // Слово и ответ человека помечены его строкой (P37); напоминание и подсказка наблюдателя —
      // голос платформы: хук человека не должен принять их за слово человека.
      const origin = msg.ref.kind === 'reminder' || msg.ref.kind === 'hint' ? 'platform' : 'human';
      // Не дошло — слова нет в журнале доставки: его доставит новая сессия шага (бриф `due` или
      // обычная доставка чата); остальные слова очереди ждут тоже, цикл не падает (F-01).
      if (!(await sendLive(stepId, msg.text, msg.ref.id, origin, entry))) return;
      ledger ??= readHumanLedger(task);
      recordDelivery(task, ledger, { stepId, sessionId: entry.sessionId }, msg.ref);
    }
    liveVersion += 1;
  };

  /**
   * Единый исход отправки в УЖЕ открытую сессию (слово человека, напоминание, продолжение после сбоя
   * маршрута): дошла — `true`; отказ — отказ дороги, как у вводной (D4): сессия снимается деревом,
   * строка `session-refused` в журнале, шаг повторяется новой сессией, цикл не падает и шаг не висит
   * `running` без хода (F-01). Остановка ядра и сессия, снятая другим путём за время отправки, отказ
   * не судят — `false` без строки (F-59).
   */
  const sendLive = async (
    stepId: string,
    text: string,
    cmdId: string,
    origin?: SendOrigin,
    own: LiveSession | undefined = live.get(stepId),
  ): Promise<boolean> => {
    if (!own) return true;
    try {
      await deps.sessions.send(own.sessionId, text, cmdId, origin);
    } catch (err) {
      // Остановка ядра: слово не записано в журнал доставки, его доставит следующее ядро. Не
      // бросок: обычная остановка не пишет `loop.failed`.
      if (stopped) return false;
      const reason = `${SEND_UNDELIVERED}: ${undeliveredText(err)}`;
      // Сессию уже сняли или заменили, пока шла отправка: чужую не трогаем и отказ не считаем — путь,
      // снявший её, шаг уже рассудил, второй отказ приблизил бы шаг к концу `no-outcome` (F-59).
      if (live.get(stepId) !== own) {
        note('send.failed-session-gone', { stepId, sessionId: own.sessionId, reason });
        liveVersion += 1;
        wake();
        return false;
      }
      const ctx = ctxFor();
      // Снятие с местом сеанса; его сбой — заметка в `endSession`, не выброс (F-19).
      if (ctx) await endSession(ctx, stepId, 'tree');
      else {
        live.delete(stepId);
        await endOpened(stepId, own.sessionId);
      }
      liveVersion += 1;
      if (ctx) await sessionRefused(ctx, stepId, { reason }, true);
      else note('session.refused', { stepId, reason });
      wake();
      return false;
    }
    // Счёт отказов отправок в открытые сессии начинается заново, когда такая отправка дошла.
    if (refusals.get(stepId)?.afterOpen) refusals.delete(stepId);
    return true;
  };

  /** Концы ходов — крючкам `onTurnEnd` (E: доставка) раньше суда `next` (напоминание). */
  const turnEnds = async (ctx: PerformCtx): Promise<void> => {
    for (const [stepId, entry] of live) {
      if (!entry.turnEnd) continue;
      const key = `${stepId}:${entry.turnEnd.seq}`;
      if (hooked.has(key)) continue;
      hooked.add(key);
      // Ход, кончившийся ошибкой маршрута, — не граница хода модели: доставка слова человека и
      // подсказки ушли бы в отказавший маршрут и пропали. Их доставит ход после повтора.
      if (entry.turnEnd.routeError !== undefined) continue;
      const s = stepCtx(ctx, stepId);
      if (!s) continue;
      const claim = task.state.steps[stepId]?.claim;
      const hadStepDone = claim !== undefined && claim.seq > entry.sentSeq;
      const out = await hook.turnEnd(deps.hooks, s, { seq: entry.turnEnd.seq, hadStepDone });
      await sendAll(stepId, entry, out);
    }
  };

  /**
   * Модель словами человека посреди разговора (фаза N): правка модели новее запуска сессии чата
   * меняет модель живого сеанса в конце хода, до доставки следующего слова — оно уже идёт новой
   * моделью (`model-switch.ts`). Конец хода — только виденный крючками и без открытых вызовов.
   */
  const switchModels = async (ctx: PerformCtx): Promise<void> => {
    for (const [stepId, entry] of live) {
      const end = entry.turnEnd;
      if (entry.ended || entry.warming || entry.toolsOpen > 0 || !end) continue;
      if (end.routeError !== undefined || !hooked.has(`${stepId}:${end.seq}`)) continue;
      const s = stepCtx(ctx, stepId);
      if (!s || s.def.kind !== 'chat') continue;
      const row = newerModelRow(
        task.state,
        s,
        entry.switchedSeq ?? entry.openedSeq ?? task.state.seq,
      );
      if (!row) continue;
      // Слово, сказанное раньше правки, ещё не доставлено (слова «возьми Opus» едут в нём самом): его
      // ход идёт прежней моделью, смена — в его конце. Иначе исход решала бы гонка доставки с правкой.
      const waiting = firstPendingSeq(readHumanLedger(task), stepId);
      if (waiting !== null && waiting < row.seq) continue;
      await switchLiveModel(task, s, entry, row, deps.sessions, deps.economy?.routingEnv?.(task));
      liveVersion += 1;
    }
  };

  /**
   * Между концом хода и доставкой человек мог править копию: сверка (`beforeDeliver`) раньше
   * отправки, её разделы — в начало первого слова (P69, граница хода).
   */
  const withEdits = async (ctx: PerformCtx, stepId: string, out: Outgoing[]) => {
    if (out.length === 0) return out;
    const s = stepCtx(ctx, stepId);
    const sections = s ? await hook.beforeDeliver(deps.hooks, s) : [];
    if (sections.length === 0) return out;
    const head = sections.map((x) => x.text).join('\n\n');
    return out.map((m, i) => (i === 0 ? { ...m, text: `${head}\n\n${m.text}` } : m));
  };

  /**
   * Ответ или сообщение пришли, когда сессия уже стоит в конце хода и крючок этого хода отработал:
   * без этого слово ждало бы следующего хода, а `next` вместо него послал бы напоминание.
   * Что доставлять, решает E (`pendingDeliveries`); журнал перечитывается раз на новую строку.
   */
  const deliverIdle = async (ctx: PerformCtx): Promise<void> => {
    // Конец хода, пришедший в щель после прохода крючков, — не «конец хода» для доставки и места,
    // пока его не видели крючки (снимок копии конца хода, P69): иначе место отдавалось до снимка, а
    // правка человека после отдачи уходила в основу молча (живой прогон P4a). Круг повторится.
    const seen = (stepId: string, e: LiveSession): boolean =>
      e.turnEnd !== null &&
      e.turnEnd.routeError === undefined &&
      hooked.has(`${stepId}:${e.turnEnd.seq}`);
    for (const [stepId, entry] of live) {
      if (entry.ended || !seen(stepId, entry) || entry.checkedSeq === task.state.seq) continue;
      // Сеанс отдал место на вопросе: слово ждёт, пока место не вернётся (P141).
      if (seats && waitsForSeat(task, stepId)) continue;
      const out = pendingDeliveries(readHumanLedger(task), stepId);
      if (seats && out.length > 0 && !(await unparkSeat(task, seats, stepId))) continue;
      entry.checkedSeq = task.state.seq;
      await sendAll(stepId, entry, await withEdits(ctx, stepId, out));
    }
    // Сеанс стоит в конце хода на открытом вопросе человеку — место отдаётся (P141).
    for (const [stepId, e] of seats ? live : []) {
      if (e.ended || e.warming || !seen(stepId, e) || e.toolsOpen > 0) continue;
      if (Object.values(task.state.asks).some((a) => a.state === 'open' && a.stepId === stepId))
        parkSeat(task, seats!, stepId, e.sessionId);
    }
  };

  /** Уход за вопросами (E) по таймеру, пока хоть один открыт: напоминание и срок идут по часам. */
  let upkeepDue = false;
  let upkeepTimer: ReturnType<typeof setTimeout> | null = null;
  const upkeep = (): void => {
    if (upkeepDue) {
      upkeepDue = false;
      const ledger = readHumanLedger(task);
      applyAskUpkeep(task, ledger, decideAskUpkeep(ledger, deps.now()));
    }
    const open = Object.values(task.state.asks).some((a) => a.state === 'open');
    if (!open || stopped) {
      if (upkeepTimer) clearTimeout(upkeepTimer);
      upkeepTimer = null;
      return;
    }
    if (upkeepTimer) return;
    upkeepTimer = setTimeout(() => {
      upkeepTimer = null;
      upkeepDue = true;
      wake();
    }, deps.upkeepEveryMs ?? UPKEEP_EVERY_MS);
    upkeepTimer.unref?.();
  };

  const facts = (): Record<string, LiveStepFact> => {
    const out: Record<string, LiveStepFact> = {};
    for (const [stepId, e] of live) {
      const unitId = task.state.steps[stepId]?.unitId ?? '';
      const safe = decideSafepoint({
        toolsOpen: e.toolsOpen,
        checksInFlight: checksInFlight(task.state, unitId),
        atTurnEnd: e.turnEnd !== null || e.ended,
      }).safe;
      out[stepId] = { sessionId: e.sessionId, turnEnd: e.turnEnd, ended: e.ended, safe };
    }
    return out;
  };

  const working = (): boolean => [...live.values()].some((e) => !e.ended && e.turnEnd === null);

  const sleep = (): Promise<void> =>
    dirty || stopped
      ? Promise.resolve()
      : new Promise<void>((r) => {
          wakeUp = r;
        });

  const arm = (action: NextAction): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (action.kind !== 'wait') return;
    // Срок шага — по рабочему времени задачи, ожидание форжа (P77) — по стене: будит ближний.
    const now = deps.now();
    const work =
      action.untilWorkMs === undefined
        ? Infinity
        : action.untilWorkMs - workNow(task.state, now) + 1;
    const wall = action.untilWallMs === undefined ? Infinity : action.untilWallMs - now + 1;
    const ms = Math.min(work, wall);
    if (ms === Infinity) return;
    timer = setTimeout(wake, timerMs(ms));
    timer.unref?.();
  };

  /** Перепроверка окна маршрута: сброс по стене или факт сети/пополнения (P116, P122). */
  let windowTimer: ReturnType<typeof setTimeout> | null = null;
  const armWindow = (ms: number | null): void => {
    if (windowTimer) clearTimeout(windowTimer);
    windowTimer = null;
    if (ms === null || stopped) return;
    windowTimer = setTimeout(wake, timerMs(ms));
    windowTimer.unref?.();
  };

  const learnedOf = (
    economy: NonNullable<RunDeps['economy']>,
    scenario: PerformCtx['scenario'],
  ): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [stepId, rec] of Object.entries(task.state.steps)) {
      if (rec.outcome !== undefined) continue;
      const def = scenario.steps.find((d) => d.id === rec.stepDefId);
      if (!def) continue;
      const got = economy.learnedTokens?.(task, { stepId, unitId: rec.unitId, kind: def.kind });
      if (got !== undefined) out[stepId] = got;
    }
    return out;
  };

  /**
   * Прогрев кэша (G8): кого греть, решает E (`decideKeepWarm` в проводке), исполнитель шлёт слово
   * в ту же сессию и пишет строку `signal keep-warm` с числами решения. Такт — пока есть живые
   * сессии, раз в `KEEP_WARM_TICK_MS`. Сбой прогрева — заметка, не сбой цикла.
   */
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  const idleSessions = (): IdleSession[] => {
    const asked = new Set(
      Object.values(task.state.asks)
        .filter((a) => a.state === 'open' && a.stepId !== null)
        .map((a) => a.stepId as string),
    );
    return [...live]
      .filter(
        ([, e]) =>
          !e.ended &&
          !e.warming &&
          e.turnEnd !== null &&
          e.turnEnd.routeError === undefined &&
          e.toolsOpen === 0,
      )
      .map(([stepId, e]) => ({
        sessionId: e.sessionId,
        stepId,
        turnSeq: e.turnEnd?.seq ?? 0,
        parked: asked.has(stepId),
      }));
  };
  const keepWarm = async (warm: NonNullable<RunEconomy['keepWarm']>): Promise<void> => {
    for (const ping of warm(task, idleSessions())) {
      const entry = [...live.values()].find((e) => e.sessionId === ping.sessionId);
      if (!entry || entry.ended || entry.warming) continue;
      entry.warming = true;
      const seq = task.append({
        kind: 'signal',
        actor: 'core',
        sessionId: ping.sessionId,
        data: {
          signal: KEEP_WARM_SIGNAL,
          severity: 'info',
          subject: ping.sessionId,
          detail: JSON.stringify({ reasons: ping.reasons, numbers: ping.numbers }),
        },
      }).seq;
      try {
        await deps.sessions.send(
          ping.sessionId,
          ping.word,
          `keep-warm:${ping.sessionId}:${seq}`,
          'platform',
        );
      } catch (err) {
        // Пинг не дошёл: хода прогрева не будет, а метка `warming` до его конца выводила бы сессию из
        // прогрева навсегда и глотала бы следующий настоящий конец хода (F-01). Сессию судит первая
        // настоящая отправка; остальным пингам такта отказ этой не мешает.
        entry.warming = false;
        if (stopped) return;
        note('keep-warm.failed', { sessionId: ping.sessionId, error: undeliveredText(err) });
      }
    }
  };
  const armKeepWarm = (): void => {
    const warm = deps.economy?.keepWarm;
    if (!warm || warmTimer || stopped || live.size === 0) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (stopped) return;
      void keepWarm(warm)
        .catch((err: unknown) => note('keep-warm.failed', { error: undeliveredText(err) }))
        .finally(() => armKeepWarm());
    }, deps.economy?.keepWarmTickMs ?? KEEP_WARM_TICK_MS);
    warmTimer.unref?.();
  };

  const loop = async (): Promise<void> => {
    // `routingEnv` идёт после готовности экономики (F-123): списки моделей, которые он сам начинает
    // читать, иначе суд слота слияния видит «ещё не прочитано». Готовность спрашивается на первом
    // круге и снова, когда набор маршрутов задачи сменился (`set-route`, F-137): добавленный позже
    // маршрут читается до суда, а не после отказа слота.
    const readyBefore = async (): Promise<void> => {
      const key = allowedRoutesOf(task.state)
        .map((r) => `${r.adapter}|${r.route.kind}|${r.route.id}|${r.modelPattern}`)
        .sort()
        .join('\n');
      if (key === readyFor) return;
      readyFor = key;
      await economyReady(deps.economy, task, note, stopSignal);
    };
    while (!stopped) {
      await readyBefore();
      if (stopped) break;
      // Ход событиям — на каждом круге, `continue` тоже (`unseen`, `windowMove`): события за это время
      // читает суд этого круга, поэтому `dirty` сбрасывается после хода.
      await nextTurn();
      if (stopped) break;
      dirty = false;
      await closeEnded();
      const ctx = ctxFor();
      if (!ctx) {
        // Ссылка та же, что не нашёл ctxFor (правка сценария — ожидающая версия, а не прежняя).
        const st = task.state;
        const missing =
          st.scenario?.pending?.to ?? st.scenario?.ref ?? st.created?.scenario ?? null;
        // Версия есть, но не разбирается (F-74): явная остановка с причиной и исправлением, а не
        // вечный сон на `scenario.missing` — задача стояла бы без причины, видимой человеку.
        const unreadable = missing ? deps.scenarioProblemOf?.(missing) : undefined;
        if (missing && unreadable !== undefined) {
          if (task.state.ended === null) {
            try {
              task.append({
                kind: 'signal',
                actor: 'core',
                data: {
                  signal: SCENARIO_UNREADABLE_SIGNAL,
                  severity: 'stop',
                  subject: task.taskId,
                  detail: `scenario ${missing.id}@${missing.version} cannot be read, the task is stopped: ${unreadable}`,
                },
              });
            } catch (err) {
              note('scenario.unreadable-signal-failed', { reason: undeliveredText(err) });
            }
            taskMove(task, 'fail');
          }
          await sleep();
          continue;
        }
        note('scenario.missing', { ref: missing });
        await sleep();
        continue;
      }
      await turnEnds(ctx);
      await switchModels(ctx);
      await deliverIdle(ctx);
      upkeep();
      const economy = deps.economy;
      const windows = economy ? stepWindows(task, ctx.scenario, economy) : undefined;
      // Конец хода, пришедший после прохода крючков (события CLI идут цепочкой обещаний и
      // вклиниваются между ожиданиями круга), суд не видит, пока его не видели крючки: иначе
      // вместо подсказки наблюдателя уходит напоминание (этап 8, живой прогон claude).
      const liveFacts = facts();
      const unseen = Object.entries(liveFacts).some(
        ([stepId, f]) => f.turnEnd !== null && !hooked.has(`${stepId}:${f.turnEnd.seq}`),
      );
      if (unseen) continue;
      if (seats) pruneSeatWaits(task, seats);
      const children = deps.xl?.childrenOf(task) ?? null;
      const contour = economy?.contour?.();
      // Зона единицы, сдавшей MR, судится по строкам журнала (остаток D5): читать — только пока такая есть.
      const zones = afterPublishOf(task.state);
      if ('unknown' in zones) {
        // Журнал не прочитан (F-35): суд без зон не идёт — их отсутствие он читает как «открытых
        // требований нет». Цикл жив, сбой назван раз на полосу, повтор — по таймеру, всё реже. Полоса
        // затянулась или журнал испорчен — задача стоит, и человек видит это строкой журнала, раз
        // на полосу: заметку ядра не читает никто (F-30).
        if (zones.failures === 1) note('after-publish.read-failed', { reason: zones.unknown });
        if (
          !afterPublishSignalled &&
          (zones.lasting || zones.failures >= AFTER_PUBLISH_SIGNAL_AT)
        ) {
          afterPublishSignalled = true;
          try {
            task.append({
              kind: 'signal',
              actor: 'core',
              data: {
                signal: AFTER_PUBLISH_UNREAD_SIGNAL,
                severity: 'warn',
                subject: task.taskId,
                detail: `journal read failed ${zones.failures} times in a row, the task waits: ${zones.unknown}`,
              },
            });
          } catch (err) {
            note('after-publish.signal-failed', { reason: undeliveredText(err) });
          }
        }
        if (timer) clearTimeout(timer);
        timer = null;
        // Остановка уже сняла таймеры: новый не ставится, иначе он висел бы после неё (F-61).
        if (!stopped) {
          timer = setTimeout(wake, afterPublishRetryMs(zones.failures, zones.lasting));
          timer.unref?.();
        }
        await sleep();
        continue;
      }
      afterPublishSignalled = false;
      const afterPublish = zones.zones;
      const decision = decideNext({
        state: task.state,
        scenario: ctx.scenario,
        workNowMs: workNow(task.state, deps.now()),
        nowMs: deps.now(),
        live: liveFacts,
        ...(windows ? { windows } : {}),
        ...(economy?.learnedTokens ? { learnedTokens: learnedOf(economy, ctx.scenario) } : {}),
        ...(seats ? { seats: seatWaits(task) } : {}),
        ...(children ? { children } : {}),
        ...(contour ? { contour } : {}),
        ...(afterPublish ? { openAfterPublish: afterPublish } : {}),
        // Этап 18 (P196): второе ревью ниже класса автора пропускается с причиной.
        ...(economy?.routingEnv ? { crossFloor: crossFloorOf(task, economy) } : {}),
      });
      const action = decision.action;
      // Родитель XL ждёт детей без своих сеансов: его аренды маршрутов отпускаются до ожидания —
      // иначе место своей модели держалось бы до конца детей, которые его и ждут (P11 15.11).
      if (
        children &&
        deps.xl?.idle &&
        (action.kind === 'wait' || action.kind === 'launch-children') &&
        xlParentIdle(task.state)
      )
        await deps.xl.idle(task);
      // Ожидание окна без живой сессии — состояние задачи (01:119: время работы его не считает).
      if (windowMove(task, action, working())) {
        const waiting = task.state.task === 'waiting-window' || task.state.estimateWindow === true;
        if (waiting && action.kind === 'wait' && action.window)
          journalWaitTier(task, ctx.scenario, economy, action.window.stepId);
        continue;
      }
      // D6: деление, потерянное снятием ядра между пропуском плана и делением, пересчитывают
      // крючки — раз на состояние журнала (их отказ тоже строка, поэтому повтор не крутится).
      if (
        action.kind === 'wait' &&
        action.reason === ESTIMATE_SPLIT_WAIT &&
        estimateAsked !== task.state.seq
      ) {
        const before = task.state.seq;
        try {
          await hook.estimateWait(deps.hooks, task.taskId);
        } catch (err) {
          note('estimate-wait.failed', { error: undeliveredText(err) });
        }
        estimateAsked = task.state.seq;
        if (task.state.seq !== before) continue;
      }
      const key = JSON.stringify(action);
      // Защита от повтора без результата: то же действие, а между решениями ни строки журнала снаружи
      // цикла, ни перемены в живых сессиях — пятое подряд не исполняется, цикл называет это строкой и спит.
      let repeatCount = 0;
      if (action.kind !== 'wait') {
        const quiet =
          key === repeat.key && task.state.seq === repeat.seq && liveVersion === repeat.live;
        repeatCount = quiet ? repeat.count + 1 : 1;
        if (key !== repeat.key) noProgressKey = null;
        if (repeatCount >= LOOP_REPEAT_CAP) {
          if (noProgressKey !== key) {
            noProgressKey = key;
            try {
              task.append({
                kind: 'signal',
                actor: 'core',
                data: {
                  signal: LOOP_NO_PROGRESS_SIGNAL,
                  severity: 'warn',
                  subject: task.taskId,
                  detail: `${action.kind}${'stepId' in action ? ` (step ${String(action.stepId)})` : ''} decided ${repeatCount} times in a row with no effect on the task state; the task waits for an outside event`,
                },
              });
            } catch (err) {
              note('loop-no-progress.signal-failed', { reason: undeliveredText(err) });
            }
          }
          // Собственная строка будит цикл (`dirty`): без сброса сон кончился бы, не начавшись.
          stuck = key;
          dirty = false;
        }
      }
      arm(action);
      armWindow(
        windows
          ? windowWakeMs(
              windows,
              ctx.scenario,
              task.state,
              deps.now(),
              economy?.recheckMs ?? WINDOW_RECHECK_MS,
            )
          : null,
      );
      armKeepWarm();
      if (action.kind === 'wait' || key === stuck) {
        if (!working() && !timer) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const w of waiters)
            w(action.kind === 'wait' ? action.reason : `stuck ${action.kind}`);
        }
        await sleep();
        if (dirty) stuck = null;
        continue;
      }
      const seq = task.append({
        kind: 'decision',
        actor: 'core',
        data: {
          decisionId: newId(),
          class: 'next',
          inputs: decision.inputs,
          facts: [],
          numbers: { workNowMs: workNow(task.state, deps.now()) },
          reasons: decision.reasons,
          output: action as never,
        },
      }).seq;
      const version = liveVersion;
      let failed = false;
      try {
        await perform(ctx, action);
      } catch (err) {
        failed = true;
        note('perform.failed', { action: action.kind, error: undeliveredText(err) });
      }
      // Конец, сделанный этим действием, закрывается в том же проходе: снятие ядра сразу после
      // него (`stop('keep')`) не должно оставить задачу без крючков конца.
      await closeEnded();
      repeat = { key, count: repeatCount, seq: task.state.seq, live: liveVersion };
      // Ничего не сдвинулось — ждём настоящего события, а не крутим то же действие. Упавшее
      // действие — тоже: его строки до сбоя не новое событие, повтор сразу упал бы так же.
      if (failed || (task.state.seq === seq && liveVersion === version)) {
        stuck = key;
        dirty = false;
      } else stuck = null;
    }
  };

  const running = loop().catch((err: unknown) =>
    note('loop.failed', { error: undeliveredText(err) }),
  );

  return {
    async stop(sessions = 'end') {
      stopped = true;
      releaseStop();
      // Остановка ядра снимает подготовку с причиной `core-stop`: маршрут держит место задачи в очереди
      // слота для следующего ядра; конец задачи — без неё, место снимается.
      stopReason = sessions === 'keep' ? CORE_STOP_ABORT : undefined;
      // Остановка не ждёт маршрут — и конец задачи (`end`), и остановка ядра (`keep`: `loops.stop`,
      // живые сеансы прикрепит следующее ядро): иначе шаг, ждущий слот или перезагрузку упавшей
      // модели (до 180 с), держал бы выход ядра. Снятая подготовка не судится (`aborted`), аренда,
      // взятая наполовину, отпускается самим маршрутом (`acquire.ts`), следующее ядро начнёт шаг.
      abortPreparing();
      unsubscribe();
      unseat?.();
      if (timer) clearTimeout(timer);
      if (upkeepTimer) clearTimeout(upkeepTimer);
      if (windowTimer) clearTimeout(windowTimer);
      if (warmTimer) clearTimeout(warmTimer);
      wake();
      await running;
      // Смерть ядра в тестах P11/P10: сессии живут дальше, их прикрепит следующее ядро.
      if (sessions === 'keep') return;
      // Обход единиц снимает исполнитель по строке конца — бывает, раньше его прохода по ней.
      await closeEnded();
      for (const [stepId, e] of live) {
        live.delete(stepId);
        if (!e.ended) await deps.sessions.end(e.sessionId, 'soft');
      }
      // Места — после сеансов; `stop('keep')` их держит: хосты живы, их прикрепит следующее ядро.
      if (seats) dropAllSeats(task, seats, 'runner stopped');
    },
    wake,
    idle() {
      return new Promise<string>((r) => {
        idleWaiters.push(r);
        wake();
      });
    },
  };
}
