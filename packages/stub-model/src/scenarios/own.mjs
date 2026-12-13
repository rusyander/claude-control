/**
 * Строка таблицы сценария по ключу — только собственные ключи: модель или метка шага
 * `constructor` не находит свойство прототипа. Один хелпер на сценарии делегирования и слияния.
 */
export const own = (table, key) => (table && Object.hasOwn(table, key) ? table[key] : undefined);
