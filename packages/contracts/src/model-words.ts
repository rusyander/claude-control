/**
 * Модель по словам человека (план эталона §3.0 Q6, N5): «возьми Sonnet», «переключись на опус»,
 * «use haiku». Чистый разбор — общий панели, телефону и ядру: панель шлёт `set-model` со словами
 * (`words: {phrase, text}`), ядро находит ту же фразу в тексте хода, который держит само, и без
 * совпадения отказывает.
 *
 * Приказ — только повелительная форма «взять / переключиться / использовать», нацеленная на модель:
 * между словом приказа и именем модели — лишь служебные слова («на», «to», «пожалуйста»), в его
 * части предложения нет отрицания, условия, подлежащего («you use») и инфинитива («to use»,
 * «переключаться»), а за моделью не идёт другое существительное («the opus output»). Ещё приказ —
 * «на опусе» отдельной частью предложения. Не выбирают модель цитата («…», "…", '…', `…`), блок и
 * строка кода с отступом, вставленные строки `>`, вопрос, сравнение и упоминание («бенчмарк
 * опуса»). Два приказа с разными моделями — `null`: выбор за человеком в шапке, а не за угадыванием.
 */

/** Имена моделей по id реестра: основы, падеж — `RU_ENDINGS`. */
export const MODEL_WORD_NAMES: Readonly<Record<string, readonly string[]>> = {
  opus: ['opus', 'опус'],
  sonnet: ['sonnet', 'сонет', 'соннет'],
  haiku: ['haiku', 'хайку'],
  fable: ['fable', 'фейбл'],
};

/** Предел длины фразы в теле команды и журнале. */
export const MODEL_WORDS_PHRASE_MAX = 200;
/** Предел текста человека, в котором фразу ищет ядро. */
export const MODEL_WORDS_TEXT_MAX = 16_000;

export interface ModelWords {
  /** Id модели реестра (`sonnet`). */
  model: string;
  /** Фраза как написана — от слова приказа до имени модели («возьми Sonnet»). */
  phrase: string;
}

/** Повелительные формы приказа — целиком (ё → е): инфинитив «переключаться» приказом не бывает. */
const ORDER_RU: ReadonlySet<string> = new Set([
  'возьми',
  'возьмите',
  'возьмем',
  'бери',
  'берите',
  'берем',
  'переключись',
  'переключитесь',
  'переключимся',
  'переключи',
  'переключите',
  'переключайся',
  'переключайтесь',
  'перейди',
  'перейдите',
  'перейдем',
  'переходи',
  'переходите',
  'используй',
  'используйте',
  'используем',
  'поставь',
  'поставьте',
  'включи',
  'включите',
  'смени',
  'смените',
  'давай',
  'давайте',
  'работай',
  'работайте',
  'запусти',
  'запустите',
  'сделай',
  'сделайте',
  'делай',
  'делайте',
]);
const ORDER_EN: ReadonlySet<string> = new Set([
  'use',
  'switch',
  'take',
  'pick',
  'go',
  'run',
  'try',
]);
/** Служебные слова между приказом и моделью; любое другое слово — модель уже не цель приказа. */
const FILLER: ReadonlySet<string> = new Set([
  'на',
  'это',
  'ка',
  'пожалуйста',
  'модель',
  'модели',
  'клод',
  'сейчас',
  'теперь',
  'to',
  'with',
  'the',
  'this',
  'it',
  'please',
  'model',
  'claude',
  'now',
  'over',
  'back',
]);
/**
 * Гасит приказ, если стоит в его части предложения до слова приказа: отрицание, условие, вопрос,
 * подлежащее и модальность («you use», «no need to switch») — это рассказ или рассуждение.
 */
const BLOCK: ReadonlySet<string> = new Set([
  'не',
  'ни',
  'нет',
  'нельзя',
  'никогда',
  'незачем',
  'если',
  'ли',
  'бы',
  'чтобы',
  'dont',
  'doesnt',
  'didnt',
  'wont',
  'cant',
  'cannot',
  'shouldnt',
  'not',
  'no',
  'never',
  'if',
  'whether',
  'unless',
  'might',
  'could',
  'would',
  'should',
  'can',
  'may',
  'will',
  'i',
  'you',
  'we',
  'they',
  'he',
  'she',
  'to',
]);
/** Гасит приказ во всём предложении до него: сомнение и условие («может, возьмём опус»). */
const HEDGE: ReadonlySet<string> = new Set([
  'может',
  'наверное',
  'если',
  'maybe',
  'perhaps',
  'if',
  'unless',
  'whether',
]);
/** Английские слова, которые могут идти за моделью в приказе; другое слово — «the opus output». */
const EN_FOLLOW: ReadonlySet<string> = new Set([
  'for',
  'on',
  'now',
  'please',
  'and',
  'then',
  'instead',
  'here',
  'from',
  'again',
  'today',
  'model',
  'to',
  'as',
  'only',
  'too',
  'so',
  'until',
]);
/** Повелительные глаголы, с которыми «на опусе» — приказ: «на опусе сделай». */
const ON_IMPERATIVE: ReadonlySet<string> = new Set([
  'сделай',
  'делай',
  'почини',
  'исправь',
  'проверь',
  'напиши',
  'работай',
  'продолжай',
  'продолжи',
  'запусти',
  'реши',
  'ответь',
  'отвечай',
  'перепиши',
  'посмотри',
  'прогони',
  'собери',
  'давай',
]);
/** Падежи русского имени модели: им./вин., предл., твор., дат.; родительный («опуса») — нет. */
const RU_ENDINGS: readonly string[] = ['', 'е', 'ом', 'у'];

const fold = (s: string): string => s.toLowerCase().replace(/ё/g, 'е');

/** Чужой текст гасится пробелами той же длины: смещения фразы в исходном тексте сохраняются. */
const blank = (s: string): string => s.replace(/[^\n]/g, ' ');

const FOREIGN: readonly RegExp[] = [
  /```[\s\S]*?(?:```|$)/g,
  /~~~[\s\S]*?(?:~~~|$)/g,
  /`[^`\n]*`/g,
  /^[ \t]*>.*$/gm,
  /^(?: {4,}|\t).*$/gm,
  /«[^»]*»/g,
  /„[^“”]*[“”]/g,
  /“[^”]*”/g,
  /‘[^’\n]*’/g,
  /"[^"\n]*"/g,
  /(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu,
];

function ownText(text: string): string {
  let out = text;
  for (const re of FOREIGN) out = out.replace(re, blank);
  return out;
}

interface Token {
  norm: string;
  start: number;
  end: number;
  /** Часть предложения: растёт на запятой, двоеточии, тире, скобке. */
  part: number;
}

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const PART_BREAK = /[,;:—–()]/;

function tokensOf(sentence: string, offset: number): Token[] {
  let part = 0;
  let last = 0;
  return Array.from(sentence.matchAll(WORD), (m) => {
    if (PART_BREAK.test(sentence.slice(last, m.index))) part++;
    last = m.index + m[0].length;
    return {
      norm: fold(m[0]).replace(/['’]/g, ''),
      start: offset + m.index,
      end: offset + last,
      part,
    };
  });
}

const latin = (norm: string): boolean => /^[a-z0-9]+$/.test(norm);

/** Id модели по слову: латиница — имя целиком, кириллица — основа и падеж кроме родительного. */
function modelOf(norm: string, models: readonly string[]): string | null {
  for (const id of models)
    for (const stem of MODEL_WORD_NAMES[id] ?? [id]) {
      const s = fold(stem);
      if (latin(s) ? norm === s : RU_ENDINGS.some((e) => norm === s + e)) return id;
    }
  return null;
}

type Hit = { model: string; from: number; to: number };

/**
 * Номер версии сразу за именем семейства («Sonnet 5.5», «claude-sonnet-5-5», «sonnet v4.5», по
 * привычке «4.5»): числа через пробел, точку или дефис, первое — и с буквой «v». Модель — id
 * семейства (его текущая модель), номер не хранится; он только не ломает приказ. Отдаёт место
 * последнего числа версии или `j`.
 */
const VERSION_HEAD = /^v?\d+$/;
const VERSION_PART = /^\d+$/;

function versionEnd(text: string, tokens: readonly Token[], j: number): number {
  let k = j;
  while (
    tokens[k + 1] &&
    (k === j ? VERSION_HEAD : VERSION_PART).test(tokens[k + 1]!.norm) &&
    tokens[k + 1]!.part === tokens[j]!.part &&
    /^[\s.-]{1,2}$/.test(text.slice(tokens[k]!.end, tokens[k + 1]!.start))
  )
    k++;
  return k;
}

/** Модель на месте `j` годится целью: не «sonnet-like», за ней нет английского существительного. */
function targetAt(
  text: string,
  tokens: readonly Token[],
  j: number,
  models: readonly string[],
): string | null {
  const t = tokens[j];
  if (!t) return null;
  const model = modelOf(t.norm, models);
  if (!model) return null;
  // «sonnet-like» — не модель; «sonnet-v4.5» — модель с номером версии.
  const after = text.slice(t.end, t.end + 3);
  if (/^-\p{L}/u.test(after) && !/^-v\d/iu.test(after)) return null;
  const rest = tokens.slice(versionEnd(text, tokens, j) + 1).filter((n) => n.part === t.part);
  // Вторая модель в той же части — сравнение или выбор «или», а не приказ одной.
  if (rest.some((n) => modelOf(n.norm, Object.keys(MODEL_WORD_NAMES)))) return null;
  const next = rest[0];
  if (next && latin(next.norm) && !EN_FOLLOW.has(next.norm)) return null;
  return model;
}

/** Приказ не погашен: в его части нет `BLOCK`, во всём предложении до него — `HEDGE`. */
function free(tokens: readonly Token[], i: number): boolean {
  const own = tokens[i]!.part;
  for (let k = 0; k < i; k++) {
    const t = tokens[k]!;
    if (HEDGE.has(t.norm)) return false;
    if (t.part === own && BLOCK.has(t.norm)) return false;
  }
  return true;
}

function orderHit(
  text: string,
  tokens: readonly Token[],
  i: number,
  models: readonly string[],
): Hit | null {
  const order = tokens[i]!.norm;
  if (!ORDER_RU.has(order) && !ORDER_EN.has(order)) return null;
  let j = i + 1;
  while (j < tokens.length && j - i <= 3 && FILLER.has(tokens[j]!.norm)) j++;
  const model = targetAt(text, tokens, j, models);
  return model
    ? { model, from: tokens[i]!.start, to: tokens[versionEnd(text, tokens, j)]!.end }
    : null;
}

/** «на опусе» отдельной частью предложения или с повелительным глаголом за ней. */
function onHit(
  text: string,
  tokens: readonly Token[],
  i: number,
  models: readonly string[],
): Hit | null {
  const on = tokens[i]!;
  if (on.norm !== 'на' || tokens[i - 1]?.part === on.part) return null;
  const t = tokens[i + 1];
  if (!t || t.part !== on.part) return null;
  const model = targetAt(text, tokens, i + 1, models);
  if (!model) return null;
  const last = versionEnd(text, tokens, i + 1);
  const next = tokens[last + 1];
  const alone = !next || next.part !== on.part || next.norm === 'пожалуйста';
  return alone || ON_IMPERATIVE.has(next.norm)
    ? { model, from: on.start, to: tokens[last]!.end }
    : null;
}

function hitIn(text: string, tokens: readonly Token[], models: readonly string[]): Hit | null {
  for (let i = 0; i < tokens.length; i++) {
    if (!free(tokens, i)) continue;
    const hit = orderHit(text, tokens, i, models) ?? onHit(text, tokens, i, models);
    if (hit) return hit;
  }
  return null;
}

/**
 * Модель по словам человека; нет приказа — `null`. `models` — id реестра, которые разбор узнаёт
 * (по умолчанию все из `MODEL_WORD_NAMES`). Вызывать на тексте человека этого хода: текст тикета,
 * группы или собранный ядром модель за владельца не выбирает.
 */
export function recogniseModelWords(
  text: string,
  models: readonly string[] = Object.keys(MODEL_WORD_NAMES),
): ModelWords | null {
  const own = ownText(text);
  const hits: Hit[] = [];
  // Точка между цифрами («Sonnet 5.5») предложение не кончает.
  for (const m of own.matchAll(/(?:[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g)) {
    // Вопрос модель не выбирает: «Sonnet справится?», «может, возьмём опус?».
    if (m[0].includes('?')) continue;
    const hit = hitIn(own, tokensOf(m[0], m.index), models);
    if (hit) hits.push(hit);
  }
  if (hits.length === 0) return null;
  if (new Set(hits.map((h) => h.model)).size > 1) return null;
  const last = hits.at(-1)!;
  const phrase = text.slice(last.from, last.to);
  return phrase.length <= MODEL_WORDS_PHRASE_MAX ? { model: last.model, phrase } : null;
}

/**
 * Сверка слов команды (ядро): `held` — текст хода человека, который держит само ядро (запрос
 * задачи или последнее сообщение шагу), а не текст из тела команды. Фраза есть в нём, разбор
 * того же текста находит ту же фразу, и модель команды — та, что названа (id реестра или полное
 * имя с ним: `claude-sonnet-5-5`). Совпало — `null`, иначе причина отказа.
 */
export function modelWordsProblem(
  model: string,
  words: { phrase: string; text: string },
  held: string = words.text,
): string | null {
  if (!held.includes(words.phrase))
    return `words: the phrase "${words.phrase}" is not in the human's text`;
  const found = recogniseModelWords(held);
  if (!found) return `words: the human's text holds no order naming a model ("${words.phrase}")`;
  if (found.phrase !== words.phrase)
    return `words: the claim says "${words.phrase}", the human's text reads "${found.phrase}"`;
  if (!fold(model).includes(found.model))
    return `words: the order names ${found.model}, the command sets ${model}`;
  return null;
}
