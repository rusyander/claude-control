import type { CoreCommandDraft } from './model';

/**
 * Номера команд ядру, отправленных, но без решающего ответа (15.1 ack). Ядро узнаёт повтор
 * по `cmdId` и отвечает прежним исходом (`knownOutcome`), а повтор с НОВЫМ номером для уже
 * отвеченного вопроса — отказ `already-answered`, хотя первая попытка дошла. Поэтому та же
 * команда после оборванной связи идёт с прежним номером. Подпись и nonce у каждой попытки
 * свежие — номер у ядра отделён от доказательства.
 */
const pending = new Map<string, string>();
const CAP = 200;

const keyOf = (draft: CoreCommandDraft): string =>
  JSON.stringify([draft.kind, draft.target, draft.fields ?? null]);

/** Номер для этой команды: прежний, если её последняя попытка осталась без ответа. */
export function cmdIdFor(draft: CoreCommandDraft, make: () => string): string {
  const key = keyOf(draft);
  const known = pending.get(key);
  if (known) return known;
  const fresh = make();
  pending.set(key, fresh);
  while (pending.size > CAP) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
  return fresh;
}

/** Ядро ответило решающе (применено или отказано) — номер больше не нужен. */
export function settleCmd(draft: CoreCommandDraft): void {
  pending.delete(keyOf(draft));
}

/** Для проверок: забыть все номера. */
export function forgetPendingCmds(): void {
  pending.clear();
}
