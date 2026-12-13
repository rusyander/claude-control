import { afterEach, describe, expect, it, vi } from 'vitest';
import { readListenTable } from '../listen-identity/listen-identity.ts';
import { execText, readTcpTable, sharedExec, sharedExecEntries } from './peer-process.ts';

/**
 * Чтения таблицы TCP панели (сверка ядра перед bearer, пир запроса к ядру) делят один `netstat`
 * на очередь вопросов: на загруженной машине процесс на каждый запрос копился, чтение не успевало
 * за срок, и прокладка отвечала 503 «ядро не подтверждено». Запуск процесса здесь подменён —
 * граница ОС; разбор, очередь и выбор `exec` по умолчанию — настоящие.
 */

const spawned = vi.hoisted(() => [] as string[]);
/** `true` — подмена `execFile` отвечает ошибкой (ОС не ответила), а не таблицей. */
const failing = vi.hoisted(() => ({ on: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const NETSTAT = [
    '  TCP    127.0.0.1:5190         0.0.0.0:0              LISTENING       4242',
    '  TCP    127.0.0.1:61000        127.0.0.1:5178         ESTABLISHED     777',
  ].join('\r\n');
  return {
    ...actual,
    execFile: (
      command: string,
      args: string[],
      _options: unknown,
      done: (error: Error | null, stdout: string) => void,
    ) => {
      spawned.push([command, ...args].join(' '));
      setTimeout(() => (failing.on ? done(new Error('boom'), 'partial') : done(null, NETSTAT)), 30);
      return {} as never;
    },
  };
});

afterEach(() => {
  spawned.length = 0;
  failing.on = false;
});

describe('sharedExec — один netstat на очередь вопросов панели', () => {
  it('шесть вопросов разом (пир и слушатель): два запуска, у каждого вопроса свой разбор', async () => {
    const asks = await Promise.all([
      readTcpTable(new Set([61000]), 'win32'),
      readListenTable(5190, 'win32'),
      readTcpTable(new Set([61000]), 'win32'),
      readListenTable(5190, 'win32'),
      readTcpTable(new Set([61000]), 'win32'),
      readListenTable(5190, 'win32'),
    ]);
    // Первый вопрос начал чтение; остальные пришли во время него и ждут одного следующего.
    expect(spawned).toEqual(['netstat -ano', 'netstat -ano']);
    expect(asks[0]).toEqual([{ localPort: 61000, remotePort: 5178, pid: 777 }]);
    expect(asks[1]).toEqual({
      value: [{ state: 'listen', localAddress: '127.0.0.1', localPort: 5190, pid: 4242 }],
    });
  });

  it('вопрос после конца чтения запускает своё: ответ не старше вопроса', async () => {
    await readTcpTable(new Set([61000]), 'win32');
    await readTcpTable(new Set([61000]), 'win32');
    expect(spawned).toHaveLength(2);
  });

  it('прямой execText не делится: общий только у чтений таблиц', async () => {
    await Promise.all([execText('netstat', ['-ano']), execText('netstat', ['-ano'])]);
    expect(spawned).toHaveLength(2);
  });

  // F-168: ОС не ответила — «нет данных» достаётся всем спросившим, не кэшируется, следующая очередь читает заново.
  it('ошибка execFile: все ждущие получают undefined, ошибка не кэшируется (F-168)', async () => {
    failing.on = true;
    const asks = await Promise.all(
      Array.from({ length: 6 }, () => sharedExec('netstat', ['-ano'])),
    );
    expect(asks).toEqual(Array(6).fill(undefined));
    // Первый вопрос начал чтение, пять остальных пришли во время него и ждут одного следующего.
    expect(spawned).toHaveLength(2);
    failing.on = false;
    expect(await sharedExec('netstat', ['-ano'])).toContain('LISTENING');
    expect(spawned).toHaveLength(3);
  });

  // F-169: на macOS ключ несёт номер процесса или порт — запись обязана уходить после ответа.
  it('карта общих чтений освобождает записи после ответа (F-169)', async () => {
    await Promise.all(
      Array.from({ length: 1000 }, (_, pid) =>
        sharedExec('ps', ['-o', 'lstart=', '-p', String(pid)]),
      ),
    );
    expect(sharedExecEntries()).toBe(0);
    // Запись жива, пока есть ждущие: второй вопрос на тот же ключ делит чтение, а не заводит своё.
    const first = sharedExec('ps', ['-p', '1']);
    expect(sharedExecEntries()).toBe(1);
    await first;
    expect(sharedExecEntries()).toBe(0);
  });
});
