import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';

/**
 * Порт, который тест должен знать ДО запуска того, кто его слушает (половины панели у сторожа,
 * сервер своей модели, закреплённый порт запуска проекта). Двойник ядра —
 * `apps/core/src/__fixtures__/stable-port.ts`: ядро и панель не импортируют друг друга.
 *
 * Почему не «занять у ОС порт 0 и сразу отдать»: освобождённый эфемерный порт ОС тут же выдаёт
 * следующему `listen(0)` или исходящему соединению, а наборы идут в параллельных воркерах — между
 * выбором и `listen` порт уходит соседу, и тест краснеет не по своей вине. Здесь порт берётся ВНЕ
 * эфемерного диапазона этой машины (Windows `netsh … dynamicport`, Linux `ip_local_port_range`,
 * macOS `portrange`): ОС его сама никому не выдаст, занять его может только тот, кто назвал номер
 * явно. Случайный номер + настоящая привязка при выборе отсекают занятые и запрещённые порты
 * (исключённые диапазоны Hyper-V дают EACCES). Остаток — два воркера выбрали один номер в одно
 * окно — закрывает `withStablePort`: занят (EADDRINUSE) — новый номер, не больше `attempts` раз.
 */

/** Диапазон портов, которые ОС раздаёт сама (включительно). */
export interface PortRange {
  from: number;
  to: number;
}

const LOWEST = 20_000;
const MAX_PICKS = 64;

/** Умолчания ОС, если спросить не удалось: IANA (Windows, macOS) и Linux. */
function defaultRange(platform: NodeJS.Platform): PortRange {
  return platform === 'linux' ? { from: 32_768, to: 60_999 } : { from: 49_152, to: 65_535 };
}

/** Первые два числа вывода — начало и второе поле (число портов у netsh, конец у Linux/macOS). */
function twoNumbers(text: string): [number, number] | undefined {
  const found = text.match(/\d+/g);
  if (!found || found.length < 2) return undefined;
  return [Number(found[0]), Number(found[1])];
}

/** Эфемерный диапазон этой машины; не прочитался — умолчание ОС. */
export function ephemeralRange(platform: NodeJS.Platform = process.platform): PortRange {
  try {
    if (platform === 'linux') {
      const pair = twoNumbers(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8'));
      if (pair) return { from: pair[0], to: pair[1] };
    } else if (platform === 'win32') {
      // Вывод netsh переведён на язык системы — берутся числа, не подписи: начало и количество.
      const out = spawnSync('netsh', ['int', 'ipv4', 'show', 'dynamicport', 'tcp'], {
        encoding: 'latin1',
        windowsHide: true,
        timeout: 10_000,
      });
      const pair = out.status === 0 ? twoNumbers(out.stdout) : undefined;
      if (pair) return { from: pair[0], to: pair[0] + pair[1] - 1 };
    } else if (platform === 'darwin') {
      const out = spawnSync(
        'sysctl',
        ['-n', 'net.inet.ip.portrange.first', 'net.inet.ip.portrange.last'],
        { encoding: 'utf8', timeout: 10_000 },
      );
      const pair = out.status === 0 ? twoNumbers(out.stdout) : undefined;
      if (pair) return { from: pair[0], to: pair[1] };
    }
  } catch {
    // Нечем спросить — умолчание ОС ниже.
  }
  return defaultRange(platform);
}

/**
 * Где выбирать: ниже эфемерного диапазона (от 20000), а если он начинается слишком низко — выше
 * него. Места нет ни там, ни там — `undefined`: такой машине тест вне диапазона не гарантировать.
 */
export function stableRange(ephemeral: PortRange): PortRange | undefined {
  if (ephemeral.from - LOWEST >= 1_000) return { from: LOWEST, to: ephemeral.from - 1 };
  if (65_535 - ephemeral.to >= 1_000) return { from: ephemeral.to + 1, to: 65_535 };
  return undefined;
}

let range: PortRange | undefined;

/** Привязка к 127.0.0.1:port (exclusive) — и сразу закрыть; код ошибки или `undefined`. */
function bindError(port: number): Promise<string | undefined> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? error.message));
    probe.listen({ host: '127.0.0.1', port, exclusive: true }, () =>
      probe.close(() => done(undefined)),
    );
  });
}

/** Свободный сейчас порт вне эфемерного диапазона этой машины. */
export async function stablePort(): Promise<number> {
  range ??= stableRange(ephemeralRange()) ?? {
    from: LOWEST,
    to: 65_535,
  };
  const tried: string[] = [];
  for (let pick = 0; pick < MAX_PICKS; pick += 1) {
    const port = range.from + Math.floor(Math.random() * (range.to - range.from + 1));
    const error = await bindError(port);
    if (!error) return port;
    tried.push(`${port}: ${error}`);
  }
  throw new Error(
    `stable port: no free port in ${range.from}-${range.to} after ${MAX_PICKS} picks (${tried.slice(-5).join(', ')})`,
  );
}

/** Ошибка «порт занят» для `withStablePort`: запуск увидел, что его порт держит другой. */
export function portTaken(port: number, detail: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`port ${port} taken: ${detail}`), { code: 'EADDRINUSE' });
}

/**
 * Запустить `start` на стабильном порту; занят (ошибка с кодом EADDRINUSE — от `listen` или
 * `portTaken`) — новый порт, всего `attempts` попыток. Любая другая ошибка — сразу наверх.
 */
export async function withStablePort<T>(
  start: (port: number) => Promise<T>,
  attempts = 5,
): Promise<T> {
  const taken: string[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = await stablePort();
    try {
      return await start(port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      taken.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`stable port: taken on every one of ${attempts} attempts: ${taken.join('; ')}`);
}
