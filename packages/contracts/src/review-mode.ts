/**
 * Режим моделей ревью (владелец, 10.11.2026): какой моделью сеанс ревью запускает дорожки,
 * близнеца дорожки утверждений и проверяющих находок. Чистые данные и разбор слов — общие ядру,
 * панели и телефону; zod здесь не нужен. Сам сеанс ревью (ступень, пол ревьюера P35) режим не
 * меняет — меняются только модели его субагентов.
 */

export const REVIEW_MODES = ['mixed', 'strict', 'fast'] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

/** Умолчание панели: смешанный — дорожки на Sonnet, планку держат близнец и проверяющие на Opus. */
export const REVIEW_MODE_DEFAULT: ReviewMode = 'mixed';

export type ReviewModel = 'sonnet' | 'opus';

/** Модели субагентов одного режима; `null` — такого субагента в режиме нет. */
export interface ReviewModeModels {
  /** Дорожки ревью (в быстром — широкий пресет). */
  lanes: ReviewModel;
  /** Близнец дорожки утверждений. */
  twin: ReviewModel | null;
  /** Проверяющие 🔴🟡❓; в быстром — один агент слияния, он судит все находки. */
  provers: ReviewModel;
  /** Проверяющие 🟢. */
  green: ReviewModel | null;
}

/** Таблица скилла deep-review (§«Model mode»); Opus = субагент без поля `model`. */
export const REVIEW_MODE_MODELS: Readonly<Record<ReviewMode, Readonly<ReviewModeModels>>> = {
  mixed: { lanes: 'sonnet', twin: 'opus', provers: 'opus', green: 'sonnet' },
  strict: { lanes: 'opus', twin: null, provers: 'opus', green: 'opus' },
  fast: { lanes: 'sonnet', twin: null, provers: 'opus', green: null },
};

export const isReviewMode = (value: unknown): value is ReviewMode =>
  typeof value === 'string' && (REVIEW_MODES as readonly string[]).includes(value);

/**
 * Откуда режим задачи (D3), по старшинству: выбор в форме → слова человека → правка проекта →
 * умолчания машины → профиль. Запуск сам может назвать только первые два.
 */
export const REVIEW_MODE_PIN_SOURCES = ['form', 'words', 'project', 'defaults', 'profile'] as const;
export type ReviewModePinSource = (typeof REVIEW_MODE_PIN_SOURCES)[number];
export const REVIEW_MODE_CLAIM_SOURCES = ['form', 'words'] as const;
export type ReviewModeClaimSource = (typeof REVIEW_MODE_CLAIM_SOURCES)[number];

/** Закреплённый режим задачи (`task.created.reviewMode`); `word` — у источника `words`. */
export interface ReviewModePin {
  mode: ReviewMode;
  source: ReviewModePinSource;
  word?: string;
}

/** Предел длины слова режима в журнале и теле запуска (слово или «предлог модель»). */
export const REVIEW_MODE_WORD_MAX = 200;

// ── слова режима ──────────────────────────────────────────────────────────────────────────

/** Сколько слов может стоять между словом режима и «ревью», чтобы слово относилось к ревью. */
export const REVIEW_MODE_WINDOW = 4;

/** Слово режима и откуда его взяли: `word` — как написано в тексте (для чипа и сверки ядром). */
export interface ReviewModeWord {
  mode: ReviewMode;
  word: string;
}

interface Token {
  /** Как написано. */
  raw: string;
  /** Нижний регистр, ё → е: «Жёсткое» и «жесткое» — одно слово. */
  norm: string;
}

const fold = (s: string): string => s.toLowerCase().replace(/ё/g, 'е');

// Дефис внутри слова держит «deep-review» одним словом: иначе имя скилла читалось бы как «deep».
const WORD = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;

const tokenize = (text: string): Token[] =>
  Array.from(text.matchAll(WORD), (m) => ({ raw: m[0], norm: fold(m[0]) }));

const isAnchor = (norm: string): boolean =>
  norm.startsWith('ревью') ||
  norm.startsWith('отревью') ||
  norm.startsWith('review') ||
  norm.endsWith('-review') ||
  norm.endsWith('-ревью');

/** Основы: слово начинается с основы, окончание любое («строгое», «строгого», «строго»). */
const STRICT_STEMS = ['жестк', 'строг', 'полн', 'тщательн', 'strict', 'thorough', 'full', 'deep'];
const FAST_STEMS = ['быстр', 'поверхностн', 'quick', 'fast', 'shallow', 'surface'];
/** «через Opus», «on Sonnet»: предлог и имя модели — два соседних слова. */
const VIA = new Set(['через', 'on', 'via', 'with', 'through']);
const OPUS_STEMS = ['opus', 'опус'];
const SONNET_STEMS = ['sonnet', 'сонет', 'соннет'];

const hasStem = (norm: string, stems: readonly string[]): boolean =>
  stems.some((stem) => norm.startsWith(stem));

/** Строже — сильнее: строгое бьёт быстрое, быстрое бьёт «через Sonnet». */
const PRIORITY: readonly ReviewMode[] = ['strict', 'fast', 'mixed'];

/** Режим одного слова; для модели — вместе с предлогом перед ней. */
const modeAt = (tokens: readonly Token[], i: number): ReviewModeWord | null => {
  const { norm, raw } = tokens[i]!;
  if (hasStem(norm, STRICT_STEMS)) return { mode: 'strict', word: raw };
  if (hasStem(norm, FAST_STEMS)) return { mode: 'fast', word: raw };
  const prev = tokens[i - 1];
  if (!prev || !VIA.has(prev.norm)) return null;
  if (hasStem(norm, OPUS_STEMS)) return { mode: 'strict', word: `${prev.raw} ${raw}` };
  if (hasStem(norm, SONNET_STEMS)) return { mode: 'mixed', word: `${prev.raw} ${raw}` };
  return null;
};

/**
 * Режим ревью по словам человека: слово режима считается, только если рядом (не дальше
 * `REVIEW_MODE_WINDOW` слов) стоит «ревью»/«отревьюй»/«review» — «быстро сделай фичу» ревью не
 * выбирает. Нет слова — `null` (режим решит настройка). Вызывать только на тексте человека:
 * текст тикета, группы, MR или собранный ядром не выбирает расход за владельца.
 */
export const recogniseReviewMode = (text: string): ReviewModeWord | null => {
  const tokens = tokenize(text);
  const anchors = tokens.flatMap((t, i) => (isAnchor(t.norm) ? [i] : []));
  if (anchors.length === 0) return null;
  const found: ReviewModeWord[] = [];
  tokens.forEach((_, i) => {
    if (!anchors.some((a) => a !== i && Math.abs(a - i) <= REVIEW_MODE_WINDOW)) return;
    const hit = modeAt(tokens, i);
    if (hit) found.push(hit);
  });
  for (const mode of PRIORITY) {
    const hit = found.find((f) => f.mode === mode);
    if (hit) return hit;
  }
  return null;
};

// ── строка для сеанса ─────────────────────────────────────────────────────────────────────

const named = (model: ReviewModel): string =>
  model === 'opus' ? 'Opus (no model field)' : "model 'sonnet'";

const tagValue = (model: ReviewModel | null): string => model ?? 'none';

/** Машинная метка строки: её читает заглушка модели и сверяют тесты. */
export const reviewModeTag = (mode: ReviewMode): string => {
  const m = REVIEW_MODE_MODELS[mode];
  return `[review-mode ${mode} lanes=${m.lanes} twin=${tagValue(m.twin)} provers=${m.provers} green=${tagValue(m.green)}]`;
};

const LINES: Readonly<Record<ReviewMode, (m: ReviewModeModels) => string>> = {
  mixed: (m) =>
    `lanes full depth, ${named(m.lanes)}; claims-lane twin \`plan … --twin\`, ${named(m.twin!)}; ` +
    `provers of 🔴🟡❓ ${named(m.provers)}, of 🟢 ${named(m.green!)}.`,
  strict: (m) =>
    `lanes full depth, ${named(m.lanes)}; no claims-lane twin; ` +
    `provers of 🔴🟡❓ ${named(m.provers)}, of 🟢 ${named(m.green!)}.`,
  fast: (m) =>
    `lanes \`--preset breadth\`, ${named(m.lanes)}; no claims-lane twin; ` +
    `one merge agent rates every finding, ${named(m.provers)}.`,
};

/**
 * Строка брифа сеанса (D4): английская, модели названы, в конце метка. Режим задачи закреплён
 * при создании и главнее слов режима в последующих сообщениях.
 */
export const reviewModeLine = (mode: ReviewMode): string =>
  `Review model mode (pinned for this task, overrides mode words in later prompts): ${mode} — ` +
  `${LINES[mode](REVIEW_MODE_MODELS[mode])} ${reviewModeTag(mode)}`;

const TAG =
  /\[review-mode (mixed|strict|fast) lanes=(sonnet|opus) twin=(sonnet|opus|none) provers=(sonnet|opus) green=(sonnet|opus|none)\]/;

const orNull = (v: string): ReviewModel | null => (v === 'none' ? null : (v as ReviewModel));

/** Разбор метки из текста брифа; нет метки — `null`. */
export const parseReviewModeTag = (
  text: string,
): ({ mode: ReviewMode } & ReviewModeModels) | null => {
  const m = TAG.exec(text);
  if (!m) return null;
  return {
    mode: m[1] as ReviewMode,
    lanes: m[2] as ReviewModel,
    twin: orNull(m[3]!),
    provers: m[4] as ReviewModel,
    green: orNull(m[5]!),
  };
};
