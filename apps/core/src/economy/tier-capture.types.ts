import type { LearnedRaise, LearnedRaiseQuery } from '@agentdeck/contracts/core/economy';
import type { Route, RouteId, RouteKind } from '@agentdeck/contracts/core/routes';
import type { LoweringOutcome, LoweringQuery } from './learned/learned.types.ts';
import type { TierDecision, TierInput } from './tier.types.ts';

/**
 * Место вызова суда `tier`, с которого снят вход (этап 13, P205): шаг сценария (строка журнала),
 * повторный суд того же шага (перезапуск, окно), голова очереди доски, пробы команд `set-model` /
 * `set-cli` и переходника вопроса «ask».
 */
export type TierSite =
  | 'step'
  | 'step-recheck'
  | 'board-route'
  | 'set-model-pair'
  | 'override-trial'
  | 'ask-adapter';

/**
 * Вход суда без функций: каждая функция входа заменена таблицей «вопрос → ответ», которую суд
 * действительно спросил в этом вызове. Повтор (`replayTierInput`) отвечает из таблицы и падает на
 * вопросе, которого в ней нет, — путь суда разошёлся с записанным.
 */
export type CapturedTierInput = Omit<
  TierInput,
  'learnedRaise' | 'learnedLowering' | 'registry' | 'servedModels'
> & {
  learned?: { query: LearnedRaiseQuery; result: LearnedRaise | null }[];
  /** Этап 18 (P225): исходы ключа понижения, которые суд спросил; нет порта — поля нет. */
  lowering?: { query: LoweringQuery; result: LoweringOutcome | null }[];
  registry?: {
    ofKind: { kind: RouteKind; routes: readonly Route[] }[];
    require: { id: RouteId; route: Route }[];
  };
  served?: { routeId: string; models: readonly string[] | null }[];
};

export interface TierCaptureRecord {
  v: 1;
  site: TierSite;
  input: CapturedTierInput;
  decision: TierDecision;
}

/** Приёмник снятого входа; нет приёмника — суд идёт без обёрток, как до этапа 13. */
export type TierCapture = (record: TierCaptureRecord) => void;
