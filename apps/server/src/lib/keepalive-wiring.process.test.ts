import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stablePort } from './__fixtures__/stable-port.ts';

/**
 * Проводка сторожа (`tools/keepalive.mjs`) — то, что чистые части (`keepalive-restart.mjs`) проверить
 * не могут: какие функции сторож им отдаёт и в каком порядке зовёт (F-106). Настоящий сторож отдельным
 * процессом; `pnpm` в PATH — подставной, он поднимает «половины» на свободных портах; время сжато
 * переменными `AGENTDECK_KEEPALIVE_PROBE_MS` / `_TIME_SCALE`. Откат любой из четырёх строк проводки
 * краснит тест: запись дерева на первом ответе (`recordOnAnswer`), проверка `isOwnLeftover` перед
 * снятием слушателя порта, страж наложения опросов и сброс записи в `beginLaunch`.
 *
 * Сценарий: половина отвечает, сторож записывает её дерево; половина «глохнет» (закрывает порт, но
 * жива); сторож решает перезапуск; в это время порт держит ЧУЖОЙ процесс — не потомок записанного
 * дерева. Сторож обязан сказать «чужой процесс — не трогаю» и оставить его живым.
 *
 * `KA_SRC` — другой файл сторожа (мутант с откатом строки для красного прогона).
 */

const SCRIPT = resolve(__dirname, '../../../..', process.env.KA_SRC ?? 'tools/keepalive.mjs');

let root = '';
let keepalive: ChildProcess | undefined;
/** Номера всех процессов, которые тест или его заглушки запустили: по ним, а не по имени, уборка. */
const spawned = new Set<number>();

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Номера из `pids.log`, куда пишут заглушки при старте. */
function loggedPids(): number[] {
  const file = join(root, 'pids.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => Number(line.split(' ')[1]))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

afterEach(async () => {
  // Заглушки выходят сами, когда пропал файл-пропуск; сторож — свой ребёнок, снимается по дескриптору.
  if (root) rmSync(join(root, 'alive'), { force: true });
  keepalive?.kill();
  keepalive = undefined;
  await pause(1_000);
  // Страховка: записанный номер, который ещё жив, снимается по номеру (только свои).
  for (const pid of [...spawned, ...(root ? loggedPids() : [])]) {
    if (alive(pid)) {
      try {
        process.kill(pid);
      } catch {
        // Вышел между проверкой и сигналом.
      }
    }
  }
  spawned.clear();
  await pause(300);
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  root = '';
});

/** Подставная половина: слушает порт сразу; «глохнет» (закрывает порт, но живёт) по файлу `<id>.deaf`. */
const FAKE_HALF = `
import { createServer } from 'node:net';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.FAKE_DIR;
const filter = process.argv[process.argv.indexOf('--filter') + 1] ?? '';
const id = filter.endsWith('web') ? 'web' : 'server';
const port = Number(id === 'web' ? process.env.WEB_PORT : process.env.PORT);
const server = createServer((s) => s.end());
server.listen(port, '127.0.0.1', () => appendFileSync(join(dir, 'pids.log'), id + ' ' + process.pid + '\\n'));
server.on('error', () => {});
setInterval(() => {
  if (!existsSync(join(dir, 'alive'))) process.exit(0);
  if (existsSync(join(dir, id + '.deaf')) && server.listening) server.close();
}, 100);
`;

/**
 * Чужой слушатель порта: не потомок сторожа. Слушает тот же порт на 127.0.0.2: опрос сторожа ходит на
 * 127.0.0.1 и порт слышит молчащим, а список слушателей (netstat/lsof) называет этот процесс владельцем
 * порта — ровно та картина, при которой решение «остаток своего запуска или чужой» и важно.
 */
const FOREIGN = `
import { createServer } from 'node:net';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.FAKE_DIR;
const port = Number(process.argv[2]);
const server = createServer((s) => s.end());
server.on('error', () => {});
server.listen(port, '127.0.0.2', () => appendFileSync(join(dir, 'pids.log'), 'foreign ' + process.pid + '\\n'));
setInterval(() => { if (!existsSync(join(dir, 'alive'))) process.exit(0); }, 100);
`;

function envFor(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === 'path' || key === 'CLAUDE_CONFIG_DIR') continue;
    env[key] = value;
  }
  const path = process.env.PATH ?? process.env.Path ?? '';
  return {
    ...env,
    ...extra,
    [process.platform === 'win32' ? 'Path' : 'PATH']: `${extra.BIN}${delimiter}${path}`,
  };
}

/** Дождаться, пока `read()` вернёт не `undefined`; срок и подсказка в сообщении. */
async function until<T>(read: () => T | undefined, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`не дождался: ${what}`);
    await pause(100);
  }
}

describe('сторож: проводка перезапуска половины (F-106)', () => {
  it('чужой слушатель порта при перезапуске не снимается; запись дерева сделана; опросы не накладываются', async () => {
    root = mkdtempSync(join(tmpdir(), 'cc-keepalive-wiring-'));
    const bin = join(root, 'bin');
    for (const dir of [bin, join(root, 'core'), join(root, 'home'), join(root, 'local')])
      mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'alive'), '');
    const fake = join(root, 'fake-half.mjs');
    const foreignScript = join(root, 'foreign.mjs');
    writeFileSync(fake, FAKE_HALF);
    writeFileSync(foreignScript, FOREIGN);
    writeFileSync(join(bin, 'pnpm.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
    chmodSync(join(bin, 'pnpm'), 0o755);

    const port = await stablePort();
    let webPort = await stablePort();
    while (webPort === port) webPort = await stablePort();
    const env = envFor({
      BIN: bin,
      FAKE_DIR: root,
      PORT: String(port),
      WEB_PORT: String(webPort),
      AGENTDECK_CORE_HOME: join(root, 'core'),
      LOCALAPPDATA: join(root, 'local'),
      USERPROFILE: join(root, 'home'),
      HOME: join(root, 'home'),
      // Опрос раз в 250 мс и сжатие пауз в 100 раз: 90 с обычной паузы — 0,9 с.
      AGENTDECK_KEEPALIVE_PROBE_MS: '250',
      AGENTDECK_KEEPALIVE_TIME_SCALE: '100',
    });

    // Чужой слушатель — свой процесс, не потомок сторожа; его номер пишется в журнал номеров.
    // Он занят портом ДО сторожа: опрос на 127.0.0.1 его не видит, сторож поднимает свои половины.
    const foreign = spawn(process.execPath, [foreignScript, String(port)], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (foreign.pid) spawned.add(foreign.pid);
    const foreignPid = await until(
      () => loggedPidOf('foreign'),
      30_000,
      'чужой слушатель не записал номер',
    );
    expect(foreignPid).toBe(foreign.pid);

    let output = '';
    keepalive = spawn(process.execPath, [SCRIPT], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (keepalive.pid) spawned.add(keepalive.pid);
    keepalive.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    keepalive.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    keepalive.once('exit', (code) => (output += `\n[сторож вышел, код ${code}]\n`));
    const seen = (pattern: RegExp) => (pattern.test(output) ? true : undefined);

    // 1. Половина ответила — сторож записал дерево её запуска (иначе остаток доказать нечем).
    await until(
      () => seen(/server: дерево запуска записано/),
      90_000,
      `запись дерева на первом ответе\n${output}`,
    );

    // 2. Половина глохнет: порт молчит, процесс жив. Сторож решает перезапуск; номер чужого
    //    слушателя ему уже виден, но он не потомок записанного дерева.
    writeFileSync(join(root, 'server.deaf'), '');
    await until(
      () => seen(new RegExp(`server: порт ${port} молчит — перезапуск`)),
      90_000,
      `решение о перезапуске\n${output}`,
    );
    // Замена половины будет здоровой: глухой её делает только файл, а он нужен лишь первому запуску.
    rmSync(join(root, 'server.deaf'), { force: true });

    // 3. Чужой слушатель называется чужим и не снимается; «остаток прежнего запуска» — это провал.
    const verdict = await until(
      () =>
        /server: порт \d+ держит чужой процесс \(pid \d+\) — не трогаю/.test(output)
          ? 'foreign'
          : /server: порт \d+ держит остаток прежнего запуска/.test(output)
            ? 'killed'
            : undefined,
      90_000,
      `вердикт о слушателе порта\n${output}`,
    );
    expect(verdict, output).toBe('foreign');
    await until(
      () =>
        /server: запущен, pnpm[^\n]*\n[\s\S]*server: запущен, pnpm/.test(output) ? true : undefined,
      90_000,
      `замена половины запущена\n${output}`,
    );
    await pause(1_500);
    expect(alive(foreign.pid!), `чужой слушатель остался жив\n${output}`).toBe(true);
    // Опрос не накладывался на идущий перезапуск: решение о нём одно (при шаге опроса 250 мс
    // без стража каждый такт, пока перезапуск идёт секунды, решал бы заново).
    expect(output.match(/server: порт \d+ молчит — перезапуск/g) ?? []).toHaveLength(1);
  }, 180_000);
});

/** Номер, записанный заглушкой `who` в `pids.log` (последний). */
function loggedPidOf(who: string): number | undefined {
  const file = join(root, 'pids.log');
  if (!existsSync(file)) return undefined;
  const rows = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`${who} `));
  const pid = Number(rows.at(-1)?.split(' ')[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}
