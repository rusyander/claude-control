import type { StepDoneCall } from '@agentdeck/contracts/core/model-tools';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { GateUnmet, PublishNext } from '../next/next.types.ts';
import type { StepRouting } from '../scenario/index.ts';

/**
 * Шов исполнителя дирижёра с зонами (этап 4, CD§9): контексты, разделы брифа, вердикты и сами
 * крючки. `run.types.ts` переотдаёт всё отсюда — пути импорта прежние.
 */

/**
 * Своя запись ядра в копию (композиция коммитов, синхронизация ветки с базой, слияние интеграции):
 * зона, держащая снимок копии, сверяет всё, что сдвинулось ДО записи (это правка человека — её
 * назовёт следующий шаг), а после записи берёт снимок заново (сдвиг самого ядра правкой не
 * считается). Окно, в котором правка человека не отличима от записи ядра, — сама запись, секунды,
 * а не весь сбор проверок или ожидание форжа (ревью real6 🟡1). Вложенная запись — часть внешней.
 */
export type CoreWrite = <T>(write: () => Promise<T>, intent?: CoreWriteIntent) => Promise<T>;

/**
 * Что запись обещает внести в копию — зона, держащая снимок, по этому отличает свою запись от
 * правки человека, попавшей в окно записи. `commit-dirty`: запись коммитит ровно то, что было
 * несохранённым в начале (композиция: `git add -A` + коммиты); всё, что вошло в коммит сверх этого,
 * сделал не она. Без обещания (перебазировка на базу, слияние, шаг ядра) окно не различает ничего.
 */
export type CoreWriteIntent = 'commit-dirty';

export interface UnitCtx {
  taskId: string;
  unitId: string;
  repoKey: string;
  /** null, пока крючок копии (зона F) её не подготовил. */
  copyDir: string | null;
  /**
   * Скобка своей записи ядра (`CoreWrite`). Даёт исполнитель шагу ядра: `onFinalGate`, `onPublish`
   * и `postStep` шага без модели; зона, пишущая в копию там, пишет через неё. Нет — шаг модели.
   */
  ownWrite?: CoreWrite;
}

export interface StepCtx extends UnitCtx {
  stepId: string;
  def: StepDef;
  round: number;
  sessionId: string | null;
  /**
   * Куда идёт шаг (зона A, `routeStep`): модель по суду `tier` и продолжение сессии. Есть у шага
   * с сессией модели с первого запуска; исполнитель уровень сам не выбирает.
   */
  routing?: StepRouting;
}

export type BriefSectionId =
  | 'task'
  | 'step'
  | 'knowledge'
  | 'requirements'
  | 'handoff'
  | 'plan-handoff'
  | 'fusion'
  | 'failing'
  | 'checks'
  | 'findings'
  | 'external-edits'
  | 'recon-map'
  | 'previous-attempt'
  | 'human-message'
  | 'answer'
  | 'ownership'
  | 'copy-setup'
  | 'profile'
  | 'reminder'
  | 'threads';

export interface BriefSection {
  id: BriefSectionId;
  text: string;
  /** Модуль-владелец — для журнала и ленты. */
  from: string;
}

export type HookVerdict =
  | { ok: true }
  | {
      ok: false;
      stop: 'step' | 'unit';
      code: string;
      reason: string;
      /**
       * Невыполненные условия отказа по одному (состав финальной проверки, P03): по их кодам ядро
       * решает, лечит ли отказ правка кода (`conductor/next/final-gate-red.ts`). Нет — не лечит.
       */
      unmet?: readonly GateUnmet[];
    };

export interface Outgoing {
  text: string;
  /** `hint` — пачка подсказок наблюдателя в конце хода, id = decisionId последней (этап 8, F8). */
  ref: { kind: 'message' | 'answer' | 'late-answer' | 'reminder' | 'hint'; id: string };
}

/**
 * Каждая зона отдаёт один `ConductorHooks` из `bootstrap/conductor-wiring/<zone>.ts`; `index.ts`
 * складывает их в постоянном порядке. Нет крючка — зона в этой точке ничего не решает.
 */
export interface ConductorHooks {
  /** F — копия, D — карта владения. */
  onUnitStart?(u: UnitCtx): Promise<{ verdict: HookVerdict; sections: BriefSection[] }>;
  /** A — бриф и уровень модели, C, E, F. */
  preStep?(s: StepCtx): Promise<{ verdict: HookVerdict; sections: BriefSection[] }>;
  /** B — напоминания, E — доставка сообщений и ответов. */
  onTurnEnd?(
    s: StepCtx,
    turn: { seq: number; hadStepDone: boolean },
  ): Promise<{ send: Outgoing[] }>;
  /**
   * E — слово человека уходит сессии, давно стоящей в конце хода (`deliverIdle`): сверка ручных
   * правок в копии с основой конца хода (02 §User interventions: «at every turn boundary», P69).
   * Разделы идут в начало доставки — ход, получивший ответ, знает о правке.
   */
  beforeDeliver?(s: StepCtx): Promise<{ sections: BriefSection[] }>;
  /**
   * C, D, F. У шага ядра идёт целиком внутри скобки своей записи (`ownWrite`). Первый отказ обрывает
   * обход (`hooks.ts`, F-199), так что дорогая зона (настоящие проверки) шагу, которому уже отказано,
   * не достаётся; раньше идущий вердикт крючку не передаётся — он всегда зелёный (F-283).
   */
  postStep?(
    s: StepCtx,
    claim: StepDoneCall | null,
  ): Promise<{ verdict: HookVerdict; facts: Record<string, unknown> }>;
  /**
   * F — состав финальной проверки, P — композиция коммитов под этот состав. `prior` — сложенный
   * итог крючков раньше по порядку сборки: поздний крючок видит id состава раннего.
   */
  onFinalGate?(
    u: UnitCtx,
    prior?: { verdict: HookVerdict; compositionId: string | null },
  ): Promise<{ verdict: HookVerdict; compositionId: string | null }>;
  /**
   * P — шаг публикации (05 §Push and MR): готовность, синхронизация, push, MR, единственное чтение.
   * `compositionId` — состав последней сданной финальной проверки единицы. `null` — крючок не
   * публикует этот шаг (ответ даст другой крючок).
   */
  onPublish?(s: StepCtx, compositionId: string | null): Promise<PublishOutcome | null>;
  /**
   * E — края своей записи ядра (`CoreWrite`): до записи сдвиг копии с основы копится как правка
   * человека, после — снимок становится основой. Зовёт только скобка исполнителя, по порядку сборки.
   */
  beforeCoreWrite?(u: UnitCtx, intent?: CoreWriteIntent): Promise<void>;
  afterCoreWrite?(u: UnitCtx, intent?: CoreWriteIntent): Promise<void>;
  /**
   * F — задача стоит на `ESTIMATE_SPLIT_WAIT`: деление, которое должно было прийти вместе с
   * пропуском плана, могло не случиться (ядро снято между пропуском и делением, D6). Крючок
   * пересчитывает «пора ли деление» и, если пора, пишет его; ничего не пора — молчит.
   */
  onEstimateWait?(taskId: string): Promise<void>;
  /** E — уборка, F — снятие копии. */
  onUnitEnd?(u: UnitCtx): Promise<void>;
  /** E — отчёт и уборка. */
  onTaskEnd?(taskId: string, at: 'ended'): Promise<void>;
}

/**
 * Итог шага публикации: опубликовано (MR есть, чтение сделано) или один отказ со всеми
 * несоблюдёнными условиями и тем, что дальше (P03). Ожидание форжа — тоже отказ (`wait-forge`).
 */
export type PublishOutcome =
  | { kind: 'published'; mrIid: number }
  | { kind: 'refused'; next: PublishNext; unmet: string[] };
