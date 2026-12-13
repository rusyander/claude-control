/**
 * Замер задержки SSE панели (P14 пункт 8 «задержка SSE»): пробник читает поток событий задачи
 * (`/api/core/tasks/<id>/events` — ядро → прокладка панели → клиент) и на каждую строку журнала
 * считает «момент приёма минус `at` строки». Браузерной отрисовки в замере нет: это путь данных, а
 * не время кадра.
 *
 * В замер идут только строки, появившиеся ПОСЛЕ подключения (`at >= момент ответа`). Хвост журнала,
 * который сервер досылает при подключении (после перезапуска панели или смерти ядра), несёт старый
 * `at` — это время жизни строки, а не задержка потока, поэтому он считается в `backlog` и не
 * попадает в `lagMs`. Оборванный поток переподключается через `retryMs` с `last-event-id`; ошибка
 * пробника только предупреждает — замер никогда не роняет прогон и не держит процесс (`stop()`
 * обрывает запрос).
 *
 * Часы: `now()` зовётся раз на ответ (подключение) и раз на каждый принятый кадр с данными.
 *
 * Слияние замеров нескольких прогонов — для `proof-numbers.mjs --sse <файл>`:
 *   node tools/qa/proof/sse-lag.mjs merge <файл…> --out <файл>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Пауза, которую обрывает сигнал: `stop()` не ждёт конца переподключения. */
function pause(ms, signal) {
  return new Promise((done) => {
    if (signal.aborted) return done();
    const timer = setTimeout(done, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        done();
      },
      { once: true },
    );
  });
}

/** Кадр SSE: `id`, строки `data` (комментарии `: …` не в счёт). */
function parseFrame(raw) {
  let id = null;
  const data = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  return { id, data: data.length ? data.join('\n') : null };
}

/**
 * Запускает пробник. `stop()` — оборвать запрос и получить итог `{ lagMs, frames, backlog,
 * reconnects }`: задержки живых строк (мс), все кадры с данными, кадры хвоста, успешные
 * переподключения после первого подключения.
 */
export function startSseProbe({
  url,
  now = Date.now,
  fetchImpl = fetch,
  retryMs = 500,
  warn = (message) => console.warn(message),
}) {
  const result = { lagMs: [], frames: 0, backlog: 0, reconnects: 0 };
  const abort = new AbortController();
  let stopped = false;
  let lastId = null;
  let connections = 0;
  let lastWarning = '';

  const complain = (message) => {
    if (message === lastWarning) return;
    lastWarning = message;
    warn(`SSE-пробник: ${message}`);
  };

  async function read(response) {
    const connectedAt = now();
    connections += 1;
    if (connections > 1) result.reconnects += 1;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        const frame = parseFrame(part);
        if (frame.data === null) continue;
        const receivedAt = now();
        result.frames += 1;
        if (frame.id !== null) lastId = frame.id;
        let at = Number.NaN;
        try {
          at = Number(JSON.parse(frame.data)?.at);
        } catch {
          // кадр без разбираемых данных в замер не идёт
        }
        if (!Number.isFinite(at)) continue;
        if (at >= connectedAt) result.lagMs.push(receivedAt - at);
        else result.backlog += 1;
      }
    }
  }

  async function loop() {
    while (!stopped) {
      try {
        const response = await fetchImpl(url, {
          headers: {
            accept: 'text/event-stream',
            ...(lastId === null ? {} : { 'last-event-id': lastId }),
          },
          signal: abort.signal,
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`ответ ${response.status}`);
        }
        await read(response);
      } catch (error) {
        if (stopped) return;
        complain(String(error?.cause?.code ?? error?.message ?? error));
      }
      await pause(retryMs, abort.signal);
    }
  }

  const running = loop();
  let final;
  return {
    stop() {
      final ??= (async () => {
        stopped = true;
        abort.abort();
        await running;
        return { ...result, lagMs: [...result.lagMs] };
      })();
      return final;
    },
  };
}

/** Слияние замеров прогонов: отсчёты задержек всех файлов подряд, `{ lagMs }` — вход `--sse`. */
export function mergeSse(files) {
  const lagMs = [];
  for (const file of files) {
    const got = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(got?.lagMs) || !got.lagMs.every((v) => Number.isFinite(v)))
      throw new Error(`${file}: нет массива lagMs из чисел`);
    lagMs.push(...got.lagMs);
  }
  return { lagMs };
}

function cli(argv) {
  const [command, ...rest] = argv;
  const at = rest.indexOf('--out');
  const out = at >= 0 ? rest[at + 1] : undefined;
  const files = rest.filter((_, i) => i !== at && i !== at + 1);
  if (command !== 'merge' || !out || files.length === 0) {
    console.error('использование: node tools/qa/proof/sse-lag.mjs merge <файл…> --out <файл>');
    return 2;
  }
  try {
    const merged = mergeSse(files);
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(merged)}\n`, 'utf8');
    console.log(`SSE: ${merged.lagMs.length} отсчётов из ${files.length} файлов → ${out}`);
    return 0;
  } catch (error) {
    console.error(`слияние не удалось: ${error?.message ?? error}`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  process.exit(cli(process.argv.slice(2)));
