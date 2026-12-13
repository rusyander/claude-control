/**
 * Стартовая пауза половины стенда — сколько молчание порта ещё не считается смертью.
 *
 * 2026-12-12 после перезагрузки Windows холодный подъём затянулся: сторож на 90-й секунде
 * счёл молчащий порт смертью, перезапустил половину, а прежний vite ещё поднимался и
 * потом занял порт — замена падала с «порт занят» по кругу. Пауза зависит от того,
 * какой это старт и жив ли ещё процесс, который мы запустили.
 */

/** Обычный подъём vite и dev-сторожа API — секунды, на занятой машине десятки. */
export const BASE_GRACE_MS = 90_000;
/** Старт в первые минуты после загрузки системы: диск и антивирус заняты прогревом. */
export const COLD_GRACE_MS = 180_000;
/** Свой процесс жив и ещё ни разу не ответил: ждём дольше, но не бесконечно. */
export const UNANSWERED_GRACE_MS = 240_000;
/** То же сразу после загрузки системы — верхняя граница ожидания, дальше «завис». */
export const COLD_UNANSWERED_GRACE_MS = 600_000;
/** Загрузкой системы считается всё, что стартовало раньше этого срока после неё. */
export const COLD_BOOT_WINDOW_MS = 15 * 60_000;

/** Старт пришёлся на первые минуты после загрузки системы. */
export function startedColdBoot(startedAt, bootAt) {
  return startedAt - bootAt < COLD_BOOT_WINDOW_MS;
}

/**
 * Сколько ждать ответа порта после запуска.
 * `childAlive` — процесс, запущенный сторожем, ещё не вышел; `answered` — порт хоть раз
 * ответил за этот запуск. Вышедший процесс ждать незачем: пауза обычная, а не удлинённая.
 */
export function graceMs({ coldBoot, childAlive, answered }) {
  if (childAlive && !answered) return coldBoot ? COLD_UNANSWERED_GRACE_MS : UNANSWERED_GRACE_MS;
  return coldBoot ? COLD_GRACE_MS : BASE_GRACE_MS;
}

/**
 * Допуск на поправку часов: синхронизация времени отодвигает часы на секунды, и свежий запуск не
 * должен из-за этого терять паузу и сразу засчитывать провалы (F-432). Дальше допуска — откат.
 */
export const CLOCK_SKEW_MS = 5_000;

/**
 * Молодой запуск ещё поднимается: молчание порта — не смерть. `speedup` — во сколько раз сжать время
 * (проверка сторожа процессом: сутки пауз не ждут); по умолчанию 1.
 */
export function withinGrace({ now, startedAt, bootAt, childAlive, answered, speedup = 1 }) {
  if (!startedAt) return false;
  // Часы отыграли назад (смена времени, засыпание ВМ): разность отрицательна и «меньше любой
  // паузы» — молодым навсегда считался бы запуск, который давно мёртв. Старт «в будущем» дальше
  // допуска на поправку часов не доказывает возраста — паузы нет, как у запуска без отметки.
  const elapsed = now - startedAt;
  if (elapsed < -CLOCK_SKEW_MS) return false;
  const age = Math.max(elapsed, 0) * speedup;
  const coldBoot = startedColdBoot(startedAt, bootAt);
  return age < graceMs({ coldBoot, childAlive, answered });
}
