import { z } from 'zod';
import { uuidv7 } from './ids.ts';

/**
 * Виды журнала этапа 18 (08h): передача куска из сессии (`hand_off`, P228). Свой модуль, как
 * `journal-data-s12.ts`: таблица видов собирается из всех (`JOURNAL_DATA_V1`). Строгие, как все
 * виды: лишнее поле — отказ.
 */

/** Чем кончилась передача: дочерний шаг сдан, провален, или шаг-родитель кончился до его старта. */
export const HAND_OFF_OUTCOMES = ['done', 'failed', 'cancelled'] as const;
export type HandOffOutcome = (typeof HAND_OFF_OUTCOMES)[number];

/** Путь куска передачи — относительный к копии единицы, внутри её `ownedPaths`. */
export const handOffPathSchema = z.string().min(1).max(1000);

export const JOURNAL_DATA_S18 = {
  /**
   * Сессия шага `parentStepId` отдала кусок единицы `unitId` (`hand_off`): ядро ведёт его дочерним
   * шагом той же единицы (`defId` — id его определения в сценарии задачи), суд делегата — по куску.
   */
  'handoff.requested': z.strictObject({
    handOffId: uuidv7,
    parentStepId: uuidv7,
    unitId: uuidv7,
    defId: z.string().regex(/^hand-off-[1-9][0-9]{0,4}$/),
    what: z.string().min(1).max(4000),
    paths: z.array(handOffPathSchema).min(1).max(50),
    check: z.string().min(1).max(200),
  }),
  /** Передача закрыта: исход дочернего шага (`childStepId` — последняя попытка; нет — не начат). */
  'handoff.settled': z.strictObject({
    handOffId: uuidv7,
    outcome: z.enum(HAND_OFF_OUTCOMES),
    childStepId: uuidv7.nullable(),
    reason: z.string().max(2000),
  }),
} as const;
