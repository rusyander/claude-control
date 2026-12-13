/**
 * Журнал записи проверки целиком — так, как его читает модель: страницами через
 * `check {recordId, from}` (настоящая дорога инструмента: хранилище, подпись, хеш, маска), пока
 * `next` не станет `null`. Пути файла в ответе нет, поэтому читать по нему стенды не могут.
 */
export type CheckCaller = (call: { recordId: string; from?: number }) => Promise<unknown>;

interface Page {
  text: string;
  next: number | null;
}

const isPage = (reply: unknown): reply is Page =>
  typeof reply === 'object' && reply !== null && 'text' in reply && 'next' in reply;

export async function pagedLog(call: CheckCaller, recordId: string | null): Promise<string> {
  if (recordId === null) return '(no log: the reply has no record id)';
  const parts: string[] = [];
  let from = 0;
  // Потолок страниц — от зацикливания: 80 строк на страницу, 500 страниц = 40 000 строк.
  for (let page = 0; page < 500; page += 1) {
    const reply = await call({ recordId, from });
    if (!isPage(reply)) return `(no log) ${JSON.stringify(reply)}`;
    parts.push(reply.text);
    if (reply.next === null) return parts.join('\n');
    from = reply.next;
  }
  return `${parts.join('\n')}\n(log cut: more than 500 pages)`;
}
