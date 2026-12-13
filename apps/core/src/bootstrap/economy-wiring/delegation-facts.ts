import type { JournalLine } from '@agentdeck/contracts/core/journal';
import { delegationOf } from '@agentdeck/contracts/core/lead-resolve';
import type { LeadSection } from '@agentdeck/contracts/core/lead';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import type { DelegationFacts, DelegationInput } from '../../economy/delegate/index.ts';
import { stepRoleOf } from '../../economy/tier-ladder.ts';
import { overrideFor } from '../../economy/tier-override.ts';
import type { TierInput } from '../../economy/tier.types.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import {
  contractCheckOf,
  pieceCoverageOf,
  pieceOfStep,
  pieceRiskOf,
  registryOf,
  specCompleteOf,
  warmRegistries,
  type CheckRegistryPort,
} from './piece-facts.ts';
import { handOffOfDef } from '../../conductor/next/index.ts';
import { delegateFailedIn, tierByStep, type TierOut } from './routing-facts.ts';

/**
 * Факты суда `delegate` одного шага (этап 18, §3.3, WP3) — над свёрткой, журналом и последним
 * прочитанным реестром проверок: роль куска, договор плана (механика — всегда полный: неполную
 * деление понижает до реализации, P137; реализация — по спецификации своего куска плана), пути
 * куска, риск КУСКА (`decideRisk`), покрытие КУСКА его проверкой договора (замыкание в реестре),
 * класс задачи, `checks.mid`, прошлые провалы единицы, закрепление человеком, действующее
 * делегирование. `null` — суд не зовётся: задача до этапа 18 (D не назван), шаг без единицы, роль
 * ведущего (P195: она не уходит с D никогда — строка «оставлено» на каждом ревью была бы шумом)
 * или делегирование не включено нигде (выключатель по умолчанию; «Максимум качества» зовёт суд,
 * чтобы причина была видна).
 */

export interface DelegationFactsDeps {
  leadSection?: () => LeadSection | undefined;
  /**
   * Реестр проверок репозитория — последнее прочитанное (`checkRegistryCache`). Нет порта —
   * покрытие куска неизвестно, кусок остаётся на D с названной причиной.
   */
  checkRegistry?: CheckRegistryPort;
}

type Step = { stepId: string | null; unitId: string | null; def: StepDef };

/** Прошлые шаги единицы: отдавались ли делегату и провалился ли делегат. */
function unitHistory(
  state: TaskFoldState,
  step: Step,
  tiers: ReadonlyMap<string, TierOut>,
): { delegatedBefore: boolean; delegateFailed: boolean; loweredFailed: boolean } {
  let delegatedBefore = false;
  let delegateFailed = false;
  let loweredFailed = false;
  for (const [id, rec] of Object.entries(state.steps)) {
    if (id === step.stepId || rec.unitId !== step.unitId) continue;
    const t = tiers.get(id);
    if (t?.delegated === true) {
      delegatedBefore = true;
      // Тем же правилом, что `failureOf`: стоп человеком и отказ до сеанса провалом делегата не считаются.
      if (delegateFailedIn(state, id, rec)) delegateFailed = true;
    } else if (
      t?.applied === 'lowered' &&
      (rec.red !== undefined || rec.outcome === 'failed') &&
      rec.stepDefId === step.def.id
    )
      loweredFailed = true;
  }
  return { delegatedBefore, delegateFailed, loweredFailed };
}

function pinOf(state: TaskFoldState, step: Step): string | null {
  const ids = { taskId: state.taskId, unitId: step.unitId, stepId: step.stepId };
  for (const field of ['model', 'adapter'] as const) {
    const got = overrideFor(state.overrides, field, ids);
    if (got.value !== null) return `${field} ${got.value} (${got.source ?? 'override'})`;
  }
  return null;
}

/** Действующее делегирование единицы шага: профиль запуска — профиль проекта задачи. */
function effectiveOf(state: TaskFoldState, repoKey: string, deps: DelegationFactsDeps) {
  const section = deps.leadSection?.();
  const pinned = state.created?.lead?.profile;
  const project = section?.projects?.[repoKey];
  const patched: LeadSection | undefined = pinned
    ? { ...section, projects: { ...section?.projects, [repoKey]: { ...project, profile: pinned } } }
    : section;
  return delegationOf({ section: patched, repoKey });
}

/**
 * Строки классов человека, действующие для репозитория: блок проекта заменяет блок машины целиком
 * (`delegationOf`). Одна функция на суд `tier` (`machineCapabilitiesOf`) и на вывод класса проб
 * (`boot-economy.ts`): класс пробы и класс суда не расходятся (F-147, F-164). Нет репозитория —
 * строки машины.
 */
export function capabilityRowsOf(
  section: LeadSection | undefined,
  repoKey: string | null,
): ReturnType<typeof delegationOf>['delegation']['capabilities'] {
  return delegationOf({ section, repoKey }).delegation.capabilities;
}

/**
 * Строки классов человека (`lead.delegation.capabilities`, уровень 2) — вход суда `tier`: по ним
 * класс делегата и автора-делегата. Только у задачи этапа 18 с единицей; нет строк — поля нет.
 */
export function machineCapabilitiesOf(
  state: TaskFoldState,
  step: Step,
  deps: DelegationFactsDeps,
): Pick<TierInput, 'machineCapabilities'> {
  if (state.created?.defaultAdapter === undefined || step.unitId === null) return {};
  const unit = state.units[step.unitId];
  if (!unit) return {};
  // Профиль запуска задачи на строки классов не влияет (он меняет только включение): строки — по разделу.
  const rows = capabilityRowsOf(deps.leadSection?.(), unit.repoKey);
  return rows.length > 0 ? { machineCapabilities: rows } : {};
}

export function delegationFactsOf(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  step: Step,
  deps: DelegationFactsDeps = {},
): DelegationFacts | null {
  if (state.created?.defaultAdapter === undefined) return null;
  if (step.unitId === null) {
    // У задачи с делегированием реестр её репозиториев читается заранее (шаг без единицы).
    warmRegistries(
      state,
      deps.checkRegistry,
      (repoKey) => effectiveOf(state, repoKey, deps).delegation.enabled,
    );
    return null;
  }
  const unit = state.units[step.unitId];
  if (!unit) return null;
  // Передача куска из сессии (P228): кусок — её пути, проверка и текст; договор полон по вызову.
  const handOff = handOffOfDef(state, step.def.id)?.fold ?? null;
  const role = handOff ? 'mechanical' : stepRoleOf(unit.role ?? null, step.def.kind);
  if (role !== 'mechanical' && role !== 'implement') return null;
  const eff = effectiveOf(state, unit.repoKey, deps);
  if (!eff.delegation.enabled && eff.forcedOff === null) return null;
  const tiers = tierByStep(lines);
  const history = unitHistory(state, step, tiers);
  let priorFailure: DelegationInput['priorFailure'] = null;
  if (history.delegateFailed) priorFailure = 'delegated-failure';
  else if (history.loweredFailed) priorFailure = 'lowered-failure';
  const ownedPaths = handOff ? handOff.paths : unit.ownedPaths;
  const piece = pieceOfStep(state, lines, unit, handOff);
  const registry = registryOf(state, unit.repoKey, deps.checkRegistry);
  const coverage = pieceCoverageOf({
    registry,
    repoKey: unit.repoKey,
    check: contractCheckOf(piece),
    ownedPaths,
  });
  const risk = pieceRiskOf({
    state,
    lines,
    unit: { ownedPaths, contract: unit.contract },
    role,
    piece,
    coverage,
    registry,
  });
  return {
    enabled: eff.delegation.enabled,
    implement: eff.delegation.implement,
    ...(eff.delegation.floors ? { floors: eff.delegation.floors } : {}),
    // Окно выученного делегатов (§3.7): по нему `routeStep` снимает разжалованных до суда.
    ...(eff.delegation.promotion ? { promotion: eff.delegation.promotion } : {}),
    forcedOff: eff.forcedOff,
    role,
    stepKind: step.def.kind,
    contractComplete: role === 'mechanical' || specCompleteOf(piece),
    ownedPaths: [...ownedPaths],
    taskClass: state.lead?.taskClass?.class ?? state.created.lead?.class ?? null,
    risk: { tier: risk.tier, unknown: risk.unknown, reasons: risk.reasons },
    checkCovered: coverage.covered,
    coverageWhy: coverage.why,
    midChecks: step.def.checks?.mid ?? null,
    priorFailure,
    delegatedBefore: history.delegatedBefore,
    humanPin: pinOf(state, step),
    expectedSaving: null,
  };
}
