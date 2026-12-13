import type { LearnedRaise, LearnedRaiseQuery } from '@agentdeck/contracts/core/economy';
import type { Route, RouteId, RouteKind } from '@agentdeck/contracts/core/routes';
import type { LoweringOutcome, LoweringQuery } from './learned/learned.types.ts';
import type {
  CapturedTierInput,
  TierCapture,
  TierCaptureRecord,
  TierSite,
} from './tier-capture.types.ts';
import type { TierDecision, TierInput } from './tier.types.ts';

export type {
  CapturedTierInput,
  TierCapture,
  TierCaptureRecord,
  TierSite,
} from './tier-capture.types.ts';

/** Ключ таблицы: одинаковый вопрос при любом порядке полей объекта. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/** Таблица «вопрос → ответ»: повторный вопрос пишется один раз, ответ — первый полученный. */
function table<Q, A>() {
  const rows = new Map<string, { query: Q; result: A }>();
  return {
    note(query: Q, result: A): A {
      const key = canonical(query);
      if (!rows.has(key)) rows.set(key, { query, result });
      return result;
    },
    rows: () => [...rows.values()],
  };
}

export interface TakenTierInput {
  /** Вход суда с функциями, обёрнутыми записью вопросов и ответов. */
  input: TierInput;
  /** Отдать приёмнику вход-таблицы и решение суда; сбой приёмника решение не трогает. */
  record: (decision: TierDecision) => void;
}

/**
 * Снятие входа суда `tier` (этап 13, P205) — не суд: функции входа обёрнуты записью, судит
 * `decideTier` по тем же ответам, `record` отдаёт приёмнику вход-таблицы и решение.
 */
export function captureTierInput(
  input: TierInput,
  site: TierSite,
  capture: TierCapture,
): TakenTierInput {
  const learned = table<LearnedRaiseQuery, LearnedRaise | null>();
  const ofKind = table<RouteKind, readonly Route[]>();
  const required = table<RouteId, Route>();
  const served = table<string, readonly string[] | null>();
  const lowering = table<LoweringQuery, LoweringOutcome | null>();
  const { learnedRaise, learnedLowering, registry, servedModels, ...plain } = input;
  const wrapped: TierInput = { ...plain };
  if (learnedRaise) wrapped.learnedRaise = (q) => learned.note(q, learnedRaise(q));
  if (learnedLowering) wrapped.learnedLowering = (q) => lowering.note(q, learnedLowering(q));
  if (registry) {
    wrapped.registry = {
      ofKind: (kind) => ofKind.note(kind, registry.ofKind(kind)),
      require: (id) => required.note(id, registry.require(id)),
    };
  }
  if (servedModels) wrapped.servedModels = (id) => served.note(id, servedModels(id));
  const record = (decision: TierDecision): void => {
    const captured: CapturedTierInput = { ...plain };
    if (learnedRaise) captured.learned = learned.rows();
    if (learnedLowering) captured.lowering = lowering.rows();
    if (registry) {
      captured.registry = {
        ofKind: ofKind.rows().map(({ query, result }) => ({ kind: query, routes: result })),
        require: required.rows().map(({ query, result }) => ({ id: query, route: result })),
      };
    }
    if (servedModels) {
      captured.served = served
        .rows()
        .map(({ query, result }) => ({ routeId: query, models: result }));
    }
    try {
      // Копия: вызывающий дописывает причины в решение уже после суда (контур в `decideRouting`),
      // а корпус хранит ровно то, что вернул `decideTier`.
      const row: TierCaptureRecord = structuredClone({ v: 1, site, input: captured, decision });
      capture(row);
    } catch {
      // Приёмник — свидетель, не участник: его сбой не меняет и не роняет решение.
    }
  };
  return { input: wrapped, record };
}

function answer<Q, A>(rows: readonly { q: Q; a: A }[], what: string): (q: Q) => A {
  const byKey = new Map(rows.map(({ q, a }) => [canonical(q), a]));
  return (q) => {
    const key = canonical(q);
    if (!byKey.has(key)) throw new Error(`tier replay: ${what} ${key} was not captured`);
    return byKey.get(key) as A;
  };
}

/**
 * Вход суда из снятой записи: функции отвечают из таблиц, вопрос вне таблицы — исключение (путь
 * суда разошёлся с записанным, повтор обязан покраснеть, а не угадать ответ).
 */
export function replayTierInput(captured: CapturedTierInput): TierInput {
  const { learned, lowering, registry, served, ...plain } = captured;
  const input: TierInput = { ...plain };
  if (learned) {
    input.learnedRaise = answer(
      learned.map((r) => ({ q: r.query, a: r.result })),
      'learned query',
    );
  }
  if (lowering) {
    input.learnedLowering = answer(
      lowering.map((r) => ({ q: r.query, a: r.result })),
      'lowering query',
    );
  }
  if (registry) {
    input.registry = {
      ofKind: answer(
        registry.ofKind.map((r) => ({ q: r.kind, a: r.routes })),
        'registry kind',
      ),
      require: answer(
        registry.require.map((r) => ({ q: r.id, a: r.route })),
        'registry route',
      ),
    };
  }
  if (served) {
    input.servedModels = answer(
      served.map((r) => ({ q: r.routeId, a: r.models })),
      'served models of',
    );
  }
  return input;
}
