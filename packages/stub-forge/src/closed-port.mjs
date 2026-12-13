import { connect } from 'node:net';

/**
 * Адрес loopback, на котором заведомо никто не слушает: отказ соединения (ECONNREFUSED) для пробы
 * сбоя `refused`.
 *
 * Почему не «занять у ОС порт 0 и сразу отдать»: освобождённый эфемерный порт ОС тут же выдаёт
 * следующему `listen(0)`, а наборы ядра идут в параллельных воркерах — сервер соседнего файла
 * садится на «мёртвый» порт, и проба отказа получает HTTP-ответ (так краснел набор ядра в прогоне
 * 1eb96b12). Порт 2 — вне эфемерных диапазонов (Windows 49152–65535, Linux 32768–60999) и НЕ в
 * списке «плохих портов» WHATWG fetch (1, 7, 9, …), где undici отказывает сам, не выходя в сеть.
 * Двойники в приложениях — `apps/core/src/__fixtures__/dead-port.ts`,
 * `apps/server/src/lib/__fixtures__/dead-port.ts`: пакет без зависимостей их не импортирует.
 *
 * Первое обращение в процессе проверяет обещание настоящим TCP-соединением: не ECONNREFUSED —
 * исключение с портом и тем, что ответило.
 */
export const CLOSED_PORT = 2;

const PROBE_TIMEOUT_MS = 5_000;

/** @type {Promise<void> | undefined} */
let checked;

export async function closedPortUrl() {
  checked ??= assertRefused(CLOSED_PORT);
  await checked;
  return `http://127.0.0.1:${CLOSED_PORT}`;
}

/**
 * Настоящее TCP-соединение к `127.0.0.1:port` обязано закончиться ECONNREFUSED.
 * @param {number} port
 * @returns {Promise<void>}
 */
export function assertRefused(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    let answered = '';
    let accepted = false;
    /** @param {string} what */
    const fail = (what) => {
      socket.destroy();
      reject(
        new Error(
          `dead port ${port}: TCP connect to 127.0.0.1:${port} must be refused (ECONNREFUSED), ` +
            `but ${what} — a refused-fault probe would talk to it instead of getting a refusal`,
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
    socket.on('data', (chunk) => {
      answered += chunk.toString('latin1');
      if (answered.includes('\n')) acceptedFail();
    });
    socket.once('end', () => acceptedFail());
    socket.once('error', (error) => {
      if (accepted) acceptedFail();
      else if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ECONNREFUSED') {
        socket.destroy();
        resolve();
      } else
        fail(
          `it failed with ${/** @type {NodeJS.ErrnoException} */ (error).code ?? error.message}`,
        );
    });
  });
}
