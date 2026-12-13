/**
 * Фасад классов проверки вида работы (этап 18, WP6, P227): перевод, документы, настройка — папка
 * `kinds/`. Вход над копией на диске — `copyKindInput`.
 */
export * from './kinds/index.ts';
export { copyKindInput } from './kinds/copy-input.ts';
export { baseViewOf } from './kinds/base-view.ts';
