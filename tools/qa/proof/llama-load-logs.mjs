/**
 * Журнал каждой загрузки своей модели (P11 13.11). llama-server пишет `log-file` заново при каждом
 * запуске ребёнка маршрутизатора (файл открывается с усечением): упавшая модель и её перезагрузка
 * оставляли только журнал последней загрузки — строки падения (CUDA illegal memory access) терялись.
 *
 * Хранитель копирует файл по мере записи в нумерованные соседние `<имя>.1.log`, `<имя>.2.log`, …:
 * новая загрузка — когда файл стал короче прочитанного или байты перед прочитанным краем другие
 * (усечён и уже дописан дальше старого края). Опрос по таймеру (без `fs.watch`: наблюдатель держит
 * каталог на Windows и мешает его удалить) плюс чтение по требованию (`files`, `texts`, `stop`).
 * Остаток: запись и усечение в одном окне опроса теряют хвост прежней загрузки — между падением
 * и перезагрузкой проходят секунды (ход CLI кончается ошибкой, ядро спрашивает маршрут).
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

const EDGE = 64;

/** Имя копии загрузки `n` рядом с журналом: `model.log` → `model.<n>.log`. */
export function loadLogPath(logFile, n) {
  const ext = extname(logFile);
  return join(dirname(logFile), `${basename(logFile, ext)}.${n}${ext || '.log'}`);
}

function readRange(file, from, to) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, to - from));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

/**
 * Запускает хранителя над `logFile`. `files()` / `texts()` — копии загрузок по порядку (сначала
 * дочитывает файл), `stop()` — дочитать и снять таймер. Таймер `unref`: процесс не держит.
 */
export function keepLoadLogs(logFile, { intervalMs = 100 } = {}) {
  let n = 0;
  let offset = 0;
  let edge = Buffer.alloc(0);
  const files = [];
  const sync = () => {
    if (!existsSync(logFile)) return;
    let size;
    try {
      size = statSync(logFile).size;
    } catch {
      return;
    }
    let rotated = n === 0 ? size > 0 : size < offset;
    if (!rotated && n > 0 && edge.length > 0 && size >= offset) {
      const now = readRange(logFile, offset - edge.length, offset);
      rotated = !now.equals(edge);
    }
    if (rotated) {
      n += 1;
      offset = 0;
      edge = Buffer.alloc(0);
      files.push(loadLogPath(logFile, n));
      appendFileSync(files[n - 1], '');
    }
    if (n === 0 || size <= offset) return;
    const chunk = readRange(logFile, offset, size);
    appendFileSync(files[n - 1], chunk);
    offset += chunk.length;
    const tail = Buffer.concat([edge, chunk]);
    edge = Buffer.from(tail.subarray(Math.max(0, tail.length - EDGE)));
  };
  const timer = setInterval(() => {
    try {
      sync();
    } catch {
      // Файл занят пишущим процессом в этот миг — следующий опрос дочитает.
    }
  }, intervalMs);
  timer.unref();
  return {
    files: () => {
      sync();
      return [...files];
    },
    texts: () => {
      sync();
      return files.map((f) => readFileSync(f, 'utf8'));
    },
    stop: () => {
      clearInterval(timer);
      sync();
      return [...files];
    },
  };
}
