import type { Dictionary } from '../../config/i18n';
import type { QueuedMessage } from './types';

/**
 * Подпись строки очереди под чатом. Ждущее конца хода и не дошедшее до панели — разные вещи:
 * первое уйдёт само по концу хода, второе — когда панель снова ответит; человек должен
 * видеть, какое из двух перед ним, а не «в очереди» для обоих.
 */
export function queuedLabel(
  t: {
    chat: Pick<Dictionary['chat'], 'queued'>;
    delivery: Pick<Dictionary['delivery'], 'queuedUndelivered'>;
  },
  item: Pick<QueuedMessage, 'prompt' | 'undelivered'>,
): string {
  return item.undelivered ? t.delivery.queuedUndelivered(item.prompt) : t.chat.queued(item.prompt);
}
