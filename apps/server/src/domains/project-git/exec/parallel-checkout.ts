/**
 * Параллельная выкладка дерева копии (`checkout.workers`): `worktree add` пишет файлы не в один
 * поток, а пачкой процессов `git checkout--worker`. Дерево то же самое (те же байты, те же концы
 * строк по `.gitattributes`). Файлы с фильтром (smudge, LFS) git сам выкладывает по одному, порог
 * `checkout.thresholdForParallelism` (100 файлов) оставлен его собственным — маленькие
 * репозитории идут как раньше.
 *
 * Ключ уходит аргументом запуска (`-c`), а не записью в конфиг: репозиторий проекта не наш,
 * чтобы его настраивать. Одно место на всю панель — копия под ветку, копия для мутаций. Ядро
 * держит свою копию этого правила (`apps/core/src/platform/git/parallel-checkout.ts`): панель и
 * ядро друг друга не импортируют.
 */

/** Выключатель: `1` — выкладка в один поток, ровно как до параллельной; `0` — по процессу на ядро. */
export const CHECKOUT_WORKERS_ENV = 'AGENTDECK_CHECKOUT_WORKERS';

/**
 * Восемь процессов — то же умолчание, что у ядра; замер и почему не `0` — там же
 * (`apps/core/src/platform/git/parallel-checkout.ts`, `DEFAULT_WORKERS`).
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
