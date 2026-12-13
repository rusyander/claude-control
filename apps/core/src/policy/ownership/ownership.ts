import { matchesAny, toSlashes } from '../../lib/glob/glob.ts';
import { cleanGlobs } from './clean-glob.ts';
import type { OwnershipDecision, SiblingUnit } from './ownership.types.ts';

/**
 * Владение единицы (06:64, 02:74, R:S2-08d) — один судья: изменённые файлы (дифф единицы от её
 * базы) против своих путей из `unit.created`. Свои пути — от корня копии (`rooted`): `src`
 * значит `<копия>/src`, не чужой `pkg/src`. Вне своих путей — `outside` с файлами: дирижёр пишет
 * `signal ownership`, следующий бриф их называет. Правку не откатывает и шаг не стопорит:
 * соседний файл часто правится, потому что иначе не собирается (панель, split-overlap).
 */

/** Сколько файлов называть в брифе: дальше — число, бриф не раздувается чужим списком. */
const BRIEF_FILES_MAX = 20;

export function decideOwnership(
  owned: readonly string[],
  changed: readonly string[],
  foldCase = false,
): OwnershipDecision {
  const masks = cleanGlobs(owned);
  const outside = changed.filter((f) => !matchesAny(toSlashes(f), masks, foldCase, 'rooted'));
  if (outside.length === 0)
    return {
      verdict: 'inside',
      outside: [],
      reasons: [`${changed.length} changed files inside owned paths`],
    };
  return {
    verdict: 'outside',
    outside,
    reasons: [`${outside.length} of ${changed.length} changed files outside owned paths`],
  };
}

/** Список, урезанный до `max` (по умолчанию `BRIEF_FILES_MAX`): дальше — число. */
function capped(items: readonly string[], max = BRIEF_FILES_MAX): string {
  const shown = items.slice(0, max);
  const more = items.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

/**
 * Сколько путей соседа называть, пока раздел не влезет в свою корзину: каждый шаг короче, на нуле —
 * только число путей. Эталон этапа 13 ts-l-03: деление с соседями по десятку путей переполнило
 * бриф разведки, и единица упала на первом ходе.
 */
const SIBLING_PATH_STEPS = [BRIEF_FILES_MAX, 8, 3, 1, 0] as const;

const CUT_NOTE =
  'Lists of other units are cut for room; the core still judges findings and requirements against their full paths.';

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

const ORDER_TEXT: Record<SiblingUnit['order'], string> = {
  before: 'runs before this unit',
  after: 'runs after this unit',
  parallel: 'runs in parallel with this unit',
};

/**
 * Текст раздела брифа «владение»: свои пути единицы, если были — файлы вне них, и (единица
 * деления) остальные единицы того же деления с их путями и порядком. Настоящий прогон этапа 13
 * be-m-01: ревью единицы моделей подняло блокирующие находки и новые требования по файлам
 * контракта и миграции, отданным соседним единицам, и правка сделала их работу второй раз —
 * бриф называл только свои пути. Владение живёт в `policy`, бриф — у дирижёра: здесь только
 * текст, раздел собирает обвязка зоны.
 *
 * `maxBytes` — место раздела в его корзине: соседи урезаются по шагам (меньше путей, потом только
 * число путей, потом хвост единиц числом) с названной обрезкой. Свои пути и файлы вне них не
 * режутся никогда: не влезают они сами — сборка брифа честно отказывает.
 */
export function ownershipBrief(
  owned: readonly string[],
  outside: readonly string[],
  siblings: readonly SiblingUnit[] = [],
  maxBytes = Number.POSITIVE_INFINITY,
): string {
  const head = [`Owned paths of this unit: ${owned.join(', ')}.`];
  if (outside.length > 0) {
    head.push(
      `Edited outside owned paths: ${capped(outside)}.`,
      'Keep further edits inside owned paths; another unit may own these files.',
    );
  }
  if (siblings.length === 0) return head.join('\n');
  for (const cap of SIBLING_PATH_STEPS) {
    const text = withSiblings(head, siblings, cap, siblings.length);
    if (bytesOf(text) <= maxBytes) return text;
  }
  for (let shown = siblings.length - 1; shown > 0; shown--) {
    const text = withSiblings(head, siblings, 0, shown);
    if (bytesOf(text) <= maxBytes) return text;
  }
  return withSiblings(head, siblings, 0, 0);
}

/** Раздел с первыми `shown` соседями, у каждого — не больше `cap` путей; обрезка названа. */
function withSiblings(
  head: readonly string[],
  siblings: readonly SiblingUnit[],
  cap: number,
  shown: number,
): string {
  const lines = [...head, 'Other units of this split:'];
  let cut = shown < siblings.length;
  for (const u of siblings.slice(0, shown)) {
    let what: string;
    if (u.integration) what = 'merges every unit and checks the whole change';
    else if (u.ownedPaths.length === 0) what = 'owns (no paths named)';
    else if (cap === 0) what = `owns ${u.ownedPaths.length} path(s), not listed for room`;
    else what = `owns ${capped(u.ownedPaths, cap)}`;
    // Обычный предел списка (`BRIEF_FILES_MAX`) — не обрезка ради места: его «+N more» говорит сам.
    if (!u.integration && cap < BRIEF_FILES_MAX && u.ownedPaths.length > cap) cut = true;
    lines.push(`- ${u.name} (role ${u.role ?? 'unspecified'}, ${ORDER_TEXT[u.order]}): ${what}.`);
  }
  if (shown < siblings.length)
    lines.push(`- (+${siblings.length - shown} more units of this split, not listed for room)`);
  lines.push(
    "Work owned by those units is not this unit's: never a blocking finding here, never a new requirement of this unit; the integration unit checks the whole.",
  );
  if (cut) lines.push(CUT_NOTE);
  return lines.join('\n');
}

/**
 * Файл чужой единицы того же деления: не в своих путях и в путях хотя бы одной соседней (тот же
 * суд, что `decideOwnership`: маски от корня копии). Пустой файл и файл ничей — не чужой.
 */
export function ownedBySibling(
  file: string,
  owned: readonly string[],
  siblings: readonly (readonly string[])[],
  foldCase = false,
): boolean {
  const path = toSlashes(file.trim());
  if (path === '' || matchesAny(path, cleanGlobs(owned), foldCase, 'rooted')) return false;
  return siblings.some((paths) => matchesAny(path, cleanGlobs(paths), foldCase, 'rooted'));
}

const LEAD_TRIM: ReadonlySet<string> = new Set(['`', "'", '"', '(', '[', '<', '{', '*']);
const TAIL_TRIM: ReadonlySet<string> = new Set([
  ...['`', "'", '"', ')', ']', '>', '}', '*'],
  ...[',', ';', ':', '.', '!', '?', '…'],
]);
const WORD_BREAKS: ReadonlySet<string> = new Set([' ', '\n', '\r', '\t']);
const EXT_MAX = 8;

const isLetter = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
const isAlnum = (ch: string): boolean => isLetter(ch) || (ch >= '0' && ch <= '9');

/** Хвост после последней точки похож на расширение файла: 1–8 букв и цифр, хотя бы одна буква. */
function hasExtension(token: string): boolean {
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return false;
  const ext = [...token.slice(dot + 1)];
  return ext.length <= EXT_MAX && ext.every(isAlnum) && ext.some(isLetter);
}

const LINE_REF: ReadonlySet<string> = new Set([...'0123456789,-']);

/**
 * Без ссылки на строки (`sqlstore.go:19,23,64`, `item.go:18`): так модель цитирует файлы в
 * требованиях (be-m-01 R11, R13). Диск Windows (`C:/…`) — не ссылка: после `:` идёт `/`.
 */
function withoutLineRef(token: string): string {
  const colon = token.indexOf(':');
  if (colon <= 0 || colon === token.length - 1) return token;
  return [...token.slice(colon + 1)].every((ch) => LINE_REF.has(ch))
    ? token.slice(0, colon)
    : token;
}

/** Слова текста: разрывы — пробелы и переводы строк. */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  let word = '';
  for (const ch of text) {
    if (!WORD_BREAKS.has(ch)) word += ch;
    else if (word !== '') {
      out.push(word);
      word = '';
    }
  }
  if (word !== '') out.push(word);
  return out;
}

/**
 * Слова текста, похожие на пути репозитория: с `/` или с расширением файла, без обрамляющих
 * кавычек, скобок и знаков препинания; адреса (`://`) — не пути. Разбор машинного синтаксиса
 * пути посимвольно (P32: в модулях решений нет регулярных выражений).
 */
export function pathsNamedIn(text: string): string[] {
  const out: string[] = [];
  for (const raw of wordsOf(text)) {
    let from = 0;
    let to = raw.length;
    while (from < to && LEAD_TRIM.has(raw[from] as string)) from += 1;
    while (to > from && TAIL_TRIM.has(raw[to - 1] as string)) to -= 1;
    const token = withoutLineRef(toSlashes(raw.slice(from, to)));
    if (token === '' || token.includes('://')) continue;
    if (token.includes('/') || hasExtension(token)) out.push(token);
  }
  return out;
}

/** Текст называет хотя бы один путь из `paths` (маски от корня копии, как у суда владения). */
export function namesAnyOf(text: string, paths: readonly string[], foldCase = false): boolean {
  if (paths.length === 0) return false;
  const masks = cleanGlobs(paths);
  return pathsNamedIn(text).some((p) => matchesAny(p, masks, foldCase, 'rooted'));
}

/**
 * Текст называет работу только соседних единиц: хотя бы один путь из их путей и ни одного из
 * своих. Путей нет — `false` (осторожно: такое требование остаётся у единицы).
 */
export function namesOnlySiblingPaths(
  text: string,
  owned: readonly string[],
  siblings: readonly (readonly string[])[],
  foldCase = false,
): boolean {
  const paths = pathsNamedIn(text);
  const masks = cleanGlobs(owned);
  if (paths.some((p) => matchesAny(p, masks, foldCase, 'rooted'))) return false;
  return paths.some((p) => ownedBySibling(p, owned, siblings, foldCase));
}

/**
 * Ступень L2 работы делегата (этап 18, §3.5): у куска, отданного делегату, правка вне своих путей
 * — не сигнал, а отказ шага до ревью (ревью на чужом объёме не тратится). Красная ступень ведёт к
 * повтору на D (`delegated-failure`). Не делегат — `null`, прежнее правило: сигнал без отказа.
 */
export function delegatedScopeRefusal(
  delegated: boolean,
  verdict: OwnershipDecision,
): { code: 'delegated-scope'; reason: string } | null {
  if (!delegated || verdict.verdict !== 'outside') return null;
  return {
    code: 'delegated-scope',
    reason: `delegated piece edited outside its paths (L2): ${verdict.outside.slice(0, BRIEF_FILES_MAX).join(', ')}`,
  };
}
