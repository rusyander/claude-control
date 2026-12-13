export interface MultiPickOption {
  value: string;
  label: string;
}

/** Тексты выбора: общий компонент языка не знает, экран отдаёт их готовыми. */
export interface MultiPickTexts {
  /** Кнопка, открывающая список. */
  choose: string;
  /** Подпись поля поиска в списке. */
  search: string;
  /** Список пуст (или ничего не нашлось по поиску). */
  empty: string;
  loading: string;
  retry: string;
  /** Ничего не выбрано — строка вместо чипов. */
  none: string;
  /** Пункт «добавить своё значение» (свободный ввод). */
  add: (value: string) => string;
  /** Имя кнопки, убирающей чип. */
  remove: (label: string) => string;
}

export interface MultiPickProps {
  label: string;
  values: readonly string[];
  onChange: (values: string[]) => void;
  options: readonly MultiPickOption[];
  texts: MultiPickTexts;
  hint?: string;
  loading?: boolean;
  /** Почему список не прочитан — готовый текст; с `onRetry` рядом «Повторить». */
  problem?: string;
  onRetry?: () => void;
  /** Подпись «показаны не все» — список обрезан по потолку системы. */
  truncated?: string;
  /** Своё значение из поиска; `normalize` приводит его к форме, `null` — не принимается. */
  allowFree?: boolean;
  normalize?: (value: string) => string | null;
  /** Не больше стольких пунктов (предел схемы); дальше новые не отмечаются. */
  max?: number;
  onOpenChange?: (open: boolean) => void;
  onQueryChange?: (query: string) => void;
  disabled?: boolean;
  /** Выбор действует не сейчас (его заменяет другое поле) — причина под полем, вид приглушён. */
  dimmed?: string;
  /** Метка для проверок: `data-multi-pick`. */
  name?: string;
}
