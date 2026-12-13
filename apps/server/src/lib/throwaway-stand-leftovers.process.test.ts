import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { killProcessTree } from './kill-tree.mjs';

/**
 * Каталог одноразового стенда (`tools/qa/throwaway-stand.mjs`) уходит при ЛЮБОМ исходе — настоящие
 * процессы: дочерний node поднимает настоящую панель стенда (`web: false`) на своей базе.
 *
 * В temp учётной записи к 18.11 лежало 403 каталога `cc-*` (последние — 17.11): `stop()` удалял
 * каталог только на ровной дороге. Не удаляли его (1) брошенный `seed` — до появления `stop`;
 * (2) выход процесса без `stop` (сценарий звал `process.exit`, исключение мимо `finally`) —
 * обработчик `exit` снимал процессы, а каталог оставлял; (3) снятие хозяина TerminateProcess-ом
 * (таймаут `junit-run`, предел `tests-cli run`) — там не исполняется ничего, и панель стенда
 * сиротой жила дальше. Третий случай убирает следующий стенд: каталог помечен хозяином, хозяин
 * мёртв — процессы стенда снимаются, каталог удаляется.
 *
 * `STAND_SRC` — модуль под проверкой (прежний код для «красного до»).
 */

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const STAND = pathToFileURL(
  process.env.STAND_SRC
    ? resolve(process.env.STAND_SRC)
    : join(REPO, 'tools', 'qa', 'throwaway-stand.mjs'),
).href;

const bases: string[] = [];
const pids: number[] = [];
afterAll(() => {
  // Сироты прежнего кода (красный прогон) — по номерам, что напечатал сам стенд.
  for (const pid of pids) killProcessTree(pid);
  for (const base of bases) rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

function freshBase(): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stand-leak-')));
  bases.push(base);
  return base;
}
const leftovers = (base: string) => readdirSync(base).filter((name) => name.startsWith('cc-'));

interface Child {
  exit: Promise<number | null>;
  lines: string[];
  pid: number;
  /** Первая строка вывода с этим префиксом (JSON после него). */
  line(prefix: string, ms?: number): Promise<unknown>;
}

/** Дочерний node со сценарием над `startStand` (`STAND` уже импортирован как `stand`). */
function run(body: string): Child {
  const code = `const stand = await import(${JSON.stringify(STAND)});\n${body}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines: string[] = [];
  let rest = '';
  const take = (chunk: Buffer) => {
    const parts = `${rest}${chunk.toString('utf8')}`.split('\n');
    rest = parts.pop() ?? '';
    lines.push(...parts);
  };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  const exit = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  return {
    exit,
    lines,
    pid: child.pid ?? 0,
    async line(prefix, ms = 240_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = lines.find((l) => l.startsWith(prefix));
        if (found) return JSON.parse(found.slice(prefix.length)) as unknown;
        if (Date.now() > deadline) throw new Error(`no "${prefix}" line:\n${lines.join('\n')}`);
        await new Promise((done) => setTimeout(done, 100));
      }
    },
  };
}

// Подъём стенда на нагруженной машине — от 25 с до двух минут (замер 18.11), третий случай
// поднимает два стенда подряд.
describe('throwaway stand dir leaves with every outcome', { timeout: 600_000 }, () => {
  it('a seed that throws leaves no stand dir behind', async () => {
    const base = freshBase();
    const child = run(
      [
        'try {',
        `  await stand.startStand({ web: false, label: 'leak-seed', tempBase: ${JSON.stringify(base)},`,
        "    seed: () => { throw new Error('seed broke'); } });",
        '} catch (error) { console.log(`thrown ${error.message}`); }',
      ].join('\n'),
    );
    expect(await child.exit).toBe(0);
    expect(child.lines).toContain('thrown seed broke');
    expect(leftovers(base)).toEqual([]);
  });

  it('a process that exits without stop() leaves no stand dir behind', async () => {
    const base = freshBase();
    const child = run(
      [
        `const s = await stand.startStand({ web: false, label: 'leak-exit', tempBase: ${JSON.stringify(base)} });`,
        'console.log(`server ${JSON.stringify(s.serverPid())}`);',
        'process.exit(1);',
      ].join('\n'),
    );
    pids.push((await child.line('server ')) as number);
    expect(await child.exit).toBe(1);
    expect(leftovers(base)).toEqual([]);
  });

  it('an owner killed outright: the next stand removes its dir and its orphaned panel', async () => {
    const base = freshBase();
    const owner = run(
      [
        `const s = await stand.startStand({ web: false, label: 'leak-kill', tempBase: ${JSON.stringify(base)} });`,
        'console.log(`stand ${JSON.stringify({ root: s.root, server: s.serverPid() })}`);',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const first = (await owner.line('stand ')) as { root: string; server: number };
    pids.push(first.server);
    // Как таймаут `junit-run` на Windows: TerminateProcess одного хозяина, без его обработчиков.
    process.kill(owner.pid, 'SIGKILL');
    await owner.exit;
    // Хозяин убрать уже не может: каталог на месте (панель-сирота бывает жива, бывает и нет —
    // её вывод шёл в трубу умершего хозяина).
    expect(leftovers(base)).toHaveLength(1);

    const next = run(
      [
        "const { existsSync } = await import('node:fs');",
        `const s = await stand.startStand({ web: false, label: 'leak-next', tempBase: ${JSON.stringify(base)} });`,
        'const r = await s.stop();',
        // Свой каталог `stop()` убирает сам, до выхода процесса, а не обработчик `exit` за него.
        'console.log(`next done ${JSON.stringify({ removeError: r.removeError ?? null, there: existsSync(s.root) })}`);',
      ].join('\n'),
    );
    const code = await next.exit;
    expect(leftovers(base)).toEqual([]);
    expect(code, next.lines.join('\n')).toBe(0);
    expect(await next.line('next done ', 1000)).toEqual({ removeError: null, there: false });
    // TerminateProcess асинхронен: процесс уходит из таблицы не мгновенно.
    for (let i = 0; i < 20 && alive(first.server); i += 1) await pause(250);
    expect(alive(first.server)).toBe(false);
  });
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
