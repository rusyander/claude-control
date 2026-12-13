import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { DEFAULT_RETRY, READ_TRANSIENT_CODES, retryTransient } from './retry.ts';

/** Уже разобранное начало файла: по нему решается, можно ли дочитать только хвост. */
export interface KnownPrefix {
  ino: bigint;
  /** Конец разобранного начала, байты. */
  end: number;
  /** Последние байты начала (последняя полная строка) — должны стоять на месте `end - tail.length`. */
  tail: Buffer;
}

export type ReadAfter = { absent: true } | { ino: bigint; from: number; bytes: Buffer };

/**
 * Байты файла с `known.end`, если начало то же (тот же inode, хвост начала на своём месте);
 * иначе — весь файл (`from` = 0). `absent` — файла нет. Файл короче разобранного (восстановлен
 * из копии) — проба вернёт меньше байт, чтение целиком. Временные коды Windows повторяются
 * ограниченно, остальные ошибки летят наверх.
 */
export function readAfterKnownPrefixSync(path: string, known?: KnownPrefix): ReadAfter {
  return retryTransient(
    (): ReadAfter => {
      // «Нет» — только когда путь прочитан и его нет; исчез между stat и open — ошибка, не «нет» (P44).
      if (!statSync(path, { throwIfNoEntry: false })) return { absent: true };
      const fd = openSync(path, 'r');
      try {
        const st = fstatSync(fd, { bigint: true });
        const size = Number(st.size);
        let from = 0;
        if (known && st.ino === known.ino) {
          const probe = Buffer.alloc(known.tail.length);
          if (
            readSync(fd, probe, 0, probe.length, known.end - known.tail.length) === probe.length &&
            probe.equals(known.tail)
          )
            from = known.end;
        }
        const bytes = Buffer.alloc(size - from);
        let got = 0;
        while (got < bytes.length) {
          const n = readSync(fd, bytes, got, bytes.length - got, from + got);
          if (n === 0) break;
          got += n;
        }
        return { ino: st.ino, from, bytes: bytes.subarray(0, got) };
      } finally {
        closeSync(fd);
      }
    },
    DEFAULT_RETRY,
    READ_TRANSIENT_CODES,
  );
}
