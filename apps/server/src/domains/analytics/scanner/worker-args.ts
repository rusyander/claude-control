/**
 * Аргументы запуска рабочего потока. Явный `execArgv` Node принимает только из
 * флагов, которые вправе менять поток; флаги V8 и процесса (`--max-old-space-size`,
 * `--stack-trace-limit`, `--expose-gc`) он отвергает с `ERR_WORKER_INVALID_EXEC_ARGV`,
 * и сервер, запущенный с любым из них, остался бы без аналитики. Поэтому:
 * - вырезание типов уже работает (включено самим Node или флагом сервера) — `undefined`:
 *   поток наследует флаги родителя, как есть;
 * - не работает — явно только `--experimental-strip-types`, без остальных флагов.
 */
export function execArgvForWorker(): string[] | undefined {
  const stripped = (process.features as { typescript?: false | string }).typescript;
  return stripped ? undefined : ['--experimental-strip-types'];
}
