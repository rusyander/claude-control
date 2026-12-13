import type { MultiPickOption } from './multi-pick.types';

/** Пункты по поиску: подстрока в имени или значении, без учёта регистра; пустой поиск — все. */
export function filterOptions(
  options: readonly MultiPickOption[],
  query: string,
): MultiPickOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q),
  );
}

/** Отметить или снять пункт; на пределе новый пункт не добавляется, снять можно всегда. */
export function toggleValue(values: readonly string[], value: string, max?: number): string[] {
  if (values.includes(value)) return values.filter((v) => v !== value);
  if (max !== undefined && values.length >= max) return [...values];
  return [...values, value];
}

/**
 * Своё значение из поиска: приведённое к форме, ещё не в списке и не выбранное. Пусто, не
 * прошло `normalize` или совпало с пунктом — `null` (тогда пункта «добавить» нет).
 */
export function freeCandidate(
  query: string,
  options: readonly MultiPickOption[],
  values: readonly string[],
  normalize: (value: string) => string | null = (v) => v,
): string | null {
  const raw = query.trim();
  if (!raw) return null;
  const value = normalize(raw);
  if (!value) return null;
  if (values.includes(value) || options.some((o) => o.value === value)) return null;
  return value;
}

/**
 * Tab с края открытого списка закрывает его (шаблон combobox), фокус возвращается на кнопку выбора.
 * Список вынесен в портал вне окна: без этого Tab уходил за окно, ловушка фокуса окна возвращала его
 * в поиск, и с клавиатуры из выбора было не выйти. `count` — элементов с фокусом в списке, `index` —
 * номер элемента с фокусом среди них (-1 — фокус не в списке).
 */
export function tabLeavesList(count: number, index: number, backwards: boolean): boolean {
  if (index < 0 || count === 0) return false;
  return backwards ? index === 0 : index === count - 1;
}
