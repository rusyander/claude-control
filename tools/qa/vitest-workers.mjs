/**
 * Потоки vitest под чужой нагрузкой. 07.12 чужой llama-server держал ~9 ядер, и 14 файлов сервера
 * одной пачкой упали по пределу 20 с, а по одному прошли: vitest брал свои «ядра − 1» поверх
 * занятого процессора. Перед пачкой прогон снимает занятость процессора за секунду и, если она
 * заметна, ставит `--maxWorkers` в половину свободных ядер. Предел не выше половины всех ядер —
 * так он не поднимает собственный предел пакета (ядро держит '50%').
 */
import { availableParallelism, cpus } from 'node:os';

/** Ниже этой доли занятости процессор считается свободным, и предел пакета не трогается. */
export const BUSY_FLOOR = 0.15;

/** Доля занятого времени процессора между двумя снимками `os.cpus()`. */
export function busyShare(before, after) {
  let idle = 0;
  let total = 0;
  const count = Math.min(before.length, after.length);
  for (let i = 0; i < count; i += 1) {
    const a = before[i].times;
    const b = after[i].times;
    const spent =
      b.user - a.user + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + (b.idle - a.idle);
    total += spent;
    idle += b.idle - a.idle;
  }
  return total > 0 ? Math.min(1, Math.max(0, 1 - idle / total)) : 0;
}

/**
 * Предел потоков при занятости `share` из `cores` ядер; `null` — процессор свободен, пакет
 * решает сам. Половина свободных ядер, но не меньше одного потока.
 */
export function workerCap(cores, share, floor = BUSY_FLOOR) {
  if (!(cores > 1) || !(share >= floor)) return null;
  const free = Math.max(0, cores - Math.round(share * cores));
  return Math.max(1, Math.floor(free / 2));
}

/**
 * Решение для одной пачки. `forced` — `JUNIT_RUN_VITEST_WORKERS`: число ставит предел как есть,
 * `off` выключает замер; иначе — замер занятости за `ms`.
 */
export async function vitestWorkers({ forced, ms = 1000 } = {}) {
  const cores = availableParallelism();
  if (forced === 'off') return { cap: null, cores, share: null, why: 'выключено' };
  const fixed = Number(forced);
  if (forced !== undefined && forced !== '' && Number.isInteger(fixed) && fixed > 0) {
    return { cap: fixed, cores, share: null, why: `задано JUNIT_RUN_VITEST_WORKERS=${fixed}` };
  }
  const before = cpus();
  await new Promise((done) => setTimeout(done, ms));
  const share = busyShare(before, cpus());
  const cap = workerCap(cores, share);
  const busy = Math.round(share * cores);
  return {
    cap,
    cores,
    share,
    why:
      cap === null
        ? `процессор свободен (занято ~${busy} из ${cores})`
        : `процессор занят (~${busy} из ${cores}) — потоков ${cap}`,
  };
}
