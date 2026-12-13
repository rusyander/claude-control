/**
 * «Это прогон всего набора?» по argv vitest — один ответ для всех vitest.config.ts рабочего
 * пространства. Покрытие и его пороги считает только прогон всего набора: часть набора порог не
 * проходит по определению, а два одновременных прогона с покрытием делят каталог отчёта.
 *
 * argv разбирает САМ vitest (`parseCLI` — разборщик его командной строки), а не наш список флагов:
 * ручной разбор отставал от версии — значение флага через пробел (`--reporter json`) считалось
 * фильтром файлов и молча выключало покрытие, а новые сужающие флаги (`--last-failed`) включали его
 * частичному прогону, и тот краснел порогом (ревью m4, F-80; vitest 5.1).
 *
 * `parseCLI` передаёт вызывающий из своего `vitest/node`: в корне рабочего пространства vitest нет,
 * отсюда его не найти, а версия должна быть той, что гонит тесты пакета.
 *
 * Частичный прогон: фильтр файлов, `-t`/`--testNamePattern`, `--changed`, `related`/`--related`,
 * `--since-last-run`, `--last-failed`. argv, который vitest не примет, — тоже не весь набор
 * (vitest откажет сам).
 */
const NARROWING = ['changed', 'related', 'sinceLastRun', 'lastFailed'];

export function isWholeSuite(args, parseCLI) {
  let parsed;
  try {
    parsed = parseCLI(['vitest', ...args]);
  } catch {
    return false;
  }
  const { filter, options } = parsed;
  if (filter.length > 0) return false;
  if (options.testNamePattern !== undefined) return false;
  // `--changed` без значения — `true`, со значением — ссылка git; `--no-…` — `false`, набор целый.
  return NARROWING.every((name) => options[name] === undefined || options[name] === false);
}

/**
 * Блок `experimental` пакета: записи зависимостей (модули, которые загрузил каждый тестовый файл)
 * пишет только прогон всего набора. По ним `--since-last-run` (флаг включает запись сам) идёт от
 * последнего полного прогона, а не гонит весь набор первым вызовом — в ядре это ~38 минут.
 *
 * Частичному прогону запись выключена намеренно: с ней `--changed` берёт записи вместо
 * статического графа, а файл без записи запускает всегда — до первого полного прогона `--changed`
 * гнал бы почти весь набор. Цена записи — около 5 % на полном прогоне фронта (14,4 → 15,1 с).
 */
export function wholeSuiteExperimental(wholeSuite) {
  return { recordDependencies: wholeSuite };
}
