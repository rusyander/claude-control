import type { CapabilityClass, DelegationDecision } from '@agentdeck/contracts/core/capability';
import type { DelegationDifficulty } from '@agentdeck/contracts/core/capability';
import { RISK_TIERS, type RiskTier } from '@agentdeck/contracts/core/risk';
import { effectiveFloor, meetsFloor } from '../capability/index.ts';
import type { DelegationInput } from './delegate.types.ts';

/**
 * Суд `delegate` (этап 18, §3.3, WP3 A1) — единственный судья класса: отдать КУСОК другому
 * маршруту или оставить на провайдере по умолчанию D. Судится кусок, не задача:
 * - `trivial` — механика с полным договором плана, риск куска (`decideRisk`) не выше R1, своя
 *   проверка договора покрывает его пути; класс задачи не держит (механика живёт в L/XL);
 * - `routine` — реализация тех же условий, только в задаче S и с флагом `delegation.implement`,
 *   пол `strong` (P4);
 * - `hard` — остальное: остаётся на D.
 * Каждая причина «оставить» названа; вердикт `delegate` — только когда причин нет. Чистая
 * функция, без IO.
 */

/** Выше этой ступени риска кусок не отдаётся (A1: R2/R3 и неизвестное ведёт потолок D). */
const MAX_RISK: RiskTier = 'R1';

const lowRisk = (input: Pick<DelegationInput, 'risk'>): boolean =>
  RISK_TIERS.indexOf(input.risk.tier) <= RISK_TIERS.indexOf(MAX_RISK);

/**
 * Трудность куска по его фактам (без делегатов и верха): её же `routeStep` берёт для априора
 * класса холодного делегата до суда (разжалование, §3.7) — одно правило, не копия.
 */
export function difficultyOf(
  input: Pick<DelegationInput, 'role' | 'contractComplete' | 'risk' | 'checkCovered' | 'taskClass'>,
): DelegationDifficulty {
  const clean = input.contractComplete && lowRisk(input) && input.checkCovered === true;
  if (input.role === 'mechanical' && clean) return 'trivial';
  if (input.role === 'implement' && clean && input.taskClass === 'S') return 'routine';
  return 'hard';
}

const DIFFICULTY_FLOOR: Record<DelegationDifficulty, CapabilityClass | 'top'> = {
  trivial: 'light',
  routine: 'strong',
  hard: 'top',
};

/**
 * Пол куска: пол трудности (`trivial` — `light`, `routine` — `strong`, `hard` — верх), пол роли
 * из настройки его только поднимает. Пол реализации (`routine`, `strong`) абсолютный: класс D его
 * не режет (справка и подсказка обещают модель не ниже strong); пол роли и `hard` — не выше D.
 */
function floorOf(input: DelegationInput, difficulty: DelegationDifficulty): CapabilityClass {
  const named = DIFFICULTY_FLOOR[difficulty];
  const own =
    difficulty === 'routine' ? (named as CapabilityClass) : effectiveFloor(named, input.top);
  const role = input.role === null ? undefined : input.floors?.[input.role];
  if (role === undefined) return own;
  const byRole = effectiveFloor(role, input.top);
  return meetsFloor(byRole, own) ? byRole : own;
}

/** Причины роли: лидерские роли не отдаются; реализация — с флагом и только в задаче S. */
function roleReasons(input: DelegationInput): string[] {
  if (input.role === 'mechanical') return [];
  if (input.role !== 'implement')
    return [
      `role ${input.role ?? 'none'} is never delegated: lead roles stay on the default provider`,
    ];
  if (!input.implement) return ['implement pieces are not delegated: delegation.implement is off'];
  if (input.taskClass !== 'S')
    return [
      `implement pieces are delegated only in class S tasks: task class ${input.taskClass ?? 'unknown'}`,
    ];
  return [];
}

/** Обрезка по длине в единицах UTF-16 без разреза суррогатной пары: оборванная половина пары — битый знак. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const high = text.charCodeAt(max - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

function keepReasons(
  input: DelegationInput,
  difficulty: DelegationDifficulty,
  floor: CapabilityClass,
): string[] {
  const why: string[] = [];
  if (!input.enabled) why.push(input.forcedOff ?? 'delegation is off (lead.delegation.enabled)');
  why.push(...roleReasons(input));
  if (!input.contractComplete)
    why.push('plan contract incomplete: files, interface or check missing');
  if (input.ownedPaths.length === 0 || input.ownedPaths.includes('**'))
    why.push('piece declares no paths of its own: the scope rung (L2) has nothing to check');
  if (!lowRisk(input)) {
    // Причина подъёма — последние строки решения риска (основа R1/R2 первой, подъёмы за ней).
    const raised = input.risk.reasons.length > 1 ? input.risk.reasons.slice(1) : input.risk.reasons;
    why.push(clip(`risk ${input.risk.tier} above ${MAX_RISK}: ${raised.join('; ')}`, 600));
  }
  if (input.checkCovered === null)
    why.push(`check coverage of the piece is unknown: ${input.coverageWhy}`);
  else if (!input.checkCovered)
    why.push(`piece is not covered by its contract check: ${input.coverageWhy}`);
  if (input.midChecks === 'none') why.push('no mid checks verify a delegated step (L1)');
  if (input.priorFailure !== null)
    why.push(`unit already had a ${input.priorFailure}: it stays on the default provider`);
  else if (input.delegatedBefore)
    why.push('unit was delegated once: its fix and redo steps stay on the default provider');
  if (input.humanPin !== null) why.push(`human pin: ${input.humanPin}`);
  if (input.delegates.length === 0)
    why.push('single-provider: no allowlisted delegate grants this role');
  else if (!input.delegates.some((d) => meetsFloor(d.capability, floor)))
    why.push(
      `no allowlisted delegate meets the floor ${floor}: ${input.delegates.map((d) => `${d.label}=${d.capability}`).join(', ')}`,
    );
  if (input.expectedSaving !== null && input.expectedSaving <= 0)
    why.push(`expected saving ${input.expectedSaving} ≤ 0`);
  if (difficulty === 'hard' && why.length === 0) why.push('difficulty hard');
  return why;
}

export function decideDelegation(input: DelegationInput): DelegationDecision {
  const difficulty = difficultyOf(input);
  const floor = floorOf(input, difficulty);
  const keep = keepReasons(input, difficulty, floor);
  const fit = input.delegates.filter((d) => meetsFloor(d.capability, floor)).map((d) => d.label);
  const signals: DelegationDecision['signals'] = {
    enabled: input.enabled,
    role: input.role,
    stepKind: input.stepKind,
    contractComplete: input.contractComplete,
    paths: input.ownedPaths.length,
    taskClass: input.taskClass,
    risk: input.risk.tier,
    riskUnknown: input.risk.unknown,
    checkCovered: input.checkCovered,
    coverage: input.coverageWhy.slice(0, 300),
    midChecks: input.midChecks,
    priorFailure: input.priorFailure,
    delegatedBefore: input.delegatedBefore,
    humanPin: input.humanPin,
    delegates: input.delegates.length,
    top: input.top,
    expectedSaving: input.expectedSaving,
  };
  if (keep.length > 0) return { verdict: 'keep', difficulty, floor, reasons: keep, signals };
  return {
    verdict: 'delegate',
    difficulty,
    floor,
    reasons: [`${difficulty} piece, floor ${floor}: delegates meeting it ${fit.join(', ')}`],
    signals,
  };
}
