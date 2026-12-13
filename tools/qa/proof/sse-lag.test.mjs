/**
 * Замер задержки SSE (P14 пункт 8): пробник читает поток событий задачи и считает «пришло минус
 * `at` строки журнала» только для строк, появившихся после подключения. Тест держит локальный
 * HTTP-сервер: хвост журнала со старым `at` (после перезапуска панели или смерти ядра) в замер
 * не идёт, живые строки считаются от подложенных часов, оборванное соединение переподключается с
 * `last-event-id`, `stop()` не оставляет открытого сокета. Часы подложены очередью: `now()`
 * зовётся раз на ответ (подключение) и раз на каждый принятый кадр данных — в этом порядке.
 * Запуск: `node --test tools/qa/proof/sse-lag.test.mjs`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { mergeSse, startSseProbe } from './sse-lag.mjs';

const SELF_DIR = fileURLToPath(new URL('.', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (seq, at) =>
  `id: ${seq}\nevent: tool.event\ndata: ${JSON.stringify({ seq, kind: 'tool.event', at })}\n\n`;
const clockOf = (values) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
};

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/events`,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}

describe('sse-lag probe', () => {
  it('samples live frames only, counts the replayed backlog, reconnects with last-event-id', async () => {
    const seen = [];
    let connection = 0;
    const srv = await listen((req, res) => {
      connection += 1;
      seen.push(req.headers['last-event-id'] ?? null);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
      if (connection === 1) {
        // Хвост журнала (at до подключения), две живые строки, затем обрыв.
        res.write(frame(1, 900_000) + frame(2, 950_000));
        setTimeout(() => res.write(frame(3, 1_000_010)), 20);
        setTimeout(() => res.write(frame(4, 1_000_020)), 40);
        setTimeout(() => res.destroy(), 80);
      } else {
        setTimeout(() => res.write(frame(5, 1_000_100)), 20);
      }
    });
    try {
      const probe = startSseProbe({
        url: srv.url,
        // подключение 1, два кадра хвоста, две живые, подключение 2, одна живая
        now: clockOf([1_000_000, 1_000_001, 1_000_002, 1_000_050, 1_000_055, 1_000_090, 1_000_130]),
        retryMs: 20,
        warn: () => undefined,
      });
      await wait(500);
      const got = await probe.stop();
      assert.deepEqual(got.lagMs, [40, 35, 30]);
      assert.equal(got.backlog, 2);
      assert.equal(got.frames, 5);
      assert.equal(got.reconnects, 1);
      assert.deepEqual(seen, [null, '4']);
    } finally {
      await srv.close();
    }
  });

  it('stop() aborts the request: the event stream is closed on the server side', async () => {
    // Считается ответ потока (`res` закрыт клиентом), а не сокет: пул клиента может держать
    // пустое keep-alive соединение, потока на нём уже нет.
    let streams = 0;
    let closedStreams = 0;
    const srv = await listen((req, res) => {
      streams += 1;
      res.on('close', () => (closedStreams += 1));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': open\n\n');
    });
    try {
      const probe = startSseProbe({ url: srv.url, retryMs: 20, warn: () => undefined });
      await wait(150);
      assert.deepEqual([streams, closedStreams], [1, 0]);
      const got = await probe.stop();
      await wait(150);
      assert.deepEqual([streams, closedStreams], [1, 1]);
      assert.deepEqual(got, { lagMs: [], frames: 0, backlog: 0, reconnects: 0 });
    } finally {
      await srv.close();
    }
  });

  it('a probe that cannot connect only warns and resolves with no samples', async () => {
    const warned = [];
    const probe = startSseProbe({
      url: 'http://127.0.0.1:9/events',
      retryMs: 20,
      warn: (m) => warned.push(m),
    });
    await wait(150);
    const got = await probe.stop();
    assert.deepEqual(got.lagMs, []);
    assert.equal(warned.length > 0, true);
  });

  it('a non-200 answer is not read as a stream and is retried', async () => {
    let hits = 0;
    const srv = await listen((req, res) => {
      hits += 1;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"no"}');
    });
    try {
      const probe = startSseProbe({ url: srv.url, retryMs: 20, warn: () => undefined });
      await wait(200);
      const got = await probe.stop();
      assert.equal(hits > 1, true);
      assert.deepEqual([got.lagMs, got.frames, got.reconnects], [[], 0, 0]);
    } finally {
      await srv.close();
    }
  });
});

describe('sse-lag merge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sse-lag-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };

  it('mergeSse joins the lag samples of several runs in file order', () => {
    const a = write('a.json', { lagMs: [5, 7], frames: 9 });
    const b = write('b.json', { lagMs: [3], frames: 2 });
    assert.deepEqual(mergeSse([a, b]), { lagMs: [5, 7, 3] });
  });

  it('a file without lagMs array is an error naming the file', () => {
    const bad = write('bad.json', { frames: 1 });
    assert.throws(() => mergeSse([bad]), /bad\.json/);
  });

  it('CLI merge writes {lagMs} to --out and exits 0; a bad input exits 1', () => {
    const a = write('c.json', { lagMs: [1, 2] });
    const b = write('d.json', { lagMs: [4] });
    const out = join(dir, 'merged.json');
    const run = spawnSync(
      process.execPath,
      [join(SELF_DIR, 'sse-lag.mjs'), 'merge', a, b, '--out', out],
      { encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { lagMs: [1, 2, 4] });
    const bad = spawnSync(
      process.execPath,
      [join(SELF_DIR, 'sse-lag.mjs'), 'merge', join(dir, 'missing.json'), '--out', out],
      { encoding: 'utf8' },
    );
    assert.equal(bad.status, 1);
    assert.equal(
      readFileSync(out, 'utf8'),
      `${JSON.stringify({ lagMs: [1, 2, 4] })}\n`,
      'a failed merge leaves the previous output untouched',
    );
  });

  it('CLI without files or --out is a usage error (exit 2)', () => {
    const noFiles = spawnSync(
      process.execPath,
      [join(SELF_DIR, 'sse-lag.mjs'), 'merge', '--out', join(dir, 'x.json')],
      { encoding: 'utf8' },
    );
    const noOut = spawnSync(process.execPath, [join(SELF_DIR, 'sse-lag.mjs'), 'merge', 'a.json'], {
      encoding: 'utf8',
    });
    assert.deepEqual([noFiles.status, noOut.status], [2, 2]);
  });
});
