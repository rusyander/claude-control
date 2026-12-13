/** Порт без слушателя вне эфемерного диапазона и вне «плохих портов» fetch (см. `closed-port.mjs`). */
export const CLOSED_PORT: 2;
/** `http://127.0.0.1:2`; первое обращение в процессе проверяет отказ настоящим TCP-соединением. */
export function closedPortUrl(): Promise<string>;
/** Соединение к `127.0.0.1:port` обязано кончиться ECONNREFUSED, иначе — исключение с портом и ответом. */
export function assertRefused(port: number): Promise<void>;
