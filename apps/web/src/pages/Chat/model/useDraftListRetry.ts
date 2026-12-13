import { useEffect, useRef, useState } from 'react';

/** Сколько раз перечитать список, прежде чем оставить это опросу. */
const LIST_RETRIES = 4;
/** Первая пауза; каждая следующая вдвое длиннее: 1, 2, 4, 8 с. */
const FIRST_PAUSE_MS = 1_000;

interface DraftListRetryInput {
  /** Черновик ждёт свой разговор, а пришедший список его не содержит. */
  awaiting: boolean;
  /** Чего ждём (черновик + sessionId): новый ключ — счёт попыток с нуля. */
  key: string;
  refresh: () => void;
}

/**
 * Перечитка списка разговоров, пока черновик не нашёл в нём свой разговор. Список приходит
 * без него, когда ядро молча пропустило запись, что не прочлась, или когда запрос ушёл раньше,
 * чем разговор записался, — а следующий опрос списка только через десять секунд, и всё это
 * время новый чат живёт без истории и без `?id=` в адресе (core-chat-097). Попыток немного и с
 * растущей паузой: под нагрузкой каждая перечитка стоит ядру чтения всех записей.
 */
export function useDraftListRetry({ awaiting, key, refresh }: DraftListRetryInput): void {
  const [tried, setTried] = useState({ key: '', count: 0 });
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!awaiting) return undefined;
    const count = tried.key === key ? tried.count : 0;
    if (count >= LIST_RETRIES) return undefined;
    const timer = setTimeout(
      () => {
        setTried({ key, count: count + 1 });
        refreshRef.current();
      },
      FIRST_PAUSE_MS * 2 ** count,
    );
    return () => clearTimeout(timer);
  }, [awaiting, key, tried]);
}
