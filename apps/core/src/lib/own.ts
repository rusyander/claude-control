/**
 * Поиск в таблице-литерале по ключу, пришедшему снаружи (слово из команды модели, имя из ответа CLI,
 * файл проекта, текст коммита). У обычного объекта есть `Object.prototype`: `TABLE['constructor']`,
 * `TABLE['__proto__']`, `TABLE['toString']` — не `undefined`, а функция или прототип (ts-s-04:
 * `PAIRS['__proto__']?.includes` бросил TypeError, и задача встала). Своя запись — единственная.
 */
export function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Есть ли у таблицы своя запись под ключом (вместо `key in table`, которое видит и прототип). */
export function hasOwnKey(table: object, key: string): boolean {
  return Object.hasOwn(table, key);
}
