import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { Predicate } from '../observer.types.ts';
import { cliRefusalOf, permitRefusalOf, targetKey, whereOf, type PermitRefusal } from './facts.ts';

/**
 * Повтор отказа (06:137, F7): судья права отказал тому же действию над той же целью с тем же кодом
 * второй раз за шаг — без поднятого пункта человека (отказ с вопросом ждёт человека, это не
 * упрямство модели). Один отказ, увиденный обеими дорогами (хук ядра и сервер права), — одна
 * строка счёта по `toolUseId`; дорога без id сводится с соседней по ключу в пределах 2 с (R1).
 * Второй отказ — остановка шага. Отказы `step_done` — не отказы допуска (у них свой предел кругов).
 * Отказ самого CLI (`tool.event.denied`) — тоже отказ допуска; с отказом судьи того же вызова он
 * сводится по `toolUseId`, даже если судья поднял пункт человека.
 *
 * Повтор — только из ПОЗДНЕГО ответа модели: вызовы одного ответа (`tool.started.messageId`) модель
 * назвала разом, отказа первого она ещё не читала — это одно решение, отказы его считаются один раз.
 * Ответ не назван (CLI его не знает, дорога только хука, строка начала пришла позже отказа) —
 * счёт как прежде. Ответ — пара сессии и id: id ответа уникален только в своей сессии.
 */

export const WASTE_REFUSAL_REPEAT = 'waste-refusal-repeat';

/** Окно, в котором отказ без id — тот же, что соседний того же ключа (R1). */
export const REFUSAL_SAME_MS = 2_000;

/**
 * Сколько последних начатых вызовов помнят свой ответ. Отказ приходит через миллисекунды после
 * своей строки начала, а свёртка живёт всю задачу и при перезапуске ядра проходит журнал с первой
 * строки: без предела каждая строка копировала бы карту всех вызовов задачи (квадрат по длине).
 * Вызов старше окна — ответ не назван, счёт как прежде.
 */
export const MESSAGE_WINDOW = 256;

interface Seen {
  count: number;
  lastAt: number;
  lastToolUseId: string | null;
  /** Ответ модели последнего засчитанного отказа (сессия|id); `null` — не назван. */
  answer: string | null;
}

export interface RefusalRepeatState {
  byKey: ReadonlyMap<string, Seen>;
  toolUseIds: ReadonlySet<string>;
  /** Сессия × id вызова → ответ модели (сессия|id), последние `MESSAGE_WINDOW` вызовов. */
  messageOf: ReadonlyMap<string, string>;
}

const keyOf = (r: PermitRefusal): string =>
  `${r.stepId}|${r.action}|${targetKey(r.target)}|${r.code}`;

const callKey = (sessionId: string | null, toolUseId: string): string =>
  `${sessionId ?? ''}|${toolUseId}`;

/** Начало вызова с названным ответом модели: запомнить ответ вызова, старейший — забыть. */
function withStarted(state: RefusalRepeatState, line: JournalLine): RefusalRepeatState | null {
  if (line.kind !== 'tool.started') return null;
  const d = (line as JournalLine<'tool.started'>).data;
  if (!d.messageId) return state;
  // Порядок вставки Map — порядок забывания: первым уходит самый давний вызов.
  const messageOf = new Map(state.messageOf);
  messageOf.set(callKey(d.sessionId, d.toolUseId), `${d.sessionId}|${d.messageId}`);
  for (const old of messageOf.keys()) {
    if (messageOf.size <= MESSAGE_WINDOW) break;
    messageOf.delete(old);
  }
  return { ...state, messageOf };
}

export const refusalRepeatPredicate: Predicate<RefusalRepeatState> = {
  ids: [WASTE_REFUSAL_REPEAT],
  init: () => ({ byKey: new Map(), toolUseIds: new Set(), messageOf: new Map() }),
  step(state, line) {
    const startedState = withStarted(state, line);
    if (startedState) return { state: startedState, verdicts: [] };
    const r = permitRefusalOf(line) ?? cliRefusalOf(line);
    if (!r) return { state, verdicts: [] };
    if (r.toolUseId !== null && state.toolUseIds.has(r.toolUseId)) return { state, verdicts: [] };
    const toolUseIds =
      r.toolUseId === null ? state.toolUseIds : new Set(state.toolUseIds).add(r.toolUseId);
    // Отказ с пунктом человека не счёт, но его id запомнен: отказ CLI того же вызова — он же.
    if (r.humanPoint !== null) return { state: { ...state, toolUseIds }, verdicts: [] };
    const key = keyOf(r);
    const prev = state.byKey.get(key);
    const answer =
      r.toolUseId === null
        ? null
        : (state.messageOf.get(callKey(r.sessionId, r.toolUseId)) ?? null);
    const anonymous = r.toolUseId === null || prev?.lastToolUseId === null;
    const sameTry = prev && anonymous && r.at - prev.lastAt <= REFUSAL_SAME_MS;
    // Вызов того же ответа, что и засчитанный отказ: модель его ещё не видела — счёт не растёт.
    const sameAnswer = prev && answer !== null && prev.answer === answer;
    if (sameTry || sameAnswer) {
      // Та же отказанная попытка с другой дороги или тот же ответ: счёт не растёт, id запоминается.
      const seen = { ...prev, lastAt: r.at, lastToolUseId: prev.lastToolUseId ?? r.toolUseId };
      return {
        state: { ...state, byKey: new Map(state.byKey).set(key, seen), toolUseIds },
        verdicts: [],
      };
    }
    const seen: Seen = {
      count: (prev?.count ?? 0) + 1,
      lastAt: r.at,
      lastToolUseId: r.toolUseId,
      answer,
    };
    const next = { ...state, byKey: new Map(state.byKey).set(key, seen), toolUseIds };
    if (seen.count !== 2) return { state: next, verdicts: [] };
    return {
      state: next,
      verdicts: [
        {
          fired: true,
          signal: WASTE_REFUSAL_REPEAT,
          subject: r.target,
          detail: `${r.action} refused twice in this step (${r.code}), no human point raised`,
          reasons: [`second refusal of ${r.action} ${r.target} with code ${r.code}`],
          key: `${WASTE_REFUSAL_REPEAT}:${key}`,
          ...whereOf(line),
          inputs: [line.seq],
        },
      ],
    };
  },
};
