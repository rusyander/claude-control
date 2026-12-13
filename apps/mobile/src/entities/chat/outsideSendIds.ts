/**
 * Метки сообщений в сессию вне панели (15.1 ack). Ответ на отправку мог потеряться уже
 * после того, как панель поставила сообщение в очередь: повтор того же текста идёт с той
 * же меткой — панель узнаёт его и второй раз не ставит. Принято — метка забывается, следующее
 * сообщение (пусть и с тем же текстом) получает новую.
 */
export interface OutsideSendIds {
  /** Метка для отправки этого текста: прежняя, если тот же текст не дошёл в прошлый раз. */
  idFor(text: string): string;
  /** Панель подтвердила приём — метка больше не нужна. */
  delivered(): void;
}

function freshId(): string {
  return `outside-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createOutsideSendIds(newId: () => string = freshId): OutsideSendIds {
  let pending: { text: string; clientId: string } | undefined;
  return {
    idFor(text) {
      if (pending?.text !== text) pending = { text, clientId: newId() };
      return pending.clientId;
    },
    delivered() {
      pending = undefined;
    },
  };
}
