import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedFsRepair } from './fs-repair/mini-root.fixture.ts';

/**
 * Dev-сторож как процесс: настоящий `dev-watch.mjs` над крошечным «сервером» во
 * временной папке — падение, сломанная правка, исправление, уход родителя.
 *
 * Ради чего. Сторож гасит и поднимает сервер, и ошибка в этом месте стоит
 * дорого в обе стороны: сломанная правка, погасившая работающий сервер, —
 * пустая панель; снятие ДЕРЕВОМ по номеру процесса (`taskkill /T`) цепляет
 * чужие процессы, чей давно умерший родитель носил тот же номер (так 27.09
 * погиб сторож стенда владельца). Поэтому «сервер» здесь сам запускает
 * внука: сторож обязан снять ровно сервер, а внук — пережить это. Внук
 * `detached`, как посредник чата: неотвязанного на Windows снимает сам libuv
 * (задание процесса гибнет с родителем), и его смерть ничего бы не доказала,
 * а отвязанный переживает родителя — его снимет только дерево.
 *
 * Все процессы теста снимаются по записанным номерам, по одному и только
 * живые — ни деревом, ни по имени, ни по порту.
 */

/** `DW_SRC` — сторож под проверкой (прогон на прежнем коде для «красного до»). */
const DEV_WATCH = process.env.DW_SRC
  ? new URL(`file:///${process.env.DW_SRC.replace(/\\/g, '/')}`)
  : new URL('./dev-watch.mjs', import.meta.url);
const PROBE = new URL('./dev-boot-probe.mjs', import.meta.url);
const BRAND = new URL('./brand.mjs', import.meta.url);
const RESTART = new URL('./dev-restart.mjs', import.meta.url);
const HOP_RECORDER = new URL('./hop-recorder.mjs', import.meta.url);
// Сторож пишет звенья ядру (P131): дом ядра теста — пустой временный, не настоящий.
process.env.AGENTDECK_CORE_HOME = mkdtempSync(join(tmpdir(), 'dw-core-'));

const FAKE_SERVER = `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { part } from './lib/part.ts';
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
  detached: true,
});
grand.unref();
appendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${grand.pid} \${part}\\n\`);
setInterval(() => {}, 1000);
`;

let root: string | undefined;
let watch: ChildProcess | undefined;
const recorded = new Set<number>();

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until<T>(read: () => T | undefined, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`не дождался: ${what}`);
    await pause(100);
  }
}

afterEach(async () => {
  // Сторож — свой ребёнок: объект процесса знает, жив ли он, номер не чужой.
  if (watch && watch.exitCode === null && watch.signalCode === null) watch.kill();
  watch = undefined;
  // Сервер и внуки — по номерам, которые они сами записали; только живые, по одному.
  for (const pid of recorded) if (alive(pid)) process.kill(pid);
  recorded.clear();
  await pause(300);
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  root = undefined;
});

describe('dev-сторож как процесс', () => {
  it('падение поднимает, сломанная правка не гасит, уход родителя снимает ровно сервер', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-proc-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(join(serverDir, 'src', 'index.ts'), FAKE_SERVER);
    const pidsFile = join(root, 'pids.txt');

    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: join(root, 'config'),
        AGENTDECK_DEV_DEFER: '0',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));

    const launches = (): string[][] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      const parsed = rows.map((row) => row.split(' '));
      for (const [server, grand] of parsed) {
        recorded.add(Number(server));
        recorded.add(Number(grand));
      }
      return parsed;
    };
    const launch = (n: number) =>
      until(() => launches()[n - 1], 30_000, `запуск сервера №${n}\n${log}`);

    const [first] = await launch(1);
    const firstPid = Number(first);

    // 1. Сервер упал сам — сторож поднимает его снова, не дожидаясь правки.
    process.kill(firstPid);
    const [second, secondGrand] = await launch(2);
    const secondPid = Number(second);
    expect(secondPid).not.toBe(firstPid);
    // Новый запуск виден по файлу номеров, строка о выходе доходит по каналу позже (F-97).
    await until(
      () => (/сервер вышел .*поднимаю снова через 1 с/.test(log) ? true : undefined),
      30_000,
      `строка о выходе сервера\n${log}`,
    );

    // 2. Сломанная правка модуля из графа — прежний сервер работает дальше.
    writeFileSync(join(lib, 'part.ts'), 'export const part = ;\n');
    await until(
      () => (/новая сборка не поднимается — работает прежняя/.test(log) ? true : undefined),
      30_000,
      `отказ пробы\n${log}`,
    );
    expect(log).toMatch(/part\.ts/);
    expect(alive(secondPid)).toBe(true);
    expect(launches()).toHaveLength(2);

    // 3. Исправление — обычный перезапуск: прежний сервер снят, новый с новым кодом.
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v2';\n");
    const third = await launch(3);
    const thirdPid = Number(third[0]);
    const thirdGrand = Number(third[1]);
    expect(third[2]).toBe('v2');
    await until(() => (alive(secondPid) ? undefined : true), 10_000, 'снятие прежнего сервера');
    // Прежний сервер снят без дерева: его внук жив.
    expect(alive(Number(secondGrand))).toBe(true);

    // 4. Родитель ушёл (канал IPC закрыт) — сторож гасит свой сервер и выходит сам.
    const exited = new Promise<number | null>((resolve) => watch?.once('exit', resolve));
    watch.disconnect();
    await Promise.race([exited, pause(10_000)]);
    expect(watch.exitCode).toBe(0);
    await until(() => (alive(thirdPid) ? undefined : true), 10_000, 'снятие сервера сторожем');
    expect(alive(thirdGrand)).toBe(true);
  }, 120_000);

  // Ревью 28.09 (F-199): проба после падения провалилась не из-за правки
  // (здесь — файл вне наблюдаемых каталогов пропал и вернулся) — сторож ждал
  // правку вечно, и сервер так и лежал.
  it('провал пробы без правки повторяется — сервер поднимается сам', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-reprobe-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    const gate = join(serverDir, 'src', '.gate');
    mkdirSync(lib, { recursive: true });
    mkdirSync(gate, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    // Каталог с точкой сторож не наблюдает: его файл пропадает и возвращается без правки.
    const gateFile = join(gate, 'gate.mjs');
    writeFileSync(gateFile, 'export const gate = 1;\n');
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { gate } from './.gate/gate.mjs';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${gate}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const pidsFile = join(root, 'pids.txt');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: join(root, 'config'),
        AGENTDECK_DEV_DEFER: '0',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };

    const [first] = await until(() => launches()[0], 30_000, `первый запуск\n${log}`).then((row) =>
      row.split(' '),
    );
    rmSync(gateFile);
    process.kill(Number(first));
    await until(
      () => (/новая сборка не поднимается/.test(log) ? true : undefined),
      30_000,
      `провал пробы\n${log}`,
    );
    writeFileSync(gateFile, 'export const gate = 2;\n');
    const second = await until(() => launches()[1], 60_000, `подъём без правки\n${log}`);
    expect(second.split(' ')[1]).toBe('2');
  }, 120_000);

  /**
   * Решение 30.09: пока идёт ход, правка сервера ждёт без предела (прежний
   * потолок в 10 минут рвал ход), панель видит ожидание в `dev-restart.json`,
   * а запрос «перезапустить сейчас» исполняется при ближайшей сверке.
   */
  it('правка ждёт живой ход, пока человек не попросит перезапуск', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-defer-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { part } from './lib/part.ts';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${part}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const config = join(root, 'config');
    const { appDataDirOf } = (await import(BRAND.href)) as {
      appDataDirOf: (configRoot: string) => string;
    };
    const appData = appDataDirOf(config);
    mkdirSync(appData, { recursive: true });
    // Идущий ход: запись журнала не ждущая, её процесс — сам тест, он жив.
    writeFileSync(join(appData, 'runs.json'), JSON.stringify([{ key: 'k', pid: process.pid }]));
    const pidsFile = join(root, 'pids.txt');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: config,
        AGENTDECK_DEV_DEFER_POLL_MS: '200',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };
    await until(() => launches()[0], 30_000, `первый запуск\n${log}`);

    // Запрос, оставшийся от прошлой отсрочки (сторож успел перезапустить сам),
    // новую отсрочку не срывает (ревью 30.09).
    writeFileSync(join(appData, 'dev-restart.request'), new Date().toISOString());
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v2';\n");
    const stateFile = join(appData, 'dev-restart.json');
    const state = await until(
      () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined),
      30_000,
      `состояние ожидания\n${log}`,
    );
    expect(state).toMatchObject({
      waitingFor: 'runs',
      files: ['apps/server/src/lib/part.ts'],
      runs: ['k'],
    });
    // Живой ход ждут без срока (24.10): срока перезапуска в состоянии нет.
    expect(state.capAt).toBeUndefined();
    // Строка журнала уходит в канал раньше файла состояния, но родитель читает канал асинхронно:
    // ждём саму строку, а не считаем, что она уже дошла (F-97).
    await until(
      () => (/без предела; нечитаемый журнал ходов — до 30 мин/.test(log) ? true : undefined),
      30_000,
      `строка об ожидании без предела\n${log}`,
    );
    expect(log).toMatch(/без предела; нечитаемый журнал ходов — до 30 мин/);
    // Десятки сверок подряд — сервер тот же: ход не рвётся.
    await pause(3_000);
    expect(launches()).toHaveLength(1);

    writeFileSync(join(appData, 'dev-restart.request'), new Date().toISOString());
    const second = await until(() => launches()[1], 60_000, `перезапуск по запросу\n${log}`);
    expect(second.split(' ')[1]).toBe('v2');
    await until(
      () => (/по просьбе из панели/.test(log) ? true : undefined),
      30_000,
      `строка о перезапуске по просьбе\n${log}`,
    );
    expect(existsSync(stateFile)).toBe(false);
    expect(existsSync(join(appData, 'dev-restart.request'))).toBe(false);
    // L6.1: под keepalive stdout сторожа выброшен — решения остаются в файле.
    const journal = readFileSync(join(appData, 'dev-watch.log'), 'utf8');
    expect(journal.match(/сервер запущен \(pid \d+, сторож \d+\)/g)).toHaveLength(2);
    expect(journal).toMatch(/нечитаемый журнал ходов — до 30 мин/);
    expect(journal).toMatch(/по просьбе из панели/);
    expect(journal).toMatch(/перезапуск: .*part\.ts/);
  }, 120_000);

  // Группа d9869abf:5, 25.10: занятость сверялась только до пробы сборки, а ход,
  // начатый за секунды пробы, перезапуск обрывал на рождении.
  it('ход, начатый во время пробы, перезапуск тоже ждёт', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-probe-race-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { part } from './lib/part.ts';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${part}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const config = join(root, 'config');
    const { appDataDirOf } = (await import(BRAND.href)) as {
      appDataDirOf: (configRoot: string) => string;
    };
    const appData = appDataDirOf(config);
    mkdirSync(appData, { recursive: true });
    const runsFile = join(appData, 'runs.json');
    writeFileSync(runsFile, '[]');
    const pidsFile = join(root, 'pids.txt');
    const markFile = join(root, 'probe.mark');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: config,
        AGENTDECK_DEV_DEFER_POLL_MS: '200',
        PIDS_FILE: pidsFile,
        MARK_FILE: markFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };
    await until(() => launches()[0], 30_000, `первый запуск\n${log}`);

    // v2 при загрузке отмечается и спит: проба идёт секунды, как живая.
    writeFileSync(
      join(lib, 'part.ts'),
      "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.MARK_FILE as string, 'p');\nawait new Promise((done) => setTimeout(done, 2500));\nexport const part: string = 'v2';\n",
    );
    await until(() => (existsSync(markFile) ? true : undefined), 30_000, `проба\n${log}`);
    // Ход начался посреди пробы: запись журнала живая, процесс — сам тест.
    writeFileSync(runsFile, JSON.stringify([{ key: 'k', pid: process.pid }]));
    const stateFile = join(appData, 'dev-restart.json');
    const state = await until(
      () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined),
      30_000,
      `состояние ожидания\n${log}`,
    );
    expect(state).toMatchObject({ waitingFor: 'runs', runs: ['k'] });
    await pause(2_000);
    expect(launches()).toHaveLength(1);

    writeFileSync(runsFile, '[]');
    const second = await until(() => launches()[1], 60_000, `перезапуск после хода\n${log}`);
    expect(second.split(' ')[1]).toBe('v2');
  }, 120_000);

  // 24.10: живой ход — и ход группы разделения — ждут без предела (предел D1 21.10
  // рвал поток хода посреди шага); перезапуск — когда ход кончился.
  it('правка ждёт живой ход группы и после предела, перезапускает, когда ход кончился', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-live-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { part } from './lib/part.ts';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${part}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const config = join(root, 'config');
    const { appDataDirOf } = (await import(BRAND.href)) as {
      appDataDirOf: (configRoot: string) => string;
    };
    const appData = appDataDirOf(config);
    mkdirSync(appData, { recursive: true });
    // Идущий ход группы: процесс — сам тест, он жив и переживёт перезапуск.
    writeFileSync(
      join(appData, 'runs.json'),
      JSON.stringify([
        { key: 'k', pid: process.pid, cwd: join(root, 'worktrees', 'feat-export-1a2b3c') },
      ]),
    );
    const pidsFile = join(root, 'pids.txt');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: config,
        AGENTDECK_DEV_DEFER_POLL_MS: '200',
        AGENTDECK_DEV_RUNS_CAP_MS: '3000',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };
    await until(() => launches()[0], 30_000, `первый запуск\n${log}`);

    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v2';\n");
    const stateFile = join(appData, 'dev-restart.json');
    const state = await until(
      () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined),
      30_000,
      `состояние ожидания\n${log}`,
    );
    expect(state).toMatchObject({ waitingFor: 'runs', runs: ['feat-export-1a2b3c'] });
    expect(state.capAt).toBeUndefined();
    // Вдвое дольше предела — сервер тот же: ход не рвётся.
    await pause(6_000);
    expect(launches()).toHaveLength(1);

    // Ход кончился — запись ушла из журнала, правка доезжает сама.
    writeFileSync(join(appData, 'runs.json'), '[]');
    const second = await until(() => launches()[1], 60_000, `перезапуск после хода\n${log}`);
    expect(second.split(' ')[1]).toBe('v2');
    expect(existsSync(stateFile)).toBe(false);
    const journal = readFileSync(join(appData, 'dev-watch.log'), 'utf8');
    expect(journal).not.toMatch(/предел ожидания/);
    expect(journal).not.toMatch(/по просьбе из панели/);
  }, 120_000);

  // Битый журнал ходов — «занято», которое ничем не доказано: его ждут только до предела.
  it('нечитаемый журнал ходов ждут до предела, затем перезапуск сам', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-cap-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { part } from './lib/part.ts';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${part}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const config = join(root, 'config');
    const { appDataDirOf } = (await import(BRAND.href)) as {
      appDataDirOf: (configRoot: string) => string;
    };
    const appData = appDataDirOf(config);
    mkdirSync(appData, { recursive: true });
    writeFileSync(join(appData, 'runs.json'), '{ битый');
    const pidsFile = join(root, 'pids.txt');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: config,
        AGENTDECK_DEV_DEFER_POLL_MS: '200',
        AGENTDECK_DEV_RUNS_CAP_MS: '3000',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };
    await until(() => launches()[0], 30_000, `первый запуск\n${log}`);

    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v2';\n");
    const stateFile = join(appData, 'dev-restart.json');
    const state = await until(
      () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined),
      30_000,
      `состояние ожидания\n${log}`,
    );
    expect(state).toMatchObject({ waitingFor: 'runs' });
    expect(Date.parse(state.capAt) - Date.parse(state.since)).toBe(3_000);
    const second = await until(() => launches()[1], 60_000, `перезапуск по пределу\n${log}`);
    expect(second.split(' ')[1]).toBe('v2');
    expect(existsSync(stateFile)).toBe(false);
    const journal = readFileSync(join(appData, 'dev-watch.log'), 'utf8');
    expect(journal).toMatch(/предел ожидания нечитаемого журнала ходов \(3 с\)/);
  }, 120_000);

  // Ф11: перезапуск посреди автотестов или проверки поломкой рвал прогон и
  // оставлял копию. Сторож ждёт их журналы процессов и перезапускает сам, когда
  // запись ушла.
  it('правка ждёт идущую проверку поломкой и перезапускает сама, когда та кончилась', async () => {
    root = mkdtempSync(join(tmpdir(), 'dev-watch-checks-'));
    const serverDir = join(root, 'apps', 'server');
    const lib = join(serverDir, 'src', 'lib');
    mkdirSync(lib, { recursive: true });
    mkdirSync(join(root, 'packages', 'contracts', 'src'), { recursive: true });
    copyFileSync(DEV_WATCH, join(lib, 'dev-watch.mjs'));
    seedFsRepair(join(lib, '..', '..', '..', '..'));
    copyFileSync(PROBE, join(lib, 'dev-boot-probe.mjs'));
    copyFileSync(BRAND, join(lib, 'brand.mjs'));
    copyFileSync(RESTART, join(lib, 'dev-restart.mjs'));
    copyFileSync(HOP_RECORDER, join(lib, 'hop-recorder.mjs'));
    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v1';\n");
    writeFileSync(
      join(serverDir, 'src', 'index.ts'),
      `import { appendFileSync } from 'node:fs';\nimport { part } from './lib/part.ts';\nappendFileSync(process.env.PIDS_FILE as string, \`\${process.pid} \${part}\\n\`);\nsetInterval(() => {}, 1000);\n`,
    );
    const config = join(root, 'config');
    const { appDataDirOf } = (await import(BRAND.href)) as {
      appDataDirOf: (configRoot: string) => string;
    };
    const appData = appDataDirOf(config);
    mkdirSync(appData, { recursive: true });
    // Идущая проверка поломкой: её процесс — сам тест, он жив.
    const ledger = join(appData, 'mutation-runs.json');
    writeFileSync(ledger, JSON.stringify([{ key: 'mutation:k', pid: process.pid }]));
    const pidsFile = join(root, 'pids.txt');
    let log = '';
    watch = spawn(process.execPath, [join(lib, 'dev-watch.mjs')], {
      cwd: serverDir,
      env: {
        ...process.env,
        AGENTDECK_DEV_QUIET_MS: '300',
        CLAUDE_CONFIG_DIR: config,
        AGENTDECK_DEV_DEFER_POLL_MS: '200',
        PIDS_FILE: pidsFile,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    watch.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    watch.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
    const launches = (): string[] => {
      if (!existsSync(pidsFile)) return [];
      const rows = readFileSync(pidsFile, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const row of rows) recorded.add(Number(row.split(' ')[0]));
      return rows;
    };
    await until(() => launches()[0], 30_000, `первый запуск\n${log}`);

    writeFileSync(join(lib, 'part.ts'), "export const part: string = 'v2';\n");
    const stateFile = join(appData, 'dev-restart.json');
    const state = await until(
      () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : undefined),
      30_000,
      `состояние ожидания\n${log}`,
    );
    expect(state).toMatchObject({ waitingFor: 'checks' });
    await pause(2_000);
    expect(launches()).toHaveLength(1);

    // Проверка кончилась — запись ушла из журнала, перезапуск без всякой кнопки.
    writeFileSync(ledger, '[]');
    const second = await until(() => launches()[1], 60_000, `перезапуск после проверки\n${log}`);
    expect(second.split(' ')[1]).toBe('v2');
    expect(existsSync(stateFile)).toBe(false);
  }, 120_000);
});
