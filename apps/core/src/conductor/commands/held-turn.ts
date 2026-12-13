import { join } from 'node:path';
import { splitAttachments } from '@agentdeck/contracts/uploads';
import type { LiveTask } from '../../journal/resume.ts';
import { readBytesSync } from '../../platform/safe-io/files.ts';
import { readHumanLedger } from '../human/ledger.ts';

/**
 * Текст хода человека, который держит само ядро (N5, сверка слов модели): последнее принятое
 * сообщение шагу, а до первого — запрос задачи (`request.md`), оба без блока вложений. Слова
 * `set-model` сверяются с ним, а не с текстом из тела команды: подложить фразу в своё поле
 * вызывающий может, в журнал хода человека — нет. Текста нет — `null`.
 * `turn` — cmdId сообщения, которое несло слова (ре-ревью раунда 2, ⚪-R4): ход — ровно оно, даже
 * если после него принято другое слово; такого сообщения в задаче нет — `null`.
 */
export function heldTurnText(task: LiveTask, turn?: string): string | null {
  const ledger = readHumanLedger(task);
  if (turn !== undefined) {
    const carried = ledger.messages[turn];
    return carried ? splitAttachments(carried.text).text : null;
  }
  const messages = Object.values(ledger.messages);
  const last = messages.reduce<(typeof messages)[number] | undefined>(
    (best, m) => (!best || m.seq > best.seq ? m : best),
    undefined,
  );
  if (last) return splitAttachments(last.text).text;
  const source = task.state.created?.requirementsSource;
  if (!source) return null;
  const read = readBytesSync(join(task.dir, source));
  if (!('value' in read)) return null;
  return splitAttachments(read.value.toString('utf8')).text;
}
