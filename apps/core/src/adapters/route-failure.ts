/**
 * Текст 400, которым маршрутизатор своей модели (llama-server в режиме роутера) отвечает, когда
 * модели под ним нет: упала, выгружена, ещё грузится (прогон P11 13.11: «400 model is not loaded»;
 * живая проба — «model is not running»). Такой 400 — сбой маршрута, а не ошибка запроса.
 */
const MODEL_GONE = /\b(?:not\s+loaded|not\s+running|unavailable|loading)\b/i;

/**
 * Ход, кончившийся ошибкой API, — сбой маршрута (`SessionEvents.routeFailed`: спрос маршрута и
 * повтор той же сессии) только для класса маршрута: связь без статуса, 5xx, 400 «модели нет».
 * Переполнение окна, 401, 429 и прочие 4xx — ошибка самого хода: прежний путь (напоминание,
 * вывод исхода), спрос маршрута и перезагрузка там ничего не дадут.
 */
export function isRouteFailure(apiError: { status: number | null }, text: string): boolean {
  const { status } = apiError;
  if (status === null) return true;
  if (status >= 500 && status <= 599) return true;
  return status === 400 && MODEL_GONE.test(text);
}
