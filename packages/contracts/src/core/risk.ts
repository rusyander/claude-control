import { z } from 'zod';

/**
 * Риск куска перед выбором модели (план эталона §3.0 Q3, N4): ступень R0–R3 и вид работы. Чистый
 * судья — `decideRisk` (`conductor/classify`); пока он считается в тени и в выбор ступени не входит.
 * - R3 — миграция, доступ, секреты, выкладка, CI: ошибку не откатить, ведёт потолок;
 * - R2 — публичный контракт, зависимости, конкурентность, а также всё неизвестное: потолок;
 * - R1 — код внутри своих путей под проверкой;
 * - R0 — только текст (документация, перевод, фикстуры).
 */

export const RISK_TIERS = ['R0', 'R1', 'R2', 'R3'] as const;
export type RiskTier = (typeof RISK_TIERS)[number];
export const riskTierSchema = z.enum(RISK_TIERS);

/**
 * Вид работы куска: от него зависят обязательные жёсткие проверки понижённого шага (§3.0 Q4).
 * `review` и `plan` не понижаются никогда; `fixtures` — текстовые данные тестов (ступень R0).
 */
export const WORK_KINDS = [
  'code-mechanical',
  'code-logic',
  'tests',
  'docs',
  'translation',
  'fixtures',
  'config',
  'review',
  'plan',
] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
export const workKindSchema = z.enum(WORK_KINDS);

/**
 * Решение риска: итог `tier`; `fromSignals` — расчёт до подсказки модели; `unknown` — своих путей
 * нет, и R2 поставлен за незнание, а не за найденный риск. Подсказка модели только поднимает;
 * ниже расчёта — отказ (`refusedLower`), как у класса задачи.
 */
export const riskDecisionSchema = z.strictObject({
  tier: riskTierSchema,
  fromSignals: riskTierSchema,
  workKind: workKindSchema,
  unknown: z.boolean(),
  refusedLower: z.strictObject({ proposed: riskTierSchema }).nullable(),
  reasons: z.array(z.string().min(1).max(300)).max(40),
});
export type RiskDecision = z.infer<typeof riskDecisionSchema>;
