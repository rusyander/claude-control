import type { JournalLine } from '@agentdeck/contracts/core/journal';
import type { RiskDecision } from '@agentdeck/contracts/core/risk';
import type { StepDef } from '@agentdeck/contracts/core/scenario';
import { handOffOfDef } from '../../conductor/next/index.ts';
import type { StepRisk } from '../../conductor/scenario/route-step.ts';
import { stepRoleOf } from '../../economy/tier-ladder.ts';
import type { TaskFoldState } from '../../journal/reduce/reduce.types.ts';
import type { DelegationFactsDeps } from './delegation-facts.ts';
import {
  contractCheckOf,
  pieceCoverageOf,
  pieceOfStep,
  pieceRiskOf,
  registryOf,
  specCompleteOf,
  warmRegistries,
} from './piece-facts.ts';

/**
 * Риск куска для суда `tier` (этап 18, ref B3/B4, P225) — тот же судья `decideRisk` и те же факты
 * куска, что у суда `delegate` (`delegation-facts.ts`): пути куска (у переданного из сессии — его
 * пути), покрытие проверкой договора по последнему прочитанному реестру, признаки класса и текста
 * задачи. Шаг ревью судит риск куска с ролью куска, не ревьюера: ревью R3 — по путям куска.
 * Договор полон: механика — всегда, иначе спецификация своего куска плана (то же правило P137).
 * Проба понижения выключена у профиля «Максимум качества». `fresh` — решение отличается от
 * последней строки `risk.decided` единицы: строка пишется одна на единицу, пока решение то же.
 * `null` — задача до этапа 18 (провайдер по умолчанию не назван) или шаг без единицы.
 */

type Step = { stepId: string | null; unitId: string | null; def: StepDef };

/** Последнее решение риска единицы в журнале; нет строки — `null`. */
function lastRiskOf(lines: readonly JournalLine[], unitId: string): RiskDecision | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] as JournalLine;
    if (l.kind !== 'risk.decided') continue;
    const d = (l as JournalLine<'risk.decided'>).data;
    if (d.unitId === unitId) return d.decision;
  }
  return null;
}

export function riskFactsOf(
  state: TaskFoldState,
  lines: readonly JournalLine[],
  step: Step,
  deps: DelegationFactsDeps = {},
): StepRisk | null {
  if (state.created?.defaultAdapter === undefined) return null;
  if (step.unitId === null) {
    // Шаг без единицы (разбор, план): реестры греются и при выключенном делегировании — риск
    // куска судится по ним же, иначе первый кусок холодного процесса шёл с `coverage unknown` (F-218).
    warmRegistries(state, deps.checkRegistry);
    return null;
  }
  const unit = state.units[step.unitId];
  if (!unit) return null;
  const handOff = handOffOfDef(state, step.def.id)?.fold ?? null;
  // Ревью судит кусок, а не себя: роль куска (`unit.role`); нет её — код без роли.
  let role = stepRoleOf(unit.role ?? null, step.def.kind);
  if (step.def.kind === 'review') role = unit.role ?? null;
  if (handOff) role = 'mechanical';
  const ownedPaths = handOff ? handOff.paths : unit.ownedPaths;
  const piece = pieceOfStep(state, lines, unit, handOff);
  const registry = registryOf(state, unit.repoKey, deps.checkRegistry);
  const coverage = pieceCoverageOf({
    registry,
    repoKey: unit.repoKey,
    check: contractCheckOf(piece),
    ownedPaths,
  });
  const decision = pieceRiskOf({
    state,
    lines,
    unit: { ownedPaths, contract: unit.contract },
    role,
    piece,
    coverage,
    registry,
  });
  const last = lastRiskOf(lines, step.unitId);
  return {
    decision,
    contract: role === 'mechanical' || specCompleteOf(piece),
    probe: state.created.lead?.profile !== 'max-quality',
    fresh: last === null || JSON.stringify(last) !== JSON.stringify(decision),
  };
}
