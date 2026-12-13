import { join } from 'node:path';
import { readBytesSync } from './safe-io/files.ts';
import { writeFileAtomic } from './safe-io/atomic-write.ts';

/**
 * Временный каталог сессии CLI (TMPDIR/TEMP/TMP). Прежнее место — `<каталог сессии>/tmp` в доме
 * ядра; с рабочим томом — `<база тома>/<задача>/<сессия>`. Решение принимается один раз, на
 * подготовке сессии, и закрепляется файлом `temp.pin` в каталоге сессии: запускающий (`launch.ts`),
 * судья прав (`sessionTemp` области чтения) и уборка конца сессии читают ОДНУ строку, даже если
 * настройка тома сменилась посреди сессии или ядро перезапустилось.
 */

export const SESSION_TMP = 'tmp';
export const SESSION_TEMP_PIN = 'temp.pin';

/** Временный каталог сессии по её каталогу (длинная форма, как у зовущих): пин или `<dir>/tmp`. */
export function sessionTempOf(dir: string): string {
  const pin = readBytesSync(join(dir, SESSION_TEMP_PIN));
  const pinned = 'value' in pin ? pin.value.toString('utf8').trim() : '';
  return pinned || join(dir, SESSION_TMP);
}

/** Каталог задачи под базой тома: его снимает уборка конца задачи (строка ресурса `tmpdir`). */
export function taskTempOf(base: string, taskId: string): string {
  return join(base, taskId);
}

/**
 * Закрепить временный каталог сессии. Первый пин побеждает: повторная подготовка той же сессии
 * (возобновление) берёт закреплённое. База есть — `<база>/<задача>/<сессия>` и пин; нет — пин не
 * пишется, место прежнее. Возвращает действующий каталог сессии.
 */
export function pinSessionTemp(
  dir: string,
  base: string | undefined,
  taskId: string,
  sessionId: string,
): string {
  const pin = readBytesSync(join(dir, SESSION_TEMP_PIN));
  if ('value' in pin && pin.value.toString('utf8').trim()) return sessionTempOf(dir);
  if (base === undefined) return join(dir, SESSION_TMP);
  const temp = join(taskTempOf(base, taskId), sessionId);
  writeFileAtomic(join(dir, SESSION_TEMP_PIN), temp, { mode: 0o600 });
  return temp;
}
