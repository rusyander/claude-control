/**
 * Одно чтение ОС на очередь вопросов (таблица TCP, таблица процессов), общее у панели и ядра.
 *
 * Спросивший получает ответ чтения, НАЧАТОГО не раньше его вопроса, — та же свежесть, что у
 * собственного чтения: сверка личности ядра (F-19) и пир запроса (P107) не судят по состоянию
 * старше вопроса. Пока чтение идёт, новые вопросы ждут следующего, одного на всех.
 *
 * Зачем: каждый запрос к ядру запускал свой `netstat` у панели и свой помощник PowerShell у ядра,
 * опросы и фоновые круги — по нескольку в секунду. На загруженной машине процессы копились, чтение
 * не успевало за срок, и панель отвечала 503 «ядро не подтверждено» десятки секунд подряд.
 */
export function freshShared<T>(read: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  let queued: Promise<T> | undefined;
  const start = (): Promise<T> => {
    const current = read();
    running = current;
    const clear = () => {
      if (running === current) running = undefined;
    };
    current.then(clear, clear);
    return current;
  };
  return () => {
    if (!running) return start();
    // Идущее чтение началось раньше вопроса — его ответ мог не видеть того, о чём спрашивают.
    if (!queued) {
      const next = () => {
        queued = undefined;
        return start();
      };
      queued = running.then(next, next);
    }
    return queued;
  };
}
