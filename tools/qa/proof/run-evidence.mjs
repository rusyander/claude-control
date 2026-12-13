/**
 * Улики прогона, которые одноразовый стенд теряет или искажает (этап 13, разбор прогона ts-l-01):
 *
 * - журнал ядра `core-home/logs/core.jsonl` (туда, а не в журнал задачи, идут заметки `note(...)`:
 *   `perform.failed`, сбои прикрепления сеанса) уходит вместе с домом ядра при снятии стенда — прогон,
 *   зависший на непереданном брифе, остался без решающей строки. Копия ложится в `<runDir>/core.jsonl`
 *   крючком стенда `beforeRemove` (`proofStandOptions`): ядро уже снято, каталог ещё цел — на любом
 *   пути удаления (конец, ошибка, Ctrl+C / SIGTERM, неудачный подъём стенда);
 * - сон машины внутри прогона: `wallMs` = конец − начало включает его (4,6 ч работы + 12,7 ч сна, и
 *   600-минутное ожидание сработало на пробуждении как `timeout`). Ядро пишет сон строками
 *   `clock.jump` в журнал каждой живой задачи — по ним прогон знает, сколько машина спала.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { childTasksOf } from './policy.mjs';

export const CORE_LOG_FILE = 'core.jsonl';

/**
 * Порог сна в одной строке `clock.jump`, мс. Ядро пишет скачок уже от 5 с разрыва тиков
 * (`JUMP_THRESHOLD_MS`, platform/clock.ts), и так же выглядит долгая блокировка цикла событий:
 * в прогонах этапа 13 застои доходили до 16,7 с (ts-l-01 и a2-dry: 5–17 с под двумя прогонами
 * подряд). Минута — вчетверо выше худшего застоя и не короче самого раннего простоя Windows перед
 * сном (1 мин); короткий ручной сон меньше минуты не считается — он и прогон не ломает.
 */
export const SLEEP_MIN_MS = 60_000;

/**
 * Сон в одной строке журнала, мс. Windows: монотонные часы идут во сне — разрыв в `suspendedMs`.
 * Linux, macOS: монотонные стоят — сон виден только сдвигом стенных (`wallShiftMs` > 0). Обе доли
 * удлиняют `wallMs` одинаково, поэтому складываются; отрицательный сдвиг (часы перевели назад) сна
 * не прибавляет. На Windows сдвиг стенных сном быть не может (монотонные идут во сне, сон весь в
 * `suspendedMs`), так что перевод часов вперёд (NTP, ручной) там сном не считается: иначе настоящий
 * таймаут задачи читался бы как «срок истёк во сне». На Linux и macOS перевод часов вперёд от сна
 * по журналу не отличить — это названная неточность. Строка ниже порога — застой цикла: 0.
 *
 * Монотонные часы Windows (`performance.now()` ядра, у libuv это QueryPerformanceCounter) идут во сне
 * (прогон ts-l-01: 12,7 ч) и в гибернации S4 (rr-l-01 real3, 02.12: Kernel-Power 42 «Application API»,
 * целевое состояние 5 — 8,7 ч легли в `suspendedMs` = 31 438 759, `wallShiftMs` −10 130). Не проверено
 * только современное ожидание (S0ix): вызвать его без усыпления машины нельзя. Если там часы стоят, сон
 * на Windows читается как 0, и прогон, срок которого истёк во сне, засчитают настоящим отказом. Исправление не делается
 * вслепую: «max(suspendedMs, wallShiftMs)» вернуло бы перевод часов вперёд (NTP) как сон. Появится
 * строка `clock.jump` с `suspendedMs` ≈ 0 и большим `wallShiftMs` на win32 — считать по ней и
 * добавить её случаем в `run-evidence.test.mjs`.
 */
export function rowSleepMs(line, minMs = SLEEP_MIN_MS, platform = process.platform) {
  if (line?.kind !== 'clock.jump') return 0;
  const d = line.data ?? {};
  const shift = platform === 'win32' ? 0 : Math.max(0, Number(d.wallShiftMs) || 0);
  const ms = Math.max(0, Number(d.suspendedMs) || 0) + shift;
  return ms >= minMs ? ms : 0;
}

/**
 * Сон машины за прогон, мс: по каждому журналу (задача, её дети XL) — сумма строк сна, итог —
 * наибольшая сумма. Один и тот же скачок ядро пишет в журнал КАЖДОЙ живой задачи, так что сумма по
 * журналам считала бы сон дважды; родитель живёт весь прогон и обычно и есть максимум.
 */
export function machineSleepMs(journals, minMs = SLEEP_MIN_MS, platform = process.platform) {
  let most = 0;
  for (const lines of journals) {
    const sum = lines.reduce((acc, l) => acc + rowSleepMs(l, minMs, platform), 0);
    if (sum > most) most = sum;
  }
  return most;
}

/**
 * Строки журнала задачи. Байты после последнего `\n` — недописанная строка (ядро пишет, пока
 * прогон читает; SIGKILL ядра в цепочках вмешательств): отбрасываются, как у читателя самого ядра
 * (`readJournalLines`, `tornBytes`). Испорченная ЗАКОНЧЕННАЯ строка — ошибка, как и у ядра.
 */
export function readJournalFile(file) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const end = text.lastIndexOf('\n') + 1;
  return text
    .slice(0, end)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** Журналы задачи и её детей XL в живом доме ядра стенда — каждый своим списком строк. */
export function treeJournals(coreHome, taskId) {
  return [taskId, ...childTasksOf(coreHome, taskId).sort()].map((id) =>
    readJournalFile(join(coreHome, 'tasks', id, 'journal.jsonl')),
  );
}

/**
 * Сон машины за прогон по живому дому ядра — для `run.json` (`suspendedMs`). Замер — лишь улика:
 * сбой чтения (испорченная строка, занятый файл) не роняет прогон и сбор, а даёт null (поля нет,
 * прогон судится как до записи сна) и строку предупреждения.
 */
export function sleepOfTree(coreHome, taskId, { log = console.log, journals = treeJournals } = {}) {
  try {
    return machineSleepMs(journals(coreHome, taskId));
  } catch (error) {
    log(`  сон машины не измерен (${error?.message ?? error}) — suspendedMs не записан`);
    return null;
  }
}

/** Строка вывода прогона о сне: только когда он был. */
export const sleepLine = (ms) =>
  ms > 0 ? `сон машины: ${Math.round(ms / 60_000)} мин (в wallMs, не в awakeMs)` : null;

/**
 * Почему прогон не годен из-за сна (или null): задача кончилась по сроку прогона (`policy.end`
 * `timeout`), машина спала не меньше порога, И сон съел срок — бодрствования (`awakeMs`) меньше
 * срока ожидания задачи (`flags.minutes`). С 02.12 `drive` сдвигает срок на измеренный сон, так что
 * здесь остаются прогоны до этого и прогоны, где замер сна не удался (сон съел стенной срок).
 * Тогда это обрыв стенда, как обрез лимитом, а не итог задачи. Тайм-аут, у которого бодрствования
 * хватило на весь срок, — настоящий тайм-аут задачи, прогон годен. `awakeMs` берёт и подъём стенда со
 * сбором (минуты) — граница сдвинута на них в пользу «годен». Прогон без `suspendedMs`, `awakeMs`
 * или `flags.minutes` судится как раньше.
 */
export function sleepProblem(run, minMs = SLEEP_MIN_MS) {
  const slept = run?.suspendedMs;
  const awake = run?.awakeMs;
  const budgetMin = run?.flags?.minutes;
  if (typeof slept !== 'number' || typeof awake !== 'number' || typeof budgetMin !== 'number')
    return null;
  if (slept < minMs || run?.policy?.end !== 'timeout') return null;
  if (awake >= budgetMin * 60_000) return null;
  return `задача кончилась по сроку (timeout), а машина спала ${Math.round(slept / 60_000)} мин и бодрствовала ${Math.round(awake / 60_000)} мин из ${budgetMin} — срок истёк во сне: обрыв стенда, не итог задачи`;
}

/**
 * Копия журнала ядра стенда в каталог прогона. Нет дома или журнала — ничего не трогает и прежнюю
 * копию не затирает. Итог — скопирован ли.
 */
export function keepCoreLog(coreHome, runDir) {
  if (!coreHome) return false;
  const from = join(coreHome, 'logs', CORE_LOG_FILE);
  if (!existsSync(from)) return false;
  mkdirSync(runDir, { recursive: true });
  copyFileSync(from, join(runDir, CORE_LOG_FILE));
  return true;
}

/**
 * Настройка стенда прогона: крючок `beforeRemove` копирует журнал ядра в каталог прогона после
 * снятия ядра и до удаления дома — так его зовёт стенд на каждом пути удаления. Прочее — как есть.
 */
export function proofStandOptions(options, runDir) {
  return { ...options, beforeRemove: ({ coreHome }) => keepCoreLog(coreHome, runDir) };
}

/**
 * Чего нет в каталоге прогона из улик стенда (пустой список — всё на месте): копии журнала ядра и
 * замера сна в run.json. Сухая проверка `check-proof-dry.mjs` судит этим настоящий proof-run.
 */
export function runEvidenceProblems(runDir) {
  const why = [];
  const log = join(runDir, CORE_LOG_FILE);
  if (!existsSync(log) || readFileSync(log, 'utf8').trim() === '')
    why.push(`нет ${CORE_LOG_FILE} (журнал ядра стенда) в ${runDir}`);
  const runFile = join(runDir, 'run.json');
  if (!existsSync(runFile)) return [...why, `нет run.json в ${runDir}`];
  let run;
  try {
    run = JSON.parse(readFileSync(runFile, 'utf8'));
  } catch (error) {
    // Обрезанный run.json (прогон убит при записи) — названная проблема, а не трасса.
    return [...why, `run.json в ${runDir} не читается: ${error?.message ?? error}`];
  }
  if (run === null || typeof run !== 'object') return [...why, `run.json в ${runDir} не объект`];
  for (const key of ['suspendedMs', 'awakeMs'])
    if (typeof run[key] !== 'number') why.push(`в run.json нет ${key}`);
  if (typeof run.flags?.minutes !== 'number')
    why.push('в run.json нет flags.minutes (срок ожидания)');
  return why;
}
