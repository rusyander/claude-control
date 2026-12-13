import type { ChatSummary } from '@agentdeck/contracts';

/**
 * Каким разговором стал вид живого прогона. Черновик человека становится
 * разговором по концу первого хода — до того его записи в списке честно нет.
 * Продолжающийся ход (`continues`: у разговора уже был законченный ход) ждать
 * нечего — разговор становится собой, как только список его принёс. Иначе
 * список, пришедший под нагрузкой уже во время второго хода, оставлял весь ход
 * без истории: ответы прошлых ходов пропадали на границе хода и после F5
 * (core-chat-097).
 * Группа разделения — другое дело: её разговор заводит конвейер, он уже в
 * списке, и ждать конца хода значило бы весь ход показывать в шапке модель,
 * усилие и «До MR» проекта вместо назначенных группе (живой прогон 25.09.2026).
 */
export function runViewChat(
  chats: readonly ChatSummary[] | undefined,
  sessionId: string | undefined,
  isRunning: boolean,
  continues = false,
): ChatSummary | undefined {
  if (!sessionId) return undefined;
  const found = chats?.find((chat) => chat.id === sessionId);
  if (!found) return undefined;
  if (isRunning && !found.parentId && !continues) return undefined;
  return found;
}
