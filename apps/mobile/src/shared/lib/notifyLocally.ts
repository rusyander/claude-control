import * as Notifications from 'expo-notifications';

/**
 * Местное уведомление — когда удалённый путь ещё не настроен.
 *
 * iOS: вызывает его код, который читает поток прогона, а iOS замораживает JS
 * свёрнутого приложения через считаные секунды — конец работы при свёрнутом или
 * закрытом приложении так не показать. Это ограничение системы, не ошибка: там
 * работает только удалённый путь (Expo Push → APNs), для него нужны проект EAS и
 * ключ APNs владельца аккаунта Apple (`docs/MOBILE-BUILD.md`). Пока приложение на
 * экране или только что свёрнуто, местное уведомление показывается как на Android.
 */
export async function notifyLocally(
  title: string,
  body: string,
  data?: Record<string, string>,
): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    // `data` — тот же вид, что у удалённого уведомления: нажатие ведёт в разговор.
    content: { title, body, sound: 'default', ...(data ? { data } : {}) },
    trigger: null,
  });
}
