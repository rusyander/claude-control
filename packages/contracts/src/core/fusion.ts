import { z } from 'zod';
import { registryId } from './ids.ts';

/**
 * Слияние планов (этап 18, P229, развилка A5): до шага плана задачи класса L/XL другие CLI пишут
 * свои планы-кандидаты, а шаг плана на провайдере по умолчанию D — судья: берёт один, сливает
 * несколько или пишет свой, и называет почему. Свой лист схем, как `route-schema.ts`: его читают
 * настройка ведения (`lead.ts`), вызов `step_done` (`model-tools.ts`) и журнал
 * (`journal-data-fusion.ts`), а импорт между ними замкнул бы круг.
 */

/** Сколько кандидатов самое большее: каждый — лишний сеанс плана. */
export const FUSION_SLOTS_MAX = 3;

/** Метки кандидатов в брифе судьи и в его вердикте: `C1` — первый планировщик набора. */
export const FUSION_LABELS = ['C1', 'C2', 'C3'] as const;
export type FusionLabel = (typeof FUSION_LABELS)[number];
export const fusionLabelSchema = z.enum(FUSION_LABELS);

/**
 * Вердикт судьи: `pick` — план кандидата как есть (куски байт в байт), `merge` — свой план из
 * названных кандидатов, `own` — свой план, ни один кандидат не взят (причины говорят, чем плохи).
 */
export const FUSION_VERDICTS = ['pick', 'merge', 'own'] as const;
export type FusionVerdict = (typeof FUSION_VERDICTS)[number];

/** Сколько причин вердикта самое большее. */
export const FUSION_REASONS_MAX = 8;

/**
 * Планировщик-кандидат: переходник, маршрут (нет — вход CLI) и модель (нет — любая его). Список
 * планировщиков — само согласие человека отдать задачу этому CLI на план (P199): делегированию его
 * разрешения не нужны, и роль `plan` в разрешение делегата не входит.
 */
export const fusionPlannerSchema = z.strictObject({
  adapter: registryId,
  route: registryId.optional(),
  model: z.string().min(1).max(200).optional(),
});
export type FusionPlanner = z.infer<typeof fusionPlannerSchema>;

const plannerKey = (p: FusionPlanner): string => `${p.adapter}|${p.route ?? ''}|${p.model ?? ''}`;

/**
 * Настройка слияния планов: выключено по умолчанию, включает только уровень 2 (машина, проект).
 * «Максимум качества» его не выключает: слияние — вклад в качество плана, а не экономия (A5
 * запрещает только включать его самому).
 */
export const fusionSchema = z.strictObject({
  enabled: z.boolean().default(false),
  planners: z
    .array(fusionPlannerSchema)
    .max(FUSION_SLOTS_MAX)
    .default([])
    .refine((list) => new Set(list.map(plannerKey)).size === list.length, {
      message: 'planners: no repeats',
    }),
});
export type Fusion = z.infer<typeof fusionSchema>;

/** Слияние выключено: то, что действует, когда настройки нет. */
export const FUSION_OFF: Fusion = { enabled: false, planners: [] };

const reason = z.string().min(1).max(500);

/** Поле `fusion` вызова `step_done` судьи: вердикт, взятый или слитые кандидаты и причины. */
export const fusionCallSchema = z.strictObject({
  verdict: z
    .enum(FUSION_VERDICTS)
    .describe(
      'pick: one candidate plan as is (units identical); merge: your plan built from the candidates named in from; own: your own plan, no candidate taken',
    ),
  picked: fusionLabelSchema.describe('pick only: the candidate label, e.g. C2').optional(),
  from: z
    .array(fusionLabelSchema)
    .max(FUSION_SLOTS_MAX)
    .describe('merge only: candidate labels your units take from')
    .optional(),
  reasons: z
    .array(reason)
    .min(1)
    .max(FUSION_REASONS_MAX)
    .describe('why this verdict: what each candidate got right or wrong'),
});
export type FusionCall = z.infer<typeof fusionCallSchema>;
