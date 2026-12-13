import { z } from 'zod';
import {
  FUSION_SLOTS_MAX,
  FUSION_VERDICTS,
  FUSION_REASONS_MAX,
  fusionLabelSchema,
} from './fusion.ts';
import { registryId, sha256Hex, uuidv7 } from './ids.ts';
import { routeSchema } from './route-schema.ts';

/**
 * Вид журнала слияния планов (этап 18, P229). Свой модуль, как `journal-data-s18.ts`: таблица видов
 * собирается из всех (`JOURNAL_DATA_V1`). Строгий, как все виды: лишнее поле — отказ.
 */

const candidate = z.strictObject({
  label: fusionLabelSchema,
  stepId: uuidv7,
  adapter: registryId,
  route: routeSchema,
  /** Модель, которую отдал маршрут; `null` — CLI её не назвал. */
  model: z.string().min(1).max(200).nullable(),
  /** Отпечаток канонического JSON кусков кандидата: по нему `pick` сверен с планом судьи. */
  planHash: sha256Hex,
  units: z.number().int().min(1).max(20),
});

const failed = z.strictObject({
  label: fusionLabelSchema,
  /** Последняя попытка кандидата; `null` — шаг не начат (пропущен до старта). */
  stepId: uuidv7.nullable(),
  reason: z.string().max(2000),
});

/**
 * Сколько изменённых против базы файлов и игнорируемых записей снимок кандидатов держит; больше —
 * снимок не снимается (`unread`). Ядро держит те же числа (`fusion-read-only.ts`).
 */
const FUSION_SNAPSHOT_FILES_MAX = 2000;
const FUSION_SNAPSHOT_IGNORED_MAX = 5000;
/** Сколько путей строка отката называет по имени. */
const FUSION_REVERTED_NAMED_MAX = 50;

/** Путь копии относительно её корня, как его пишет git (`/`). */
const copyPath = z.string().min(1).max(4096);

export const JOURNAL_DATA_FUSION = {
  /**
   * Судья (шаг плана `judgeStepId` на D) вынес вердикт над планами-кандидатами. Пишется перед
   * `step.claimed` того же шага; строка без заявления своего шага после неё — недействительна
   * (крах между ними, сессия повторит вызов).
   */
  'fusion.judged': z
    .strictObject({
      judgeStepId: uuidv7,
      verdict: z.enum(FUSION_VERDICTS),
      picked: fusionLabelSchema.nullable(),
      from: z.array(fusionLabelSchema).max(FUSION_SLOTS_MAX),
      reasons: z.array(z.string().min(1).max(500)).min(1).max(FUSION_REASONS_MAX),
      candidates: z.array(candidate).min(1).max(FUSION_SLOTS_MAX),
      failed: z.array(failed).max(FUSION_SLOTS_MAX),
    })
    // Вердикт и его поля — одна связка (`judgeIssuesOf` в ядре держит её при приёме, поля вердикта —
    // те же, что у него: pick, merge без повторов в `from`, own): строка с `pick` без названного
    // кандидата, `own` с кандидатом или `merge` с повтором не должна читаться как принятая.
    .superRefine((row, ctx) => {
      const bad = (message: string): void => {
        ctx.addIssue({ code: 'custom', message });
      };
      if (row.verdict === 'pick') {
        if (row.picked === null) bad('pick names picked');
        else if (row.from.length !== 1 || row.from[0] !== row.picked)
          bad('pick: from is exactly [picked]');
      } else if (row.picked !== null) bad(`${row.verdict} takes no picked`);
      else if (row.verdict === 'merge' && row.from.length === 0) bad('merge names from');
      else if (row.verdict === 'merge' && new Set(row.from).size !== row.from.length)
        bad('merge names each candidate once');
      else if (row.verdict === 'own' && row.from.length > 0) bad('own takes no from');
      const have = new Set(row.candidates.map((c) => c.label));
      for (const l of [...row.from, ...(row.picked === null ? [] : [row.picked])])
        if (!have.has(l)) bad(`${l} is not among the candidates`);
    }),
  /**
   * Снимок копии единицы перед первым кандидатом (P229a, F-14/F-52): чем копия уже отличается от
   * базы единицы — путь и sha256 содержимого (`null` — файла нет), и игнорируемые git записи (как их
   * свёрнуто пишет `git status --ignored`). По нему суд «кандидат только читает» сверяет и откатывает
   * копию на заявлении кандидата, на старте следующего кандидата и судьи и в конце задачи, в том
   * числе после перезапуска ядра. `unread` — снимок не снялся (причина), сверять не по чему. Одна
   * строка на единицу; действует первая.
   */
  'fusion.snapshot': z.strictObject({
    unitId: uuidv7,
    /** Кандидат, на чьём старте снят. */
    stepId: uuidv7,
    /** Копия единицы: конец задачи откатывает по ней и без памяти ядра. */
    dir: z.string().min(1).max(4096),
    files: z
      .array(z.strictObject({ path: copyPath, sha256: sha256Hex.nullable() }))
      .max(FUSION_SNAPSHOT_FILES_MAX),
    ignored: z.array(copyPath).max(FUSION_SNAPSHOT_IGNORED_MAX),
    unread: z.string().min(1).max(2000).nullable(),
  }),
  /**
   * Правка кандидата откачена к снимку. `at`: `claim` — на его же заявлении (шаг отказан кодом
   * `fusion-candidate-edit`); `next-step` — на старте следующего кандидата или судьи (шаг кандидата
   * кончился не заявлением: срок, окно, отказ маршрута); `task-end` — задача кончилась раньше судьи.
   */
  'fusion.reverted': z.strictObject({
    unitId: uuidv7,
    /** Шаг, на краю которого шла сверка; `null` — конец задачи. */
    stepId: uuidv7.nullable(),
    at: z.enum(['claim', 'next-step', 'task-end']),
    paths: z.array(copyPath).min(1).max(FUSION_REVERTED_NAMED_MAX),
    count: z.number().int().min(1),
    /** Не тронуто: путь ведёт из копии по ссылке или содержимое снимка не сохранено (перезапуск). */
    left: z.array(copyPath).max(FUSION_REVERTED_NAMED_MAX),
    /** Ссылки и соединения каталогов, что кандидат создал: удалена сама запись, цель не тронута. */
    removedLinks: z.array(copyPath).max(FUSION_REVERTED_NAMED_MAX),
  }),
} as const;
