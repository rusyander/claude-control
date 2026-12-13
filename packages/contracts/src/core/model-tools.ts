import { z } from 'zod';
import {
  BROWSE_EXPECTS,
  BROWSE_GAP_ACTIONS,
  browseSecretSchema,
  browseTargetSchema,
} from './browse.ts';
import { fusionCallSchema } from './fusion.ts';
import { uuidv7 } from './ids.ts';
import { LEAD_ROLES, reconMapSchema } from './lead.ts';
import { stepDefId, TASK_CLASSES, type CoreStepKind, type StepKind } from './scenario.ts';

/**
 * Инструменты модели — сервер MCP ядра `agentdeck` (03 §Model tools, F04 F10 F16). Схемы строгие:
 * лишнее поле — ошибка поля, недостающее никогда не подставляется значением по умолчанию
 * (P42 для вызова модели). Инструмента публикации, настройки или гранта нет (F23).
 *
 * Сервер `agentdeck-permit` (ответ CLI на вопрос о праве) — отдельный и в списке инструментов
 * модели запрещён (R:S3-09); здесь только его имена — для списка запретов шага.
 */

export const CORE_MCP_SERVER = 'agentdeck';
export const PERMIT_MCP_SERVER = 'agentdeck-permit';
export const PERMIT_TOOL = 'approve';

/**
 * Инструменты прохода по стенду (этап 12, D23, P177): только у шага `walk`, ядро водит браузер
 * само и пишет каждое действие строкой `browse.step`. `browse_gesture` — просьба о том, чего ядро
 * не умеет (наведение, перетаскивание, выбор файла): ответ `unsupported`, пробел в отчёте.
 */
export const BROWSER_TOOL_NAMES = [
  'browse_open',
  'browse_click',
  'browse_fill',
  'browse_press',
  'browse_select',
  'browse_expect',
  'browse_snapshot',
  'browse_gesture',
] as const;
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export const MODEL_TOOL_NAMES = [
  'step_done',
  'check',
  'ask_human',
  'blocker',
  'core_state',
  'unit_diff',
  'hand_off',
  ...BROWSER_TOOL_NAMES,
] as const;
export type ModelToolName = (typeof MODEL_TOOL_NAMES)[number];

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BROWSER_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Виды шагов, у которых есть сессия модели (02 §Scenario). `check`, `final-gate`, `publish`,
 * `ask-human` — шаги самого ядра: сессии и инструментов модели у них нет.
 */
export const SESSION_STEP_KINDS = [
  'intake',
  'plan',
  'research',
  'split',
  'work',
  'review',
  'fix',
  'answer-reviewers',
  'report',
  'custom',
  'chat',
  /** Проход по стенду (этап 12, D23): браузер — инструментами ядра, правки копии нет. */
  'walk',
] as const;
export type SessionStepKind = (typeof SESSION_STEP_KINDS)[number];

/**
 * Виды сессии и ядра вместе — ровно `STEP_KINDS` сценария, без пересечения: вид без места (или в
 * обоих списках) не соберётся, а не уйдёт в «нет сессии» молча.
 */
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const STEP_KINDS_PARTITIONED: Exactly<SessionStepKind | CoreStepKind, StepKind> &
  Exactly<Extract<SessionStepKind, CoreStepKind>, never> = true;
void STEP_KINDS_PARTITIONED;

/**
 * Только чтение (P73): ревью, исследование и отчёт ничего не правят — 02 называет их так;
 * разбор задачи, план и деление тоже (решение 28.10): их итог — вызов инструмента модели и
 * строка журнала, а не файл копии.
 */
const READ_ONLY_KINDS: ReadonlySet<string> = new Set([
  'intake',
  'plan',
  'split',
  'research',
  'review',
  'report',
  // Проход по стенду только смотрит и жмёт в браузере (P177): ни правки копии, ни команд.
  'walk',
]);
/** `check` нужен там, где код меняют или судят; отчёт и разбор задачи проверок не зовут. */
const CHECK_KINDS: ReadonlySet<string> = new Set([
  'work',
  'fix',
  'review',
  'answer-reviewers',
  'custom',
  'chat',
]);
/**
 * Чат кончает человек (`end-chat`), а не модель: `step_done` ему не дан — заявление модели
 * закрыло бы разговор посреди беседы (этап 10).
 */
const NO_STEP_DONE_KINDS: ReadonlySet<string> = new Set(['chat']);
/**
 * `unit_diff` — дифф одного файла единицы для тех, кто судит уже сделанную правку: ревью и ответ
 * ревьюерам. Пакет ревью сверх предела называет файлы списком, тело берётся этим инструментом.
 */
const UNIT_DIFF_KINDS: ReadonlySet<string> = new Set(['review', 'answer-reviewers']);
/** Браузер ядра — только шагу прохода: другой шаг страницу не трогает (P177). */
const BROWSER_KINDS: ReadonlySet<string> = new Set(['walk']);
/**
 * `hand_off` (этап 18, P228) — тем, кто правит код и сам кончает шаг: кусок отдаётся дочерним
 * шагом той же единицы. Чат кончает человек, шаги только чтения правок не делают.
 */
const HAND_OFF_KINDS: ReadonlySet<string> = new Set(['work', 'fix', 'custom']);

export interface StepToolPlan {
  /** Встроенные инструменты CLI: `read-only` — без правки файлов и без команд, меняющих копию. */
  builtins: 'all' | 'read-only';
  /** Инструменты сервера `agentdeck`, которые видит модель этого шага. */
  modelTools: ModelToolName[];
}

/** Набор инструментов по виду шага; `null` — у вида нет сессии модели (запуск отказан). */
export function toolPlanFor(stepKind: string): StepToolPlan | null {
  if (!(SESSION_STEP_KINDS as readonly string[]).includes(stepKind)) return null;
  const modelTools = MODEL_TOOL_NAMES.filter(
    (t) =>
      (t !== 'check' || CHECK_KINDS.has(stepKind)) &&
      (t !== 'unit_diff' || UNIT_DIFF_KINDS.has(stepKind)) &&
      (t !== 'hand_off' || HAND_OFF_KINDS.has(stepKind)) &&
      (t !== 'step_done' || !NO_STEP_DONE_KINDS.has(stepKind)) &&
      (!isBrowserToolName(t) || BROWSER_KINDS.has(stepKind)),
  );
  return { builtins: READ_ONLY_KINDS.has(stepKind) ? 'read-only' : 'all', modelTools };
}

const line = (max: number) => z.string().min(1).max(max);
/** Номер записи проверки (04 §Records): единственное, чем подтверждается вердикт. */
const recordId = line(200);

/**
 * Заявление о требовании: id — UUIDv7, выданный ядром при извлечении (одно написание, F26, G3);
 * номер «R3» модель не цитирует — неизвестный id — ошибка поля.
 */
export const requirementClaimSchema = z.discriminatedUnion('state', [
  z.strictObject({
    id: uuidv7,
    state: z.literal('covered'),
    // Правила `evidenceProblem` (conductor/requirements/evidence.ts) словами модели: каждое
    // нарушение — отказ поля и лишний ход (прогоны этапа 13: typecheck, vet, путь файла).
    evidence: z
      .array(recordId)
      .min(1)
      .max(50)
      .describe(
        'Record ids (recordId from the check tool reply) of green runs of this task on the current tree, ' +
          'never a file path or line. A static check (typecheck, lint, vet) never covers a requirement: ' +
          'cite a test check whose files include what this unit changed. Edited after the run: run the ' +
          'check again and cite the new record.',
      ),
  }),
  /** «Не применимо» — с причиной словами, а не с записью; засчитывается только подтверждением ревью. */
  z.strictObject({
    id: uuidv7,
    state: z.literal('n/a'),
    evidence: line(2000).describe(
      'Why the requirement does not apply, in words; it counts only once a review confirms it.',
    ),
  }),
]);
export type RequirementClaim = z.infer<typeof requirementClaimSchema>;

/** intake / plan: требования, прочитанные из запроса или тикета; id им выдаёт ядро (02:54). */
export const extractedRequirementSchema = z.strictObject({
  text: line(2000),
  source: z.enum(['request', 'ticket']),
});
/** plan / review: источник сверен со списком, недостающее добавлено (02:55, P93). */
export const requirementsReviewSchema = z.strictObject({
  complete: z.boolean(),
  added: z.array(z.strictObject({ text: line(2000) })).max(100),
});
/** review: типизированное подтверждение — единственная дорога для ворот `text` и для n/a (02:57-60). */
export const confirmationSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('requirement'), id: uuidv7 }),
    z.strictObject({ kind: z.literal('n/a'), id: uuidv7 }),
    z.strictObject({ kind: z.literal('gate'), stepDefId, index: z.number().int().nonnegative() }),
  ]),
  verdict: z.enum(['confirmed', 'refuted']),
  reason: line(1000),
});
export type Confirmation = z.infer<typeof confirmationSchema>;

/**
 * Кусок плана ведущего (этап 11, D6, P137): проверка, роль, критерии, входы от других кусков и
 * спецификация механики. Все поля необязательны НАМЕРЕННО: пробелы судит `split-check` — каждый
 * назван в одном отказе, а неполная спецификация понижает роль до `implement`, а не валит разбор.
 */
/** Требование, добавленное сверкой этого же вызова: `added:<индекс в requirementsReview.added>`. */
export const ADDED_REQUIREMENT_REF = /^added:(\d{1,3})$/;

export const planPieceExt = z.strictObject({
  /** id проверки куска (узкая, решаемая реестром). */
  check: line(200)
    .describe(
      'Registry check id of this piece, from "Checks of <repo>" in the plan brief: an id, never a command.',
    )
    .optional(),
  role: z.enum(LEAD_ROLES).optional(),
  /**
   * id строк `requirement.extracted`, которые кусок закрывает (P134: одна нумерация). Требование,
   * которое этот же вызов добавляет сверкой, id ещё не имеет — ссылка `added:<n>` (ядро ставит id).
   */
  acRefs: z
    .array(z.union([uuidv7, z.string().regex(ADDED_REQUIREMENT_REF)]))
    .max(200)
    .describe(
      'Requirement ids this piece closes. A requirement added by requirementsReview.added of this same call ' +
        'is named added:<index> (0-based); the core puts its id in.',
    )
    .optional(),
  /** Что кусок берёт у другого: имя куска-зависимости и интерфейс. */
  inputs: z
    .array(z.strictObject({ from: line(200), iface: line(300) }))
    .max(50)
    .optional(),
  /** Спецификация для роли `mechanical`: файлы, интерфейс, проверка. */
  spec: z
    .strictObject({
      files: z.array(line(500)).max(200).optional(),
      interface: line(4000).optional(),
      check: line(200).optional(),
    })
    .optional(),
});
export type PlanPieceExt = z.infer<typeof planPieceExt>;

const unitProposal = z.strictObject({
  name: line(200),
  ownedPaths: z.array(line(500)).min(1).max(200),
  deps: z.array(line(200)).max(50).optional(),
  estimate: z
    .strictObject({
      minutes: z.number().int().positive().optional(),
      tokens: z.number().int().positive().optional(),
    })
    .optional(),
  /** Ключ или путь репозитория задачи на нескольких репозиториях; нет — единственный репозиторий. */
  repo: line(500).optional(),
  /** Единица-контракт (G19): неявные рёбра ко всем единицам других репозиториев. */
  contract: z.boolean().optional(),
  ...planPieceExt.shape,
});

/**
 * Цель ревью, которую насчитал разбор (02:19, 02:69): ссылка на MR и, на нескольких репозиториях,
 * его репозиторий. Две и больше — ядро предлагает единицу на цель; одна — деления нет.
 */
const reviewTarget = z.strictObject({
  ref: line(500),
  repo: line(500).optional(),
});
export type ReviewTarget = z.infer<typeof reviewTarget>;

const finding = z.strictObject({
  file: line(500),
  line: z.number().int().positive(),
  severity: z.enum(['blocking', 'major', 'minor', 'nit']),
  text: line(2000),
});

const reply = z.strictObject({ threadId: line(200), text: line(4000), resolve: z.boolean() });

/** Развилка, решённая каноническим значением по умолчанию: уходит в итоговый отчёт (00). */
const fork = z.strictObject({
  question: line(2000),
  options: z.array(line(300)).min(2).max(8),
  chosen: line(300),
  reason: line(1000),
});

export const STEP_DONE_SUMMARY_MAX = 600;
/**
 * Потолок всего вызова: держит заявление коротким; подробности сверх — файлом в копии + `handoff`.
 * Строка журнала сама до 64 КБ, сверх — артефакт по содержимому (`journal/writer.ts`).
 */
export const STEP_DONE_MAX_CHARS = 15_000;
/**
 * План и деление несут куски по договору (D7: исполнитель слабее и без контекста) и файлов не пишут
 * (только чтение) — прогон ts-s-01 13-го этапа: план из 7 кусков 22 814 знаков, урезан ради потолка.
 */
export const STEP_DONE_PLAN_MAX_CHARS = 48_000;

/** Потолок вызова `step_done` для вида шага. */
export function stepDoneMaxChars(stepKind: string): number {
  return (STEP_DONE_KIND_FIELDS.units as readonly string[]).includes(stepKind)
    ? STEP_DONE_PLAN_MAX_CHARS
    : STEP_DONE_MAX_CHARS;
}

export const stepDoneSchema = z.strictObject({
  stepId: uuidv7,
  outcome: z.enum(['done', 'partial', 'blocked']),
  requirements: z.array(requirementClaimSchema).max(200),
  units: z.array(unitProposal).min(1).max(20).optional(),
  reviewTargets: z.array(reviewTarget).min(1).max(20).optional(),
  findings: z.array(finding).max(100).optional(),
  replies: z.array(reply).max(100).optional(),
  handoff: line(4000).optional(),
  summary: line(STEP_DONE_SUMMARY_MAX),
  forks: z.array(fork).max(20).optional(),
  extracted: z.array(extractedRequirementSchema).max(200).optional(),
  requirementsReview: requirementsReviewSchema.optional(),
  confirmations: z.array(confirmationSchema).max(200).optional(),
  /** Этап 11 (P136): карта разведки — только шаг `research`. */
  map: reconMapSchema.optional(),
  /**
   * Этап 11 (P134): класс, который модель предлагает задаче, — только разведке и разбору. Ведущий
   * принимает его, лишь когда он выше посчитанного по сигналам: модель класс не понижает.
   */
  classProposal: z.enum(TASK_CLASSES).optional(),
  /**
   * Этап 18 (P229b): вердикт судьи над планами-кандидатами — только шаг плана задачи со слиянием,
   * у которого есть хоть один предложенный кандидат. Ядро требует его у `done` и `partial` (с
   * кусками и без), у `blocked` не требует и отвергает при отсутствии кандидатов.
   */
  fusion: fusionCallSchema.optional(),
});
export type StepDoneCall = z.infer<typeof stepDoneSchema>;

type KindBoundField =
  | 'fusion'
  | 'map'
  | 'classProposal'
  | 'units'
  | 'reviewTargets'
  | 'findings'
  | 'replies'
  | 'extracted'
  | 'requirementsReview'
  | 'confirmations';
/**
 * Поля, которые годятся не каждому виду шага: замечания — только ревью, ответы в обсуждения —
 * только ответу ревьюерам, деление на единицы — только плану и разделению, цели ревью — только
 * разбору; извлечение требований — разбору и плану, сверка извлечения — плану и ревью,
 * подтверждения — только ревью (G4).
 */
export const STEP_DONE_KIND_FIELDS: Record<KindBoundField, readonly SessionStepKind[]> = {
  map: ['research'],
  classProposal: ['research', 'intake'],
  units: ['plan', 'split'],
  reviewTargets: ['intake'],
  findings: ['review'],
  replies: ['answer-reviewers'],
  extracted: ['intake', 'plan'],
  requirementsReview: ['plan', 'review'],
  confirmations: ['review'],
  fusion: ['plan'],
};

/** Коды ошибок поля доказательства в ответе `step_done` (зона C): раз — список, потом отказ (P72). */
export const STEP_DONE_EVIDENCE_CODES = [
  'unknown-requirement',
  /** Ключ записи ≠ `keyOf` на текущем дереве (F-051, G22). */
  'stale-evidence',
  /** Замыкание ∩ изменённые файлы пусто, или статическая запись для требования поведения (P92). */
  'irrelevant-evidence',
  /** Происхождение записи ≠ `core` (02:61). */
  'captured-evidence',
] as const;
export type StepDoneEvidenceCode = (typeof STEP_DONE_EVIDENCE_CODES)[number];

/**
 * Имя записи хранилища проверок: ключ (64 hex) и номер попытки — как `RECORD_ID` в ядре. Из имени
 * строится путь файла, поэтому слеш, обратный слеш и `..` не проходят форму.
 */
const checkRecordId = z.string().regex(/^[0-9a-f]{64}\.\d{1,3}$/);

export const checkCallSchema = z
  .strictObject({
    checkId: line(200).optional(),
    argv: z.array(z.string().max(4000)).min(1).max(200).optional(),
    scope: z.array(line(500)).max(200).optional(),
    /** Чтение журнала записи по имени (путь хранилища закрыт командам и вне области чтения). */
    recordId: checkRecordId.optional(),
    /** Номер строки журнала, с которой читать (с нуля); только вместе с `recordId`. */
    from: z.number().int().min(0).max(10_000_000).optional(),
  })
  .refine(
    (v) =>
      [v.checkId, v.argv, v.recordId].filter((x) => x !== undefined).length === 1 &&
      (v.from === undefined || v.recordId !== undefined) &&
      (v.scope === undefined || v.recordId === undefined),
    {
      message:
        'exactly one of checkId, argv, recordId; from only with recordId; scope not with recordId',
    },
  );
export type CheckCall = z.infer<typeof checkCallSchema>;

/**
 * Типизированное действие вопроса (06 §Human points): закрытый список решает по виду действия,
 * а не по тексту вопроса (прозу ядро не разбирает, R:S3-12). Без действия вопрос — вне списка.
 */
export const ASK_ACTION_KINDS = [
  'merge',
  'remote-delete',
  'foreign-copy-delete',
  'db-write',
  'service-endpoint',
  'credential',
  'access-grant',
  'integration',
  'path',
  'action-class',
  'tracker-write',
  'forge-write',
] as const;
export type AskActionKind = (typeof ASK_ACTION_KINDS)[number];

export const askHumanSchema = z
  .strictObject({
    question: line(2000),
    options: z.array(line(300)).min(2).max(8),
    recommendation: line(300),
    blocking: z.boolean(),
    action: z.strictObject({ kind: z.enum(ASK_ACTION_KINDS), target: line(500) }).optional(),
  })
  .refine((v) => v.options.includes(v.recommendation), {
    message: 'recommendation must be one of options',
    path: ['recommendation'],
  });
export type AskHumanCall = z.infer<typeof askHumanSchema>;

export const BLOCKER_KINDS = ['env', 'access', 'external', 'requirement-conflict'] as const;
export const blockerSchema = z.strictObject({
  kind: z.enum(BLOCKER_KINDS),
  detail: line(4000),
});
export type BlockerCall = z.infer<typeof blockerSchema>;

export const coreStateSchema = z.strictObject({});

/** Путь файла из пакета ревью — относительный к копии единицы. */
export const unitDiffSchema = z.strictObject({ file: z.string().min(1).max(4096) });

/**
 * Передача куска (этап 18, P228): что сделать, пути куска внутри своей единицы и проверка
 * реестра, которая его доказывает. Ни модели, ни CLI в вызове нет: куда идёт кусок, решает суд
 * делегата ядра.
 */
export const handOffSchema = z.strictObject({
  what: line(4000),
  paths: z.array(line(1000)).min(1).max(50),
  check: line(200),
});
export type HandOffCall = z.infer<typeof handOffSchema>;
export type UnitDiffCall = z.infer<typeof unitDiffSchema>;

// ── Проход по стенду (шаг `walk`, D23) ────────────────────────────────────────────────────
const browseValue = z.string().max(4000);
export const browseOpenSchema = z.strictObject({ url: line(4000) });
export const browseClickSchema = z.strictObject({ target: browseTargetSchema });
/** Ввод: ровно одно из значения и секрета стенда — секрет ядро подставит само (P178). */
export const browseFillSchema = z
  .strictObject({
    target: browseTargetSchema,
    value: browseValue.optional(),
    secret: browseSecretSchema.optional(),
  })
  .refine((v) => (v.value === undefined) !== (v.secret === undefined), {
    message: 'exactly one of value, secret',
  });
export const browsePressSchema = z.strictObject({
  key: line(64),
  target: browseTargetSchema.optional(),
});
export const browseSelectSchema = z.strictObject({
  target: browseTargetSchema,
  value: line(4000),
});
/**
 * Ожидание: `url` — без цели, со значением; `visible` / `hidden` — цель без значения; `text` /
 * `value` — цель и значение. Пара не та — ошибка поля, а не догадка ядра.
 */
export const browseExpectSchema = z
  .strictObject({
    expect: z.enum(BROWSE_EXPECTS),
    target: browseTargetSchema.optional(),
    value: browseValue.optional(),
  })
  .refine(
    (v) =>
      v.expect === 'url'
        ? v.target === undefined && v.value !== undefined
        : v.target !== undefined &&
          (v.value !== undefined) === (v.expect !== 'visible' && v.expect !== 'hidden'),
    {
      message:
        'url: value without target; visible|hidden: target only; text|value: target and value',
    },
  );
export const browseSnapshotSchema = z.strictObject({ target: browseTargetSchema.optional() });
export const browseGestureSchema = z.strictObject({
  action: z.enum(BROWSE_GAP_ACTIONS),
  target: browseTargetSchema.optional(),
  why: line(2000),
});
export type BrowseFillCall = z.infer<typeof browseFillSchema>;
export type BrowseExpectCall = z.infer<typeof browseExpectSchema>;
export type BrowseGestureCall = z.infer<typeof browseGestureSchema>;

export const MODEL_TOOL_SCHEMAS = {
  step_done: stepDoneSchema,
  check: checkCallSchema,
  ask_human: askHumanSchema,
  blocker: blockerSchema,
  core_state: coreStateSchema,
  unit_diff: unitDiffSchema,
  hand_off: handOffSchema,
  browse_open: browseOpenSchema,
  browse_click: browseClickSchema,
  browse_fill: browseFillSchema,
  browse_press: browsePressSchema,
  browse_select: browseSelectSchema,
  browse_expect: browseExpectSchema,
  browse_snapshot: browseSnapshotSchema,
  browse_gesture: browseGestureSchema,
} as const satisfies Record<ModelToolName, z.ZodType>;

/** Описания для `tools/list` — модель читает их, поэтому по-английски (как и ответы). */
export const MODEL_TOOL_DESCRIPTIONS: Record<ModelToolName, string> = {
  step_done:
    'Finish the current step with typed claims. Every covered requirement cites green check record ids; ' +
    `the whole call is at most ${STEP_DONE_MAX_CHARS} characters (${STEP_DONE_PLAN_MAX_CHARS} for plan and split); ` +
    'an invalid call returns its field errors once, a repeated invalid call is counted as a refusal. ' +
    'Proposed units are judged by the split check at once: a refusal (split-refused) names every reason and ' +
    'the step stays open — fix the units and call step_done again in this session (3 such refusals per step; ' +
    'the 4th proposal is not checked here but claimed as the end of the step, and a refusal by the end-of-step judge ends the step red); ' +
    'the same proposal sent again is refused (split-identical) without a new check, at most 3 times per step, after which it is claimed the same way. ' +
    'When your brief has a fusion part (candidate plans), a plan step that ends done or partial must also send fusion ' +
    'with its verdict (pick, merge or own, with reasons), with or without units; a blocked one needs none.',
  check:
    'Ask the core to run or replay a registry check: by checkId, or by an argv that matches a registry ' +
    'check (any other argv is refused as not-registered and runs nothing). `scope` narrows the run: ' +
    'registry unit names as listed in the check refusal (package names such as @scope/pkg, `.` for the ' +
    'root) or test names; a file or directory path is refused, never run as a test-name filter. ' +
    'The result carries the ' +
    'verdict, a failing excerpt and the record id; a red unit with no failing names carries the last ' +
    'lines of its log. `check {"recordId":…, "from":N}` reads that record\'s log lines from line N, ' +
    'masked, with where to read on; no file path is ever given.',
  ask_human:
    'Ask the human. Only actions on the closed human-point list (typed `action`) block; anything else ' +
    'continues with your recommendation and lands in the final report.',
  blocker:
    'Report what stops the step: env, access, external or requirement-conflict, with the detail.',
  core_state:
    'Read the core state of this step: task, unit, step, open asks, and the hand-offs this step made with their outcome. ' +
    'A settled hand-off lists parentEditsReverted: your edits rolled back with the delegate draft — redo them. ' +
    'It also lists linkRefused: paths the rollback left alone because they lead out of the copy through a link; ' +
    'writing there leaves the copy.',
  hand_off:
    'Hand a piece of your unit to the core: `what` to do, `paths` inside your unit, the registry `check` that proves it. ' +
    'Returns a handOffId at once; the core runs the piece as a child step of your unit and its delegation judge decides ' +
    'where (a delegate model or the default provider, never your choice). Keep working on the rest; read the outcome ' +
    'with core_state. One open hand-off per unit: a second one is refused (hand-off-busy) until the first settles. ' +
    'step_done is refused while a hand-off of this step is open, except outcome "blocked", which is still accepted ' +
    'when you cannot go on (a hand-off whose child has not started is then cancelled; a running child is left alone). ' +
    'At most 10 hand-offs per step and 100 per task (hand-off-limit); a step already stopped by a signal is refused (step-stopped); ' +
    'a child step cannot hand off again.',
  unit_diff:
    'Read the diff of one file of the reviewed unit against its base. Only files listed in the ' +
    'review pack; the body is masked and, when long, cut with a marker naming where to read on.',
  browse_open:
    'Open a URL of the stand in the core browser. The reply is the page address and the core checks ' +
    '(console errors, failed same-origin requests, blank page).',
  browse_click:
    'Click an element named by its meaning: {role, name}, {testId}, {label} or {text} — never a CSS selector.',
  browse_fill:
    'Fill a field named by its meaning with a value, or with {secret: {name}} — the core fills the ' +
    'stand secret itself; its value never reaches you.',
  browse_press: 'Press a key (Enter, Escape, Tab…), on an element or on the page.',
  browse_select: 'Pick an option of a select named by its meaning.',
  browse_expect:
    'Assert what the page shows: visible / hidden (target), text / value (target and value), url (value).',
  browse_snapshot:
    'Read the accessibility tree of the page or of one element: roles, names and states, masked.',
  browse_gesture:
    'Hover, drag and file picking are not supported: name the gesture and why it was needed; the ' +
    'gap goes into the report as not checked and the page is not touched.',
};

export type FieldIssueCode = 'unknown-field' | 'missing-field' | 'invalid-field';
export interface FieldIssue {
  path: string;
  code: FieldIssueCode;
  message: string;
}

/** Ответ ядра на вызов инструмента модели: исход или отказ с кодом (и полями — один раз, P72). */
export type ModelToolReply =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string; issues?: FieldIssue[] };

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let at = root;
  for (const key of path) {
    if (at === null || typeof at !== 'object') return undefined;
    at = (at as Record<PropertyKey, unknown>)[key];
  }
  return at;
}

/** Проблемы zod → поля с путём: нет поля во входе — «нет поля», а не «плохое значение». */
export function fieldIssues(issues: readonly z.core.$ZodIssue[], root: unknown): FieldIssue[] {
  return issues.flatMap((issue): FieldIssue[] => {
    const base = issue.path.map(String).join('.');
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        path: [base, key].filter(Boolean).join('.'),
        code: 'unknown-field',
        message: 'unknown field',
      }));
    }
    const missing = issue.path.length > 0 && valueAt(root, issue.path) === undefined;
    return [
      { path: base, code: missing ? 'missing-field' : 'invalid-field', message: issue.message },
    ];
  });
}

export type ParsedCall<T> = { ok: true; value: T } | { ok: false; issues: FieldIssue[] };

export function parseModelCall<N extends ModelToolName>(
  name: N,
  input: unknown,
): ParsedCall<z.infer<(typeof MODEL_TOOL_SCHEMAS)[N]>> {
  const parsed = MODEL_TOOL_SCHEMAS[name].safeParse(input);
  if (!parsed.success) return { ok: false, issues: fieldIssues(parsed.error.issues, input) };
  return { ok: true, value: parsed.data as z.infer<(typeof MODEL_TOOL_SCHEMAS)[N]> };
}

/** `step_done` строго по виду шага: чужие виду поля и превышение размера — ошибки полей. */
export function parseStepDone(input: unknown, stepKind: string): ParsedCall<StepDoneCall> {
  const parsed = parseModelCall('step_done', input);
  if (!parsed.ok) return parsed;
  const issues: FieldIssue[] = [];
  for (const [field, kinds] of Object.entries(STEP_DONE_KIND_FIELDS)) {
    const allowed = (kinds as readonly string[]).includes(stepKind);
    if (parsed.value[field as keyof StepDoneCall] !== undefined && !allowed) {
      issues.push({
        path: field,
        code: 'invalid-field',
        message: `not allowed for step kind ${stepKind} (only ${kinds.join(', ')})`,
      });
    }
  }
  const size = JSON.stringify(parsed.value).length;
  const max = stepDoneMaxChars(stepKind);
  if (size > max) {
    // Шаг только чтения файла не напишет — совет «вынести в файл» ему невыполним.
    const fix = READ_ONLY_KINDS.has(stepKind)
      ? 'shorten summary, forks and repeated wording (this step cannot write files)'
      : 'move detail into a file and name it in handoff';
    issues.push({
      path: '',
      code: 'invalid-field',
      message: `call is ${size} chars, max ${max}: ${fix}`,
    });
  }
  return issues.length ? { ok: false, issues } : parsed;
}

/**
 * Схема `step_done` для вида шага: поля чужих видов модели не показаны. Разбор (`parseStepDone`)
 * по-прежнему идёт по полной схеме и называет чужое поле ошибкой — схема лишь не подсказывает его.
 */
export function stepDoneSchemaFor(stepKind: string) {
  const foreign: Partial<Record<KindBoundField, true>> = {};
  for (const [field, kinds] of Object.entries(STEP_DONE_KIND_FIELDS)) {
    if (!(kinds as readonly string[]).includes(stepKind)) foreign[field as KindBoundField] = true;
  }
  return stepDoneSchema.omit(foreign);
}

/** JSON-схема входа для `tools/list` (MCP `inputSchema`); `step_done` с видом шага — его поля. */
export function inputSchemaOf(name: ModelToolName, stepKind?: string): Record<string, unknown> {
  const source =
    name === 'step_done' && stepKind !== undefined
      ? stepDoneSchemaFor(stepKind)
      : MODEL_TOOL_SCHEMAS[name];
  const schema = z.toJSONSchema(source, { unrepresentable: 'any' });
  const { $schema: _drop, ...rest } = schema as Record<string, unknown>;
  return rest;
}

export interface SessionToolDef {
  name: ModelToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Список `tools/list` сервера `agentdeck` для вида шага — один на ядро и мост: ядро отдаёт его
 * на `GET /v1/session/tools`, мост — сам, когда ядро не ответило вовремя (ядро перезапускается
 * на старте сессии, а CLI ждёт список MCP меньше, чем длится перезапуск).
 */
export function sessionToolsFor(stepKind: string): SessionToolDef[] {
  return (toolPlanFor(stepKind)?.modelTools ?? []).map((name) => ({
    name,
    description: MODEL_TOOL_DESCRIPTIONS[name],
    inputSchema: inputSchemaOf(name, stepKind),
  }));
}
