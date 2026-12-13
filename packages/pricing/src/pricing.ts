import type { ModelPricing, PricingEntry } from '@agentdeck/contracts';

/**
 * Тарифы API за миллион токенов — нужны, чтобы перевести потраченные токены
 * в понятную величину.
 *
 * ВАЖНО: при подписке деньги за токены не списываются, лимиты считаются иначе.
 * Поэтому цифра стоимости — справочная: «столько же работы через API стоило бы
 * вот столько». Интерфейс обязан подписывать её как оценку, а не как счёт.
 *
 * Прайс меняется, а зашитые в код цифры устаревают молча — и это не гипотеза:
 * таблица из трёх строк (opus/sonnet/haiku) считала opus по $15/$75, тогда как
 * Opus 4.8 стоит $5/$25, то есть завышала втрое. Поэтому настоящий прайс
 * подтягивается с сайта Anthropic (панель, `domains/analytics/pricing-source.ts`), а таблица ниже —
 * запасной вариант на случай, когда сети нет.
 *
 * Сам тариф (`ModelPricing`) и строка прайса (`PricingEntry`) описаны в контракте
 * (`packages/contracts/src/app-settings.ts`) — здесь они переэкспортируются, чтобы
 * не держать вторую копию тех же полей.
 *
 * `cacheWrite1h` (часовая запись кэша) пуст у строки ПРАЙСА — ставка выводится из
 * пятиминутной по {@link LONG_CACHE_RATIO}, это опубликованное правило, а не
 * догадка. Пусто у СВОЕЙ цены из настроек — берётся введённая пятиминутная как
 * есть, см. {@link withOwnLongCacheRate}.
 */
export type { ModelPricing, PricingEntry };

/**
 * Во сколько раз часовая запись кэша дороже пятиминутной. Обе ставки прайса —
 * доли базового входа: 1.25× за 5 минут и 2× за час, отсюда 1.6. На встроенной
 * таблице это соотношение выполняется точно (opus 4.8: 6.25 → 10), поэтому
 * вывод по множителю не выдумывает цену, а повторяет опубликованное правило.
 */
const LONG_CACHE_RATIO = 2 / 1.25;

/**
 * Часовая ставка строки ПРАЙСА: своя, если источник её дал, иначе выведенная из
 * пятиминутной. Округление снимает двоичный мусор (6.25 × 1.6 = 10.000000000000002),
 * который иначе вылезал бы в таблице настроек как «$10.00» вместо «$10».
 */
export function longCacheRate(price: ModelPricing): number {
  if (price.cacheWrite1h !== undefined) return price.cacheWrite1h;
  return Math.round(price.cacheWrite * LONG_CACHE_RATIO * 1e6) / 1e6;
}

/**
 * Часовая ставка СВОЕЙ цены пользователя. Множитель здесь запрещён: цена задана
 * руками и означает ровно то, что введено. Пока часовое поле не существовало,
 * `estimateCost` домножал введённую пятиминутную на 1.6 — набранные $6.25
 * превращались в $10 (+59.6 % на реальных транскриптах, где часовым кэшем
 * записано 99 % объёма), и ни одно поле интерфейса этого не показывало.
 * Не знаем часовую — берём введённую как есть, а не придумываем.
 */
export function withOwnLongCacheRate(price: ModelPricing): ModelPricing {
  return price.cacheWrite1h === undefined ? { ...price, cacheWrite1h: price.cacheWrite } : price;
}

/** Откуда взят прайс и когда. Панель показывает это рядом с ценами. */
export interface PricingSnapshot {
  entries: PricingEntry[];
  source: 'anthropic' | 'built-in';
  /** Когда прайс получен (ISO). У встроенного — дата сборки таблицы. */
  fetchedAt: string;
  /** Адрес источника — чтобы было видно, чему верить. */
  url?: string;
}

/** Дата, на которую собрана запасная таблица. */
const BUILT_IN_AT = '2026-11-15T00:00:00.000Z';

/** Граница ступени Haiku 5.5 по размеру одного запроса. */
const HAIKU_TIER = 100_000;

/**
 * Запасной прайс — снимок официальной таблицы на {@link BUILT_IN_AT}.
 * Используется, пока не получен свежий: без сети панель всё равно считает,
 * просто по ценам на день сборки.
 */
export const BUILT_IN_ENTRIES: PricingEntry[] = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', price: p(8, 40, 0.2, 10) },
  { id: 'claude-mythos-5-2', label: 'Claude Mythos 5.2', price: p(8, 40, 0.2, 10) },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', price: p(10, 50, 0.25, 12.5) },
  { id: 'claude-mythos-5-1', label: 'Claude Mythos 5.1', price: p(10, 50, 0.25, 12.5) },
  { id: 'claude-fable-5', label: 'Claude Fable 5', price: p(10, 50, 1, 12.5) },
  { id: 'claude-mythos-5', label: 'Claude Mythos 5', price: p(10, 50, 1, 12.5) },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', price: p(4, 20, 0.2, 5) },
  { id: 'claude-opus-5', label: 'Claude Opus 5', price: p(5, 25, 0.5, 6.25) },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', price: p(5, 25, 0.5, 6.25) },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', price: p(5, 25, 0.5, 6.25) },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', price: p(5, 25, 0.5, 6.25) },
  { id: 'claude-opus-4-5', label: 'Claude Opus 4.5', price: p(5, 25, 0.5, 6.25) },
  { id: 'claude-opus-4-1', label: 'Claude Opus 4.1', price: p(15, 75, 1.5, 18.75) },
  { id: 'claude-opus-4', label: 'Claude Opus 4', price: p(15, 75, 1.5, 18.75) },
  // Старое имя `claude-3-opus-…` без своей строки уходило в семейство и считалось
  // по цене нынешнего Opus — втрое дешевле настоящей.
  { id: 'claude-opus-3', label: 'Claude Opus 3', price: p(15, 75, 1.5, 18.75) },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', price: p(2, 10, 0.1, 2.5) },
  // Объявленный подъём Sonnet 5 до $3/$15 с 01.09.2026 отменён: вводная цена
  // стала постоянной, поэтому строка одна и без срока.
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', price: p(2, 10, 0.2, 2.5) },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', price: p(3, 15, 0.3, 3.75) },
  { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', price: p(3, 15, 0.3, 3.75) },
  { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', price: p(3, 15, 0.3, 3.75) },
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    price: p(0.1, 0.5, 0.01, 0.125),
    promptUpTo: HAIKU_TIER,
  },
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    price: p(0.5, 2.5, 0.05, 0.625),
    promptAbove: HAIKU_TIER,
  },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', price: p(1, 5, 0.1, 1.25) },
  { id: 'claude-haiku-3-5', label: 'Claude Haiku 3.5', price: p(0.8, 4, 0.08, 1) },
];

export const BUILT_IN_SNAPSHOT: PricingSnapshot = {
  entries: BUILT_IN_ENTRIES,
  source: 'built-in',
  fetchedAt: BUILT_IN_AT,
};

/** Короткая запись строки прайса — таблица выше и так плотная. */
function p(input: number, output: number, cacheRead: number, cacheWrite: number): ModelPricing {
  return { input, output, cacheRead, cacheWrite };
}

/**
 * Ставка для модели, о которой в прайсе ничего нет. Взяты стандартные цены
 * Sonnet: середина линейки — ошибка в обе стороны выходит наименьшей.
 */
const FALLBACK: ModelPricing = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** Семейства моделей — по ним идёт откат, когда точная версия не опознана. */
const FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'] as const;

/**
 * Имя модели к виду, пригодному для сравнения: нижний регистр, всё лишнее —
 * в дефисы. Так `claude-opus-5-5[1m]` и `claude-opus-5-5-20260101` одинаково
 * приводятся к строке, содержащей `claude-opus-5-5`.
 */
function normalize(model: string): string {
  return model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Старое написание имени: `claude-haiku-3-5` ↔ `claude-3-5-haiku`. До Claude 4
 * версия шла перед семейством, и без этой пары транскрипты тех лет не находили
 * бы свою строку прайса и считались бы по цене актуальной модели семейства.
 */
function legacyId(id: string): string | undefined {
  const match = /^claude-([a-z]+)-([\d-]+)$/.exec(id);
  return match ? `claude-${match[2]}-${match[1]}` : undefined;
}

/** Версия модели числом — чтобы выбрать самую свежую в семействе. */
function version(id: string): number {
  const digits = id.replace(/^claude-/, '').replace(/[a-z]+/g, '');
  const parts = digits.split('-').filter(Boolean);
  return Number(`${parts[0] ?? 0}.${parts[1] ?? 0}`);
}

/** Строки прайса, действующие на указанный момент. */
function activeAt(entries: PricingEntry[], at: number): PricingEntry[] {
  return entries.filter((entry) => {
    // Дату сравниваем как границу суток: `until: '2026-08-31'` означает
    // «включительно», а не «до полуночи 31-го».
    //
    // Границы — именно UTC (в отличие от byDay-группировки в scanner.ts, которая
    // локальная). Это осознанно: `from`/`until` — это даты смены цены из графика
    // Anthropic, единого для всех часовых поясов, а не «полночь у пользователя».
    // Привязка к UTC делает переключение цены детерминированным и независимым от
    // пояса панели; на итоговую стоимость это не влияет — она считается по
    // абсолютному моменту записи (`at`), а не по локальной дате. Смена цены может
    // разойтись с локальной полуночью пользователя максимум на ~половину суток,
    // что для справочной («сколько стоило бы через API») оценки допустимо.
    if (entry.from && at < Date.parse(`${entry.from}T00:00:00.000Z`)) return false;
    if (entry.until && at > Date.parse(`${entry.until}T23:59:59.999Z`)) return false;
    return true;
  });
}

/**
 * Строки прайса, подходящие запросу такого размера. Размер известен — остаются
 * строки, в границы которых он попадает. Неизвестен (сумма за шаг конвейера,
 * разница счётчиков) — строки «больше N» отпадают: сумма многих коротких
 * запросов не делает каждый из них длинным, и дорогая ступень завысила бы счёт.
 */
function fitsPrompt(entries: PricingEntry[], promptTokens: number | undefined): PricingEntry[] {
  return entries.filter((entry) => {
    if (promptTokens === undefined) return entry.promptAbove === undefined;
    if (entry.promptUpTo !== undefined && promptTokens > entry.promptUpTo) return false;
    if (entry.promptAbove !== undefined && promptTokens <= entry.promptAbove) return false;
    return true;
  });
}

/**
 * Размер ОДНОГО запроса для ступени цены: всё, что ушло модели на вход, —
 * свежий вход, прочитанный и записанный кэш.
 */
export function promptTokensOf(tokens: {
  input: number;
  cacheRead: number;
  cacheCreation: number;
}): number {
  return tokens.input + tokens.cacheRead + tokens.cacheCreation;
}

/**
 * Строка прайса для модели: сначала точная версия — идентификатор строки входит
 * в имя целиком ({@link containsId}), затем — самая свежая модель того же семейства.
 *
 * `promptTokens` — размер одного запроса для строк со ступенью
 * (`promptUpTo`/`promptAbove`); без него берётся базовая ступень.
 */
export function findEntry(
  model: string,
  entries: PricingEntry[],
  at: number = Date.now(),
  promptTokens?: number,
): PricingEntry | undefined {
  const name = normalize(model);
  if (!name) return undefined;

  const candidates = fitsPrompt(activeAt(entries, at), promptTokens);

  const exact = candidates.find(
    (entry) => containsId(name, entry.id) || includesLegacy(name, entry.id),
  );
  if (exact) return exact;

  const family = FAMILIES.find((item) => name.includes(item));
  if (!family) return undefined;

  return candidates
    .filter((entry) => entry.id.includes(family))
    .sort((a, b) => version(b.id) - version(a.id))[0];
}

function includesLegacy(name: string, id: string): boolean {
  const legacy = legacyId(id);
  return legacy !== undefined && containsId(name, legacy);
}

/**
 * Идентификатор строки входит в имя модели ЦЕЛИКОМ — как отдельные части через
 * дефис, а не подстрокой. Простой поиск подстроки отдавал `claude-fable-5[1m]`
 * (после приведения `claude-fable-5-1m`) строке Fable 5.1, а дату выхода
 * `claude-fable-5-20260301` — строке Fable 5.2: другие цены у той же модели.
 *
 * После идентификатора допустим конец имени или часть, которая не продолжает
 * номер версии: буквы (`1m` окна контекста, `latest`, `v1`), дата выхода из
 * восьми цифр или `0` (псевдоним `claude-opus-4-0` = Opus 4). Иные одни цифры —
 * это следующая часть версии (`-1` у 5.1), и строка не подходит.
 */
function containsId(name: string, id: string): boolean {
  for (let at = name.indexOf(id); at !== -1; at = name.indexOf(id, at + 1)) {
    if (at > 0 && name[at - 1] !== '-') continue;
    const rest = name.slice(at + id.length);
    if (rest === '') return true;
    if (rest[0] !== '-') continue;
    const part = rest.slice(1).split('-')[0] ?? '';
    if (!/^\d+$/.test(part) || part.length === 8 || part === '0') return true;
  }
  return false;
}

export interface PricingLookup {
  /**
   * Свои цены из настроек: фрагмент имени модели → цена. Перебивают прайс —
   * пользователь мог договориться о своих условиях либо считать по-своему.
   */
  overrides?: Record<string, ModelPricing>;
  /**
   * Цены, опубликованные шлюзом в его каталоге: ТОЧНЫЙ идентификатор модели (в
   * нижнем регистре) → цена. Не фрагмент: шлюз назвал цену своей модели, и
   * соседняя модель с похожим именем стоит другого. Точнее прайса Anthropic
   * (шлюз берёт деньги по своей цене), но слабее своих цен человека.
   */
  declared?: Record<string, ModelPricing>;
  /** Прайс, по которому считаем. Пусто — запасная встроенная таблица. */
  entries?: PricingEntry[];
  /**
   * Момент, на который берётся цена. Важен для строк со сроком (`from`/`until`):
   * цена, сменившаяся по расписанию, считается для старой записи по старой
   * ставке. Так было объявлено для Sonnet 5 (подъём с 01.09.2026, потом
   * отменён) — механизм остался для следующих таких смен.
   */
  at?: number;
  /**
   * Размер ОДНОГО запроса ({@link promptTokensOf}) — для ступенчатых строк
   * (Haiku 5.5 дороже на запросах больше 100 тыс. токенов). Передаёт только тот,
   * кто считает один вызов API; сумма за ход или шаг его не передаёт и получает
   * базовую ступень.
   */
  promptTokens?: number;
}

/**
 * Тариф модели, если он ИЗВЕСТЕН. Порядок: свои цены из настроек → цена из
 * каталога шлюза → прайс → запасная таблица; не нашлось — `undefined`, без запасной ставки.
 *
 * Отдельно от {@link getPricing} ради тех, кому запасная ставка вредна. Расход
 * через контур — как раз такой случай: модели компании в прайсе Anthropic нет и
 * быть не может, и посчитанные по «неизвестной модели» деньги выглядели бы на
 * экране обычной суммой, ничем не отличаясь от настоящей.
 */
export function findPricing(model: string, lookup: PricingLookup = {}): ModelPricing | undefined {
  const name = model.toLowerCase();

  // При нескольких подходящих фрагментах побеждает самый длинный (самый точный),
  // как и в findEntry по id: для overrides {opus, 'claude-opus-5-5'} и модели
  // claude-opus-5-5 берём цену точного 'claude-opus-5-5', а не общего 'opus'.
  // Порядок ключей объекта на выбор не влияет.
  const own = Object.entries(lookup.overrides ?? {})
    .filter(([fragment]) => name.includes(fragment.toLowerCase()))
    .sort((a, b) => b[0].length - a[0].length)[0];
  if (own) return withOwnLongCacheRate(own[1]);

  const declared = lookup.declared?.[name];
  if (declared) return declared;

  const entries = lookup.entries ?? BUILT_IN_ENTRIES;
  return findEntry(model, entries, lookup.at, lookup.promptTokens)?.price;
}

/**
 * Тариф модели. Порядок: свои цены из настроек → прайс → запасная таблица →
 * ставка для неизвестной модели.
 */
export function getPricing(model: string, lookup: PricingLookup = {}): ModelPricing {
  return findPricing(model, lookup) ?? FALLBACK;
}

/**
 * Деньги по ГОТОВОМУ тарифу. Отдельно от {@link estimateCost} для тех, кто уже
 * решил, известна ли модель: сама формула у обоих одна, и второй её копии быть
 * не должно.
 */
export function costOf(
  price: ModelPricing,
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    cacheCreation1h?: number;
  },
): number {
  const perMillion = 1_000_000;

  // Долю зажимаем в границы целого: транскрипт пишет не панель, и рассогласование
  // полей usage не должно давать отрицательную стоимость.
  const long = Math.min(Math.max(tokens.cacheCreation1h ?? 0, 0), tokens.cacheCreation);
  const short = tokens.cacheCreation - long;
  // getPricing уже проставил часовую ставку своей цене (как введена), поэтому
  // множитель ниже достаётся только строкам прайса без часовой колонки.
  const longRate = longCacheRate(price);

  return (
    (tokens.input * price.input) / perMillion +
    (tokens.output * price.output) / perMillion +
    (tokens.cacheRead * price.cacheRead) / perMillion +
    (short * price.cacheWrite) / perMillion +
    (long * longRate) / perMillion
  );
}

/**
 * Цена ОДНОГО шага модели в ленте чата; undefined — цены нет.
 *
 * Отличие от {@link estimateCost}: запасная ставка Sonnet достаётся только модели
 * Claude, которой ещё нет в прайсе. Чужая модель без известной цены — локальная
 * Qwen через Ollama, модель контура — цены не получает: живой прогон 08.10 показал
 * «$0.0814» у ответа локальной Qwen, которая не стоит ничего. Выдуманная цена у
 * каждого шага хуже пустой (контракт: пусто — считать не по чему).
 */
export function estimateStepCost(
  model: string,
  tokens: Parameters<typeof estimateCost>[1],
  lookup: PricingLookup = {},
): number | undefined {
  // Прайс и запасная ставка — только у имени Claude: прайс ищет семейство
  // подстрокой, и дистиллят `…Qwen3-14B-Claude-Sonnet…` получил бы цену Sonnet.
  // Свои цены человека из настроек действуют для любой модели.
  const claude = isClaudeModelName(model);
  const known = findPricing(model, claude ? lookup : { ...lookup, entries: [] });
  if (known) return costOf(known, tokens);
  return claude ? costOf(FALLBACK, tokens) : undefined;
}

/**
 * Имя модели Claude: `claude-…`, псевдоним CLI (`opus`, `sonnet[1m]`, `opusplan`)
 * или то же за приставкой облака (`us.anthropic.claude-…`, `anthropic/claude-…`).
 * Слово семейства в середине чужого тега Claude не делает.
 */
function isClaudeModelName(model: string): boolean {
  const name = model.toLowerCase().replace(/^([a-z]{2,6}\.)?anthropic[./]/, '');
  return name.startsWith('claude') || FAMILIES.some((family) => name.startsWith(family));
}

export function estimateCost(
  model: string,
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    /**
     * Сколько из `cacheCreation` записано в ЧАСОВОЙ кэш. Это доля, а не
     * слагаемое: общий объём записи остаётся в `cacheCreation`, здесь — та его
     * часть, что тарифицируется по дорогой ставке.
     */
    cacheCreation1h?: number;
  },
  lookup: PricingLookup = {},
): number {
  return costOf(getPricing(model, lookup), tokens);
}

/** Множитель модели, о которой прайс ничего не знает, — выше Opus 5.5 (4): с запасом вверх. */
export const UNKNOWN_FACTOR = 5;
/** Имя модели → множитель: вызовов сотни в минуту, а поиск по прайсу сортирует его. */
const factors = new Map<string, number>();

/**
 * Множитель модели в окне подписки — цена входа её ВЕРСИИ за миллион по встроенному прайсу
 * (Opus 5.5 4, Sonnet 5.5 2, Haiku 5.5 0,1, Fable 5.2 8; прошлые версии — по своим строкам).
 * Без размера запроса: у ступенчатой строки (Haiku 5.5) — базовая ступень. По версии, не по
 * семейству: прошлые Opus дороже нынешнего почти вчетверо, и один множитель на семейство
 * занижал бы старые вызовы. Неизвестная (нет поля, чужое имя) считается с запасом выше Opus:
 * недооценка опаснее переоценки — сигнал «жжёт» молчал бы. Одна копия на панель (вес окна)
 * и ядро (взвешенная цена шага): две разошлись бы.
 */
export function modelFactor(model: string | null | undefined): number {
  const name = (model ?? '').toLowerCase();
  const known = factors.get(name);
  if (known !== undefined) return known;
  const factor =
    (name ? findEntry(name, BUILT_IN_ENTRIES)?.price.input : undefined) ?? UNKNOWN_FACTOR;
  factors.set(name, factor);
  return factor;
}
