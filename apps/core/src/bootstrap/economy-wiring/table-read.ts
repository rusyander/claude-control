/**
 * Чтение таблицы выученного для экрана маршрутов (F-184): пока в памяти таблицы нет, каждый GET
 * перечитывал каталог задач. Одно чтение на всех ждущих и не чаще раза в `ttlMs` — пустой ответ
 * (журналов нет, чтение упало) тоже держится окно, а не бьёт по диску на каждый запрос.
 */
export function throttledRead<T>(
  read: () => Promise<T | null>,
  opts: { now?: () => number; ttlMs?: number } = {},
): () => Promise<T | null> {
  // Монотонные часы по умолчанию: скачок стенных часов назад не держит кэш до их догоняния (F-196).
  const now = opts.now ?? (() => performance.now());
  const ttlMs = opts.ttlMs ?? 10_000;
  let inFlight: Promise<T | null> | null = null;
  let last: { at: number; value: T | null } | null = null;
  return () => {
    if (inFlight) return inFlight;
    if (last && now() - last.at < ttlMs) return Promise.resolve(last.value);
    inFlight = read()
      .catch(() => null)
      .then((value) => {
        last = { at: now(), value };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}
