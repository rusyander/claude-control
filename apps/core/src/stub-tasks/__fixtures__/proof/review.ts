import type { DryRef } from './dry-script.types.ts';
import type { ReviewExpectations, ReviewFinding } from './library/library.types.ts';

/**
 * Ревью задачи библиотеки (`kind: 'review'`, дорога `review-link`, этап 13 P3): эталон замечаний для
 * сухой модели-заглушки и сверка замечаний, которые сдал шаг ревью, с заложенными дефектами.
 * Сверка — правило README библиотеки: тот же файл, строка замечания внутри диапазона, хотя бы одно
 * ключевое слово (без регистра) в тексте. Чистые функции: их держит `review.test.ts`.
 */

/** Замечание шага ревью, как его сдаёт `step_done.findings`. */
export interface ReviewClaimed {
  file: string;
  line: number;
  severity: string;
  text: string;
}

export interface ReviewRow {
  id: string;
  severity: ReviewFinding['severity'];
  file: string;
  found: boolean;
}

/**
 * Замечания эталона ревью: то, что сдала бы исправная модель, — по замечанию на заложенный дефект,
 * первая строка его диапазона. `drop-ref` теряет первое замечание: прогон обязан покраснеть на его
 * пункте.
 */
export function reviewFindingsOf(
  expect: ReviewExpectations,
  sabotage: string | undefined,
): NonNullable<DryRef['findings']> {
  const all = expect.findings.map((f) => ({
    file: f.file,
    line: f.lines[0],
    severity: f.severity === 'blocking' ? ('blocking' as const) : ('minor' as const),
    text: f.what.slice(0, 2000),
  }));
  if (sabotage === undefined) return all;
  if (sabotage !== 'drop-ref') throw new Error(`unknown sabotage ${sabotage}: drop-ref`);
  if (all.length === 0) throw new Error('drop-ref: the review expects no finding');
  return all.slice(1);
}

const pathKey = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '');

/**
 * Части ключа: `a+b` — два слова сразу. `+` разделяет только между непустыми частями; ключ, у которого
 * часть пуста (`c++`, `+x`, `a++b`), — одно буквальное слово: иначе пустая часть входила бы в любой
 * текст и ключ `c++` засчитывал бы замечание про что угодно, где есть буква `c`.
 */
function keywordParts(key: string): string[] {
  const parts = key.split('+');
  return parts.some((p) => p === '') ? [key] : parts;
}

/**
 * Одно замечание покрывает заложенный дефект: файл, строка в диапазоне, ключевое слово. Ключ вида
 * `test+limit` требует оба слова: слишком общее слово («test») само не засчитывает замечание.
 */
export function covers(want: ReviewFinding, got: ReviewClaimed): boolean {
  if (pathKey(got.file) !== pathKey(want.file)) return false;
  if (got.line < want.lines[0] || got.line > want.lines[1]) return false;
  const text = got.text.toLowerCase();
  return want.keywords.some((k) =>
    keywordParts(k).every((part) => text.includes(part.toLowerCase())),
  );
}

/** Пункт на каждый заложенный дефект; `matched` — найдены все. */
export function matchReview(
  expect: ReviewExpectations,
  claimed: readonly ReviewClaimed[],
): { rows: ReviewRow[]; matched: boolean } {
  const rows = expect.findings.map((want) => ({
    id: want.id,
    severity: want.severity,
    file: want.file,
    found: claimed.some((got) => covers(want, got)),
  }));
  return { rows, matched: rows.length > 0 && rows.every((r) => r.found) };
}
