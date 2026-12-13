import type { WindowDecision } from '@agentdeck/contracts/core/economy';
import { LOWERING_DEFAULT, PROMOTION_DEFAULT } from '@agentdeck/contracts/core/lead';
import type { RiskDecision } from '@agentdeck/contracts/core/risk';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { loweringFor, loweringOf, type LearnedTable } from '../../economy/learned/index.ts';
import { decideContinuation } from '../../economy/continuation.ts';
import type {
  ContinuationDecision,
  ContinuationFacts,
  ContinuationSession,
} from '../../economy/continuation.types.ts';
import type { DelegationDecision } from '@agentdeck/contracts/core/capability';
import {
  decideDelegation,
  difficultyOf,
  type DelegationFacts,
} from '../../economy/delegate/index.ts';
import {
  continuationDecisionBody,
  delegationDecisionBody,
  tierDecisionBody,
} from '../../economy/records.ts';
import { candidatesOf, decideTier, offerFloorKeep, offerPoolOf } from '../../economy/tier.ts';
import {
  capabilityOn,
  compatSkipsOf,
  delegateCandidates,
  delegateOptionsOf,
  demotionSkipsOf,
} from '../../economy/tier-delegate.ts';
import type { TierCapture, TierSite } from '../../economy/tier-capture.types.ts';
import type { AllowedRoute, TierDecision, TierInput } from '../../economy/tier.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { LiveTask } from '../../journal/resume.ts';
import { newId } from '../../lib/ids/uuidv7.ts';
import type { ContourPolicy } from '../../policy/resolve/resolve.types.ts';
import { stepClassOf } from '../next/window.ts';
import { contourVerdict, judgedSetOf, type JudgedSet } from './judged-set.ts';
import { delegateDemotionsOf } from './route-demotion.ts';
import { expectedSavingOf } from './route-saving.ts';

/**
 * Куда идёт шаг (G7, G9): модель — судья `tier` над набором задачи, правками и маршрутами шага;
 * затем `continuation` — продолжить сессию шага или начать новую. Обе строки решения — в журнал,
 * чтобы лента и отчёт показывали, почему эта модель. Исполнитель (зона B) зовёт это один раз на
 * старте сессии шага: у `preStep` шва нет места для маршрута (CONTRACT REQUEST).
 *
 * Этап 5 (W): вход судей — факты экономики (`RoutingEnv`): окна маршрутов (держащий маршрут
 * `tier` пропускает и называет, другой годный берёт — подмена журналится классом `tier`, P46,
 * P110) и числа продолжения (E). Строки решений строит владелец судей (`economy/records.ts`).
 */

export interface StepRouting {
  tier: TierDecision;
  /** Решение суда `delegate` (этап 18); нет — суд не звался (делегирование не подключено). */
  delegation?: DelegationDecision;
  /** `null` — выбирать нечего: судья `tier` отказал. */
  continuation: ContinuationDecision | null;
  /** Риск куска шага (этап 18, P225); нет — порт риска не подключён или шаг без единицы. */
  risk?: StepRisk;
}

/**
 * Риск куска шага (этап 18, ref B3/B4, P225; сборка `bootstrap/economy-wiring/risk-facts.ts`):
 * решение `decideRisk`, полон ли договор куска, разрешена ли проба понижения, и `fresh` — решение
 * отличается от последней строки `risk.decided` единицы (тогда `routeStep` её пишет).
 */
export interface StepRisk {
  decision: RiskDecision;
  contract: boolean;
  probe: boolean;
  fresh: boolean;
}

/** Факты экономики для суда маршрута шага; нет — суд этапа 4 (окна не судят, чисел нет). */
export interface RoutingEnv {
  /** Вердикты окна по маршрутам разрешённого набора задачи. */
  windows?: readonly WindowDecision[];
  /**
   * Активный контур (уровень 1): `required` ведёт набор шага через свой шлюз, шлюз `down` —
   * отказ `tier` с причиной (P118); нет — набор задачи как есть.
   */
  contour?: ContourPolicy;
  /** Числа продолжения для сессии-кандидата и наличие её транскрипта. */
  continuation?(
    session: ContinuationSession,
  ): { facts?: ContinuationFacts; transcriptPresent?: boolean } | undefined;
  /** Остальное входа судьи `tier` (лестницы, выученное, реестр, «платный при отказе», модели маршрутов). */
  tier?: Partial<
    Pick<
      TierInput,
      | 'ladders'
      | 'learnedRaise'
      | 'learnedLowering'
      | 'paidOnRefusal'
      | 'registry'
      | 'author'
      | 'lowerFailedHere'
      | 'servedModels'
      | 'capabilities'
      | 'routeCapabilities'
      | 'machineCapabilities'
      | 'busySlots'
      | 'refusedBy'
    >
  >;
  /**
   * Факты суда `delegate` для шага (этап 18, §3.3, `bootstrap/economy-wiring/delegation-facts.ts`):
   * делегатов набора и класс верхнего выбора добавляет этот модуль, разжалованных обучением по
   * окну `promotion` снимает до суда. `null` или нет порта — суд не зовётся, делегаты отложены.
   */
  delegate?(
    state: TaskFoldState,
    step: { stepId: string | null; unitId: string | null; def: StepDef },
  ): DelegationFacts | null;
  /**
   * Факты одного шага (этап 11, D21, F1): роль и строка роли ведущего, прошлая неудачная попытка
   * (эскалация), автор для ревьюера, ключ проекта и класс задачи для обучения. Поверх `tier`.
   */
  step?(
    state: TaskFoldState,
    step: { stepId: string | null; unitId: string | null; def: StepDef },
  ): Partial<TierInput>;
  /**
   * Риск куска шага (этап 18, P225): есть — суд `tier` понижает по риску, выученному и руке
   * единицы, ревью R3 берёт верх усилия, а `routeStep` пишет строку `risk.decided`. `null` или нет
   * порта — путь прежний байт в байт.
   */
  risk?(
    state: TaskFoldState,
    step: { stepId: string | null; unitId: string | null; def: StepDef },
  ): StepRisk | null;
  /**
   * Прочитанное выученное (этап 18): исход ключа понижения (`loweringFor`), ожидаемая экономия
   * куска для суда `delegate` и разжалование делегатов (`route-demotion.ts`). Нет порта или
   * таблицы — ключ понижения холодный, экономии нет, никто не разжалован.
   */
  learned?(): LearnedTable | null;
  /** Снятие входа суда для корпуса (этап 13, P205, `proof.captureTierInputs`); нет — без снятия. */
  capture?: TierCapture;
}

/**
 * Сессии задачи с id шага сценария, на котором они шли. С `unitId` — только сессии шагов этой
 * единицы (этап 11, P141): сессия другой единицы идёт в её копии, и «продолжить» её значило бы
 * снять чужой живой сеанс — параллельные единицы задачи шли бы по одной.
 */
export function sessionsOf(state: TaskFoldState, unitId?: string | null): ContinuationSession[] {
  return Object.entries(state.sessions).flatMap(([sessionId, s]) => {
    const step = state.steps[s.stepId];
    if (!step) return [];
    if (unitId != null && step.unitId !== unitId) return [];
    return [
      {
        sessionId,
        stepDefId: step.stepDefId,
        state: s.state,
        adapter: s.adapter,
        route: s.route,
        startedSeq: step.startedSeq,
      },
    ];
  });
}

/** Последняя сессия шага сценария — кандидат продолжения, для которого нужны числа. */
function candidateOf(
  sessions: readonly ContinuationSession[],
  stepDefId: string,
): ContinuationSession | undefined {
  return sessions
    .filter((s) => s.stepDefId === stepDefId)
    .sort((a, b) => b.startedSeq - a.startedSeq)[0];
}

/**
 * Маршрут последней сессии задачи — плановый маршрут начатой задачи (P169, `tier-started.ts`).
 * С `unitId` — сессия этой единицы, если она уже была; иначе последняя сессия задачи.
 */
function startedOnOf(
  state: TaskFoldState,
  unitId: string | null,
): { startedOn?: { adapter: string; route: { kind: string; id: string } } } {
  const all = Object.values(state.sessions);
  const mine = unitId ? all.filter((s) => state.steps[s.stepId]?.unitId === unitId) : [];
  const last = (mine.length > 0 ? mine : all).at(-1);
  return last ? { startedOn: { adapter: last.adapter, route: last.route } } : {};
}

/**
 * Варианты клика `cli:`/`model:` над шагом вне суда `tier` (вопрос потерянного входа, P170), на том
 * же входе, что у суда шага (`decideRouting`): `pool` — маршруты, из которых суд шага выбирает
 * (маршруты шага под контуром P118, реестр, CLI первого ревьюера, роли этапа 18); `keep` — суд пола
 * ревьюера над самим кликом (этап 18). Маршрут вне пула клик бы не взял — шаг кончился бы `no-route`.
 */
export function offerJudgeOf(
  state: TaskFoldState,
  step: { stepId: string | null; unitId: string | null; def: StepDef },
  env: RoutingEnv = {},
): { pool: AllowedRoute[]; keep: (offer: string) => boolean } {
  const { input } = routingInputOf(state, step, env);
  return { pool: offerPoolOf(input), keep: offerFloorKeep(input) };
}

/** Чистая часть: оба решения по свёртке, без журнала. */
export function decideRouting(
  state: TaskFoldState,
  step: { stepId: string | null; unitId: string | null; def: StepDef },
  env: RoutingEnv = {},
  site: TierSite = 'step-recheck',
): StepRouting {
  const created = state.created;
  const { input: base, contoured, risk } = routingInputOf(state, step, env);
  const judgedDelegation = delegationOf(state, step, env, base);
  const delegation = judgedDelegation?.decision;
  const input = judgedDelegation?.input ?? base;
  const tier = decideTier(delegation ? { ...input, delegation } : input, site, env.capture);
  contourVerdict(tier, contoured);
  if (!created) tier.reasons.unshift('task is not created');
  const judged = { ...(delegation ? { delegation } : {}), ...(risk ? { risk } : {}) };
  if (!tier.ok) return { tier, continuation: null, ...judged };
  const sessions = sessionsOf(state, step.unitId);
  const candidate = candidateOf(sessions, step.def.id);
  const extra = candidate ? env.continuation?.(candidate) : undefined;
  const unitState = step.unitId ? (state.units[step.unitId]?.state ?? null) : null;
  const continuation = decideContinuation({
    stepDefId: step.def.id,
    next: { adapter: tier.adapter, route: tier.route },
    sessions,
    unitState,
    ...(extra?.facts ? { facts: extra.facts } : {}),
    ...(extra?.transcriptPresent === undefined
      ? {}
      : { transcriptPresent: extra.transcriptPresent }),
  });
  return { tier, continuation, ...judged };
}

/** Вход суда `tier` шага по свёртке: набор под контуром (P118), правки, окна, факты шага. */
function routingInputOf(
  state: TaskFoldState,
  step: { stepId: string | null; unitId: string | null; def: StepDef },
  env: RoutingEnv,
): { input: TierInput; contoured: JudgedSet['contoured']; risk: StepRisk | null } {
  const created = state.created;
  const risk = env.risk?.(state, step) ?? null;
  // Набор сейчас: `routes.set` команды `set-route` поверх `task.created`, затем контур (P118);
  // та же часть, что у проб правок человека (`judged-set.ts`).
  // Порядок ключей входа прежний: снятие входа для корпуса (P205) пишет его как есть.
  const { base, contoured } = judgedSetOf(state, env.contour ? { contour: env.contour } : {}, {
    overrides: state.overrides,
    ids: { taskId: state.taskId, unitId: step.unitId, stepId: step.stepId },
  });
  const { allowed, ...roles } = base;
  const input: TierInput = {
    taskId: state.taskId,
    unitId: step.unitId,
    stepId: step.stepId,
    stepModel: step.def.model,
    allowed,
    ceiling: created?.modelCeiling ?? null,
    overrides: state.overrides,
    stepKind: step.def.kind,
    stepChecks: step.def.checks,
    // Класс шага решает, держит ли его окно маршрута: тесное окно не держит фикс (03:157), значит
    // и уводить его с маршрута не за что. Таблица окна одна — `routeWait` внутри судьи.
    stepClass: stepClassOf(step.def.kind),
    ...(env.windows ? { windows: env.windows } : {}),
    // «Платный при отказе» и провайдер по умолчанию задачи (этап 18) — из той же общей части.
    ...roles,
    // P169: у задачи уже шла сессия — окно её маршрут, модель и CLI не двигает, только клик.
    started: Object.keys(state.sessions).length > 0,
    ...startedOnOf(state, step.unitId),
    ...env.tier,
    ...env.step?.(state, step),
    // Этап 18 (P225): риск куска — только с портом риска; без него ключей входа нет вовсе.
    ...(risk ? riskInputOf(risk, env) : {}),
  };
  return { input, contoured, risk };
}

/** Риск на входе суда `tier` и исход ключа понижения над прочитанным выученным (нет — холодный). */
function riskInputOf(risk: StepRisk, env: RoutingEnv): Pick<TierInput, 'risk' | 'learnedLowering'> {
  const table = env.learned?.() ?? null;
  const { tier, workKind, unknown } = risk.decision;
  return {
    risk: { tier, workKind, unknown, contract: risk.contract, probe: risk.probe },
    learnedLowering:
      env.tier?.learnedLowering ??
      ((q) =>
        table ? loweringFor(table, q, LOWERING_DEFAULT) : loweringOf(q, [], LOWERING_DEFAULT)),
  };
}

/**
 * Суд `delegate` шага (P200: до строки `tier` и сессии): факты шага, делегаты набора тем же отбором,
 * что у суда маршрута, и класс верхнего выбора D (пробный суд без делегата, без снятия входа).
 * Делегаты, разжалованные обучением (§3.7), сняты до суда: `demotedBy` идёт и во вход суда `tier`,
 * так что обе строки решения называют снятие одной причиной.
 */
function delegationOf(
  state: TaskFoldState,
  step: { stepId: string | null; unitId: string | null; def: StepDef },
  env: RoutingEnv,
  base: TierInput,
): { decision: DelegationDecision; input: TierInput } | undefined {
  const facts = env.delegate?.(state, step);
  if (!facts) return undefined;
  const { promotion, ...judged } = facts;
  const listed = candidatesOf(base).candidates;
  const table = env.learned?.() ?? null;
  const demotedBy = delegateDemotionsOf(
    table,
    base,
    delegateOptionsOf(base, listed),
    judged,
    promotion ?? PROMOTION_DEFAULT,
  );
  const input = demotedBy ? { ...base, demotedBy } : base;
  const options = delegateOptionsOf(input, listed);
  // Класс верхнего выбора — плановый факт (§3.0 п. 6): отказавшее окно D его не снижает, иначе пол
  // роли сжался бы до `light` и делегат ниже пола взял бы кусок. Отказ окна — суд без окон.
  const probe = decideTier(input);
  const planned = probe.ok ? probe : decideTier({ ...input, windows: [] });
  const top = planned.ok
    ? capabilityOn(
        input,
        { adapter: planned.adapter, route: planned.route, modelPattern: planned.modelPattern },
        planned.model,
      )
    : 'unknown';
  // Этап 18 (P225): ожидаемая экономия куска по выученному — то же правило, что у счёта экономии.
  const expectedSaving =
    judged.expectedSaving ??
    (planned.ok && env.learned && judged.role
      ? expectedSavingOf(
          table,
          input,
          planned,
          options,
          judged.role,
          promotion,
          difficultyOf(judged),
        )
      : null);
  const decision = decideDelegation({
    ...judged,
    expectedSaving,
    delegates: delegateCandidates(options),
    top,
  });
  // Разрешение есть, но `compat` его не пустит или обучение разжаловало: строка решения называет
  // снятие, а не «нет делегата».
  const skips = [...compatSkipsOf(input, listed), ...demotionSkipsOf(input, listed)];
  return {
    decision:
      skips.length === 0 ? decision : { ...decision, reasons: [...decision.reasons, ...skips] },
    input,
  };
}

export function routeStep(
  task: LiveTask,
  step: { stepId: string | null; unitId: string | null; def: StepDef },
  env: RoutingEnv = {},
): StepRouting {
  const routing = decideRouting(task.state, step, env, 'step');
  const unit = step.unitId ? { unitId: step.unitId } : {};
  // Этап 18 (P225): риск куска — одна строка на единицу, пока решение то же; до строк судов.
  if (routing.risk?.fresh && step.unitId)
    task.append({
      kind: 'risk.decided',
      actor: 'core',
      unitId: step.unitId,
      ...(step.stepId ? { stepId: step.stepId } : {}),
      data: { unitId: step.unitId, decision: routing.risk.decision },
    });
  if (routing.delegation)
    task.append({
      kind: 'decision',
      actor: 'core',
      ...unit,
      ...(step.stepId ? { stepId: step.stepId } : {}),
      data: { decisionId: newId(), ...delegationDecisionBody(routing.delegation) },
    });
  // `stepId` в конверте строки `tier`: по нему следующая попытка шага находит ступень прошлой
  // (эскалация), а выученное — ключ шага (этап 11).
  task.append({
    kind: 'decision',
    actor: 'core',
    ...unit,
    ...(step.stepId ? { stepId: step.stepId } : {}),
    data: { decisionId: newId(), ...tierDecisionBody(routing.tier) },
  });
  if (routing.continuation)
    task.append({
      kind: 'decision',
      actor: 'core',
      ...unit,
      data: { decisionId: newId(), ...continuationDecisionBody(routing.continuation) },
    });
  return routing;
}
