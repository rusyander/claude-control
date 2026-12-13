import { coveredBy } from './common.ts';
import { configCheck } from './config.ts';
import { docsCheck } from './docs.ts';
import type { KindCheckClass, KindCheckInput, KindClassId, KindOutcome } from './kinds.types.ts';
import { translationCheck } from './translation.ts';

/**
 * Классы проверки вида работы (этап 18, WP6, P227). Порядок — порядок выбора: перевод раньше
 * настройки (`i18n/en.json` — каталог, а не настройка), документы раньше настройки, как у видов
 * `decideRisk` (`conductor/classify/risk.ts`).
 */
export const KIND_CHECKS: readonly KindCheckClass[] = [translationCheck, docsCheck, configCheck];

/** Путь вне корня копии: `..` в любой части, абсолютный (`/x`, `\x`) или с буквой диска. Без регулярок. */
export function outsideRoot(path: string): boolean {
  const s = path.replaceAll('\\', '/');
  const letter = s.charCodeAt(0) | 0x20;
  const driveLetter = s[1] === ':' && letter >= 0x61 && letter <= 0x7a;
  return s.startsWith('/') || driveLetter || s.split('/').includes('..');
}

/**
 * Класс, чья проверка покрывает КАЖДЫЙ путь куска (свои пути и файлы спецификации); путь вне
 * всех классов или пустой набор — `null`: кусок не целиком одного вида, его принимает интерфейс.
 */
export function kindCheckFor(paths: readonly string[]): KindCheckClass | null {
  const real = paths.filter((p) => p.trim() !== '');
  if (real.length === 0) return null;
  // Путь с `..`, абсолютный или с буквой диска не принадлежит ни одному классу: `docs/../src/x.ts`
  // — файл кода, а не документ. Защита одна на оба вызова: договор плана и суд шага (F-154, F-163).
  if (real.some(outsideRoot)) return null;
  return KIND_CHECKS.find((c) => real.every((p) => coveredBy(p, c.globs))) ?? null;
}

/**
 * Развилка A8 этапа 18: вид работы (перевод, документы) можно понижать, только если его класс ловит
 * не меньше этой доли детерминированных порч библиотеки (`proof/library/v2/<id>/sabotage.json`;
 * мерит `library-kinds.test.ts`, без живых прогонов).
 */
export const LOWERABLE_RECALL = 0.7;

/**
 * Виды, чьё понижение измерено: у каждого в библиотеке доказательства есть задача с порчами и
 * полнота поимки не ниже `LOWERABLE_RECALL`. Класс вне списка (`config`) правку судит, но интерфейс
 * куска не заменяет: кусок без интерфейса остаётся реализацией. Новый класс в `KIND_CHECKS`
 * понижает только после записи сюда — вместе с задачей и порчами.
 */
export const LOWERABLE_KINDS: ReadonlySet<KindClassId> = new Set<KindClassId>([
  'translation',
  'docs',
]);

/** Класс куска, чей вид можно понижать (измерен); иначе `null` — даже если `kindCheckFor` класс нашёл. */
export function lowerableKindCheckFor(paths: readonly string[]): KindCheckClass | null {
  const cls = kindCheckFor(paths);
  return cls && LOWERABLE_KINDS.has(cls.id) ? cls : null;
}

/** Прогон класса куска над тронутыми файлами копии; класса нет — `null`. */
export function runKindCheck(paths: readonly string[], input: KindCheckInput): KindOutcome | null {
  return kindCheckFor(paths)?.run(input) ?? null;
}

export { DOCS_MAX_BYTES, slugOf } from './docs.ts';
export { placeholdersOf } from './translation.ts';
export { configCheck, docsCheck, translationCheck };
export type * from './kinds.types.ts';
