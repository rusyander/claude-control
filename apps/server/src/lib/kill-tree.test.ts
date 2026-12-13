import { spawn } from 'node:child_process';
import { describe, it, expect, vi } from 'vitest';
import {
  filetimeFromMs,
  killChildProcessTree,
  killChildProcessTreeAsync,
  terminateByHandleAsync,
  killProcessTree,
  killProcessTreeAsync,
  parsePosixProcessTable,
  parseKillOutcomes,
  parseProcessTable,
  PATIENT_SNAPSHOT_TIMEOUT_MS,
  planLeftoverKill,
  planTreeKill,
  readPosixProcessTable,
  readProcessTable,
  REUSE_SLACK_MS,
  stopTreeWithGrace,
  terminateByHandle,
  type ProcessRow,
} from './kill-tree.mjs';

/**
 * Обход дерева на подменённой таблице процессов.
 *
 * Ради чего: `taskkill /T` строил дерево только по номеру родителя, и 2026-09-27
 * уборка тестового прогона сняла живого сторожа стенда — сироту, чей давно
 * мёртвый родитель отдал номер нашему процессу. Здесь ровно такая таблица.
 * Время в строках — как отдаёт снимок Windows: тики FILETIME.
 */

const T0 = Date.UTC(2026, 8, 27, 3, 16, 0);
const at = (secondsAfterT0: number): bigint => filetimeFromMs(T0 + secondsAfterT0 * 1000);
const row = (pid: number, ppid: number, created: bigint): ProcessRow => ({ pid, ppid, created });

/**
 * Сцена происшествия: сторож 500 запущен отвязанно в t=0 процессом 900, который
 * давно умер; у сторожа свои дети (сервер 501, фронт 502). В t=100 наш сервер
 * запускает оболочку и получает освободившийся номер 900. Под ней — CLI 901,
 * его MCP-сервер 902 и оболочка 903 с командой 904.
 */
const SCENE: ProcessRow[] = [
  row(0, 0, 0n),
  row(4, 0, at(-1000)),
  row(500, 900, at(0)),
  row(501, 500, at(1)),
  row(502, 500, at(2)),
  row(900, 7, at(100)),
  row(901, 900, at(101)),
  row(902, 901, at(102)),
  row(903, 901, at(103)),
  row(904, 903, at(104)),
];

describe('planTreeKill — кто наш потомок', () => {
  it('сирота с унаследованным номером родителя и более ранним созданием — НЕ потомок', () => {
    const { pids } = planTreeKill(SCENE, 900, { selfPid: -1 });
    expect(pids).not.toContain(500);
    expect(pids).not.toContain(501);
    expect(pids).not.toContain(502);
  });

  it('настоящие дети и внуки входят, листьями вперёд, корень последним', () => {
    const { pids, skipped } = planTreeKill(SCENE, 900, { selfPid: -1 });
    expect(skipped).toBeUndefined();
    expect([...pids].sort()).toEqual([900, 901, 902, 903, 904]);
    expect(pids.at(-1)).toBe(900);
    const before = (a: number, b: number): boolean => pids.indexOf(a) < pids.indexOf(b);
    expect(before(904, 903)).toBe(true);
    expect(before(903, 901)).toBe(true);
    expect(before(902, 901)).toBe(true);
  });

  it('ребёнок, созданный в тот же тик, что и родитель, — потомок (`>=`, не `>`)', () => {
    const table = [row(10, 1, at(5)), row(11, 10, at(5))];
    expect(planTreeKill(table, 10, { selfPid: -1 }).pids).toEqual([11, 10]);
  });

  it('проверка идёт от НЕПОСРЕДСТВЕННОГО родителя: внук-сирота под настоящим ребёнком отсекается', () => {
    // 21 — настоящий ребёнок 20; 22 указывает на 21, но создан раньше 21.
    const table = [row(20, 1, at(10)), row(21, 20, at(20)), row(22, 21, at(15))];
    expect(planTreeKill(table, 20, { selfPid: -1 }).pids).toEqual([21, 20]);
  });

  it('процесс без известного времени создания в дерево не входит', () => {
    const table = [row(30, 1, at(10)), row(31, 30, 0n), row(32, 31, at(12))];
    expect(planTreeKill(table, 30, { selfPid: -1 }).pids).toEqual([30]);
  });

  it('свой процесс не снимается никогда', () => {
    const table = [row(40, 1, at(10)), row(41, 40, at(11))];
    expect(planTreeKill(table, 40, { selfPid: 41 }).pids).toEqual([40]);
    expect(planTreeKill(table, 40, { selfPid: 40 }).pids).toEqual([41]);
  });

  it('петля в таблице (Idle сам себе родитель, взаимные ссылки) не вешает обход', () => {
    const table = [row(0, 0, 0n), row(50, 51, at(1)), row(51, 50, at(1))];
    expect([...planTreeKill(table, 50, { selfPid: -1 }).pids].sort()).toEqual([50, 51]);
  });
});

describe('planTreeKill — корень', () => {
  it('корень создан позже, чем был записан как наш, — номер занят чужим, не снимаем ничего', () => {
    const spawnedAt = T0 + 50_000; // записали в t=50, а процесс с номером 900 создан в t=100
    expect(planTreeKill(SCENE, 900, { spawnedAt, selfPid: -1 })).toEqual({
      pids: [],
      skipped: 'root-reused',
    });
  });

  it('корень создан до записи (или в пределах запаса на часы) — снимаем', () => {
    const recordedRightAfter = T0 + 100_000 + 5;
    expect(
      planTreeKill(SCENE, 900, { spawnedAt: recordedRightAfter, selfPid: -1 }).pids,
    ).toHaveLength(5);
    const clockSkewed = T0 + 100_000 - (REUSE_SLACK_MS - 10);
    expect(planTreeKill(SCENE, 900, { spawnedAt: clockSkewed, selfPid: -1 }).pids).toHaveLength(5);
  });

  it('корня нет в снимке — не снимаем никого, и детей по его номеру тоже', () => {
    const table = [row(61, 60, at(5))];
    expect(planTreeKill(table, 60, { selfPid: -1 })).toEqual({ pids: [], skipped: 'root-absent' });
  });

  it('у корня нет времени создания — доказать нечем, не снимаем', () => {
    const table = [row(70, 1, 0n), row(71, 70, at(5))];
    expect(planTreeKill(table, 70, { selfPid: -1 })).toEqual({ pids: [], skipped: 'root-unknown' });
  });
});

describe('parseProcessTable', () => {
  it('строки `pid ppid created`, CRLF и мусор вокруг не мешают', () => {
    expect(parseProcessTable('#< CLIXML\r\n4 0 123\r\n 500 900 134000000000000000 \r\n')).toEqual([
      row(4, 0, 123n),
      row(500, 900, 134000000000000000n),
    ]);
  });

  it('пустой вывод — снимка нет', () => {
    expect(parseProcessTable('')).toBeUndefined();
  });
});

describe('killProcessTree — сигналы', () => {
  it('Windows: сигнал каждому номеру дерева листьями вперёд, без `/T`, сирота жива', () => {
    const kill = vi.fn();
    const marked: number[] = [];
    const killed = killProcessTree(
      900,
      { selfPid: -1, onKill: (pid) => marked.push(pid) },
      { platform: 'win32', readTable: () => SCENE, kill },
    );
    expect(killed).toEqual(marked);
    expect(kill.mock.calls.map(([pid]) => pid)).toEqual(killed);
    expect(kill.mock.calls.every(([, signal]) => signal === 'SIGKILL')).toBe(true);
    expect(killed).not.toContain(500);
  });

  it('Windows без снимка: только корень — и то лишь без проверки времени', () => {
    const kill = vi.fn();
    const impl = { platform: 'win32', readTable: () => undefined, kill };
    expect(killProcessTree(900, { selfPid: -1 }, impl)).toEqual([900]);
    expect(killProcessTree(900, { selfPid: -1, spawnedAt: T0 }, impl)).toEqual([]);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  // 2026-12-12, холодная загрузка: снимок не уложился в 15 с, дерево вырождалось в корень,
  // внуки (vite, dev-сторож API) переживали перезапуск и держали порт.
  describe('Windows: медленный снимок и patientSnapshot', () => {
    it('первый снимок пуст, второй пришёл: снимается всё дерево, второй — с долгим пределом', () => {
      const kill = vi.fn();
      const calls: Array<number | undefined> = [];
      const readTable = vi.fn((timeoutMs?: number) => {
        calls.push(timeoutMs);
        return calls.length === 1 ? undefined : SCENE;
      });
      const killed = killProcessTree(
        900,
        { selfPid: -1, patientSnapshot: true },
        { platform: 'win32', readTable, kill },
      );
      expect([...killed].sort()).toEqual([900, 901, 902, 903, 904]);
      expect(killed.at(-1)).toBe(900);
      expect(calls).toEqual([undefined, PATIENT_SNAPSHOT_TIMEOUT_MS]);
    });

    it('оба снимка пусты: корень по-прежнему снимается, а проверка времени — нет', () => {
      const kill = vi.fn();
      const readTable = vi.fn(() => undefined);
      const impl = { platform: 'win32', readTable, kill };
      expect(killProcessTree(900, { selfPid: -1, patientSnapshot: true }, impl)).toEqual([900]);
      expect(readTable).toHaveBeenCalledTimes(2);
      expect(
        killProcessTree(900, { selfPid: -1, spawnedAt: T0, patientSnapshot: true }, impl),
      ).toEqual([]);
    });

    it('без patientSnapshot снимок один — как в обработчике exit', () => {
      const readTable = vi.fn(() => undefined);
      const impl = { platform: 'win32', readTable, kill: vi.fn() };
      expect(killProcessTree(900, { selfPid: -1 }, impl)).toEqual([900]);
      expect(readTable).toHaveBeenCalledTimes(1);
    });

    // F-160/F-367: сторож терял цикл событий до 75 с на одно снятие (синхронные снимки). Асинхронное
    // снятие делает те же вызовы снимка, но таймер сторожа в это время тикает.
    describe('killProcessTreeAsync', () => {
      const slow = (ms: number, value: ProcessRow[] | undefined) =>
        new Promise<ProcessRow[] | undefined>((done) => setTimeout(() => done(value), ms));

      it('медленный снимок не блокирует цикл событий: таймер тикает, дерево снято целиком', async () => {
        const kill = vi.fn();
        const calls: Array<number | undefined> = [];
        const readTableAsync = vi.fn((timeoutMs?: number) => {
          calls.push(timeoutMs);
          return calls.length === 1 ? slow(300, undefined) : slow(300, SCENE);
        });
        let ticks = 0;
        const timer = setInterval(() => (ticks += 1), 50);
        const killed = await killProcessTreeAsync(
          900,
          { selfPid: -1, patientSnapshot: true },
          { platform: 'win32', readTableAsync, kill },
        );
        clearInterval(timer);
        expect([...killed].sort()).toEqual([900, 901, 902, 903, 904]);
        expect(calls).toEqual([undefined, PATIENT_SNAPSHOT_TIMEOUT_MS]);
        // Синхронное чтение держало бы цикл ~600 мс без единого тика; под нагрузкой машины
        // таймер отстаёт, поэтому порог — «несколько», а не «почти все 12».
        expect(ticks).toBeGreaterThanOrEqual(4);
      });

      it('те же правила, что у синхронного: оба снимка пусты — корень; со spawnedAt — ничего; без patientSnapshot снимок один', async () => {
        const readTableAsync = vi.fn(async () => undefined);
        const impl = { platform: 'win32', readTableAsync, kill: vi.fn() };
        expect(
          await killProcessTreeAsync(900, { selfPid: -1, patientSnapshot: true }, impl),
        ).toEqual([900]);
        expect(readTableAsync).toHaveBeenCalledTimes(2);
        expect(
          await killProcessTreeAsync(
            900,
            { selfPid: -1, spawnedAt: T0, patientSnapshot: true },
            impl,
          ),
        ).toEqual([]);
        readTableAsync.mockClear();
        await killProcessTreeAsync(900, { selfPid: -1 }, impl);
        expect(readTableAsync).toHaveBeenCalledTimes(1);
      });
    });

    it('снимок получился с первого раза: второго не заказывается', () => {
      const readTable = vi.fn(() => SCENE);
      killProcessTree(
        900,
        { selfPid: -1, patientSnapshot: true },
        { platform: 'win32', readTable, kill: vi.fn() },
      );
      expect(readTable).toHaveBeenCalledTimes(1);
    });

    it('readProcessTable передаёт предел PowerShell, по умолчанию 15 с', () => {
      const seen: number[] = [];
      const run = (_c: string, _a: readonly string[], options: object) => {
        seen.push((options as { timeout: number }).timeout);
        return { stdout: '900 7 1\n', status: 0 };
      };
      readProcessTable(run);
      readProcessTable(run, PATIENT_SNAPSHOT_TIMEOUT_MS);
      expect(seen).toEqual([15_000, PATIENT_SNAPSHOT_TIMEOUT_MS]);
    });
  });

  it('отказ сигнала (процесса уже нет) не выходит наружу', () => {
    const kill = vi.fn(() => {
      throw new Error('ESRCH');
    });
    expect(() =>
      killProcessTree(900, { selfPid: -1 }, { platform: 'win32', readTable: () => SCENE, kill }),
    ).not.toThrow();
  });

  it('POSIX: своя группа — одним сигналом группе; нет группы — самому процессу', () => {
    const kill = vi.fn();
    killProcessTree(77, { group: true }, { platform: 'linux', kill });
    expect(kill.mock.calls).toEqual([[-77, 'SIGTERM']]);

    const noGroup = vi.fn((pid: number) => {
      if (pid < 0) throw new Error('ESRCH');
    });
    killProcessTree(77, { group: true }, { platform: 'linux', kill: noGroup });
    expect(noGroup.mock.calls).toEqual([
      [-77, 'SIGTERM'],
      [77, 'SIGTERM'],
    ]);
  });

  // Ревью 28.09 (F-144): без своей группы сигнал получал один корень — дети CLI
  // (Bash-инструменты, MCP-серверы) переживали «Остановить».
  it('POSIX без группы: потомки по снимку листьями вперёд, корень последним', () => {
    const kill = vi.fn();
    const pids = killProcessTree(
      900,
      { selfPid: -1 },
      { platform: 'linux', readTable: () => SCENE, kill },
    );
    expect(pids).toEqual([902, 904, 903, 901, 900]);
    expect(kill.mock.calls.at(-1)).toEqual([900, 'SIGTERM']);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(500);
  });

  it('POSIX: корень моложе spawnedAt — номер чужой, не трогаем', () => {
    const kill = vi.fn();
    const impl = { platform: 'linux', readTable: () => SCENE, kill };
    expect(killProcessTree(900, { selfPid: -1, spawnedAt: T0 }, impl)).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  // Linux 20.10 (alpine): busybox `ps` не знает `-A -o etime`, снимка нет — и номер
  // из журнала, занятый чужим процессом, снимался без проверки времени.
  it('POSIX без снимка: со spawnedAt не трогаем; без него — сам процесс', () => {
    const kill = vi.fn();
    const impl = { platform: 'linux', readTable: () => undefined, kill };
    expect(killProcessTree(900, { selfPid: -1, spawnedAt: T0 }, impl)).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(killProcessTree(900, { selfPid: -1 }, impl)).toEqual([900]);
    expect(kill.mock.calls).toEqual([[900, 'SIGTERM']]);
  });

  it('разбор `ps -o etime`: дни, часы, минуты → время создания', () => {
    const now = T0 + 90_061_000;
    const rows = parsePosixProcessTable('  1     0 1-01:01:01\n 42     1    00:05\nмусор\n', now);
    expect(rows).toEqual([
      { pid: 1, ppid: 0, created: filetimeFromMs(T0) },
      { pid: 42, ppid: 1, created: filetimeFromMs(now - 5_000) },
    ]);
  });

  // Ревью 28.09 (F-205): при таймауте разбирался обрывок вывода — корня в нём
  // могло не быть, и «root-absent» не снимал ничего.
  it('снимок с таймаутом или сбоем считается отсутствующим', () => {
    const partial = { stdout: '900 7 1\n', status: null, error: new Error('ETIMEDOUT') };
    expect(readProcessTable(() => partial)).toBeUndefined();
    expect(readPosixProcessTable(() => partial)).toBeUndefined();
    expect(readProcessTable(() => ({ stdout: '900 7 1\n', status: 1 }))).toBeUndefined();
    expect(readProcessTable(() => ({ stdout: '900 7 1\n', status: 0 }))).toEqual([
      { pid: 900, ppid: 7, created: 1n },
    ]);
  });

  it('Windows: снятие по дескриптору получает время создания из снимка; «reused» не возвращается', () => {
    const kill = vi.fn();
    const terminate = vi.fn((targets: readonly { pid: number; created: bigint | undefined }[]) => {
      const outcomes = new Map(targets.map((t) => [t.pid, 'killed' as const]));
      outcomes.set(902, 'reused' as never);
      return outcomes as never;
    });
    const killed = killProcessTree(
      900,
      { selfPid: -1 },
      { platform: 'win32', readTable: () => SCENE, kill, terminate },
    );
    expect(terminate.mock.calls[0]![0]).toContainEqual({ pid: 904, created: at(104) });
    expect(killed).not.toContain(902);
    expect(killed.at(-1)).toBe(900);
    expect(kill).not.toHaveBeenCalled();
  });

  it('Windows: помощник снятия недоступен — по номеру, как прежде', () => {
    const kill = vi.fn();
    const killed = killProcessTree(
      900,
      { selfPid: -1 },
      { platform: 'win32', readTable: () => SCENE, kill, terminate: () => undefined },
    );
    expect(killed).toHaveLength(5);
    expect(kill).toHaveBeenCalledTimes(5);
  });

  it('разбор исходов снятия: чужие строки пропускаются, пустой — снятия не было', () => {
    expect(parseKillOutcomes('#< CLIXML\r\n904 killed\r\n902 reused\r\n7 maybe\r\n')).toEqual(
      new Map([
        [904, 'killed'],
        [902, 'reused'],
      ]),
    );
    expect(parseKillOutcomes('')).toBeUndefined();
    expect(terminateByHandle([{ pid: 1, created: 0n }])).toBeUndefined();
  });

  it('негодный номер — ничего не делаем', () => {
    const kill = vi.fn();
    expect(killProcessTree(0, {}, { platform: 'win32', readTable: () => SCENE, kill })).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  // Пауза группы 23.10 (N1b): сервер снимает всё под посредником одним снимком,
  // пока дерево цело, а посредник остаётся — он сам скажет код выхода CLI.
  it('keepRoot: только потомки, корень жив — Windows, POSIX и группа POSIX', () => {
    for (const platform of ['win32', 'linux']) {
      const kill = vi.fn();
      const killed = killProcessTree(
        900,
        { selfPid: -1, keepRoot: true, group: platform === 'linux' },
        { platform, readTable: () => SCENE, kill },
      );
      expect([...killed].sort()).toEqual([901, 902, 903, 904]);
      expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(900);
      expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(-900);
    }
  });

  it('keepRoot без снимка: не снимается ничего, и корень тоже', () => {
    for (const platform of ['win32', 'linux']) {
      const kill = vi.fn();
      const impl = { platform, readTable: () => undefined, kill };
      expect(killProcessTree(900, { selfPid: -1, keepRoot: true }, impl)).toEqual([]);
      expect(kill).not.toHaveBeenCalled();
    }
  });
});

describe('killChildProcessTree — корень-дочерний', () => {
  const fake = (codes: { exitCode?: number | null; signalCode?: NodeJS.Signals | null }) => ({
    pid: 900,
    kill: vi.fn(() => true),
    ...codes,
  });

  it('patientSnapshot доходит до снятия дерева: первый пустой снимок повторяется с долгим пределом (F-368)', () => {
    const calls: Array<number | undefined> = [];
    const readTable = vi.fn((timeoutMs?: number) => {
      calls.push(timeoutMs);
      return calls.length === 1 ? undefined : SCENE;
    });
    const killed = killChildProcessTree(
      fake({ exitCode: null, signalCode: null }) as never,
      { selfPid: -1, patientSnapshot: true },
      { platform: 'win32', readTable, kill: vi.fn() },
    );
    expect(calls).toEqual([undefined, PATIENT_SNAPSHOT_TIMEOUT_MS]);
    expect([...killed].sort()).toEqual([900, 901, 902, 903, 904]);
  });

  it('вышедший дочерний по номеру не снимается: номер мог достаться другому', () => {
    const readTable = vi.fn(() => SCENE);
    const kill = vi.fn();
    const child = fake({ exitCode: 0, signalCode: null });
    expect(
      killChildProcessTree(child as never, { selfPid: -1 }, { platform: 'win32', readTable, kill }),
    ).toEqual([]);
    expect(readTable).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });

  it('убитый сигналом — тоже вышедший', () => {
    const readTable = vi.fn(() => SCENE);
    const child = fake({ exitCode: null, signalCode: 'SIGTERM' });
    killChildProcessTree(
      child as never,
      { selfPid: -1 },
      { platform: 'win32', readTable, kill: vi.fn() },
    );
    expect(readTable).not.toHaveBeenCalled();
  });

  it('подделка без кодов выхода по номеру не снимается (иначе тест снял бы чужой 900)', () => {
    const readTable = vi.fn(() => SCENE);
    const child = fake({});
    killChildProcessTree(
      child as never,
      { selfPid: -1 },
      { platform: 'win32', readTable, kill: vi.fn() },
    );
    expect(readTable).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });

  it('живой дочерний — дерево целиком, и `kill()` самому', () => {
    const kill = vi.fn();
    const child = fake({ exitCode: null, signalCode: null });
    const killed = killChildProcessTree(
      child as never,
      { selfPid: -1 },
      {
        platform: 'win32',
        readTable: () => SCENE,
        kill,
      },
    );
    expect([...killed].sort()).toEqual([900, 901, 902, 903, 904]);
    expect(child.kill).toHaveBeenCalled();
  });

  // Ревью 28.09 (F-308): у `detached`-запуска оболочка-лидер выходит, а её дети
  // держат порт. Раньше `kill(-pid)` доставал группу и так; после проверки
  // «лидер жив» снималась только оболочка — сирота оставался на порту.
  describe('POSIX: лидер группы вышел, члены живы', () => {
    const exited = () => fake({ exitCode: 0, signalCode: null });

    it('группа снимается сигналом по номеру группы', () => {
      const kill = vi.fn();
      const readGroups = () => [
        { pid: 901, pgid: 900 },
        { pid: 902, pgid: 900 },
        { pid: 1, pgid: 1 },
      ];
      const killed = killChildProcessTree(
        exited() as never,
        { group: true },
        { platform: 'linux', readGroups, kill },
      );
      expect(kill).toHaveBeenCalledWith(-900, 'SIGTERM');
      expect(killed).toEqual([901, 902]);
    });

    it('номер лидера занят живым процессом — группа чужая, не трогаем', () => {
      const kill = vi.fn();
      const readGroups = () => [
        { pid: 900, pgid: 900 },
        { pid: 901, pgid: 900 },
      ];
      killChildProcessTree(
        exited() as never,
        { group: true },
        { platform: 'linux', readGroups, kill },
      );
      expect(kill).not.toHaveBeenCalled();
    });

    it('без своей группы (не detached) и на Windows — ничего по номеру', () => {
      const kill = vi.fn();
      const readGroups = vi.fn(() => [{ pid: 901, pgid: 900 }]);
      killChildProcessTree(exited() as never, {}, { platform: 'linux', readGroups, kill });
      killChildProcessTree(
        exited() as never,
        { group: true },
        { platform: 'win32', readGroups, kill },
      );
      expect(kill).not.toHaveBeenCalled();
    });
  });
});

// F-372: у асинхронного близнеца тестов не было, проход параметров проверялся лишь у синхронного.
describe('killChildProcessTreeAsync — корень-дочерний без блокировки цикла', () => {
  const live = () => ({
    pid: 900,
    kill: vi.fn(() => true),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  });
  const later = <T>(ms: number, value: T) =>
    new Promise<T>((done) => setTimeout(() => done(value), ms));

  it('patientSnapshot доходит до асинхронного снятия: первый пустой снимок повторяется с долгим пределом (F-368)', async () => {
    const calls: Array<number | undefined> = [];
    const readTableAsync = vi.fn(async (timeoutMs?: number) => {
      calls.push(timeoutMs);
      return calls.length === 1 ? undefined : SCENE;
    });
    const child = live();
    const killed = await killChildProcessTreeAsync(
      child as never,
      { selfPid: -1, patientSnapshot: true },
      { platform: 'win32', readTableAsync, kill: vi.fn() },
    );
    expect(calls).toEqual([undefined, PATIENT_SNAPSHOT_TIMEOUT_MS]);
    expect([...killed].sort()).toEqual([900, 901, 902, 903, 904]);
    expect(child.kill).toHaveBeenCalled();
  });

  // F-98: за время снимка процесс вышел, а его номер достался чужому (в снимке 900 уже новый
  // процесс с потомком): синхронный близнец не снял бы ничего, асинхронный снимал чужое дерево.
  it('вышел за время снимка: ничего не снимается ни по дескриптору, ни по номеру (F-98)', async () => {
    for (const path of ['signal', 'handle'] as const) {
      const child = live();
      const kill = vi.fn();
      const terminate = vi.fn();
      const terminateAsync = vi.fn(async () => undefined);
      const readTableAsync = async () => {
        await later(30, undefined);
        child.exitCode = 0;
        return SCENE;
      };
      const impl =
        path === 'signal'
          ? { platform: 'win32', readTableAsync, kill, terminate }
          : { platform: 'win32', readTableAsync, kill, terminateAsync };
      const killed = await killChildProcessTreeAsync(
        child as never,
        { selfPid: -1, group: false, patientSnapshot: true },
        impl,
      );
      expect(killed, path).toEqual([]);
      expect(kill, path).not.toHaveBeenCalled();
      expect(terminate, path).not.toHaveBeenCalled();
      expect(terminateAsync, path).not.toHaveBeenCalled();
      expect(child.kill, path).toHaveBeenCalled();
    }
  });

  it('вышел, пока помощник снимал по дескриптору и не ответил: по номеру не снимается', async () => {
    const child = live();
    const kill = vi.fn();
    const terminateAsync = async () => {
      child.exitCode = 0;
      return undefined;
    };
    const killed = await killChildProcessTreeAsync(
      child as never,
      { selfPid: -1 },
      { platform: 'win32', readTableAsync: async () => SCENE, kill, terminateAsync },
    );
    expect(killed).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
  });

  it('живой за время снимка — дерево снимается по дескриптору, итог берётся из исходов', async () => {
    const child = live();
    const terminateAsync = vi.fn(async (targets: readonly { pid: number }[]) => {
      return new Map(
        targets.map((target) => [target.pid, target.pid === 902 ? 'reused' : 'killed'] as const),
      );
    });
    const killed = await killChildProcessTreeAsync(
      child as never,
      { selfPid: -1 },
      { platform: 'win32', readTableAsync: () => later(20, SCENE), kill: vi.fn(), terminateAsync },
    );
    expect([...killed].sort()).toEqual([900, 901, 903, 904]);
    expect(terminateAsync).toHaveBeenCalledTimes(1);
    expect(terminateAsync.mock.calls[0]![0].map((target) => target.pid).sort()).toEqual([
      900, 901, 902, 903, 904,
    ]);
  });

  it('вышедший до вызова — по номеру не снимается, `kill()` самому', async () => {
    const readTableAsync = vi.fn(async () => SCENE);
    const child = { ...live(), exitCode: 0 };
    expect(
      await killChildProcessTreeAsync(
        child as never,
        { selfPid: -1 },
        { platform: 'win32', readTableAsync, kill: vi.fn() },
      ),
    ).toEqual([]);
    expect(readTableAsync).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });
});

// F-371: снятие по дескриптору тоже не должно держать цикл событий сторожа (раньше `spawnSync`).
describe('terminateByHandleAsync — снятие по дескриптору без блокировки', () => {
  it('исходы разбираются из ответа помощника; запуск асинхронный', async () => {
    let call: { args: readonly string[]; options: { env: Record<string, string> } } | undefined;
    const run = (
      _command: string,
      args: readonly string[],
      options: object,
      done: (error: Error | null, stdout: string) => void,
    ) => {
      call = { args, options: options as never };
      setTimeout(() => done(null, '904 killed\r\n902 reused\r\n'), 20);
    };
    let ticked = false;
    setTimeout(() => (ticked = true), 5);
    const outcomes = await terminateByHandleAsync(
      [
        { pid: 904, created: 5n },
        { pid: 902, created: 7n },
        { pid: 1, created: 0n },
      ],
      run,
    );
    expect(ticked).toBe(true);
    expect(outcomes).toEqual(
      new Map([
        [904, 'killed'],
        [902, 'reused'],
      ]),
    );
    expect(call!.options.env.AGENTDECK_KILL_PLAN).toBe('904 5;902 7');
  });

  it('ошибка запуска или пустая цель — `undefined` (вызывающий снимет по номеру)', async () => {
    const failing = (
      _c: string,
      _a: readonly string[],
      _o: object,
      done: (error: Error | null, stdout: string) => void,
    ) => done(new Error('exit 3'), '');
    expect(await terminateByHandleAsync([{ pid: 1, created: 5n }], failing)).toBeUndefined();
    expect(await terminateByHandleAsync([{ pid: 1, created: 0n }], failing)).toBeUndefined();
    const throwing = () => {
      throw new Error('EPERM');
    };
    expect(await terminateByHandleAsync([{ pid: 1, created: 5n }], throwing)).toBeUndefined();
  });
});

// Настоящий путь без подмен: свой дочерний узел-заглушка снимается снимком ОС и дескриптором (Windows)
// или `ps` и сигналом (POSIX); остальных процессов тест не касается.
describe('killChildProcessTreeAsync — настоящее снятие своего дочернего', () => {
  it('дочерний узел-заглушка выходит после асинхронного снятия', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const gone = new Promise<void>((done) => child.once('exit', () => done()));
    try {
      await new Promise((done) => setTimeout(done, 300));
      const killed = await killChildProcessTreeAsync(child, {
        group: process.platform !== 'win32',
      });
      expect(killed).toContain(child.pid);
      await Promise.race([
        gone,
        new Promise((_, fail) => setTimeout(() => fail(new Error('заглушка не вышла')), 20_000)),
      ]);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      // Подстраховка по собственному дескриптору, не по имени.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 40_000);
});

// F-66 (POSIX): корень, глухой к SIGTERM (`trap '' TERM`), держал `tests-cli run`
// без конца после предела. Платформа и сигналы подменены — хоста Linux/macOS тут
// нет; путь тот же, что у `runPlan` в tools/tests-cli.mjs.
describe('stopTreeWithGrace — добивание глухого корня (POSIX)', () => {
  const posix = () => {
    const kill = vi.fn();
    const child = {
      pid: 900,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(() => true),
    };
    const impl = {
      platform: 'linux',
      readTable: () => [row(900, 7, at(100)), row(901, 900, at(101))],
      kill,
    };
    return { child, kill, impl };
  };

  it('корень пропустил SIGTERM — через запас SIGKILL по своему дескриптору, не раньше', () => {
    vi.useFakeTimers();
    try {
      const { child, kill, impl } = posix();
      stopTreeWithGrace(child as never, { graceMs: 5_000 }, impl);
      expect(kill).toHaveBeenCalledWith(901, 'SIGTERM');
      expect(kill).toHaveBeenCalledWith(900, 'SIGTERM');
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
      vi.advanceTimersByTime(4_999);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
      vi.advanceTimersByTime(1);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(kill).not.toHaveBeenCalledWith(900, 'SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('корень вышел в запасе — SIGKILL не уходит: номер мог достаться чужому', () => {
    vi.useFakeTimers();
    try {
      const { child, impl } = posix();
      stopTreeWithGrace(child as never, { graceMs: 5_000 }, impl);
      child.signalCode = 'SIGTERM';
      vi.advanceTimersByTime(10_000);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('выход дождались и добивание отменено — SIGKILL не уходит и живому', () => {
    vi.useFakeTimers();
    try {
      const { child, impl } = posix();
      const cancel = stopTreeWithGrace(child as never, { graceMs: 5_000 }, impl);
      cancel();
      vi.advanceTimersByTime(10_000);
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });
});

// Ревью 28.09 (F-206): между снимком и сигналом номер мог освободиться и
// достаться другому — `process.kill(pid)` снял бы чужого. Снятие идёт по
// ДЕСКРИПТОРУ: время создания сверяется на том же дескрипторе, которым потом
// завершается процесс. Настоящие процессы Windows; «чужой» — живой процесс,
// чьё время создания не совпадает со снимком (как у занявшего номер).
describe.runIf(process.platform === 'win32')('killProcessTree — по дескриптору (Windows)', () => {
  const sleeper = async (): Promise<import('node:child_process').ChildProcess> => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((resolve) => child.once('spawn', resolve));
    return child;
  };
  const exited = (child: import('node:child_process').ChildProcess, ms: number) =>
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), ms);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  it('номер из снимка занят процессом с другим временем создания — не снимаем', async () => {
    const child = await sleeper();
    try {
      const table = readProcessTable()!;
      // Снимок видел «прежних» владельцев номеров — корня и его детей (conhost
      // консольного процесса): каждый на секунду старше нынешнего.
      const tree = new Set([
        child.pid,
        ...table.filter((r) => r.ppid === child.pid).map((r) => r.pid),
      ]);
      const stale = table.map((item) =>
        tree.has(item.pid) ? { ...item, created: item.created - 10_000_000n } : item,
      );
      const killed = killProcessTree(
        child.pid!,
        { selfPid: -1 },
        { platform: 'win32', readTable: () => stale },
      );
      expect(killed).toEqual([]);
      expect(await exited(child, 1_000)).toBe(false);
    } finally {
      child.kill();
    }
  }, 30_000);

  it('время создания совпало — снимаем', async () => {
    const child = await sleeper();
    try {
      const killed = killProcessTree(child.pid!, { selfPid: -1 });
      expect(killed.at(-1)).toBe(child.pid);
      expect(await exited(child, 5_000)).toBe(true);
    } finally {
      child.kill();
    }
  }, 30_000);
});

/**
 * Добивание пережившего команду (Ф9): дерево записано за прогон, команда вышла.
 * Наш 901 (записан) жив; его сын 905 создан после последнего снимка; 903
 * (записан) мёртв, а его сирота 906 создана после него — наша. Номер мёртвого
 * 904 занял чужой 904' позже, и его сын 907 — не наш. Сторож 500 и его дети в
 * записи не значатся и не тронуты.
 */
describe('planLeftoverKill — что пережило команду', () => {
  const known = new Map<number, bigint>([
    [900, at(100)],
    [901, at(101)],
    [903, at(103)],
    [904, at(104)],
  ]);
  const AFTER: ProcessRow[] = [
    row(4, 0, at(-1000)),
    row(500, 900, at(0)),
    row(501, 500, at(1)),
    row(901, 900, at(101)),
    row(905, 901, at(150)),
    row(906, 903, at(120)),
    row(904, 7, at(200)),
    row(907, 904, at(201)),
  ];

  it('живые записанные, их дети и сироты мёртвых записанных — листьями вперёд', () => {
    const pids = planLeftoverKill(AFTER, known, { selfPid: -1 });
    expect([...pids].sort()).toEqual([901, 905, 906]);
    expect(pids.indexOf(905)).toBeLessThan(pids.indexOf(901));
  });

  it('номер записанного занят новым процессом — ни он, ни его дети не тронуты', () => {
    const pids = planLeftoverKill(AFTER, known, { selfPid: -1 });
    expect(pids).not.toContain(904);
    expect(pids).not.toContain(907);
    expect(pids).not.toContain(500);
  });

  it('себя не снимает', () => {
    expect(planLeftoverKill(AFTER, known, { selfPid: 901 })).not.toContain(901);
  });
});
