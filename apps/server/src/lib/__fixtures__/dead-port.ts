import { connect } from 'node:net';

/**
 * Адрес loopback, на котором заведомо никто не слушает: соединение к нему — отказ (ECONNREFUSED).
 *
 * Почему не «занять у ОС порт 0 и сразу отдать»: освобождённый эфемерный порт ОС тут же выдаёт
 * следующему `listen(0)`, а наборы идут в параллельных воркерах — сервер соседнего файла садится
 * на «мёртвый» порт, и тест вместо отказа получает HTTP-ответ (так краснел набор ядра в прогоне
 * 1eb96b12: `core answered 404` вместо `core unreachable`). Двойник
 * `apps/core/src/__fixtures__/dead-port.ts`: ядро и панель не импортируют друг друга.
 *
 * Порт 2 — вне эфемерных диапазонов (Windows 49152–65535, Linux 32768–60999), то есть `listen(0)`
 * его не выдаст никогда, и НЕ в списке «плохих портов» WHATWG fetch (там 1, 7, 9, …): на таком
 * порту undici отказывает сам, не выходя в сеть, — это другой путь, не отказ соединения.
 *
 * Первое обращение в процессе проверяет обещание настоящим TCP-соединением: не ECONNREFUSED —
 * исключение с портом и тем, что ответило, а не тихо зелёный или чужой красный тест.
 */
export const DEAD_PORT = 2;

const PROBE_TIMEOUT_MS = 5_000;

let checked: Promise<void> | undefined;

/** Порт без слушателя; самопроверка — один раз на процесс. */
export async function deadPort(): Promise<number> {
  checked ??= assertRefused(DEAD_PORT);
  await checked;
  return DEAD_PORT;
}

/** `http://127.0.0.1:2` + `path` (с ведущим `/`, если нужен). */
export async function deadPortUrl(path = ''): Promise<string> {
  return `http://127.0.0.1:${await deadPort()}${path}`;
}

/**
 * Настоящее TCP-соединение к `127.0.0.1:port` обязано закончиться ECONNREFUSED. Соединение
 * принято — исключение с первой строкой ответа на `GET /` (или «молчит»), иная ошибка — с её кодом.
 */
export function assertRefused(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    let answered = '';
    let accepted = false;
    const fail = (what: string) => {
      socket.destroy();
      reject(
        new Error(
          `dead port ${port}: TCP connect to 127.0.0.1:${port} must be refused (ECONNREFUSED), ` +
            `but ${what} — a dead-address test would talk to it instead of getting a refusal`,
        ),
      );
    };
    const acceptedFail = () =>
      fail(
        `it was accepted, something listens there (answered: ${
          answered ? JSON.stringify(answered.split(/\r?\n/)[0]) : 'nothing'
        })`,
      );
    socket.setTimeout(PROBE_TIMEOUT_MS, () =>
      accepted ? acceptedFail() : fail(`no answer in ${PROBE_TIMEOUT_MS} ms`),
    );
    socket.once('connect', () => {
      accepted = true;
      socket.setTimeout(1_000);
      socket.write(`GET / HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      answered += chunk.toString('latin1');
      if (answered.includes('\n')) acceptedFail();
    });
    socket.once('end', () => acceptedFail());
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (accepted) acceptedFail();
      else if (error.code === 'ECONNREFUSED') {
        socket.destroy();
        resolve();
      } else fail(`it failed with ${error.code ?? error.message}`);
    });
  });
}
