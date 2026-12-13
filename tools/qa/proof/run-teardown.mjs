/**
 * Уборка прогона доказательства (`proof-run.mjs`): ни один шаг уборки не меняет код выхода прогона.
 * Рабочий каталог на Windows держит процесс, переживший стенд (внук CLI, fsmonitor git, антивирус), —
 * голый `rmSync` бросал EBUSY из `finally`, и зелёный прогон кончался необработанным исключением
 * с кодом 1 (проход s18 FP-4). Каталог снимает `dropWorkDir` (повторы, названные держатели, строка
 * в протоколе); остановка стенда и закрытие хранилища — по шагу, сбой шага — строка, а не исключение.
 */
import { dropWorkDir } from './live/common.mjs';

/** Шаг уборки: сбой не уходит выше, а становится строкой протокола. */
export async function settle(label, step, log = console.log) {
  try {
    await step();
    return true;
  } catch (error) {
    log(`уборка: ${label} — ${error?.code ?? error?.message ?? error}`);
    return false;
  }
}

/**
 * Снять рабочий каталог прогона без исключения; `true` — каталога нет. Разговоры настоящего Claude
 * `proof-run` уносит сам до снятия, поэтому `dry: true` здесь — «разговоры не трогать».
 */
export function dropRunDir(workDir, { log = console.log, drop = dropWorkDir, impl } = {}) {
  try {
    return drop(workDir, { dry: true, outDir: workDir, log, ...(impl ? { impl } : {}) });
  } catch (error) {
    log(`рабочий каталог не снят: ${workDir} — ${error?.code ?? error?.message ?? error}`);
    return false;
  }
}
