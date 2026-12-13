/**
 * Параллельная выкладка дерева копии (`checkout.workers`): `worktree add` пишет файлы не в один
 * поток, а пачкой процессов `git checkout--worker`. Дерево то же самое (те же байты, те же концы
 * строк по `.gitattributes`). Файлы с фильтром (smudge, LFS) git сам выкладывает по одному, порог
 * `checkout.thresholdForParallelism` (100 файлов) оставлен его собственным — маленькие
 * репозитории идут как раньше.
 *
 * Ключ уходит аргументом запуска (`-c`), а не записью в конфиг: репозиторий проекта не наш,
 * чтобы его настраивать. Одно место на всё ядро — копия задачи, отделённая копия ревизии.
 */

/** Выключатель: `1` — выкладка в один поток, ровно как до параллельной; `0` — по процессу на ядро. */
export const CHECKOUT_WORKERS_ENV = 'AGENTDECK_CHECKOUT_WORKERS';

/**
 * Восемь процессов. Замер 16.11 на 13,5 тыс. файлов (git 2.55, 32 логических ядра, фон 62–69 %
 * загрузки, по одному прогону): 1 — 24,0 с, 4 — 6,6 с, 8 — 4,6 с, 0 (32 процесса) — 4,6 с; три
 * копии разом: 1 — 21,6 с, 8 — 9,9 с. 8 и 0 в пределах шума — берётся меньшее: три копии разом
 * при `0` запускали бы 96 процессов без выигрыша.
 */
const DEFAULT_WORKERS = 8;

/**
 * Число процессов выкладки из окружения. Непонятное значение (не целое, отрицательное) —
 * умолчание: опечатка в переменной не должна ни ронять копию, ни молча включать что-то третье.
 */
export function checkoutWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CHECKOUT_WORKERS_ENV]?.trim();
  if (!raw) return DEFAULT_WORKERS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_WORKERS;
}

/** Ключи git перед подкомандой, которая выкладывает дерево копии. */
export function parallelCheckoutArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  return ['-c', `checkout.workers=${checkoutWorkers(env)}`];
}
